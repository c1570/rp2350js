// Cycles (mcycle) of the benchmark's CPU kernels, loads and stores by target, and loops by
// alignment on a Hazard3 core. The results go to RESULTS in SRAM, where run.py (board) and
// emu.ts (emulator) read them.
#include "hardware/resets.h"
#include "hardware/riscv.h"
#include "hardware/structs/usb.h"
#include "hardware/structs/usb_dpram.h"
#include "hardware/sync.h"
#include "pico/stdlib.h"

static uint32_t __noinline KERNEL bench_arith(uint32_t);
static uint32_t __noinline KERNEL bench_bitops(uint32_t);
static uint32_t __noinline KERNEL bench_hash(uint32_t);
static uint32_t __noinline KERNEL bench_sort(uint32_t);
static uint32_t KERNEL crc32_tableless(const uint8_t *, int, uint32_t);
#define main benchmark_main
#include "../benchmark.c"
#undef main

#define RESULTS ((volatile uint32_t *)0x2007f100)  // above everything the image uses
#define DONE 0x600dbeef
#define CALLS 200

// Volatile, so that the compiler cannot move the calls out of the timed section
static volatile uint32_t arg;

#define TIMED(k, expr)                               \
  do {                                               \
    uint32_t start = riscv_read_csr(mcycle);         \
    expr;                                            \
    __compiler_memory_barrier();                     \
    RESULTS[k] += riscv_read_csr(mcycle) - start;    \
  } while (0)

// Runs an unrolled sequence; [p] is the address for loads and stores.
#define SEQUENCE(name, body)                                                         \
  static uint32_t __noinline __scratch_x("sequences") name(volatile void *p) {       \
    uint32_t a, b;                                                                   \
    asm volatile(".option push\n.balign 4\n.option norvc\ncsrr %[a], mcycle\n" body  \
                 ".balign 4\n.option norvc\ncsrr %[b], mcycle\n.option pop\n"        \
                 : [a] "=&r"(a), [b] "=&r"(b)                                        \
                 : [p] "r"(p)                                                        \
                 : "t0", "t1", "t2", "a5");                                          \
    return b - a;                                                                    \
  }
#define WIDE ".option norvc\nadd t1, t1, t2\n.option rvc\n"
#define TEN(body) ".option rvc\n.rept 10\n" body ".endr\n"

SEQUENCE(loads, ".rept 100\nlw t0, 0(%[p])\n.endr\n")
SEQUENCE(stores, ".rept 100\nsw t0, 0(%[p])\n.endr\n")
// Loops of 8 rounds: a 32-bit instruction after or at the start of the loop, at a word
// boundary or halfway
SEQUENCE(exit_aligned, TEN("c.li a5, 8\n1: c.addi a5, -1\nc.bnez a5, 1b\nc.nop\n" WIDE))
SEQUENCE(exit_halfway, TEN("c.li a5, 8\n1: c.addi a5, -1\nc.bnez a5, 1b\n" WIDE "c.nop\n"))
SEQUENCE(target_aligned,
         TEN("c.nop\nc.li a5, 8\n1: " WIDE "c.addi a5, -1\nc.bnez a5, 1b\nc.nop\nc.nop\n"))
SEQUENCE(target_halfway,
         TEN("c.li a5, 8\n1: " WIDE "c.addi a5, -1\nc.bnez a5, 1b\nc.nop\nc.nop\nc.nop\n"))

int main(void) {
  for (int i = 0; i < 32; i++) RESULTS[i] = 0;
  riscv_write_csr(mcountinhibit, 0);
  save_and_disable_interrupts();

  uint32_t a = 0, b = 0, h = 0, s = 0;
  for (uint32_t i = 0; i < CALLS; i++) {
    arg = i;
    TIMED(0, a += bench_arith(arg));
    arg = b;
    TIMED(1, b = bench_bitops(arg));
    arg = i + 1;
    TIMED(2, h ^= bench_hash(arg));
    arg = i + 7;
    TIMED(3, s += bench_sort(arg));
  }
  RESULTS[4] = a, RESULTS[5] = b, RESULTS[6] = h, RESULTS[7] = s;

  reset_unreset_block_num_wait_blocking(RESET_USBCTRL);
  volatile void *targets[] = {hash_buf, usb_dpram->epx_data, &usb_hw->int_ep_addr_ctrl[14]};
  for (int i = 0; i < 3; i++) {
    RESULTS[8 + 2 * i] = loads(targets[i]);
    RESULTS[9 + 2 * i] = stores(targets[i]);
  }
  RESULTS[14] = exit_aligned(hash_buf), RESULTS[15] = exit_halfway(hash_buf);
  RESULTS[16] = target_aligned(hash_buf), RESULTS[17] = target_halfway(hash_buf);
  RESULTS[31] = DONE;
  while (true) tight_loop_contents();
}
