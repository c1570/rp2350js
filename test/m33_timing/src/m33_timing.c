// Cortex-M33 timing calibration: runs unrolled sequences of loads, stores and their
// uses from SRAM and prints the cycles per operation, then the cost of taking an
// interrupt and of tail-chaining into a second one. Run it on an RP2350A and on rp2350js
// and compare the two outputs.
//
// The timestamp is the SysTick down counter (processor clock). Each sequence repeats its
// operation (an instruction or a group, see the names) 100 times between two SysTick
// reads; the "empty" sequence gives the cost of the reads, which is subtracted. Every
// test runs 8 times and the smallest count is printed.

#include <stdio.h>
#include "pico/stdlib.h"
#include "hardware/irq.h"
#include "hardware/sync.h"
#include "hardware/structs/m33.h"

#if defined(__riscv)
#error "m33_timing needs the Arm build"
#endif

#define OPS 100
#define RUNS 8

static uint32_t buf[16] __attribute__((aligned(16)));

#define R2(x) x x
#define R5(x) x x x x x
#define R100(x) R5(R5(R2(R2(x))))

// [st] is the SysTick current value register, [p] points at buf (buf[0..2] hold 0)
#define TEST(name, setup, body)                                                      \
    static uint32_t __no_inline_not_in_flash_func(name)(void) {                     \
        uint32_t a, b;                                                               \
        asm volatile(setup "ldr %[a], [%[st]]\n" body "ldr %[b], [%[st]]\n"         \
                     : [a] "=&r"(a), [b] "=&r"(b)                                    \
                     : [st] "r"(&m33_hw->syst_cvr), [p] "r"(buf)                     \
                     : "r1", "r2", "r3", "r4", "memory", "cc");                      \
        return (a - b) & 0xffffff;                                                   \
    }

TEST(t_empty, "", "")
TEST(t_add, "", R100("adds r1, r1, #1\n"))
TEST(t_ldr, "", R100("ldr r1, [%[p]]\n"))
TEST(t_ldr_w, "", R100("ldr.w r1, [%[p], #4]\n"))
TEST(t_ldrb, "", R100("ldrb r1, [%[p], #1]\n"))
TEST(t_ldr_reg, "movs r2, #0\n", R100("ldr r1, [%[p], r2]\n"))
TEST(t_str, "", R100("str r1, [%[p]]\n"))
TEST(t_str_w, "", R100("str.w r1, [%[p], #4]\n"))
TEST(t_ldm, "", R100("ldm %[p], {r1, r2, r3, r4}\n"))
TEST(t_stm, "", R100("stm %[p], {r1, r2, r3, r4}\n"))
TEST(t_ldrd, "", R100("ldrd r1, r2, [%[p]]\n"))
TEST(t_strd, "", R100("strd r1, r2, [%[p]]\n"))
TEST(t_push_pop, "", R100("push {r1, r2}\npop {r1, r2}\n"))
TEST(t_ldr_ldr, "", R100("ldr r1, [%[p]]\nldr r2, [%[p], #4]\n"))
TEST(t_ldr_add, "", R100("ldr r1, [%[p]]\nadds r2, r2, #1\n"))
TEST(t_str_ldr, "", R100("str r1, [%[p]]\nldr r2, [%[p], #4]\n"))
TEST(t_str_ldr_same, "", R100("str r1, [%[p]]\nldr r2, [%[p]]\n"))
TEST(t_ldr_use, "", R100("ldr r1, [%[p]]\nadds r2, r1, #1\n"))
TEST(t_ldr_addr, "", R100("ldr r2, [%[p]]\nldr r3, [%[p], r2]\n"))
TEST(t_ldr_str_data, "", R100("ldr r1, [%[p]]\nstr r1, [%[p], #8]\n"))
TEST(t_ldr_cmp, "", R100("ldr r1, [%[p]]\ncmp r1, #5\n"))
TEST(t_ldr_lsls, "", R100("ldr r1, [%[p]]\nlsls r2, r1, #2\n"))
TEST(t_ldr_add_w, "", R100("ldr r1, [%[p]]\nadd.w r2, r1, #1\n"))
TEST(t_ldr_shifted, "", R100("ldr r1, [%[p]]\nadd.w r2, r3, r1, lsl #2\n"))
TEST(t_ldr_w_use, "", R100("ldr.w r1, [%[p], #4]\nadds r2, r1, #1\n"))
TEST(t_ldrb_use, "", R100("ldrb r1, [%[p], #1]\nadds r2, r1, #1\n"))
TEST(t_ldr_muls, "", R100("ldr r1, [%[p]]\nmuls r2, r1, r2\n"))
TEST(t_ldr_gap_use, "", R100("ldr r1, [%[p]]\nadds r3, r3, #1\nadds r2, r1, #1\n"))
TEST(t_ldr_overwrite, "", R100("ldr r1, [%[p]]\nmovs r1, #0\n"))
TEST(t_ldm_use_last, "", R100("ldm %[p], {r1, r2}\nadds r3, r2, #1\n"))
TEST(t_ldm_use_first, "", R100("ldm %[p], {r1, r2}\nadds r3, r1, #1\n"))
TEST(t_ldrd_use, "", R100("ldrd r1, r2, [%[p]]\nadds r3, r2, #1\n"))
TEST(t_pop_use, "", R100("push {r1, r2}\npop {r1, r2}\nadds r3, r2, #1\n"))

typedef uint32_t (*test_fn)(void);
static const struct {
    const char *name;
    test_fn fn;
} tests[] = {
    {"add", t_add},
    {"ldr", t_ldr},
    {"ldr.w", t_ldr_w},
    {"ldrb", t_ldrb},
    {"ldr reg", t_ldr_reg},
    {"str", t_str},
    {"str.w", t_str_w},
    {"ldm 4", t_ldm},
    {"stm 4", t_stm},
    {"ldrd", t_ldrd},
    {"strd", t_strd},
    {"push 2+pop 2 (pair)", t_push_pop},
    {"ldr+ldr (pair)", t_ldr_ldr},
    {"ldr+add indep (pair)", t_ldr_add},
    {"str+ldr (pair)", t_str_ldr},
    {"str+ldr same (pair)", t_str_ldr_same},
    {"ldr+use (pair)", t_ldr_use},
    {"ldr+addr use (pair)", t_ldr_addr},
    {"ldr+str data (pair)", t_ldr_str_data},
    {"ldr+cmp (pair)", t_ldr_cmp},
    {"ldr+lsls (pair)", t_ldr_lsls},
    {"ldr+add.w (pair)", t_ldr_add_w},
    {"ldr+add.w shifted (pair)", t_ldr_shifted},
    {"ldr.w+use (pair)", t_ldr_w_use},
    {"ldrb+use (pair)", t_ldrb_use},
    {"ldr+muls (pair)", t_ldr_muls},
    {"ldr+gap+use (triple)", t_ldr_gap_use},
    {"ldr+overwrite (pair)", t_ldr_overwrite},
    {"ldm 2+use last (pair)", t_ldm_use_last},
    {"ldm 2+use first (pair)", t_ldm_use_first},
    {"ldrd+use (pair)", t_ldrd_use},
    {"push+pop+use (triple)", t_pop_use},
};

static uint32_t best_of(test_fn fn) {
    uint32_t best = 0xffffffffu;
    for (int i = 0; i < RUNS; i++) {
        uint32_t v = fn();
        if (v < best) best = v;
    }
    return best;
}

// Interrupts: two spare IRQs of equal priority whose handlers only record the time
static volatile uint32_t handler_ts[2];
static void __not_in_flash_func(handler0)(void) { handler_ts[0] = m33_hw->syst_cvr; }
static void __not_in_flash_func(handler1)(void) { handler_ts[1] = m33_hw->syst_cvr; }

// Sets the pending bits of SPARE_IRQ_0/1 (bits 14 and 15 of ISPR1); the interrupts are
// taken before the second SysTick read
static uint32_t __no_inline_not_in_flash_func(pend)(uint32_t bits) {
    uint32_t a = m33_hw->syst_cvr;
    nvic_hw->ispr[1] = bits;
    __dsb();
    __isb();
    uint32_t b = m33_hw->syst_cvr;
    return (a - b) & 0xffffff;
}

static void run_suite(void) {
    m33_hw->syst_rvr = 0xffffff;
    m33_hw->syst_cvr = 0;
    m33_hw->syst_csr = 5; // enable, processor clock
    for (int i = 0; i < 16; i++) buf[i] = 0;
    printf("--- m33 timing: cycles per op ---\n");
    uint32_t base = best_of(t_empty);
    for (size_t i = 0; i < sizeof(tests) / sizeof(tests[0]); i++) {
        uint32_t c = best_of(tests[i].fn);
        printf("%-26s %7.3f cyc/op\n", tests[i].name, (double)(c - base) / OPS);
    }

    irq_set_exclusive_handler(SPARE_IRQ_0, handler0);
    irq_set_exclusive_handler(SPARE_IRQ_1, handler1);
    irq_set_priority(SPARE_IRQ_0, 0x80);
    irq_set_priority(SPARE_IRQ_1, 0x80);
    uint32_t none = 0xffffffffu, one = 0xffffffffu, two = 0xffffffffu, chain = 0xffffffffu;
    for (int i = 0; i < RUNS; i++) {
        irq_set_enabled(SPARE_IRQ_0, false);
        irq_set_enabled(SPARE_IRQ_1, false);
        uint32_t v = pend(0);
        if (v < none) none = v;
        irq_set_enabled(SPARE_IRQ_0, true);
        irq_set_enabled(SPARE_IRQ_1, true);
        v = pend(1u << 14);
        if (v < one) one = v;
        v = pend(3u << 14);
        if (v < two) two = v;
        v = (handler_ts[0] - handler_ts[1]) & 0xffffff;
        if (v < chain) chain = v;
    }
    irq_set_enabled(SPARE_IRQ_0, false);
    irq_set_enabled(SPARE_IRQ_1, false);
    // one: taking and leaving one interrupt (with its handler); two: the same with a
    // second interrupt that tail-chains; chain: first handler's timestamp to the second's
    printf("--- m33 timing: interrupts ---\n");
    printf("irq one                    %4lu cycles\n", (unsigned long)(one - none));
    printf("irq two                    %4lu cycles\n", (unsigned long)(two - none));
    printf("irq chain                  %4lu cycles\n", (unsigned long)chain);
    printf("--- done ---\n");
}

int main(void) {
    stdio_init_all();
    while (true) {
        run_suite();
        sleep_ms(3000);
    }
}
