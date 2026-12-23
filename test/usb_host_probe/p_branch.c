// Cost of Cortex-M33 branches, calls and other instructions of an interrupt handler: cycles
// per group of unrolled sequences in scratch X. Needs no USB device.
//
// Groups are a multiple of a word long. In the names, n0, n2 and w2 give a branch's target: a
// narrow or wide instruction, at a word boundary (0) or halfway (2).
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
  static uint32_t __noinline __scratch_x("p_branch") t_##name(void) {             \
    uint32_t a, b;                                                                \
    asm volatile("movs r4, #0\ncmp %[z], #0\n.balign 4\n"                          \
                 "ldr.w %[a], [%[st]]\n" body "\n.balign 4\nldr.w %[b], [%[st]]\n" \
                 : [a] "=&r"(a), [b] "=&r"(b)                                     \
                 : [st] "r"(&systick_hw->cvr), [s] "r"(buf), [z] "l"(0)           \
                 : "r4", "lr", "r8", "r9", "r10", "r12", "memory", "cc");         \
    return (a - b) & 0xffffff;                                                    \
  }

static void __attribute__((naked, noinline)) __scratch_x("p_branch") leaf(void) {
  asm volatile("bx lr");
}
static void __attribute__((naked, noinline, used)) __scratch_x("p_branch") leaf_push(void) {
  asm volatile("push {lr}\npop {pc}");
}
static void __attribute__((naked, noinline, used)) __scratch_x("p_branch") leaf_mov(void) {
  asm volatile("mov r8, r8\nmov r8, r8\nbx lr");
}
static void __attribute__((naked, noinline, used)) __scratch_x("p_branch") leaf_odd(void) {
  asm volatile("nop\nadd.w r9, r9, #1\nbx lr");
}
static void __attribute__((naked, noinline, used)) __scratch_x("p_branch") leaf_pushr(void) {
  asm volatile("push {r4, lr}\npop {r4, pc}");
}
static void __attribute__((naked, noinline, used)) __scratch_x("p_branch") leaf_ldrpc(void) {
  asm volatile("push {lr}\nldr.w pc, [sp], #4");
}

TEST(empty, "")
TEST(narrow4, R5("mov r8, r8\nmov r8, r8\nmov r8, r8\nmov r8, r8\n"))
TEST(w_b_n0, R5("add.w r9, r9, #1\nb.n 1f\nnop\n.rept 6\nnop\n.endr\n1: mov r8, r8\nmov r8, r8\n"))
TEST(adds_b, R5("adds r4, #1\nb.n 1f\n.rept 6\nnop\n.endr\n1: mov r8, r8\nmov r8, r8\n"))
TEST(ldr_b, R5("ldr r4, [%[s]]\nb.n 1f\n.rept 6\nnop\n.endr\n1: mov r8, r8\nmov r8, r8\n"))
TEST(str_b, R5("str r4, [%[s]]\nb.n 1f\n.rept 6\nnop\n.endr\n1: mov r8, r8\nmov r8, r8\n"))
TEST(nop_b, R5("mov r8, r8\nnop\nnop\nb.n 1f\n.rept 6\nnop\n.endr\n1: mov r8, r8\nmov r8, r8\n"))
TEST(cmp_beq, R5("cmp %[z], #0\nbeq.n 1f\n.rept 6\nnop\n.endr\n1: mov r8, r8\nmov r8, r8\n"))
TEST(cmp_mov_beq, R5("mov r8, r8\ncmp %[z], #0\nmov r8, r8\nbeq.n 1f\n.rept 6\nnop\n.endr\n1: mov r8, r8\nmov r8, r8\n"))
TEST(cmp_b, R5("cmp %[z], #0\nb.n 1f\n.rept 6\nnop\n.endr\n1: mov r8, r8\nmov r8, r8\n"))
TEST(bw_n0, R5("mov r8, r8\nmov r8, r8\nb.w 1f\n.rept 6\nnop\n.endr\n1: mov r8, r8\nmov r8, r8\n"))
TEST(bw_w2, R5("mov r8, r8\nmov r8, r8\nb.w 1f\n.rept 6\nnop\n.endr\nnop\n1: add.w r9, r9, #1\nmov r8, r8\n"))
TEST(b_ldrw2, R5("b.n 1f\n.rept 6\nnop\n.endr\n1: ldr.w r8, [%[s]]\nmov r8, r8\n"))
TEST(b_b, R5("b.n 1f\n.rept 6\nnop\n.endr\nnop\n1: b.n 1f\n.rept 6\nnop\n.endr\nnop\n1:\n"))
TEST(mov_cbz_mov, R5("mov r8, r8\ncbz %[z], 1f\n.rept 6\nnop\n.endr\n1: mov r8, r8\nmov r8, r8\n"))
TEST(nop_cbz, R5("nop\ncbz %[z], 1f\n.rept 6\nnop\n.endr\n1: mov r8, r8\nmov r8, r8\n"))
TEST(mov_nop_cbnz, R5("mov r8, r8\nnop\ncbnz %[z], 1f\nmov r8, r8\n1:\n"))
TEST(cbnz_nop, R5("cbnz %[z], 1f\nnop\nmov r8, r8\nmov r8, r8\n1:\n"))
TEST(bl_bx, R5("bl leaf\n"))
TEST(mov_bl, R5("mov r8, r8\nmov r8, r8\nbl leaf\n"))
TEST(bl_w2, R5("mov r8, r8\nbl leaf\nadd.w r9, r9, #1\nmov r8, r8\n"))
TEST(bl_movbx, R5("bl leaf_mov\n"))
TEST(blx_r, R5("ldr.w r12, =leaf\nblx r12\nmov r8, r8\n"))
TEST(bl_fn_w2, R5("bl leaf_odd+2\n"))
TEST(bl_pop1, R5("bl leaf_push\n"))
TEST(bl_pop1_w2, R5("mov r8, r8\nbl leaf_push\nadd.w r9, r9, #1\nmov r8, r8\n"))
TEST(bl_pop_r, R5("bl leaf_pushr\n"))
TEST(bl_ldrpc, R5("bl leaf_ldrpc\n"))
TEST(loop4, R5("movs r4, #4\n1: mov r8, r8\nsubs r4, #1\nbne.n 1b\n"))
TEST(loop4_w, R5("movs r4, #4\n1: add.w r9, r9, #1\nsubs r4, #1\nbne.n 1b\n"))
TEST(loop4_f, R5("movs r4, #4\n1: subs r4, #1\nmov r8, r8\nbne.n 1b\n"))
TEST(copyloop, R5("add.w r12, %[s], #16\nmov.w r10, %[s]\n1: ldr.w r8, [r10], #4\ncmp r12, r10\nstr.w r8, [r10, #64]\nbne.n 1b\n.balign 4\n"))

#define T(name) {#name, t_##name}
static const struct { const char *name; uint32_t (*fn)(void); } tests[] = {
    T(narrow4),
    T(w_b_n0),
    T(adds_b),
    T(ldr_b),
    T(str_b),
    T(nop_b),
    T(cmp_beq),
    T(cmp_mov_beq),
    T(cmp_b),
    T(bw_n0),
    T(bw_w2),
    T(b_ldrw2),
    T(b_b),
    T(mov_cbz_mov),
    T(nop_cbz),
    T(mov_nop_cbnz),
    T(cbnz_nop),
    T(bl_bx),
    T(mov_bl),
    T(bl_w2),
    T(bl_movbx),
    T(blx_r),
    T(bl_fn_w2),
    T(bl_pop1),
    T(bl_pop1_w2),
    T(bl_pop_r),
    T(bl_ldrpc),
    T(loop4),
    T(loop4_w),
    T(loop4_f),
    T(copyloop),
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
  leaf();
  systick_hw->rvr = 0xffffff;
  systick_hw->cvr = 0;
  systick_hw->csr = 5;  // enabled, clocked by the processor, no interrupt
  log_line("p_branch: ACTLR %08lx CCR %08lx; cycles per group",
           (unsigned long)m33_hw->actlr, (unsigned long)m33_hw->ccr);
  uint32_t base = best_of(t_empty);
  for (uint i = 0; i < count_of(tests); i++)
    log_line("  %-14s %5.1f", tests[i].name, (double)(best_of(tests[i].fn) - base) / OPS);
  probe_end();
  while (true) tight_loop_contents();
}
