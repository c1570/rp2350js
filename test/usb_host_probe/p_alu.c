// Latency of Cortex-M33 ALU results: cycles per group of unrolled sequences in scratch X, most of
// them an instruction and a user of its result. Needs no USB device.
#include "hardware/structs/m33.h"
#include "hardware/structs/systick.h"
#include "hardware/sync.h"
#include "probe.h"

#define OPS 5
#define RUNS 16

static uint32_t buf[32] __attribute__((aligned(16)));

#define R5(x) x x x x x

// [z] is 0, so the flags at the start of the body are EQ.
#define TEST(name, body)                                                          \
  static uint32_t __noinline __scratch_x("p_alu") t_##name(void) {             \
    uint32_t a, b;                                                                \
    asm volatile("movs r4, #0\nmov.w r8, #0\nmov.w r9, #5\nmov.w r10, #1\ncmp %[z], #0\n.balign 4\n"                          \
                 "ldr.w %[a], [%[st]]\n" body "\n.balign 4\nldr.w %[b], [%[st]]\n" \
                 : [a] "=&r"(a), [b] "=&r"(b)                                     \
                 : [st] "r"(&systick_hw->cvr), [s] "r"(buf), [z] "l"(0)           \
                 : "r4", "lr", "r8", "r9", "r10", "r12", "memory", "cc");         \
    return (a - b) & 0xffffff;                                                    \
  }

TEST(empty, "")
TEST(sh_indep, R5("eor.w r8, r8, r9, lsl #13\nadd.w r9, r9, #1\n"))
TEST(sh_use_rn, R5("eor.w r8, r8, r9, lsl #13\nadd.w r12, r8, #1\n"))
TEST(sh_use_sh, R5("eor.w r8, r8, r9, lsl #13\nadd.w r12, r9, r8, lsl #3\n"))
TEST(sh_use_adds, R5("eor.w r4, r4, r9, lsl #13\nadds r4, #1\n"))
TEST(sh_use_lsls, R5("eor.w r4, r4, r9, lsl #13\nlsls r4, r4, #1\n"))
TEST(sh_use_data, R5("eor.w r8, r8, r9, lsl #13\nstr.w r8, [%[s]]\n"))
TEST(sh_use_addr, R5("add.w r12, %[s], %[z], lsl #2\nldr.w r8, [r12]\n"))
TEST(lsl1, R5("add.w r8, r8, r9, lsl #1\nadd.w r12, r8, #1\n"))
TEST(lsr1, R5("add.w r8, r8, r9, lsr #1\nadd.w r12, r8, #1\n"))
TEST(ubfx, R5("ubfx r8, r8, #1, #9\nadd.w r12, r8, #1\n"))
TEST(mul_use, R5("mul.w r8, r8, r9\nadd.w r12, r8, #1\n"))
TEST(mla_acc, R5("mul.w r8, r9, r9\nmla r8, r9, r9, r8\n"))
TEST(mls_acc, R5("mla r8, r9, r9, r8\nmla r8, r9, r9, r8\n"))
TEST(sh_sh_chain, R5("eor.w r8, r8, r8, lsl #13\neor.w r8, r8, r8, lsr #17\neor.w r8, r8, r8, lsl #5\n"))
TEST(lsl2, R5("add.w r8, r8, r9, lsl #2\nadd.w r12, r8, #1\n"))
TEST(lsl3, R5("add.w r8, r8, r9, lsl #3\nadd.w r12, r8, #1\n"))
TEST(lsl4, R5("add.w r8, r8, r9, lsl #4\nadd.w r12, r8, #1\n"))
TEST(lsl5, R5("add.w r8, r8, r9, lsl #5\nadd.w r12, r8, #1\n"))
TEST(lsl31, R5("add.w r8, r8, r9, lsl #31\nadd.w r12, r8, #1\n"))
TEST(eor_lsl2, R5("eor.w r8, r8, r9, lsl #2\nadd.w r12, r8, #1\n"))
TEST(sub_lsl2, R5("sub.w r8, r8, r9, lsl #2\nadd.w r12, r8, #1\n"))
TEST(sub_lsr2, R5("sub.w r8, r8, r9, lsr #2\nadd.w r12, r8, #1\n"))
TEST(rrx, R5("add.w r8, r8, r9, rrx\nadd.w r12, r8, #1\n"))
TEST(mvn_lsl4, R5("mvn.w r8, r9, lsl #4\nadd.w r12, r8, #1\n"))
TEST(mvn_lsl2, R5("mvn.w r8, r9, lsl #2\nadd.w r12, r8, #1\n"))
TEST(sh_addr, R5("and.w r12, %[z], r9, lsl #4\nldr.w r8, [%[s], r12]\n"))
TEST(sh_addrb, R5("add.w r12, %[s], %[z], lsr #4\nldr.w r8, [r12]\n"))
TEST(eors_beq, R5("eors.w r8, r8, r9, lsl #13\nbeq.n 1f\n1: mov r12, r12\n"))
TEST(ands_bne, R5("ands.w r8, r8, r9, lsl #2\nbne.n 1f\n1: mov r12, r12\n"))
TEST(adds_it, R5("adds.w r8, r8, r9\nit eq\nmoveq r12, r9\n"))
TEST(eors_it, R5("eors.w r8, r8, r9, lsl #13\nit eq\nmoveq r12, r9\n"))
TEST(cmp_it_w, R5("cmp.w r8, r9\nit eq\nmoveq r12, r9\n"))
TEST(ldr_mla_acc, R5("ldr.w r8, [%[s]]\nmla r12, r9, r9, r8\n"))
TEST(mla_mul, R5("mla r8, r9, r9, r9\nmul.w r12, r8, r9\n"))
TEST(umull_acc, R5("umull r8, r12, r9, r9\numlal r8, r12, r9, r9\n"))
TEST(mul_str, R5("mul.w r8, r9, r9\nstr.w r8, [%[s]]\n"))
TEST(sh_mla_acc, R5("eor.w r8, r8, r9, lsl #13\nmla r12, r9, r9, r8\n"))

#define T(name) {#name, t_##name}
static const struct { const char *name; uint32_t (*fn)(void); } tests[] = {
    T(sh_indep),
    T(sh_use_rn),
    T(sh_use_sh),
    T(sh_use_adds),
    T(sh_use_lsls),
    T(sh_use_data),
    T(sh_use_addr),
    T(lsl1),
    T(lsr1),
    T(ubfx),
    T(mul_use),
    T(mla_acc),
    T(mls_acc),
    T(sh_sh_chain),
    T(lsl2),
    T(lsl3),
    T(lsl4),
    T(lsl5),
    T(lsl31),
    T(eor_lsl2),
    T(sub_lsl2),
    T(sub_lsr2),
    T(rrx),
    T(mvn_lsl4),
    T(mvn_lsl2),
    T(sh_addr),
    T(sh_addrb),
    T(eors_beq),
    T(ands_bne),
    T(adds_it),
    T(eors_it),
    T(cmp_it_w),
    T(ldr_mla_acc),
    T(mla_mul),
    T(umull_acc),
    T(mul_str),
    T(sh_mla_acc),
};

static uint32_t best_of(uint32_t (*fn)(void)) {
  uint32_t best = ~0u;
  for (int i = 0; i < RUNS; i++) {
    uint32_t save = save_and_disable_interrupts();
    uint32_t v = fn();
    restore_interrupts(save);
    if (v < best) best = v;
  }
  return best;
}

int main(void) {
  stdio_init_all();
    systick_hw->rvr = 0xffffff;
  systick_hw->cvr = 0;
  systick_hw->csr = 5;  // enabled, clocked by the processor, no interrupt
  log_line("p_alu: ACTLR %08lx CCR %08lx; cycles per group",
           (unsigned long)m33_hw->actlr, (unsigned long)m33_hw->ccr);
  uint32_t base = best_of(t_empty);
  for (uint i = 0; i < count_of(tests); i++)
    log_line("  %-14s %5.1f", tests[i].name, (double)(best_of(tests[i].fn) - base) / OPS);
  probe_end();
  while (true) tight_loop_contents();
}
