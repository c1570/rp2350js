// DMA timing calibration (RISC-V build): times transfers with the core's mcycle counter
// and prints the cycles. Run it on an RP2350A and on rp2350js and compare the two outputs.
//
// The measuring code runs from SRAM, so the core's own instruction fetches stay off the
// XIP path. Each test starts a channel, polls CTRL.BUSY until it clears and reports the
// cycles from the trigger write to the poll that saw BUSY clear; the polling loop adds a
// few cycles of granularity.

#include <stdio.h>
#include "pico/stdlib.h"
#include "hardware/dma.h"
#include "hardware/sync.h"

#if !defined(__riscv)
#error "dma_timing needs the RISC-V build"
#endif

#define CTRL_EN (1u << 0)
#define CTRL_SIZE(s) ((s) << 2) // 0 byte, 1 halfword, 2 word
#define CTRL_INCR_READ (1u << 4)
#define CTRL_INCR_WRITE (1u << 6)
#define CTRL_HIGH_PRIORITY (1u << 1)
#define CTRL_CHAIN_TO(c) ((c) << 13)
#define CTRL_TREQ(t) ((t) << 17)
#define CTRL_BUSY (1u << 26)
#define TREQ_PERMANENT 0x3f
#define TREQ_TIMER0 0x3b

static uint8_t src_buf[8192] __attribute__((aligned(16)));
static uint8_t dst_buf[8192] __attribute__((aligned(16)));

static inline uint32_t mcycle(void) {
    uint32_t c;
    asm volatile("csrr %0, mcycle" : "=r"(c));
    return c;
}

static inline void set_channel(int ch, const void *src, void *dst, uint32_t count, uint32_t ctrl) {
    dma_hw->ch[ch].read_addr = (uint32_t)src;
    dma_hw->ch[ch].write_addr = (uint32_t)dst;
    dma_hw->ch[ch].transfer_count = count;
    dma_hw->ch[ch].al1_ctrl = ctrl; // no trigger
}

// One channel to completion: cycles from the trigger write to BUSY clear
static uint32_t __no_inline_not_in_flash_func(run_one)(int ch, const void *src, void *dst, uint32_t count,
                                                       uint32_t ctrl) {
    set_channel(ch, src, dst, count, ctrl | CTRL_CHAIN_TO(ch));
    uint32_t t0 = mcycle();
    dma_hw->multi_channel_trigger = 1u << ch;
    while (dma_hw->ch[ch].ctrl_trig & CTRL_BUSY) {
    }
    return mcycle() - t0;
}

typedef struct {
    const void *src;
    void *dst;
    uint32_t count;
    uint32_t ctrl;
} cfg_t;

// Channels 0..n-1 triggered together; done[i] is the cycle (from the trigger) at which the
// poll loop first saw channel i idle.
static void __no_inline_not_in_flash_func(run_multi)(const cfg_t *cfg, int n, uint32_t *done) {
    uint32_t mask = (1u << n) - 1;
    // CHAIN_TO the channel itself means no chaining (the reset value 0 chains channels to channel 0)
    for (int i = 0; i < n; i++) set_channel(i, cfg[i].src, cfg[i].dst, cfg[i].count, cfg[i].ctrl | CTRL_CHAIN_TO(i));
    uint32_t remaining = mask;
    uint32_t t0 = mcycle();
    dma_hw->multi_channel_trigger = mask;
    while (remaining) {
        for (int i = 0; i < n; i++) {
            if ((remaining & (1u << i)) && !(dma_hw->ch[i].ctrl_trig & CTRL_BUSY)) {
                done[i] = mcycle() - t0;
                remaining &= ~(1u << i);
            }
        }
    }
}

// Channel 0 (one transfer) chained to channel 1 (one transfer)
static uint32_t __no_inline_not_in_flash_func(run_chain)(uint32_t ctrl) {
    set_channel(0, src_buf, dst_buf, 1, ctrl | CTRL_CHAIN_TO(1));
    set_channel(1, src_buf, dst_buf + 64, 1, ctrl | CTRL_CHAIN_TO(1));
    uint32_t t0 = mcycle();
    dma_hw->multi_channel_trigger = 1u;
    while ((dma_hw->ch[0].ctrl_trig | dma_hw->ch[1].ctrl_trig) & CTRL_BUSY) {
    }
    return mcycle() - t0;
}

// The core runs a load loop while a channel copies: reports the loop's cycles per
// iteration while the channel is busy.
static uint32_t __no_inline_not_in_flash_func(run_with_cpu)(uint32_t *iterations, uint32_t count, uint32_t dst_offset) {
    set_channel(0, src_buf, dst_buf + dst_offset, count, CTRL_EN | CTRL_CHAIN_TO(0) | CTRL_SIZE(2) | CTRL_INCR_READ | CTRL_INCR_WRITE | CTRL_TREQ(TREQ_PERMANENT));
    volatile uint32_t *p = (volatile uint32_t *)&src_buf[4096];
    uint32_t n = 0;
    uint32_t t0 = mcycle();
    dma_hw->multi_channel_trigger = 1u;
    while (dma_hw->ch[0].ctrl_trig & CTRL_BUSY) {
        (void)*p;
        n++;
    }
    uint32_t t1 = mcycle();
    *iterations = n;
    return t1 - t0;
}

typedef struct {
    const char *name;
    uint32_t cycles;
    uint32_t transfers;
} result_t;

static result_t results[48];
static size_t result_count;
static char names[16][32];
static char multi_names[16][40];
static size_t multi_name_count;

// Results are collected with interrupts off and printed afterwards: USB stdio needs its
// interrupts to drain the output.
static void record(const char *name, uint32_t cycles, uint32_t transfers) {
    results[result_count].name = name;
    results[result_count].cycles = cycles;
    results[result_count].transfers = transfers;
    result_count++;
}

#define CTRL_COPY(size) (CTRL_EN | CTRL_SIZE(size) | CTRL_INCR_READ | CTRL_INCR_WRITE | CTRL_TREQ(TREQ_PERMANENT))
#define CTRL_PACED (CTRL_EN | CTRL_SIZE(2) | CTRL_INCR_READ | CTRL_INCR_WRITE | CTRL_TREQ(TREQ_TIMER0))

static void run_suite(void) {
    for (int i = 0; i < 4096; i++) src_buf[i] = (uint8_t)(i * 7);
    result_count = 0;
    multi_name_count = 0;
    uint32_t iterations;
    uint32_t irq = save_and_disable_interrupts();

    // Fixed cost and rate: word copies of growing length (different banks for read and write)
    static const uint32_t counts[] = {1, 2, 4, 16, 64, 256, 1024};
    for (size_t i = 0; i < sizeof(counts) / sizeof(counts[0]); i++) {
        snprintf(names[i], sizeof(names[i]), "copy32 n=%u", (unsigned)counts[i]);
        record(names[i], run_one(0, src_buf, dst_buf + 4, counts[i], CTRL_COPY(2)), counts[i]);
    }
    record("copy32 n=1024 same bank", run_one(0, src_buf, dst_buf, 1024, CTRL_COPY(2)), 1024);
    record("copy16 n=1024", run_one(0, src_buf, dst_buf + 4, 1024, CTRL_COPY(1)), 1024);
    record("copy8 n=1024", run_one(0, src_buf, dst_buf + 4, 1024, CTRL_COPY(0)), 1024);
    record("fill32 n=1024 (no read incr)",
           run_one(0, src_buf, dst_buf + 4, 1024, CTRL_EN | CTRL_SIZE(2) | CTRL_INCR_WRITE | CTRL_TREQ(TREQ_PERMANENT)),
           1024);
    record("copy32 n=256 from flash", run_one(0, (const void *)0x10000100, dst_buf + 4, 256, CTRL_COPY(2)), 256);
    record("copy32 n=256 from flash again", run_one(0, (const void *)0x10000100, dst_buf + 4, 256, CTRL_COPY(2)), 256);
    record("chain 1+1", run_chain(CTRL_COPY(2)), 2);

    // Concurrent channels. done[] holds each channel's completion cycle.
#define MULTI(label, cfgs, n) \
    do { \
        uint32_t done[4]; \
        run_multi(cfgs, n, done); \
        for (int k = 0; k < (n); k++) { \
            snprintf(multi_names[multi_name_count], sizeof(multi_names[0]), "%s ch%d", label, k); \
            record(multi_names[multi_name_count++], done[k], (cfgs)[k].count); \
        } \
    } while (0)

    const cfg_t two_same[2] = {
        {src_buf, dst_buf + 4, 1024, CTRL_COPY(2)},
        {src_buf + 2048, dst_buf + 2048 + 4, 1024, CTRL_COPY(2)},
    };
    MULTI("two same banks", two_same, 2);
    const cfg_t two_shift4[2] = {
        {src_buf, dst_buf + 4, 1024, CTRL_COPY(2)},
        {src_buf + 2048 + 4, dst_buf + 2048 + 8, 1024, CTRL_COPY(2)},
    };
    MULTI("two shift 4", two_shift4, 2);
    const cfg_t two_shift8[2] = {
        {src_buf, dst_buf + 4, 1024, CTRL_COPY(2)},
        {src_buf + 2048 + 8, dst_buf + 2048 + 12, 1024, CTRL_COPY(2)},
    };
    MULTI("two shift 8", two_shift8, 2);
    const cfg_t four[4] = {
        {src_buf, dst_buf + 4, 512, CTRL_COPY(2)},
        {src_buf + 1024 + 4, dst_buf + 1024 + 8, 512, CTRL_COPY(2)},
        {src_buf + 2048 + 8, dst_buf + 2048 + 12, 512, CTRL_COPY(2)},
        {src_buf + 3072 + 12, dst_buf + 3072 + 16, 512, CTRL_COPY(2)},
    };
    MULTI("four", four, 4);
    const cfg_t prio[2] = {
        {src_buf, dst_buf + 4, 1024, CTRL_COPY(2) | CTRL_HIGH_PRIORITY},
        {src_buf + 2048 + 4, dst_buf + 2048 + 8, 1024, CTRL_COPY(2)},
    };
    MULTI("two, ch0 high priority", prio, 2);
    dma_hw->timer[0] = (1u << 16) | 8u;
    const cfg_t paced_fast[2] = {
        {src_buf, dst_buf + 4, 1024, CTRL_COPY(2)},
        {src_buf + 2048 + 4, dst_buf + 2048 + 8, 128, CTRL_PACED},
    };
    MULTI("fast + paced 1/8", paced_fast, 2);

    // Timer pacing: DMA timer 0 runs at sys_clk * X / Y
    dma_hw->timer[0] = (1u << 16) | 8u;
    record("paced 1/8 n=64", run_one(0, src_buf, dst_buf + 4, 64, CTRL_PACED), 64);
    dma_hw->timer[0] = (3u << 16) | 100u;
    record("paced 3/100 n=64", run_one(0, src_buf, dst_buf + 4, 64, CTRL_PACED), 64);

    uint32_t cpu_cycles = run_with_cpu(&iterations, 1024, 4);
    record("copy32 n=1024 with cpu loop", cpu_cycles, 1024);
    restore_interrupts(irq);

    printf("--- dma timing: mcycle ---\n");
    for (size_t i = 0; i < result_count; i++) {
        uint32_t milli = (uint32_t)(((uint64_t)results[i].cycles * 1000u) / results[i].transfers);
        printf("%-34s %7u cyc %5u.%03u cyc/transfer\n", results[i].name, (unsigned)results[i].cycles,
               (unsigned)(milli / 1000), (unsigned)(milli % 1000));
    }
    uint32_t milli_iter = iterations ? (uint32_t)(((uint64_t)cpu_cycles * 1000u) / iterations) : 0;
    printf("%-34s %7u iterations, %u.%03u cyc/iteration\n", "cpu loop during copy", (unsigned)iterations,
           (unsigned)(milli_iter / 1000), (unsigned)(milli_iter % 1000));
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
