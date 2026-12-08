// Hazard3 instruction timing calibration: runs short unrolled loops of one instruction
// class from SRAM and prints the mcycle count per operation. Run it on an RP2350A and on
// rp2350js and compare the two outputs. Every loop runs with interrupts off and
// without XIP traffic, so only the core's own timing shows.
//
// A loop executes `unit` instructions (or instruction groups, see the table) 128 times
// per iteration; the cost of the loop control (an addi and a taken branch per 128 units)
// is below 1%, and the "empty" test shows it on its own.

#include <stdio.h>
#include "pico/stdlib.h"
#include "hardware/structs/sio.h"
#include "hardware/structs/timer.h"
#include "hardware/structs/watchdog.h"
#include "hardware/sync.h"

#if !defined(__riscv)
#error "riscv_timing needs the RISC-V build"
#endif

#define ITERATIONS 2000u

static uint32_t buf[16];

// Test loop in SRAM. SETUP runs once before timing; BODY runs 128 times per iteration.
// The body may use t0-t3, a2 and a3; [p] is a pointer to a word that holds its own address
// (a pointer-chasing cell), [sio], [apb] and [wr] point at an SIO register that can be
// read, a timer register and a writable watchdog scratch register.
#define TEST_PREAMBLE(name) \
    static uint32_t __no_inline_not_in_flash_func(name)(uint32_t n) { \
        uint32_t c0, c1;

#define TEST_OPERANDS \
    : [c0] "=&r"(c0), [c1] "=&r"(c1), [n] "+r"(n) \
    : [p] "r"(buf), [sio] "r"(&sio_hw->cpuid), [accum] "r"(&sio_hw->interp[0].accum[0]), \
      [apb] "r"(&timer0_hw->timelr), [wr] "r"(&watchdog_hw->scratch[7]) \
    : "t0", "t1", "t2", "t3", "a2", "a3", "memory"); \
        return c1 - c0; \
    }

#define LOOP_BEGIN "csrr %[c0], mcycle\n1:\n.rept 128\n"
#define LOOP_END ".endr\naddi %[n], %[n], -1\nbnez %[n], 1b\ncsrr %[c1], mcycle\n"
#define DEFAULT_SETUP "li t1, 0x12345678\nli t2, 3\nli t3, 0\nli a2, 5\nli a3, 0x7fffffff\n"

// All instructions 32 bit, so fetch width does not vary with the encoding
#define TEST(name, setup, body) \
    TEST_PREAMBLE(name) \
    asm volatile(".option push\n.option norvc\n" DEFAULT_SETUP setup LOOP_BEGIN body LOOP_END ".option pop\n" \
    TEST_OPERANDS

// Compressed encodings allowed
#define TEST_RVC(name, setup, body) \
    TEST_PREAMBLE(name) \
    asm volatile(".option push\n.option rvc\n" DEFAULT_SETUP setup LOOP_BEGIN body LOOP_END ".option pop\n" \
    TEST_OPERANDS

TEST(t_empty, "", "")
TEST(t_alu_indep, "", "add t0, t1, t2\n")
TEST(t_alu_dep, "", "add t0, t0, t1\n")
TEST_RVC(t_rvc_alu, "", "c.addi t0, 1\n")
TEST(t_load_indep, "sw %[p], 0(%[p])\n", "lw t0, 0(%[p])\n")
TEST(t_load_use, "sw %[p], 0(%[p])\n", "lw t0, 0(%[p])\nadd t1, t0, t0\n")
TEST(t_load_use_gap, "sw %[p], 0(%[p])\n", "lw t0, 0(%[p])\nadd t2, a2, a2\nadd t1, t0, t0\n")
TEST(t_load_chase, "sw %[p], 0(%[p])\nmv t3, %[p]\n", "lw t3, 0(t3)\n")
TEST(t_load_byte, "", "lbu t0, 0(%[p])\n")
TEST(t_store_indep, "", "sw t1, 0(%[p])\n")
TEST(t_store_load, "", "sw t1, 0(%[p])\nlw t0, 0(%[p])\n")
TEST(t_store_store, "", "sw t1, 0(%[p])\nsw t1, 4(%[p])\n")
TEST(t_mul_indep, "", "mul t0, t1, t2\n")
TEST(t_mul_dep, "", "mul t0, t0, t1\n")
TEST(t_mulh, "", "mulh t0, t1, t2\n")
TEST(t_div_small, "", "div t0, a2, t2\n")
TEST(t_div_large, "", "div t0, a3, t2\n")
TEST(t_divu_large, "", "divu t0, a3, t2\n")
TEST(t_rem_large, "", "rem t0, a3, t2\n")
TEST(t_shift_reg, "", "sll t0, t1, t2\n")
TEST(t_shift_imm, "", "slli t0, t1, 5\n")
TEST(t_clz, "", "clz t0, t1\n")
TEST(t_ror, "", "ror t0, t1, t2\n")
TEST(t_cpop, "", "cpop t0, t1\n")
TEST(t_br_not_taken, "", "bne t1, t1, 9f\n9:\n")
TEST(t_br_taken_fwd, "", "beq t1, t1, 9f\n9:\n")
TEST(t_loop_inner1, "", "li t0, 1\n8: addi t0, t0, -1\nbnez t0, 8b\n")
TEST(t_loop_inner4, "", "li t0, 4\n8: addi t0, t0, -1\nbnez t0, 8b\n")
TEST(t_loop_inner64, "", "li t0, 64\n8: addi t0, t0, -1\nbnez t0, 8b\n")
TEST(t_jal, "", "jal x0, 9f\n9:\n")
TEST(t_jal_aligned, "", ".balign 4\njal x0, 9f\n9: add t0, t1, t2\n")
TEST_RVC(t_jal_misaligned, "", ".balign 4\nc.nop\njal x0, 9f\n9: add t0, t1, t2\n")
TEST(t_call_ret, "", "jal t3, 9f\n8: j 7f\n9: jr t3\n7:\n")
TEST(t_amoadd, "", "amoadd.w t0, t1, (%[p])\n")
TEST(t_lr_sc, "", "lr.w t0, (%[p])\nsc.w t1, t0, (%[p])\n")
TEST(t_sio_read, "", "lw t0, 0(%[sio])\n")
TEST(t_sio_write, "", "sw t1, 0(%[accum])\n")
TEST(t_apb_read, "", "lw t0, 0(%[apb])\n")
TEST(t_apb_write, "", "sw t1, 0(%[wr])\n")
TEST(t_csr_read, "", "csrr t0, mscratch\n")
TEST(t_csr_write, "", "csrw mscratch, t1\n")

// ecall round trip through a trap handler that skips the ecall. The handler is its own
// symbol in SRAM: MTVEC needs a 4-byte aligned address.
asm(".section .data.ecall_handler, \"aw\"\n"
    ".balign 4\n"
    "ecall_handler:\n"
    "csrr t0, mepc\n"
    "addi t0, t0, 4\n"
    "csrw mepc, t0\n"
    "mret\n"
    ".text\n");

TEST_PREAMBLE(t_ecall)
    asm volatile(".option push\n.option norvc\n"
                 "la t0, ecall_handler\ncsrrw a3, mtvec, t0\n"
                 LOOP_BEGIN "ecall\n" LOOP_END
                 "csrw mtvec, a3\n.option pop\n"
    TEST_OPERANDS

typedef struct {
    const char *name;
    uint32_t (*fn)(uint32_t);
    uint32_t unit; // what one "op" is, in instructions of the same kind per body repetition
} test_t;

static const test_t tests[] = {
    {"empty", t_empty, 1},
    {"alu_indep", t_alu_indep, 1},
    {"alu_dep", t_alu_dep, 1},
    {"rvc_alu", t_rvc_alu, 1},
    {"load_indep", t_load_indep, 1},
    {"load_use (pair)", t_load_use, 1},
    {"load_use_gap (triple)", t_load_use_gap, 1},
    {"load_chase", t_load_chase, 1},
    {"load_byte", t_load_byte, 1},
    {"store_indep", t_store_indep, 1},
    {"store_load (pair)", t_store_load, 1},
    {"store_store (pair)", t_store_store, 1},
    {"mul_indep", t_mul_indep, 1},
    {"mul_dep", t_mul_dep, 1},
    {"mulh", t_mulh, 1},
    {"div_small", t_div_small, 1},
    {"div_large", t_div_large, 1},
    {"divu_large", t_divu_large, 1},
    {"rem_large", t_rem_large, 1},
    {"shift_reg", t_shift_reg, 1},
    {"shift_imm", t_shift_imm, 1},
    {"clz", t_clz, 1},
    {"ror", t_ror, 1},
    {"cpop", t_cpop, 1},
    {"br_not_taken", t_br_not_taken, 1},
    {"br_taken_fwd", t_br_taken_fwd, 1},
    {"loop_inner1 (li+addi+bnez)", t_loop_inner1, 1},
    {"loop_inner4 (iteration)", t_loop_inner4, 4},
    {"loop_inner64 (iteration)", t_loop_inner64, 64},
    {"jal", t_jal, 1},
    {"jal_aligned (jal+add)", t_jal_aligned, 1},
    {"jal_misaligned (jal+add)", t_jal_misaligned, 1},
    {"call_ret (jal+j+jr)", t_call_ret, 1},
    {"amoadd", t_amoadd, 1},
    {"lr_sc (pair)", t_lr_sc, 1},
    {"sio_read", t_sio_read, 1},
    {"sio_write", t_sio_write, 1},
    {"apb_read", t_apb_read, 1},
    {"apb_write", t_apb_write, 1},
    {"csr_read", t_csr_read, 1},
    {"csr_write", t_csr_write, 1},
    {"ecall_roundtrip", t_ecall, 1},
};

static void run_suite(void) {
    printf("--- riscv timing: mcycle per op ---\n");
    for (size_t i = 0; i < sizeof(tests) / sizeof(tests[0]); i++) {
        uint32_t irq = save_and_disable_interrupts();
        uint32_t cycles = tests[i].fn(ITERATIONS);
        restore_interrupts(irq);
        uint64_t ops = (uint64_t)ITERATIONS * 128u * tests[i].unit;
        uint32_t milli = (uint32_t)(((uint64_t)cycles * 1000u) / ops);
        printf("%-28s %4u.%03u cyc/op\n", tests[i].name, (unsigned)(milli / 1000), (unsigned)(milli % 1000));
    }
    printf("--- done ---\n");
}

int main(void) {
    stdio_init_all();
    // Hazard3 resets MCOUNTINHIBIT with mcycle and minstret stopped
    asm volatile("csrw 0x320, zero");
    while (true) {
        run_suite();
        sleep_ms(3000);
    }
}
