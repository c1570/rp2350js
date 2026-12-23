// Cost of Cortex-M33 loads and stores by target: cycles per operation of unrolled sequences,
// for the USB block and the other bus regions it can be compared with. Needs no USB device.
//
// Every sequence exists twice: in scratch X, where the instruction fetches stay out of the
// way of the data accesses, and in striped SRAM, where the two can collide.
#include "hardware/resets.h"
#include "hardware/structs/dma.h"
#include "hardware/structs/pio.h"
#include "hardware/structs/systick.h"
#include "hardware/structs/usb.h"
#include "hardware/structs/usb_dpram.h"
#include "hardware/structs/watchdog.h"
#include "hardware/structs/interp.h"
#include "hardware/sync.h"
#include "probe.h"

#define OPS 25
#define RUNS 16

static uint32_t buf[32] __attribute__((aligned(16)));

#define R5(x) x x x x x
#define R25(x) R5(R5(x))

// [p] points at the target, [s] at buf.
#define TEST_IN(name, section, body)                                                     \
  static uint32_t __noinline section(name)(volatile void *p) {            \
    uint32_t a, b;                                                                       \
    asm volatile("ldr %[a], [%[st]]\n" body "ldr %[b], [%[st]]\n"                        \
                 : [a] "=&l"(a), [b] "=&l"(b)                                            \
                 : [st] "l"(&systick_hw->cvr), [p] "l"(p), [s] "l"(buf)                  \
                 : "r8", "r9", "r10", "r12", "memory", "cc");                            \
    return (a - b) & 0xffffff;                                                           \
  }
#define IN_SCRATCH(name) __scratch_x("p_access") name
#define IN_SRAM(name) __not_in_flash("p_access") name
#define TEST(name, body)               \
  TEST_IN(x_##name, IN_SCRATCH, body)  \
  TEST_IN(s_##name, IN_SRAM, body)

TEST(empty, "")
TEST(ldr, R25("ldr.w r8, [%[p]]\n"))
TEST(ldrh, R25("ldrh.w r8, [%[p]]\n"))
TEST(ldr_nop, R25("ldr.w r8, [%[p]]\nadd.w r9, r9, #1\n"))
TEST(ldr_nop3, R25("ldr.w r8, [%[p]]\nadd.w r9, r9, #1\nadd.w r9, r9, #1\nadd.w r9, r9, #1\n"))
TEST(ldr_use, R25("ldr.w r8, [%[p]]\nadd.w r9, r8, #1\n"))
TEST(str, R25("str.w r12, [%[p]]\n"))
TEST(str_nop, R25("str.w r12, [%[p]]\nadd.w r9, r9, #1\n"))
TEST(str_nop3, R25("str.w r12, [%[p]]\nadd.w r9, r9, #1\nadd.w r9, r9, #1\nadd.w r9, r9, #1\n"))
TEST(str_ldr, R25("str.w r12, [%[p]]\nldr.w r8, [%[p]]\n"))
TEST(ldr_sram, R25("ldr.w r8, [%[p]]\nldr.w r9, [%[s]]\n"))
TEST(str_sram, R25("str.w r12, [%[p]]\nldr.w r9, [%[s]]\n"))
TEST(copy_out, R25("ldr.w r8, [%[p]]\nstr.w r8, [%[s]]\n"))
TEST(copy_in, R25("ldr.w r12, [%[s], #64]\nstr.w r12, [%[p]]\n"))

typedef uint32_t (*test_fn)(volatile void *);
typedef struct { const char *name; test_fn x, s; } test_t;
#define T(label, name) {label, x_##name, s_##name}
static const test_t tests[] = {
    T("ldr", ldr),
    T("ldrh", ldrh),
    T("ldr, add", ldr_nop),
    T("ldr, 3 add", ldr_nop3),
    T("ldr, use", ldr_use),
    T("ldr, ldr sram", ldr_sram),
    T("ldr, str sram", copy_out),
    T("str", str),
    T("str, add", str_nop),
    T("str, 3 add", str_nop3),
    T("str, ldr same", str_ldr),
    T("str, ldr sram", str_sram),
    T("ldr sram, str", copy_in),
};

static uint32_t best_of(test_fn fn, volatile void *p, uint32_t *worst) {
  uint32_t best = ~0u;
  *worst = 0;
  for (int i = 0; i < RUNS; i++) {
    uint32_t save = save_and_disable_interrupts();
    uint32_t v = fn(p);
    restore_interrupts(save);
    if (v < best) best = v;
    if (v > *worst) *worst = v;
  }
  return best;
}

int main(void) {
  stdio_init_all();
  reset_unreset_block_num_wait_blocking(RESET_USBCTRL);
  unreset_block_num_wait_blocking(RESET_PIO0);
  unreset_block_num_wait_blocking(RESET_DMA);
  systick_hw->rvr = 0xffffff;
  systick_hw->cvr = 0;
  systick_hw->csr = 5;  // enabled, clocked by the processor, no interrupt

  // Registers that read without side effects and take a write of 0 or of buf's contents.
  const struct { const char *name; volatile void *p; } targets[] = {
      {"SRAM", buf},
      {"USB RAM", usb_dpram->epx_data},
      {"USB regs", &usb_hw->int_ep_addr_ctrl[14]},
      {"DMA regs", &dma_hw->ch[15].read_addr},
      {"PIO regs", &pio0_hw->input_sync_bypass},
      {"SIO", &interp0_hw->base[0]},
      {"APB", &watchdog_hw->scratch[0]},
  };
  log_line("p_access: cycles per operation: min (max) from scratch X | min (max) from SRAM");
  for (uint t = 0; t < count_of(targets); t++) {
    log_line("%s", targets[t].name);
    for (uint i = 0; i < count_of(tests); i++) {
      uint32_t wx, ws, w;
      uint32_t bx = best_of(x_empty, targets[t].p, &w), bs = best_of(s_empty, targets[t].p, &w);
      uint32_t x = best_of(tests[i].x, targets[t].p, &wx) - bx;
      uint32_t s = best_of(tests[i].s, targets[t].p, &ws) - bs;
      log_line("  %-14s %5.2f (%5.2f) | %5.2f (%5.2f)", tests[i].name, (double)x / OPS,
               (double)(wx - bx) / OPS, (double)s / OPS, (double)(ws - bs) / OPS);
    }
  }
  probe_end();
  while (true) tight_loop_contents();
}
