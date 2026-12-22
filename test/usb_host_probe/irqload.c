// Interrupt load of TinyUSB host mass-storage transfers: every USBCTRL interrupt is logged
// (time, handler cycles, INTS, BUFF_STATUS) by a wrapper installed in the vector table, and
// summarised per transfer. Overwrites blocks WRITE_LBA.. of the stick.
//
// Timestamps come from the microsecond timer and handler durations from SysTick, which the
// emulator has as well.
#include <stdlib.h>
#include <string.h>
#include "hardware/clocks.h"
#include "hardware/irq.h"
#include "hardware/structs/scb.h"
#include "hardware/structs/systick.h"
#include "hardware/structs/usb.h"
#include "hardware/sync.h"
#include "probe.h"
#include "tusb.h"

#define LOG_SIZE 4096
#define WRITE_LBA 4096
#define BLK 512
#define MAX_BLOCKS 127  // TinyUSB's MSC data stage length is 16 bits wide
#define ROUNDS 3

typedef struct { uint32_t us, cycles, ints, buff; } irq_rec_t;
static irq_rec_t irqlog[LOG_SIZE];
static volatile uint32_t n_irq;
static irq_handler_t wrapped;

static void __not_in_flash_func(irq_wrapper)(void) {
  uint32_t us = time_us_32(), ints = usb_hw->ints, buff = usb_hw->buf_status;
  uint32_t before = systick_hw->cvr;
  wrapped();
  uint32_t cycles = (before - systick_hw->cvr) & 0xffffff;
  if (n_irq < LOG_SIZE) irqlog[n_irq] = (irq_rec_t){us, cycles, ints, buff};
  n_irq++;
}

static void install_wrapper(void) {
  irq_handler_t *vectors = (irq_handler_t *)scb_hw->vtor;
  uint32_t save = save_and_disable_interrupts();
  wrapped = vectors[VTABLE_FIRST_IRQ + USBCTRL_IRQ];
  vectors[VTABLE_FIRST_IRQ + USBCTRL_IRQ] = irq_wrapper;
  __dsb();
  restore_interrupts(save);
}

static uint8_t msc_addr;
static volatile bool command_done;
static volatile uint8_t command_status;
static uint8_t data[MAX_BLOCKS * BLK] __attribute__((aligned(4)));

void tuh_msc_mount_cb(uint8_t addr) { msc_addr = addr; }

static bool complete(uint8_t addr, tuh_msc_complete_data_t const *d) {
  (void)addr;
  command_status = d->csw->status;
  command_done = true;
  return true;
}

static int compare_u32(const void *a, const void *b) {
  uint32_t x = *(const uint32_t *)a, y = *(const uint32_t *)b;
  return x < y ? -1 : x > y;
}

static uint32_t sorted[LOG_SIZE];
static void min_med_max(const char *what, uint32_t n) {
  if (!n) return;
  qsort(sorted, n, 4, compare_u32);
  log_line("    %s: min %lu median %lu max %lu (n=%lu)", what, (unsigned long)sorted[0],
           (unsigned long)sorted[n / 2], (unsigned long)sorted[n - 1], (unsigned long)n);
}

static uint32_t logged(void) { return n_irq < LOG_SIZE ? n_irq : LOG_SIZE; }

// Sources, handler durations and spacing of the logged interrupts.
static void summarise(uint32_t elapsed_us) {
  uint32_t n = logged();
  uint64_t total = 0;
  static const struct { uint32_t bit; const char *name; } src[] = {
      {USB_INTS_BUFF_STATUS_BITS, "BUFF_STATUS"},
      {USB_INTS_TRANS_COMPLETE_BITS, "TRANS_COMPLETE"},
      {USB_INTS_STALL_BITS, "STALL"},
      {USB_INTS_HOST_CONN_DIS_BITS, "CONN_DIS"},
      {USB_INTS_HOST_RESUME_BITS, "RESUME"},
      {USB_INTS_ERROR_RX_TIMEOUT_BITS, "RX_TIMEOUT"}};
  char line[150];
  int len = 0;
  for (uint i = 0; i < count_of(src); i++) {
    uint32_t c = 0;
    for (uint32_t k = 0; k < n; k++) c += (irqlog[k].ints & src[i].bit) != 0;
    if (c) len += snprintf(line + len, sizeof line - len, " %s=%lu", src[i].name, (unsigned long)c);
  }
  log_line("    %lu IRQs%s; by INTS bit:%s", (unsigned long)n_irq,
           n_irq > LOG_SIZE ? " (LOG FULL)" : "", len ? line : " -");
  len = 0;
  for (uint bit = 0; bit < 32; bit++) {
    uint32_t c = 0;
    for (uint32_t k = 0; k < n; k++) c += (irqlog[k].buff >> bit) & 1;
    if (c) len += snprintf(line + len, sizeof line - len, " bit%u=%lu", bit, (unsigned long)c);
  }
  log_line("    BUFF_STATUS bits at entry:%s", len ? line : " -");
  for (uint32_t k = 0; k < n; k++) sorted[k] = irqlog[k].cycles, total += irqlog[k].cycles;
  min_med_max("handler cycles", n);
  uint32_t mhz = clock_get_hz(clk_sys) / 1000000;
  uint32_t ppm = elapsed_us ? (uint32_t)(total * 1000000 / ((uint64_t)elapsed_us * mhz)) : 0;
  log_line("    time in handler %lu us of %lu us: %lu.%02lu %% of one core",
           (unsigned long)(total / mhz), (unsigned long)elapsed_us, (unsigned long)(ppm / 10000),
           (unsigned long)(ppm % 10000 / 100));

  static const uint32_t edge[] = {20, 100, 500, 900, 990, 1010, 1100, 1900, 2100, 5000, 20000,
                                  100000};
  uint32_t bin[count_of(edge) + 1] = {0};
  for (uint32_t k = 1; k < n; k++) {
    uint32_t d = irqlog[k].us - irqlog[k - 1].us;
    uint i = 0;
    while (i < count_of(edge) && d >= edge[i]) i++;
    bin[i]++;
    sorted[k - 1] = d;
  }
  len = 0;
  for (uint i = 0; i <= count_of(edge); i++)
    if (bin[i])
      len += snprintf(line + len, sizeof line - len, " %lu..%lu:%lu",
                      (unsigned long)(i ? edge[i - 1] : 0),
                      (unsigned long)(i < count_of(edge) ? edge[i] : 0), (unsigned long)bin[i]);
  if (n > 1) {
    min_med_max("spacing us", n - 1);
    log_line("    spacing histogram (from..to us, 0 = open):%s", len ? line : " -");
  }
}

// The stick's share of a command, from the IRQ times: one IRQ for the CBW, one per data
// packet, one for the CSW.
static void stick_latency(uint32_t t_submit, uint32_t t_done, uint32_t bytes) {
  uint32_t n = logged(), packets = bytes / 64;
  if (n != packets + 2) {
    log_line("    latency: %lu IRQs for %lu data packets, not split up", (unsigned long)n,
             (unsigned long)packets);
    return;
  }
  log_line("    latency us: submit->CBW sent %lu, CBW->first data %lu, last data->CSW %lu, "
           "CSW->callback %lu",
           (unsigned long)(irqlog[0].us - t_submit),
           (unsigned long)(irqlog[1].us - irqlog[0].us),
           (unsigned long)(irqlog[n - 1].us - irqlog[n - 2].us),
           (unsigned long)(t_done - irqlog[n - 1].us));
  uint32_t late = 0, worst = 0, at = 0, extra = 0;
  for (uint32_t k = 2; k < n - 1; k++) {
    uint32_t d = irqlog[k].us - irqlog[k - 1].us;
    if (d > 1500) late++, extra += d - 1000;
    if (d > worst) worst = d, at = k - 1;
  }
  log_line("    gaps between data packets over 1500 us: %lu (%lu us beyond 1 ms each); longest "
           "%lu us before packet %lu",
           (unsigned long)late, (unsigned long)extra, (unsigned long)worst, (unsigned long)at);
}

static bool transfer(bool write, uint32_t lba, uint16_t blocks) {
  command_done = false;
  bool ok = write ? tuh_msc_write10(msc_addr, 0, data, lba, blocks, complete, 0)
                  : tuh_msc_read10(msc_addr, 0, data, lba, blocks, complete, 0);
  if (!ok) return false;
  uint32_t start = time_us_32();
  while (!command_done) {
    tuh_task();
    if (time_us_32() - start > 20000000) return false;
  }
  return command_status == 0;
}

// `commands` consecutive commands of `blocks` blocks each.
static bool measure(const char *name, bool write, uint32_t blocks, uint32_t commands) {
  busy_wait_ms(5);
  n_irq = 0;
  uint32_t start = time_us_32();
  for (uint32_t c = 0; c < commands; c++)
    if (!transfer(write, WRITE_LBA + c * blocks, blocks)) {
      log_line("irqload: %s FAIL status %u", name, command_status);
      return false;
    }
  uint32_t end = time_us_32(), elapsed = end - start, total = blocks * commands;
  log_line("irqload: %s: %lu blocks in %lu us = %lu kB/s, %lu.%02lu IRQs per block", name,
           (unsigned long)total, (unsigned long)elapsed,
           (unsigned long)((uint64_t)total * BLK * 1000 / elapsed), (unsigned long)(n_irq / total),
           (unsigned long)(n_irq * 100 / total % 100));
  summarise(elapsed);
  if (commands == 1) stick_latency(start, end, blocks * BLK);
  return true;
}

int main(void) {
  stdio_init_all();
  log_line("irqload: clk_sys %lu Hz, TinyUSB %d.%d.%d, "
#ifdef NDEBUG
           "release build",
#else
           "debug build",
#endif
           (unsigned long)clock_get_hz(clk_sys), TUSB_VERSION_MAJOR, TUSB_VERSION_MINOR,
           TUSB_VERSION_REVISION);
  systick_hw->rvr = 0xffffff;
  systick_hw->cvr = 0;
  systick_hw->csr = 5;  // enabled, clocked by the processor, no interrupt

  uint32_t start = time_us_32();
  tuh_init(0);
  install_wrapper();
  while (!msc_addr && time_us_32() - start < 10000000) tuh_task();
  if (!msc_addr) {
    log_line("irqload: no device mounted FAIL");
  } else {
    uint32_t elapsed = time_us_32() - start;
    log_line("irqload: enumeration and MSC mount: %lu us from tuh_init, first IRQ at %lu us",
             (unsigned long)elapsed, (unsigned long)(n_irq ? irqlog[0].us - start : 0));
    summarise(elapsed);

    for (uint32_t i = 0; i < sizeof data; i++) data[i] = (uint8_t)(i * 13 + 1);
    bool ok = true;
    for (int c = 0; ok && c < 4; c++) ok = transfer(true, WRITE_LBA + c * 64, 64);
    for (int r = 0; ok && r < ROUNDS; r++) {
      log_line("irqload: round %d", r + 1);
      ok = measure("READ10 of 64 blocks", false, 64, 1) &&
           measure("READ10 of 127 blocks", false, MAX_BLOCKS, 1) &&
           measure("256 blocks as 4 READ10 of 64", false, 64, 4) &&
           measure("WRITE10 of 64 blocks", true, 64, 1);
    }
  }
  probe_end();
  while (true) tuh_task();
}
