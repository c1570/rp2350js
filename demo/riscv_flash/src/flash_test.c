/**
 * Flash self-test: reads the flash size from the JEDEC ID, erases a 64 KiB block (the SDK
 * erases aligned 64 KiB spans with the D8h block erase), then runs erase / program /
 * verify cycles on the top sectors of flash through the SDK flash API.
 *
 * Every SDK flash operation ends by re-running the embedded boot2 (the image is
 * built with PICO_EMBED_XIP_SETUP=1), so this also covers boot2's status-register
 * cycle. Verification reads back both through the XIP window and with a direct
 * serial READ (03h) via flash_do_cmd.
 *
 * Output on UART0, one line per step; the last line is "flash test PASS" or
 * "flash test FAIL: <reason>".
 */

#include <stdio.h>
#include <string.h>
#include "pico/stdlib.h"
#include "hardware/flash.h"
#include "hardware/sync.h"

#define TEST_SECTORS 4
#define TEST_BYTES (TEST_SECTORS * FLASH_SECTOR_SIZE)
#define CYCLES 3

static uint8_t pattern[FLASH_SECTOR_SIZE];
static uint8_t cmd_tx[4 + FLASH_PAGE_SIZE];
static uint8_t cmd_rx[4 + FLASH_PAGE_SIZE];

static uint32_t xorshift32(uint32_t *state) {
    uint32_t x = *state;
    x ^= x << 13;
    x ^= x >> 17;
    x ^= x << 5;
    return *state = x;
}

static void fill_pattern(uint32_t seed) {
    uint32_t state = seed | 1;
    for (size_t i = 0; i < sizeof pattern; i += 4) {
        uint32_t v = xorshift32(&state);
        memcpy(&pattern[i], &v, 4);
    }
}

static bool fail(const char *what, uint32_t offs) {
    printf("flash test FAIL: %s at offset %08lx\n", what, (unsigned long)offs);
    return false;
}

/** Reads one page with a serial READ (03h) command, bypassing XIP. */
static const uint8_t *read_page_direct(uint32_t offs) {
    memset(cmd_tx, 0, sizeof cmd_tx);
    cmd_tx[0] = 0x03;
    cmd_tx[1] = (uint8_t)(offs >> 16);
    cmd_tx[2] = (uint8_t)(offs >> 8);
    cmd_tx[3] = (uint8_t)offs;
    flash_do_cmd(cmd_tx, cmd_rx, sizeof cmd_tx);
    return &cmd_rx[4];
}

static bool verify(uint32_t offs, const uint8_t *expect, size_t len) {
    const uint8_t *xip = (const uint8_t *)(XIP_BASE + offs);
    if (memcmp(xip, expect, len) != 0) return fail("XIP readback mismatch", offs);
    if (memcmp(read_page_direct(offs), expect, FLASH_PAGE_SIZE) != 0)
        return fail("direct READ mismatch", offs);
    return true;
}

static bool verify_erased(uint32_t offs, size_t len) {
    const uint8_t *xip = (const uint8_t *)(XIP_BASE + offs);
    for (size_t i = 0; i < len; i++) {
        if (xip[i] != 0xff) return fail("not erased", offs + i);
    }
    return true;
}

static uint32_t detect_flash_size(void) {
    uint8_t tx[4] = {0x9f, 0, 0, 0};
    uint8_t rx[4];
    flash_do_cmd(tx, rx, sizeof tx);
    printf("jedec %02x %02x %02x\n", rx[1], rx[2], rx[3]);
    // The third ID byte is the capacity code: size = 2^code bytes
    if (rx[3] < 16 || rx[3] > 24) return 0;
    return 1u << rx[3];
}

static bool run_cycle(uint32_t base, int cycle) {
    uint32_t irq = save_and_disable_interrupts();
    flash_range_erase(base, TEST_BYTES);
    restore_interrupts(irq);
    if (!verify_erased(base, TEST_BYTES)) return false;

    for (int s = 0; s < TEST_SECTORS; s++) {
        uint32_t offs = base + s * FLASH_SECTOR_SIZE;
        fill_pattern(0x9e3779b9u * (uint32_t)(cycle * TEST_SECTORS + s + 1));
        irq = save_and_disable_interrupts();
        flash_range_program(offs, pattern, FLASH_SECTOR_SIZE);
        restore_interrupts(irq);
        if (!verify(offs, pattern, FLASH_SECTOR_SIZE)) return false;
    }

    // Programming over programmed data can only clear bits (NOR flash): the
    // result is the AND of the old and new data.
    uint32_t offs = base;
    fill_pattern(0x9e3779b9u * (uint32_t)(cycle * TEST_SECTORS + 1));
    static uint8_t mask[FLASH_PAGE_SIZE];
    for (size_t i = 0; i < FLASH_PAGE_SIZE; i++) {
        mask[i] = (uint8_t)(0x0f << (i & 4));
        pattern[i] &= mask[i];
    }
    irq = save_and_disable_interrupts();
    flash_range_program(offs, mask, FLASH_PAGE_SIZE);
    restore_interrupts(irq);
    if (!verify(offs, pattern, FLASH_PAGE_SIZE)) return false;

    printf("cycle %d ok\n", cycle);
    return true;
}

// Programs the first and last sector of the 64 KiB block at base and the sector after it,
// erases the block, and checks that the sector after it survived.
static bool block_erase(uint32_t base) {
    const uint32_t offs[3] = {base, base + 0x10000 - FLASH_SECTOR_SIZE, base + 0x10000};
    for (int i = 0; i < 3; i++) {
        fill_pattern(0x85ebca6bu * (uint32_t)(i + 1));
        uint32_t irq = save_and_disable_interrupts();
        flash_range_erase(offs[i], FLASH_SECTOR_SIZE);
        flash_range_program(offs[i], pattern, FLASH_SECTOR_SIZE);
        restore_interrupts(irq);
    }
    uint32_t irq = save_and_disable_interrupts();
    flash_range_erase(base, 0x10000);
    restore_interrupts(irq);
    if (!verify_erased(base, 0x10000)) return false;
    fill_pattern(0x85ebca6bu * 3);
    if (!verify(offs[2], pattern, FLASH_SECTOR_SIZE)) return false;
    printf("block erase ok\n");
    return true;
}

int main(void) {
    stdio_init_all();
    printf("flash test start\n");

    uint32_t size = detect_flash_size();
    if (!size) {
        fail("unknown JEDEC capacity code", 0);
        while (true) tight_loop_contents();
    }
    uint32_t base = size - TEST_BYTES;
    printf("flash size %lu, test region %08lx..%08lx\n", (unsigned long)size,
           (unsigned long)base, (unsigned long)(size - 1));

    bool ok = block_erase(size - 0x30000);
    for (int c = 0; c < CYCLES && ok; c++) ok = run_cycle(base, c);
    if (ok) printf("flash test PASS\n");
    while (true) tight_loop_contents();
}
