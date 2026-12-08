// DCP (RP2350 double-precision coprocessor) timing calibration: measures, from SRAM with
// SysTick as the timestamp, what the Cortex-M33 charges for coprocessor-4 instructions, for
// the operations whose result is needed, and for the canned sequences firmware actually
// calls. Run it on an RP2350A and on rp2350js and compare the two outputs.
//
// The instruction encodings are the pico-sdk ones (hardware/dcp_instr.inc.S), spelled out
// here so each can be timed on its own. Every timed block repeats its instruction(s) 100
// times between two SysTick reads; a matching baseline block gives the cost of the reads and
// of the block prologue, which is subtracted per iteration. Every test runs 8 times and the
// smallest count is printed.
//
// The DCP has an "engaged" flag and a sequence it is in the middle of, and it recovers only
// from a read that ends the sequence or from the RCMP that the pico-sdk also does in
// runtime_init_per_core_enable_coprocessors(). A block that stopped in the middle of a
// sequence once made every later DCP instruction on the chip slow, so every block starts
// with that clear as part of the block prologue, where it cancels against the baseline.

#include <stdio.h>

#include "pico/stdlib.h"
#include "hardware/structs/m33.h"

#if defined(__riscv)
#error "dcp_timing needs the Arm build"
#endif

#define OPS 100
#define RUNS 8

// Operands handed to the timed instructions: 1.5 in r0:r1 and 2.5 in r2:r3, so nothing
// takes a denormal or NaN path.
static volatile uint32_t op_lo = 0x00000000;
static volatile uint32_t op_hi = 0x3ff80000;
static volatile uint32_t op2_lo = 0x00000000;
static volatile uint32_t op2_hi = 0x40040000;

#define R2(x) x x
#define R5(x) x x x x x
#define R100(x) R5(R5(R2(R2(x))))

// RCMP: clears the engaged flag, i.e. abandons whatever sequence was in progress.
#define DCP_CLEAR "mrc p4,#0,r12,c0,c0,#1\n"

// [st] is the SysTick current value register. r0-r3 and r12 are the DCP operands, so the
// values are loaded at the start of every timed block and the registers are clobbered. lr is
// clobbered too: blocks that call a function put a return address in it, and without that the
// compiler is free to keep the SysTick address there, which the call would then destroy.
#define TEST(name, body)                                                                     \
    static uint32_t __no_inline_not_in_flash_func(name)(void) {                              \
        uint32_t a, b;                                                                       \
        asm volatile(DCP_CLEAR                                                               \
                     "ldr %[a], [%[st]]\n"                                                   \
                     "ldr r0, %[l0]\n"                                                       \
                     "ldr r1, %[h0]\n"                                                       \
                     "ldr r2, %[l1]\n"                                                       \
                     "ldr r3, %[h1]\n" body "ldr %[b], [%[st]]\n"                            \
                     : [a] "=&r"(a), [b] "=&r"(b)                                            \
                     : [st] "r"(&m33_hw->syst_cvr),                                          \
                       [l0] "m"(op_lo),                                                       \
                       [h0] "m"(op_hi),                                                       \
                       [l1] "m"(op2_lo),                                                      \
                       [h1] "m"(op2_hi)                                                       \
                     : "r0", "r1", "r2", "r3", "r12", "lr", "memory", "cc");                 \
        return (a - b) & 0xffffff;                                                           \
    }

// ---- issue: one instruction at a time, nothing waiting for a result

TEST(t_empty, "")
TEST(t_cdp_init, R100("cdp p4,#0,c0,c0,c0,#0\n"))
TEST(t_cdp_add0, R100("cdp p4,#0,c0,c0,c1,#0\n"))
TEST(t_cdp_add1, R100("cdp p4,#1,c0,c0,c1,#0\n"))
TEST(t_cdp_sub1, R100("cdp p4,#1,c0,c0,c1,#1\n"))
TEST(t_cdp_sqr0, R100("cdp p4,#2,c0,c0,c1,#0\n"))
TEST(t_cdp_norm, R100("cdp p4,#8,c0,c0,c2,#0\n"))
TEST(t_cdp_nrdf, R100("cdp p4,#8,c0,c0,c2,#1\n"))
TEST(t_cdp_nrdd, R100("cdp p4,#8,c0,c0,c0,#1\n"))
TEST(t_cdp_ntdc, R100("cdp p4,#8,c0,c0,c0,#2\n"))
TEST(t_cdp_nrdc, R100("cdp p4,#8,c0,c0,c0,#3\n"))
TEST(t_mcrr_wxmd, R100("mcrr p4,#0,r1,r0,c0\n"))
TEST(t_mcrr_wxup, R100("mcrr p4,#1,r1,r0,c0\n"))
TEST(t_mcrr_wxms, R100("mcrr p4,#2,r1,r0,c0\n"))
TEST(t_mcrr_wxmo, R100("mcrr p4,#3,r1,r0,c0\n"))
TEST(t_mcrr_wxdd, R100("mcrr p4,#4,r1,r0,c0\n"))
TEST(t_mcrr_wxdq, R100("mcrr p4,#5,r1,r0,c0\n"))
TEST(t_mcrr_wxuc, R100("mcrr p4,#6,r1,r0,c0\n"))
TEST(t_mcrr_wxic, R100("mcrr p4,#7,r1,r0,c0\n"))
TEST(t_mcrr_wxdc, R100("mcrr p4,#8,r1,r0,c0\n"))
TEST(t_mcrr_wxfc, R100("mcrr p4,#9,r1,r0,c2\n"))
TEST(t_mcrr_wxfm, R100("mcrr p4,#10,r1,r0,c0\n"))
TEST(t_mcrr_wxfd, R100("mcrr p4,#11,r1,r0,c0\n"))
TEST(t_mcrr_wxfq, R100("mcrr p4,#12,r1,r0,c0\n"))
TEST(t_mrc_rxvd, R100("mrc p4,#0,r0,c0,c0,#0\n"))
TEST(t_mrc_rcmp, R100("mrc p4,#0,r0,c0,c0,#1\n"))
TEST(t_mrc_rdfa, R100("mrc p4,#0,r0,c0,c2,#0\n"))
TEST(t_mrc_rdic, R100("mrc p4,#0,r0,c0,c3,#0\n"))
TEST(t_mrrc_rxmd, R100("mrrc p4,#0,r1,r0,c8\n"))
TEST(t_mrrc_refd, R100("mrrc p4,#0,r1,r0,c10\n"))
TEST(t_mrrc_rxms, R100("mrrc p4,#0,r1,r0,c4\n"))
TEST(t_mrrc_rxmq, R100("mrrc p4,#4,r1,r0,c1\n"))
TEST(t_mrrc_rdda, R100("mrrc p4,#1,r1,r0,c0\n"))
TEST(t_mrrc_rddq, R100("mrrc p4,#9,r1,r0,c0\n"))

// ---- latency: the operation followed by the read that needs its result
//
// The baseline is the read on its own, so what is left is what the operation adds to it.
// RDDA ("pack X as a double") needs every pending write to X to have finished.

#define LAT(name, op) TEST(name, R100(op "mrrc p4,#1,r1,r0,c0\n"))

TEST(t_lat_base, R100("mrrc p4,#1,r1,r0,c0\n"))
LAT(t_lat_wxmd, "mcrr p4,#0,r1,r0,c0\n")
LAT(t_lat_wxup, "mcrr p4,#1,r1,r0,c0\n")
LAT(t_lat_wxms, "mcrr p4,#2,r1,r0,c0\n")
LAT(t_lat_wxmo, "mcrr p4,#3,r1,r0,c0\n")
LAT(t_lat_wxdd, "mcrr p4,#4,r1,r0,c0\n")
LAT(t_lat_wxdq, "mcrr p4,#5,r1,r0,c0\n")
LAT(t_lat_wxuc, "mcrr p4,#6,r1,r0,c0\n")
LAT(t_lat_wxic, "mcrr p4,#7,r1,r0,c0\n")
LAT(t_lat_wxdc, "mcrr p4,#8,r1,r0,c0\n")
LAT(t_lat_wxfc, "mcrr p4,#9,r1,r0,c2\n")
LAT(t_lat_wxfm, "mcrr p4,#10,r1,r0,c0\n")
LAT(t_lat_wxfd, "mcrr p4,#11,r1,r0,c0\n")
LAT(t_lat_wxfq, "mcrr p4,#12,r1,r0,c0\n")
LAT(t_lat_init, "cdp p4,#0,c0,c0,c0,#0\n")
LAT(t_lat_add0, "cdp p4,#0,c0,c0,c1,#0\n")
LAT(t_lat_add1, "cdp p4,#1,c0,c0,c1,#0\n")
LAT(t_lat_sub1, "cdp p4,#1,c0,c0,c1,#1\n")
LAT(t_lat_sqr0, "cdp p4,#2,c0,c0,c1,#0\n")
LAT(t_lat_norm, "cdp p4,#8,c0,c0,c2,#0\n")
LAT(t_lat_nrdd, "cdp p4,#8,c0,c0,c0,#1\n")
LAT(t_lat_ntdc, "cdp p4,#8,c0,c0,c0,#2\n")
LAT(t_lat_nrdc, "cdp p4,#8,c0,c0,c0,#3\n")
// Reads that do not wait for a result
LAT(t_lat_read_rxmd, "mrrc p4,#0,r1,r0,c8\n")
LAT(t_lat_read_rxvd, "mrc p4,#0,r0,c0,c0,#0\n")
LAT(t_lat_wxmd_rxmd, "mcrr p4,#0,r1,r0,c0\nmrrc p4,#0,r1,r0,c8\n")

// Two operations behind one read, and the dadd sequence's prefixes (each with the read
// that ends the sequence)
LAT(t_lat_wxmd_wxmd, "mcrr p4,#0,r1,r0,c0\nmcrr p4,#0,r1,r0,c0\n")
LAT(t_lat_add0_add1, "cdp p4,#0,c0,c0,c1,#0\ncdp p4,#1,c0,c0,c1,#0\n")

#define S_WXUP "mcrr p4,#1,r1,r0,c0\n"
#define S_WYUP "mcrr p4,#1,r2,r3,c1\n"
#define S_ADD0 "cdp p4,#0,c0,c0,c1,#0\n"
#define S_ADD1 "cdp p4,#1,c0,c0,c1,#0\n"
#define S_NRDD "cdp p4,#8,c0,c0,c0,#1\n"
#define S_RDDA "mrrc p4,#1,r1,r0,c0\n"
LAT(t_lat_seq_wxup, S_WXUP)
LAT(t_lat_seq_add, S_WXUP S_WYUP S_ADD0 S_ADD1)
LAT(t_lat_seq_dadd, S_WXUP S_WYUP S_ADD0 S_ADD1 S_NRDD)

// ---- interlocks: using a value the DCP has just read, and reading one it has just written
//
// Each of these is printed as the whole cost of the instructions in the block (an instruction
// that costs one cycle costs one), so a number above the instruction count is a stall.

TEST(t_int_rdda_use0, R100("mrrc p4,#1,r1,r0,c0\nadds r12, r1, #1\n"))
TEST(t_int_rdda_nouse, R100("mrrc p4,#1,r1,r0,c0\nadds r12, r2, #1\n"))
TEST(t_int_rdda_use_hi, R100("mrrc p4,#1,r1,r0,c0\nadds r12, r0, #1\n"))
TEST(t_int_rxmd_use0, R100("mrrc p4,#0,r1,r0,c8\nadds r12, r1, #1\n"))
TEST(t_int_rxmd_nouse, R100("mrrc p4,#0,r1,r0,c8\nadds r12, r2, #1\n"))
TEST(t_int_mrc_use0, R100("mrc p4,#0,r0,c0,c0,#0\nadds r12, r0, #1\n"))
TEST(t_int_mrc_nouse, R100("mrc p4,#0,r0,c0,c0,#0\nadds r12, r2, #1\n"))
TEST(t_int_ldr_mcrr, R100("ldr r1, %[l0]\nmcrr p4,#1,r1,r0,c0\n"))
TEST(t_int_ldr_mcrr_indep, R100("ldr r1, %[l0]\nmcrr p4,#1,r2,r3,c0\n"))
TEST(t_int_wxup_rdda, R100("mcrr p4,#1,r1,r0,c0\nmrrc p4,#1,r1,r0,c0\n"))
TEST(t_int_wxup_add0_rdda, R100("mcrr p4,#1,r1,r0,c0\ncdp p4,#0,c0,c0,c1,#0\nmrrc p4,#1,r1,r0,c0\n"))
TEST(t_int_add0_rdda, R100("cdp p4,#0,c0,c0,c1,#0\nmrrc p4,#1,r1,r0,c0\n"))
TEST(t_int_two_add0, R100("cdp p4,#0,c0,c0,c1,#0\ncdp p4,#0,c0,c0,c1,#0\n"))

// ---- branches: does a branch while the DCP has work in flight cost anything?
//
// (The cost of the bl/bx pair itself is not a DCP effect; these rows are here because they
// are what the canned-sequence rows are measured against.)

TEST(t_br_seq, R100(S_WXUP S_WYUP S_ADD0 S_ADD1 S_NRDD S_RDDA))
TEST(t_br_seq_call, R100(S_WXUP S_WYUP S_ADD0 S_ADD1 S_NRDD S_RDDA "bl t_call_dummy\n"))
TEST(t_br_call, R100("bl t_call_dummy\n"))
TEST(t_br_call_x2, R100("bl t_call_dummy\nbl t_call_dummy\n"))
TEST(t_br_seq_mid, R100(S_WXUP "bl t_call_dummy\n" S_WYUP S_ADD0 S_ADD1 S_NRDD S_RDDA))

// ---- core multiplies: these dominate the cost of the multiply, divide and square root
// sequences, so their per-op costs belong in this file's data
//
// A destination that no later instruction reads costs the pipeline's own latency;
// a loop-carried accumulator (as in the sequences' umlal chains) costs the rate.

#define TEST_MUL(name, body)                                                                 \
    static uint32_t __no_inline_not_in_flash_func(name)(void) {                              \
        uint32_t a, b;                                                                       \
        asm volatile(DCP_CLEAR                                                               \
                     "ldr %[a], [%[st]]\n"                                                   \
                     "ldr r0, %[l0]\n"                                                       \
                     "ldr r1, %[h0]\n"                                                       \
                     "ldr r2, %[l1]\n"                                                       \
                     "ldr r3, %[h1]\n" body "ldr %[b], [%[st]]\n"                            \
                     : [a] "=&r"(a), [b] "=&r"(b)                                            \
                     : [st] "r"(&m33_hw->syst_cvr),                                          \
                       [l0] "m"(op_lo),                                                       \
                       [h0] "m"(op_hi),                                                       \
                       [l1] "m"(op2_lo),                                                      \
                       [h1] "m"(op2_hi)                                                       \
                     : "r0", "r1", "r2", "r3", "r12", "memory", "cc");                 \
        return (a - b) & 0xffffff;                                                           \
    }

TEST_MUL(t_mul_mul, R100("mul r12, r1, r2\n"))
TEST_MUL(t_mul_umull, R100("umull r12, r3, r1, r2\n"))
TEST_MUL(t_mul_smmul, R100("smmul r12, r1, r2\n"))
TEST_MUL(t_mul_smmla, R100("smmla r12, r1, r2, r3\n"))
TEST_MUL(t_mul_umlal_chain, R100("umlal r12, r3, r1, r2\n"))
TEST_MUL(t_mul_mul_use, R100("mul r12, r1, r2\nadds r3, r12, #1\n"))
TEST_MUL(t_mul_mul_nouse, R100("mul r12, r1, r2\nadds r3, r2, #1\n"))
TEST_MUL(t_mul_umull_use, R100("umull r12, r3, r1, r2\nadds r3, r12, #1\n"))
TEST_MUL(t_mul_umull_use_hi, R100("umull r12, r3, r1, r2\nadds r12, r3, #1\n"))
TEST_MUL(t_mul_umull_nouse, R100("umull r12, r3, r1, r2\nadds r3, r1, #1\n"))
TEST_MUL(t_mul_umlal_use, R100("umlal r12, r3, r1, r2\nadds r3, r12, #1\n"))
TEST_MUL(t_mul_umlal_nouse, R100("umlal r12, r3, r1, r2\nadds r3, r1, #1\n"))
TEST_MUL(t_mul_umlal_mcrr, R100("umlal r12, r3, r1, r2\nmcrr p4,#2,r3,r12,c0\n"))
TEST_MUL(t_mul_umlal_mcrr_nodep, R100("umlal r12, r3, r1, r2\nmcrr p4,#2,r2,r1,c0\n"))

// ---- whole canned sequences (dcp_seq.S), one pico-sdk call per repetition

uint64_t t_dadd(uint64_t a, uint64_t b);
uint64_t t_dmul(uint64_t a, uint64_t b);
uint64_t t_ddiv(uint64_t a, uint64_t b);
uint64_t t_dsqrt(uint64_t a);
void t_call_dummy(void);
void f_dadd2(void);

// 1.5 and 2.5 as double bit patterns (low and high word)
static volatile uint32_t ca_lo = 0x00000000;
static volatile uint32_t ca_hi = 0x3ff80000;
static volatile uint32_t cb_lo = 0x00000000;
static volatile uint32_t cb_hi = 0x40040000;

// lr is clobbered: these blocks call functions, and without that the compiler may keep the
// SysTick address in lr, which the call would then destroy.
#define TEST_CALL(name, body)                                                             \
    static uint32_t __no_inline_not_in_flash_func(name)(void) {                            \
        uint32_t a, b;                                                                     \
        asm volatile(DCP_CLEAR                                                             \
                     "ldr %[a], [%[st]]\n"                                                 \
                     "ldr r0, %[al]\n"                                                     \
                     "ldr r1, %[ah]\n"                                                     \
                     "ldr r2, %[bl]\n"                                                     \
                     "ldr r3, %[bh]\n" body "ldr %[b], [%[st]]\n"                          \
                     : [a] "=&r"(a), [b] "=&r"(b)                                          \
                     : [st] "r"(&m33_hw->syst_cvr),                                        \
                       [al] "m"(ca_lo),                                                    \
                       [ah] "m"(ca_hi),                                                    \
                       [bl] "m"(cb_lo),                                                    \
                       [bh] "m"(cb_hi)                                                     \
                     : "r0", "r1", "r2", "r3", "r12", "lr", "memory", "cc");               \
        return (a - b) & 0xffffff;                                                         \
    }

TEST_CALL(t_call, R100("bl t_call_dummy\n"))
TEST_CALL(t_dadd_x100, R100("bl t_dadd\n"))
TEST_CALL(t_dmul_x100, R100("bl t_dmul\n"))
TEST_CALL(t_ddiv_x100, R100("bl t_ddiv\n"))
TEST_CALL(t_dsqrt_x100, R100("bl t_dsqrt\n"))
TEST_CALL(t_dadd2_x100, R100("bl f_dadd2\n"))

typedef uint32_t (*test_fn)(void);

static const struct {
    const char *name;
    test_fn fn;
} issue_tests[] = {
    {"cdp init", t_cdp_init},
    {"cdp add0", t_cdp_add0},
    {"cdp add1", t_cdp_add1},
    {"cdp sub1", t_cdp_sub1},
    {"cdp sqr0", t_cdp_sqr0},
    {"cdp norm", t_cdp_norm},
    {"cdp nrdf", t_cdp_nrdf},
    {"cdp nrdd", t_cdp_nrdd},
    {"cdp ntdc", t_cdp_ntdc},
    {"cdp nrdc", t_cdp_nrdc},
    {"mcrr wxmd", t_mcrr_wxmd},
    {"mcrr wxup", t_mcrr_wxup},
    {"mcrr wxms", t_mcrr_wxms},
    {"mcrr wxmo", t_mcrr_wxmo},
    {"mcrr wxdd", t_mcrr_wxdd},
    {"mcrr wxdq", t_mcrr_wxdq},
    {"mcrr wxuc", t_mcrr_wxuc},
    {"mcrr wxic", t_mcrr_wxic},
    {"mcrr wxdc", t_mcrr_wxdc},
    {"mcrr wxfc", t_mcrr_wxfc},
    {"mcrr wxfm", t_mcrr_wxfm},
    {"mcrr wxfd", t_mcrr_wxfd},
    {"mcrr wxfq", t_mcrr_wxfq},
    {"mrc rxvd", t_mrc_rxvd},
    {"mrc rcmp", t_mrc_rcmp},
    {"mrc rdfa", t_mrc_rdfa},
    {"mrc rdic", t_mrc_rdic},
    {"mrrc rxmd", t_mrrc_rxmd},
    {"mrrc refd", t_mrrc_refd},
    {"mrrc rxms", t_mrrc_rxms},
    {"mrrc rxmq", t_mrrc_rxmq},
    {"mrrc rdda", t_mrrc_rdda},
    {"mrrc rddq", t_mrrc_rddq},
};

static const struct {
    const char *name;
    test_fn fn;
} lat_tests[] = {
    {"wxmd", t_lat_wxmd},
    {"wxup", t_lat_wxup},
    {"wxms", t_lat_wxms},
    {"wxmo", t_lat_wxmo},
    {"wxdd", t_lat_wxdd},
    {"wxdq", t_lat_wxdq},
    {"wxuc", t_lat_wxuc},
    {"wxic", t_lat_wxic},
    {"wxdc", t_lat_wxdc},
    {"wxfc", t_lat_wxfc},
    {"wxfm", t_lat_wxfm},
    {"wxfd", t_lat_wxfd},
    {"wxfq", t_lat_wxfq},
    {"init", t_lat_init},
    {"add0", t_lat_add0},
    {"add1", t_lat_add1},
    {"sub1", t_lat_sub1},
    {"sqr0", t_lat_sqr0},
    {"norm", t_lat_norm},
    {"nrdd", t_lat_nrdd},
    {"ntdc", t_lat_ntdc},
    {"nrdc", t_lat_nrdc},
    {"read rxmd", t_lat_read_rxmd},
    {"read rxvd", t_lat_read_rxvd},
    {"wxmd+rxmd", t_lat_wxmd_rxmd},
    {"wxmd+wxmd", t_lat_wxmd_wxmd},
    {"add0+add1", t_lat_add0_add1},
    {"seq wxup", t_lat_seq_wxup},
    {"seq add", t_lat_seq_add},
    {"seq dadd", t_lat_seq_dadd},
};

static const struct {
    const char *name;
    test_fn fn;
} int_tests[] = {
    {"rdda+use", t_int_rdda_use0},
    {"rdda+use, no dep", t_int_rdda_nouse},
    {"rdda+use hi", t_int_rdda_use_hi},
    {"rxmd+use", t_int_rxmd_use0},
    {"rxmd+use, no dep", t_int_rxmd_nouse},
    {"mrc+use", t_int_mrc_use0},
    {"mrc+use, no dep", t_int_mrc_nouse},
    {"ldr+mcrr", t_int_ldr_mcrr},
    {"ldr+mcrr, no dep", t_int_ldr_mcrr_indep},
    {"wxup+rdda", t_int_wxup_rdda},
    {"wxup+add0+rdda", t_int_wxup_add0_rdda},
    {"add0+rdda", t_int_add0_rdda},
    {"add0+add0", t_int_two_add0},
};

static const struct {
    const char *name;
    test_fn fn;
} mul_tests[] = {
    {"mul", t_mul_mul},
    {"umull", t_mul_umull},
    {"umlal (chain)", t_mul_umlal_chain},
    {"smmul", t_mul_smmul},
    {"smmla", t_mul_smmla},
    {"mul+use", t_mul_mul_use},
    {"mul+use, no dep", t_mul_mul_nouse},
    {"umull+use lo", t_mul_umull_use},
    {"umull+use hi", t_mul_umull_use_hi},
    {"umull+use, no dep", t_mul_umull_nouse},
    {"umlal+use", t_mul_umlal_use},
    {"umlal+use, no dep", t_mul_umlal_nouse},
    {"umlal+mcrr", t_mul_umlal_mcrr},
    {"umlal+mcrr, no dep", t_mul_umlal_mcrr_nodep},
};

static const struct {
    const char *name;
    test_fn fn;
} br_tests[] = {
    {"seq dadd", t_br_seq},
    {"seq dadd+call", t_br_seq_call},
    {"call", t_br_call},
    {"call x2", t_br_call_x2},
    {"seq dadd, call mid", t_br_seq_mid},
};

static uint32_t best_of(test_fn fn) {
    uint32_t best = 0xffffffffu;
    for (int i = 0; i < RUNS; i++) {
        uint32_t v = fn();
        if (v < best) best = v;
    }
    return best;
}

static void run_suite(int suite) {
    m33_hw->syst_rvr = 0xffffff;
    m33_hw->syst_cvr = 0;
    m33_hw->syst_csr = 5; // enable, processor clock
    uint32_t base = best_of(t_empty);
    printf("--- dcp timing: issue, suite %d ---\n", suite);
    printf("issue %-20s %7.3f cyc/op\n", "empty", (double)base / OPS);
    for (size_t i = 0; i < sizeof(issue_tests) / sizeof(issue_tests[0]); i++) {
        uint32_t c = best_of(issue_tests[i].fn);
        printf("issue %-20s %7.3f cyc/op\n", issue_tests[i].name, (double)(c - base) / OPS);
    }

    printf("--- dcp timing: latency ---\n");
    uint32_t latBase = best_of(t_lat_base);
    for (size_t i = 0; i < sizeof(lat_tests) / sizeof(lat_tests[0]); i++) {
        uint32_t c = best_of(lat_tests[i].fn);
        printf("lat %-22s %7.3f cyc/op\n", lat_tests[i].name, (double)(c - latBase) / OPS);
    }

    printf("--- dcp timing: interlocks ---\n");
    for (size_t i = 0; i < sizeof(int_tests) / sizeof(int_tests[0]); i++) {
        uint32_t c = best_of(int_tests[i].fn);
        printf("int %-22s %7.3f cyc/op\n", int_tests[i].name, (double)(c - base) / OPS);
    }

    printf("--- dcp timing: core multiplies ---\n");
    for (size_t i = 0; i < sizeof(mul_tests) / sizeof(mul_tests[0]); i++) {
        uint32_t c = best_of(mul_tests[i].fn);
        printf("mul %-22s %7.3f cyc/op\n", mul_tests[i].name, (double)(c - base) / OPS);
    }

    printf("--- dcp timing: branches ---\n");
    for (size_t i = 0; i < sizeof(br_tests) / sizeof(br_tests[0]); i++) {
        uint32_t c = best_of(br_tests[i].fn);
        printf("br %-23s %7.3f cyc/op\n", br_tests[i].name, (double)(c - base) / OPS);
    }

    printf("--- dcp timing: canned sequences ---\n");
    uint32_t call = best_of(t_call);
    printf("call %-21s %7.3f cyc/op\n", "empty", (double)(call - base) / OPS);
    static const char *const names[5] = {"dadd", "dmul", "ddiv", "dsqrt", "dadd twice"};
    test_fn const fns[5] = {t_dadd_x100, t_dmul_x100, t_ddiv_x100, t_dsqrt_x100, t_dadd2_x100};
    for (int i = 0; i < 5; i++) {
        uint32_t c = best_of(fns[i]);
        printf("call %-21s %7.3f cyc/op\n", names[i], (double)((c - call) & 0xffffff) / OPS);
    }
    printf("--- done ---\n");
}

int main(void) {
    stdio_init_all();
    for (int suite = 1;; suite++) {
        run_suite(suite);
        sleep_ms(2000);
    }
}
