// PIO interrupt timing calibration (Cortex-M33 and Hazard3 builds): cycles from the
// write that triggers a PIO interrupt to the first instruction of the handler, and the
// total cost of taking and returning from the interrupt. Run it on an RP2350A and on
// rp2350js and compare the two outputs.
//
// The timestamp is mcycle on RISC-V and the SysTick down counter (processor clock) on
// ARM. Both builds go through the pico-sdk interrupt dispatch. The timed code and the
// handler run from SRAM. Each test runs REPEATS times and prints the smallest and
// largest value, so a stray USB or timer interrupt shows up as an outlier.
//
// Triggers:
//   force    write PIO IRQ0_INTF (the CPU raises the line itself)
//   sm irq   write the TX FIFO; the state machine pulls the word and sets IRQ flag 0
//   rx fifo  write the TX FIFO; the state machine echoes the word to the RX FIFO
//            (RXNEMPTY interrupt)
// "nops" keeps the CPU busy (with adds) after the trigger; "wfi" sleeps until the interrupt.
// entry: trigger to the first handler timestamp. extra (nops): the time of the whole
// sequence minus the same sequence with the interrupt masked, which is the cost of
// entering and leaving the handler. total: the sequence time (wfi: trigger to wake-up).

#include <stdio.h>
#include "pico/stdlib.h"
#include "hardware/irq.h"
#include "hardware/pio.h"
#include "hardware/structs/pio.h"
#include "hardware/sync.h"
#include "hardware/structs/watchdog.h"
#include "boot/picoboot_constants.h"
#include "pico/bootrom.h"
#if !defined(__riscv)
#include "hardware/structs/m33.h"
#endif

#define REPEATS 8
#define NOPS_COUNT 48

#if defined(__riscv)
#define ARCH_NAME "riscv"
#define TICK_MASK 0xffffffffu
static inline uint32_t now(void) {
    uint32_t c;
    asm volatile("csrr %0, mcycle" : "=r"(c));
    return c;
}
#define WFI() asm volatile("wfi")
#else
#define ARCH_NAME "arm"
#define TICK_MASK 0x00ffffffu
static inline uint32_t now(void) { return (0x1000000u - m33_hw->syst_cvr) & TICK_MASK; }
#define WFI() asm volatile("wfi")
#endif
#define ELAPSED(later, earlier) (((later) - (earlier)) & TICK_MASK)

// Filler instructions, one per line so that the compiler's size estimate of the block is
// right and it picks branches that reach across it. A Cortex-M33 can drop nops without
// spending a cycle, so the filler is an add.
#if defined(__riscv)
#define FILL1 "addi t2, t2, 1\n"
#define FILL_CLOBBER "t2"
#else
#define FILL1 "adds r2, r2, #1\n"
#define FILL_CLOBBER "r2", "cc"
#endif
#define FILL8 FILL1 FILL1 FILL1 FILL1 FILL1 FILL1 FILL1 FILL1
#define NOPS() asm volatile(FILL8 FILL8 FILL8 FILL8 FILL8 FILL8 ::: "memory", FILL_CLOBBER)

enum { TRIG_FORCE, TRIG_SM_IRQ, TRIG_RX_FIFO };

static volatile uint32_t isr_ts;
static volatile int isr_kind;
static volatile uint32_t isr_count;

static void __no_inline_not_in_flash_func(irq_handler)(void) {
    isr_ts = now();
    switch (isr_kind) {
    case TRIG_FORCE:
        pio0->irq_ctrl[0].intf = 0;
        break;
    case TRIG_SM_IRQ:
        pio0->irq = 1;
        break;
    default:
        (void)pio0->rxf[0];
        break;
    }
    isr_count++;
}

// pull block; irq set 0
static const uint16_t prog_sm_irq[] = {0x80a0, 0xc000};
// pull block; mov isr, osr; push block
static const uint16_t prog_echo[] = {0x80a0, 0xa0c7, 0x8020};

static void load_program(const uint16_t *code, uint32_t length, uint32_t clkdiv) {
    PIO pio = pio0;
    pio_sm_set_enabled(pio, 0, false);
    pio_sm_clear_fifos(pio, 0);
    pio_sm_restart(pio, 0);
    for (uint32_t i = 0; i < length; i++) pio->instr_mem[i] = code[i];
    pio_sm_config c = pio_get_default_sm_config();
    sm_config_set_wrap(&c, 0, length - 1);
    sm_config_set_in_shift(&c, false, false, 32);
    sm_config_set_out_shift(&c, true, false, 32);
    sm_config_set_clkdiv_int_frac(&c, clkdiv, 0);
    pio_sm_init(pio, 0, 0, &c);
    pio_sm_set_enabled(pio, 0, true);
    pio->irq = 0xff;
}

typedef struct {
    uint32_t entry;
    uint32_t total;
} sample_t;

// One measurement. With irq_on false the interrupt stays masked (baseline). With sleep
// the CPU masks interrupts around the wfi (an interrupt taken before the wfi would leave
// it waiting forever); a pending interrupt still wakes it. total is then the wake-up
// time, and the handler runs once the interrupts are unmasked.
static sample_t __no_inline_not_in_flash_func(measure)(int trig, bool irq_on, bool sleep) {
    PIO pio = pio0;
    uint32_t mask = 0;
    if (irq_on) {
        mask = trig == TRIG_SM_IRQ ? (1u << 8) : trig == TRIG_RX_FIFO ? (1u << 0) : 0;
    }
    isr_kind = trig;
    isr_ts = 0;
    pio->irq_ctrl[0].inte = mask;
    uint32_t state = sleep ? save_and_disable_interrupts() : 0;
    uint32_t t0 = now(), t1;
    if (trig == TRIG_FORCE) {
        pio->irq_ctrl[0].intf = irq_on ? 1u : 0u;
    } else {
        pio->txf[0] = 0x55;
    }
    if (sleep) {
        WFI();
        t1 = now();
        restore_interrupts(state);
        NOPS();
    } else {
        NOPS();
        t1 = now();
    }
    sample_t s;
    s.entry = isr_ts ? ELAPSED(isr_ts, t0) : 0;
    s.total = ELAPSED(t1, t0);
    pio->irq_ctrl[0].inte = 0;
    pio->irq_ctrl[0].intf = 0;
    return s;
}

typedef struct {
    const char *name;
    int trig;
    const uint16_t *code;
    uint32_t length;
    uint32_t clkdiv;
    bool sleep;
} test_t;

static const test_t tests[] = {
    {"force nops", TRIG_FORCE, prog_sm_irq, 2, 1, false},
    {"force wfi", TRIG_FORCE, prog_sm_irq, 2, 1, true},
    {"sm irq div1 nops", TRIG_SM_IRQ, prog_sm_irq, 2, 1, false},
    {"sm irq div1 wfi", TRIG_SM_IRQ, prog_sm_irq, 2, 1, true},
    {"sm irq div4 nops", TRIG_SM_IRQ, prog_sm_irq, 2, 4, false},
    {"sm irq div4 wfi", TRIG_SM_IRQ, prog_sm_irq, 2, 4, true},
    {"rx fifo div1 nops", TRIG_RX_FIFO, prog_echo, 3, 1, false},
    {"rx fifo div1 wfi", TRIG_RX_FIFO, prog_echo, 3, 1, true},
    {"rx fifo div4 nops", TRIG_RX_FIFO, prog_echo, 3, 4, false},
};

typedef struct {
    uint32_t entry_min, entry_max;
    uint32_t extra_min, extra_max;
    uint32_t total_min, total_max;
} result_t;

static result_t results[sizeof(tests) / sizeof(tests[0])];

static void run_suite(void) {
    for (size_t i = 0; i < sizeof(tests) / sizeof(tests[0]); i++) {
        const test_t *tc = &tests[i];
        result_t *r = &results[i];
        r->entry_min = r->extra_min = r->total_min = 0xffffffffu;
        r->entry_max = r->extra_max = r->total_max = 0;
        load_program(tc->code, tc->length, tc->clkdiv);
        for (int rep = 0; rep < REPEATS + 1; rep++) {
            uint32_t count = isr_count;
            sample_t base = {0, 0};
            if (!tc->sleep) {
                base = measure(tc->trig, false, false);
                busy_wait_us_32(5);
                pio0->irq = 0xff;
                if (tc->trig == TRIG_RX_FIFO) {
                    while (!pio_sm_is_rx_fifo_empty(pio0, 0)) (void)pio0->rxf[0];
                }
                count = isr_count;
            }
            sample_t s = measure(tc->trig, true, tc->sleep);
            busy_wait_us_32(5);
            if (rep == 0 || isr_count != count + 1) continue; // first run warms the caches; skip misfires
            uint32_t extra = tc->sleep ? 0 : s.total - base.total;
            if (s.entry < r->entry_min) r->entry_min = s.entry;
            if (s.entry > r->entry_max) r->entry_max = s.entry;
            if (extra < r->extra_min) r->extra_min = extra;
            if (extra > r->extra_max) r->extra_max = extra;
            if (s.total < r->total_min) r->total_min = s.total;
            if (s.total > r->total_max) r->total_max = s.total;
        }
    }
    printf("--- pio irq timing (%s): cycles ---\n", ARCH_NAME);
    for (size_t i = 0; i < sizeof(tests) / sizeof(tests[0]); i++) {
        const result_t *r = &results[i];
        printf("%-20s entry %4d..%4d  extra %4d..%4d  total %4d..%4d\n", tests[i].name, (int)r->entry_min,
               (int)r->entry_max, (int)r->extra_min, (int)r->extra_max, (int)r->total_min, (int)r->total_max);
    }
    printf("--- done ---\n");
}

int main(void) {
    stdio_init_all();
#if defined(__riscv)
    asm volatile("csrw 0x320, zero"); // Hazard3 resets MCOUNTINHIBIT with mcycle stopped
#else
    m33_hw->syst_rvr = 0xffffff;
    m33_hw->syst_cvr = 0;
    m33_hw->syst_csr = 5; // enable, processor clock, no interrupt
#endif
    irq_set_exclusive_handler(PIO0_IRQ_0, irq_handler);
    irq_set_enabled(PIO0_IRQ_0, true);
    while (true) {
        // A lost wake-up would hang in wfi: reboot into the boot loader after 8 s.
        rom_reboot(REBOOT2_FLAG_REBOOT_TYPE_BOOTSEL, 8000, 0, 0);
        run_suite();
        hw_clear_bits(&watchdog_hw->ctrl, WATCHDOG_CTRL_ENABLE_BITS);
        sleep_ms(3000);
    }
}
