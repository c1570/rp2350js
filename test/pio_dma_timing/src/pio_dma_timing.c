// PIO and DMA timing calibration (RISC-V build): a state machine consumes or produces
// words while a DMA channel moves them, paced by the FIFO requests (DREQ). Times are
// mcycle counts from the DMA trigger. Run it on an RP2350A and on rp2350js and compare
// the two outputs.
//
// The timed code runs from SRAM with interrupts off. Each test reports when the TX
// channel finished, when the RX channel finished and when the state machine had emptied
// its TX FIFO, as seen by a polling loop (a few cycles of granularity).

#include <stdio.h>
#include "pico/stdlib.h"
#include "hardware/dma.h"
#include "hardware/pio.h"
#include "hardware/pio_instructions.h"
#include "hardware/sync.h"

#if !defined(__riscv)
#error "pio_dma_timing needs the RISC-V build"
#endif

#define CTRL_EN (1u << 0)
#define CTRL_SIZE_WORD (2u << 2)
#define CTRL_INCR_READ (1u << 4)
#define CTRL_INCR_WRITE (1u << 6)
#define CTRL_CHAIN_TO(c) ((c) << 13)
#define CTRL_TREQ(t) ((t) << 17)
#define CTRL_BUSY (1u << 26)
#define NOT_DONE 0xffffffffu

static uint32_t tx_buf[256] __attribute__((aligned(16)));
static uint32_t rx_buf[256] __attribute__((aligned(16)));

static inline uint32_t mcycle(void) {
    uint32_t c;
    asm volatile("csrr %0, mcycle" : "=r"(c));
    return c;
}

// pull block; out null, 32: consumes a word every 2 cycles
static const uint16_t prog_consume[] = {0x80a0, 0x6060};
// in y, 32 with autopush: produces a word every cycle (while the RX FIFO has room)
static const uint16_t prog_produce[] = {0x4040};
// pull block; mov isr, osr; push block: echoes a word in 3 cycles
static const uint16_t prog_echo[] = {0x80a0, 0xa0c7, 0x8020};

typedef struct {
    uint32_t tx_done;
    uint32_t rx_done;
    uint32_t tx_empty;
} timing_t;

static void load_program(PIO pio, const uint16_t *code, uint32_t length, uint32_t clkdiv_int, bool autopush, bool join_tx) {
    pio_sm_set_enabled(pio, 0, false);
    pio_sm_clear_fifos(pio, 0);
    pio_sm_restart(pio, 0);
    for (uint32_t i = 0; i < length; i++) pio->instr_mem[i] = code[i];
    pio_sm_config c = pio_get_default_sm_config();
    sm_config_set_wrap(&c, 0, length - 1);
    sm_config_set_in_shift(&c, false, autopush, 32);
    sm_config_set_out_shift(&c, true, false, 32);
    sm_config_set_clkdiv_int_frac(&c, clkdiv_int, 0);
    if (join_tx) sm_config_set_fifo_join(&c, PIO_FIFO_JOIN_TX);
    pio_sm_init(pio, 0, 0, &c);
}

// Starts the TX channel (SRAM to TX FIFO, tx_n words) and the RX channel (RX FIFO to
// SRAM, rx_n words) together, with the state machine already running.
static void __no_inline_not_in_flash_func(run)(PIO pio, uint32_t tx_n, uint32_t rx_n, timing_t *t) {
    uint32_t pio_index = (pio == pio0) ? 0 : 1;
    (void)pio_index;
    uint32_t mask = 0;
    if (tx_n) {
        dma_hw->ch[0].read_addr = (uint32_t)tx_buf;
        dma_hw->ch[0].write_addr = (uint32_t)&pio->txf[0];
        dma_hw->ch[0].transfer_count = tx_n;
        dma_hw->ch[0].al1_ctrl = CTRL_EN | CTRL_SIZE_WORD | CTRL_INCR_READ | CTRL_CHAIN_TO(0) | CTRL_TREQ(pio_get_dreq(pio, 0, true));
        mask |= 1;
    }
    if (rx_n) {
        dma_hw->ch[1].read_addr = (uint32_t)&pio->rxf[0];
        dma_hw->ch[1].write_addr = (uint32_t)rx_buf;
        dma_hw->ch[1].transfer_count = rx_n;
        dma_hw->ch[1].al1_ctrl = CTRL_EN | CTRL_SIZE_WORD | CTRL_INCR_WRITE | CTRL_CHAIN_TO(1) | CTRL_TREQ(pio_get_dreq(pio, 0, false));
        mask |= 2;
    }
    t->tx_done = tx_n ? NOT_DONE : 0;
    t->rx_done = rx_n ? NOT_DONE : 0;
    t->tx_empty = tx_n ? NOT_DONE : 0;
    uint32_t t0 = mcycle();
    dma_hw->multi_channel_trigger = mask;
    while (t->tx_done == NOT_DONE || t->rx_done == NOT_DONE || t->tx_empty == NOT_DONE) {
        uint32_t now = mcycle() - t0;
        if (t->tx_done == NOT_DONE && !(dma_hw->ch[0].ctrl_trig & CTRL_BUSY)) t->tx_done = now;
        if (t->rx_done == NOT_DONE && !(dma_hw->ch[1].ctrl_trig & CTRL_BUSY)) t->rx_done = now;
        if (t->tx_empty == NOT_DONE && t->tx_done != NOT_DONE && (pio->fstat & (1u << (PIO_FSTAT_TXEMPTY_LSB + 0)))) t->tx_empty = now;
        if (t->tx_empty == NOT_DONE && t->tx_done != NOT_DONE && now > 2000) t->tx_empty = 0; // FIFO never empties (state machine off)
        if (now > 400000) break;
    }
}

typedef struct {
    const char *name;
    const uint16_t *code;
    uint32_t length;
    uint32_t clkdiv;
    bool autopush;
    bool join_tx;
    uint32_t tx_n;
    uint32_t rx_n;
    bool sm_enabled;
} test_t;

static const test_t tests[] = {
    {"consume div1 n=64", prog_consume, 2, 1, false, false, 64, 0, true},
    {"consume div1 n=8", prog_consume, 2, 1, false, false, 8, 0, true},
    {"consume div4 n=32", prog_consume, 2, 4, false, false, 32, 0, true},
    {"consume div1 joined n=64", prog_consume, 2, 1, false, true, 64, 0, true},
    {"produce div1 n=64", prog_produce, 1, 1, true, false, 0, 64, true},
    {"produce div1 n=8", prog_produce, 1, 1, true, false, 0, 8, true},
    {"produce div1 n=4", prog_produce, 1, 1, true, false, 0, 4, true},
    {"produce div1 n=1", prog_produce, 1, 1, true, false, 0, 1, true},
    {"produce div4 n=32", prog_produce, 1, 4, true, false, 0, 32, true},
    {"echo div1 n=64", prog_echo, 3, 1, false, false, 64, 64, true},
    {"echo div1 n=1 (latency)", prog_echo, 3, 1, false, false, 1, 1, true},
    {"echo div4 n=16", prog_echo, 3, 4, false, false, 16, 16, true},
    {"tx fifo only n=4 (sm off)", prog_consume, 2, 1, false, false, 4, 0, false},
    {"tx fifo only n=1 (sm off)", prog_consume, 2, 1, false, false, 1, 0, false},
    {"tx fifo only n=3 (sm off)", prog_consume, 2, 1, false, false, 3, 0, false},
};

static timing_t results[24];

static void run_suite(void) {
    PIO pio = pio0;
    for (int i = 0; i < 256; i++) tx_buf[i] = 0x1000u + (uint32_t)i;
    for (size_t i = 0; i < sizeof(tests) / sizeof(tests[0]); i++) {
        const test_t *tc = &tests[i];
        load_program(pio, tc->code, tc->length, tc->clkdiv, tc->autopush, tc->join_tx);
        if (tc->sm_enabled) {
            pio_sm_set_enabled(pio, 0, true);
            // Let the state machine reach its steady state (RX FIFO full, or waiting on TX)
            busy_wait_us_32(5);
        }
        uint32_t irq = save_and_disable_interrupts();
        run(pio, tc->tx_n, tc->rx_n, &results[i]);
        restore_interrupts(irq);
        pio_sm_set_enabled(pio, 0, false);
        dma_hw->abort = 3;
        while (dma_hw->abort) {
        }
    }
    printf("--- pio dma timing: mcycle ---\n");
    for (size_t i = 0; i < sizeof(tests) / sizeof(tests[0]); i++) {
        printf("%-28s tx_done %6d rx_done %6d tx_empty %6d\n", tests[i].name, (int)results[i].tx_done,
               (int)results[i].rx_done, (int)results[i].tx_empty);
    }
    printf("--- done ---\n");
}

int main(void) {
    stdio_init_all();
    asm volatile("csrw 0x320, zero"); // Hazard3 resets MCOUNTINHIBIT with mcycle stopped
    while (true) {
        run_suite();
        sleep_ms(3000);
    }
}
