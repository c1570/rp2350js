// XIP timing calibration: runs a fixed set of flash/XIP access patterns and prints how
// long each took, with the XIP cache's hit/access counters. Run it on a real RP2350A
// and on rp2350js (RP2350Options.xipTiming) and compare the two outputs.
//
// Every measured section runs with interrupts off. Loops that measure data reads run
// from SRAM, so only the data accesses go through XIP. The suite repeats every few
// seconds, so a serial terminal opened late still sees a full round.

#include <stdio.h>
#include "pico/stdlib.h"
#include "hardware/clocks.h"
#include "hardware/flash.h"
#include "hardware/structs/qmi.h"
#include "hardware/structs/xip.h"
#include "hardware/sync.h"
#include "hardware/structs/pads_qspi.h"
#include "hardware/structs/timer.h"
#include "hardware/structs/watchdog.h"
#include "boot/picoboot_constants.h"
#include "pico/bootrom.h"
#include "hardware/xip_cache.h"

// Data source for the read tests: 1 MiB from the start of flash (code and whatever
// follows; the contents do not matter).
#define READ_REGION_BYTES (1024 * 1024)
// Erase/program target: the last 4 KiB sector of the 4 MiB flash of the RP2350A board
#define FLASH_TEST_OFFSET (4 * 1024 * 1024 - FLASH_SECTOR_SIZE)

#if defined(__riscv)
#define STEP_INSN "addi %0, %0, 1\n"
#else
#define STEP_INSN "adds %0, #1\n"
#endif

// Straight-line code blocks executed from flash: 1024 instructions (2 KiB with 16-bit
// encodings) fit the 16 KiB cache; 16384 (32 KiB) do not.
static uint32_t __noinline code_small(uint32_t x) {
    __asm volatile(".rept 1024\n" STEP_INSN ".endr\n" : "+l"(x));
    return x;
}

static uint32_t __noinline code_large(uint32_t x) {
    __asm volatile(".rept 16384\n" STEP_INSN ".endr\n" : "+l"(x));
    return x;
}

static uint32_t __no_inline_not_in_flash_func(sram_loop)(uint32_t n) {
    uint32_t x = 0;
    for (uint32_t i = 0; i < n; i++) {
        __asm volatile("" : "+r"(x));
        x += i;
    }
    return x;
}

static uint32_t __no_inline_not_in_flash_func(sum_seq)(const volatile uint32_t *p, uint32_t words) {
    uint32_t s = 0;
    for (uint32_t i = 0; i < words; i++) {
        s += p[i];
    }
    return s;
}

static uint32_t __no_inline_not_in_flash_func(sum_stride)(const volatile uint8_t *base, uint32_t count,
                                                          uint32_t stride, uint32_t mask) {
    uint32_t s = 0;
    uint32_t off = 0;
    for (uint32_t i = 0; i < count; i++) {
        s += *(const volatile uint32_t *)(base + off);
        off = (off + stride) & mask;
    }
    return s;
}

static uint32_t __no_inline_not_in_flash_func(sum_random)(const volatile uint8_t *base, uint32_t count,
                                                          uint32_t mask) {
    uint32_t s = 0;
    uint32_t lcg = 12345;
    for (uint32_t i = 0; i < count; i++) {
        lcg = lcg * 1664525u + 1013904223u;
        s += *(const volatile uint32_t *)(base + ((lcg >> 8) & mask & ~3u));
    }
    return s;
}

static volatile uint32_t sink;

// Times one flash write command (page program or sector erase) in two parts: sending the
// command, and the time the flash then stays busy. The whole sequence runs from SRAM with
// XIP off, because flash cannot serve reads while it programs or erases. XIP is restored
// through the bootrom and the boot2 copy only after the status register reports idle.
// A command that never completes is abandoned by rebooting into the bootloader.
#define BUSY_TIMEOUT_US 3000000u
#define BOOT2_WORDS 64

static uint32_t boot2_copy[BOOT2_WORDS];

static void __no_inline_not_in_flash_func(direct_transfer)(const uint8_t *tx, uint8_t *rx, size_t count) {
    qmi_hw->direct_csr |= QMI_DIRECT_CSR_ASSERT_CS0N_BITS;
    size_t tx_left = count;
    size_t rx_left = count;
    while (tx_left || rx_left) {
        uint32_t flags = qmi_hw->direct_csr;
        if (!(flags & QMI_DIRECT_CSR_TXFULL_BITS) && tx_left) {
            qmi_hw->direct_tx = *tx++;
            tx_left--;
        }
        if (!(flags & QMI_DIRECT_CSR_RXEMPTY_BITS) && rx_left) {
            *rx++ = (uint8_t)qmi_hw->direct_rx;
            rx_left--;
        }
    }
    // The chip select must stay asserted until the last byte has left the shift register
    while (qmi_hw->direct_csr & QMI_DIRECT_CSR_BUSY_BITS) {
    }
    qmi_hw->direct_csr &= ~QMI_DIRECT_CSR_ASSERT_CS0N_BITS;
}

static void __no_inline_not_in_flash_func(flash_write_command)(const uint8_t *cmd, size_t count,
                                                               uint32_t *xfer_us, uint32_t *busy_us) {
    // Built on the stack: constant arrays live in flash, which is unreadable while XIP is off
    uint8_t write_enable[1];
    uint8_t status_cmd[2];
    uint8_t rx[FLASH_PAGE_SIZE + 4];
    write_enable[0] = 0x06;
    status_cmd[0] = 0x05;
    status_cmd[1] = 0;
    uint32_t pads[sizeof(pads_qspi_hw->io) / sizeof(pads_qspi_hw->io[0])];

    rom_connect_internal_flash_fn connect_flash = (rom_connect_internal_flash_fn)rom_func_lookup_inline(ROM_FUNC_CONNECT_INTERNAL_FLASH);
    rom_flash_exit_xip_fn exit_xip = (rom_flash_exit_xip_fn)rom_func_lookup_inline(ROM_FUNC_FLASH_EXIT_XIP);
    rom_flash_flush_cache_fn flush_cache = (rom_flash_flush_cache_fn)rom_func_lookup_inline(ROM_FUNC_FLASH_FLUSH_CACHE);

    uint32_t irq = save_and_disable_interrupts();
    for (int i = 0; i < BOOT2_WORDS; i++) boot2_copy[i] = ((volatile uint32_t *)BOOTRAM_BASE)[i];
    for (size_t i = 0; i < sizeof(pads) / sizeof(pads[0]); i++) pads[i] = pads_qspi_hw->io[i];
    __compiler_memory_barrier();
    connect_flash();
    exit_xip();

    hw_set_bits(&qmi_hw->direct_csr, QMI_DIRECT_CSR_EN_BITS);
    direct_transfer(write_enable, rx, 1);
    uint32_t t0 = timer_hw->timerawl;
    direct_transfer(cmd, rx, count);
    uint32_t t1 = timer_hw->timerawl;
    bool timed_out = false;
    do {
        direct_transfer(status_cmd, rx, 2);
        timed_out = timer_hw->timerawl - t1 > BUSY_TIMEOUT_US;
    } while ((rx[1] & 1) && !timed_out);
    uint32_t t2 = timer_hw->timerawl;
    hw_clear_bits(&qmi_hw->direct_csr, QMI_DIRECT_CSR_EN_BITS);

    if (timed_out) {
        rom_reset_usb_boot(0, 0);
    }
    flush_cache();
    ((void (*)(void))((intptr_t)boot2_copy + 1))();
    for (size_t i = 0; i < sizeof(pads) / sizeof(pads[0]); i++) pads_qspi_hw->io[i] = pads[i];
    restore_interrupts(irq);
    *xfer_us = t1 - t0;
    *busy_us = t2 - t1;
}

// A hang anywhere in the flash command section reboots into the bootloader (BOOTSEL)
// through the bootrom's watchdog reboot, so a bug cannot restart the firmware.
#define WATCHDOG_MS 8000

static void flash_command_times(void) {
    static uint8_t program[4 + FLASH_PAGE_SIZE];
    uint8_t erase[4];
    uint32_t xfer;
    uint32_t busy;

    rom_reboot(REBOOT2_FLAG_REBOOT_TYPE_BOOTSEL, WATCHDOG_MS, 0, 0);

    // Page program of the last page of the test sector
    uint32_t page = FLASH_TEST_OFFSET + FLASH_SECTOR_SIZE - FLASH_PAGE_SIZE;
    program[0] = 0x02;
    program[1] = (uint8_t)(page >> 16);
    program[2] = (uint8_t)(page >> 8);
    program[3] = (uint8_t)(page);
    for (int i = 0; i < FLASH_PAGE_SIZE; i++) program[4 + i] = (uint8_t)(i * 5);
    flash_write_command(program, sizeof(program), &xfer, &busy);
    printf("%-22s %9lu us\n", "flash_prog_xfer", (unsigned long)xfer);
    printf("%-22s %9lu us\n", "flash_prog_busy", (unsigned long)busy);

    erase[0] = 0x20;
    erase[1] = (uint8_t)(FLASH_TEST_OFFSET >> 16);
    erase[2] = (uint8_t)(FLASH_TEST_OFFSET >> 8);
    erase[3] = (uint8_t)(FLASH_TEST_OFFSET);
    flash_write_command(erase, sizeof(erase), &xfer, &busy);
    printf("%-22s %9lu us\n", "flash_erase_xfer", (unsigned long)xfer);
    printf("%-22s %9lu us\n", "flash_erase_busy", (unsigned long)busy);

    // Cancel the pending reboot
    hw_clear_bits(&watchdog_hw->ctrl, WATCHDOG_CTRL_ENABLE_BITS);
}

typedef struct {
    uint64_t t0;
    uint32_t irq;
} measure_t;

static void begin(measure_t *m, bool flush) {
    m->irq = save_and_disable_interrupts();
    if (flush) {
        xip_cache_invalidate_all();
    }
    xip_ctrl_hw->ctr_hit = 0;
    xip_ctrl_hw->ctr_acc = 0;
    m->t0 = time_us_64();
}

static void end(measure_t *m, const char *name, uint32_t ops) {
    uint64_t us = time_us_64() - m->t0;
    uint32_t hit = xip_ctrl_hw->ctr_hit;
    uint32_t acc = xip_ctrl_hw->ctr_acc;
    restore_interrupts(m->irq);
    uint32_t mhz = clock_get_hz(clk_sys) / 1000000;
    // ops: the unit the test repeats; cyc/op is the average cost of one, in sys cycles
    printf("%-22s %9llu us  %8lu ops  %10.2f cyc/op  hit %9lu  acc %9lu\n", name, us, (unsigned long)ops,
           ops ? (double)us * mhz / ops : 0.0, (unsigned long)hit, (unsigned long)acc);
}

static void run_suite(void) {
    measure_t m;
    printf("\n--- xip_timing: clk_sys %lu Hz, M0_TIMING %08lx, M0_RFMT %08lx, M0_RCMD %08lx ---\n",
           (unsigned long)clock_get_hz(clk_sys), (unsigned long)qmi_hw->m[0].timing,
           (unsigned long)qmi_hw->m[0].rfmt, (unsigned long)qmi_hw->m[0].rcmd);

    begin(&m, false);
    sink = sram_loop(1000000);
    end(&m, "sram_loop", 1000000);

    // ops = instructions executed
    sink = code_small(0);
    begin(&m, false);
    for (int i = 0; i < 1000; i++) sink = code_small(sink);
    end(&m, "code_small_hot", 1000 * 1024);

    begin(&m, true);
    sink = code_small(0);
    end(&m, "code_small_cold", 1024);

    begin(&m, true);
    for (int i = 0; i < 20; i++) sink = code_large(sink);
    end(&m, "code_large_thrash", 20 * 16384);

    // ops = 32-bit loads
    begin(&m, true);
    sink = sum_seq((const volatile uint32_t *)XIP_BASE, 64 * 1024 / 4);
    end(&m, "data_seq_cold_64k", 64 * 1024 / 4);

    sink = sum_seq((const volatile uint32_t *)XIP_BASE, 8 * 1024 / 4);
    begin(&m, false);
    sink = sum_seq((const volatile uint32_t *)XIP_BASE, 8 * 1024 / 4);
    end(&m, "data_seq_hot_8k", 8 * 1024 / 4);

    begin(&m, false);
    sink = sum_seq((const volatile uint32_t *)XIP_NOCACHE_NOALLOC_BASE, 64 * 1024 / 4);
    end(&m, "data_seq_uncached_64k", 64 * 1024 / 4);

    begin(&m, true);
    sink = sum_stride((const volatile uint8_t *)XIP_BASE, 4096, 4096 + 8, READ_REGION_BYTES - 1);
    end(&m, "data_stride_cold", 4096);

    begin(&m, true);
    sink = sum_random((const volatile uint8_t *)XIP_BASE, 4096, READ_REGION_BYTES - 1);
    end(&m, "data_random_cached", 4096);

    begin(&m, false);
    sink = sum_random((const volatile uint8_t *)XIP_NOCACHE_NOALLOC_BASE, 4096, READ_REGION_BYTES - 1);
    end(&m, "data_random_uncached", 4096);

    // ops = sectors / pages
    static uint8_t page[FLASH_PAGE_SIZE];
    for (int i = 0; i < FLASH_PAGE_SIZE; i++) page[i] = (uint8_t)(i * 7);
    begin(&m, false);
    flash_range_erase(FLASH_TEST_OFFSET, FLASH_SECTOR_SIZE);
    end(&m, "flash_erase_4k", 1);

    begin(&m, false);
    for (int i = 0; i < FLASH_SECTOR_SIZE / FLASH_PAGE_SIZE; i++) {
        flash_range_program(FLASH_TEST_OFFSET + i * FLASH_PAGE_SIZE, page, FLASH_PAGE_SIZE);
    }
    end(&m, "flash_program_256", FLASH_SECTOR_SIZE / FLASH_PAGE_SIZE);
    flash_command_times();
    printf("--- done ---\n");
}

int main(void) {
    stdio_init_all();
    while (true) {
        run_suite();
        sleep_ms(5000);
    }
}
