// TinyUSB host-mode MSC exerciser.
//
// Phase 1 (collect): runs the MSC test in host mode and records every result line,
//   with a microsecond timestamp, in a RAM log (and echoes it on UART0).
// Phase 2 (swap): blinks the LED, fast for a few seconds, then slowly, so the USB
//   cable can be moved from the stick to a PC.
// Phase 3 (report): switches the controller to device mode (CDC) and prints the log
//   in a loop once a host has opened the port.
#include <stdarg.h>
#include <stdio.h>
#include <string.h>
#include "pico/stdlib.h"
#include "pico/bootrom.h"
#include "tusb.h"

#define LOG_SIZE 4096
#define NO_DEVICE_TIMEOUT_MS 10000
#define TEST_TIMEOUT_MS 20000
#define FAST_BLINK_MS 3000

static char log_buf[LOG_SIZE];
static size_t log_len;
static volatile bool test_finished;
static volatile bool device_mounted;

// Formats one line, prefixed with the time, into the log and onto UART0.
static void logf(const char *fmt, ...) {
  char line[160];
  int n = snprintf(line, sizeof line, "[%9lu] ", (unsigned long)time_us_32());
  va_list ap;
  va_start(ap, fmt);
  vsnprintf(line + n, sizeof line - n, fmt, ap);
  va_end(ap);
  printf("%s\n", line);
  size_t len = strlen(line);
  if (log_len + len + 1 < LOG_SIZE) {
    memcpy(log_buf + log_len, line, len);
    log_len += len;
    log_buf[log_len++] = '\n';
  }
}

#define BLK 512

static uint8_t inquiry_buf[36] __attribute__((aligned(4)));
static uint8_t rbuf[BLK] __attribute__((aligned(4)));
static uint8_t wbuf[BLK] __attribute__((aligned(4)));
static uint8_t vbuf[BLK] __attribute__((aligned(4)));

static bool cb_inquiry(uint8_t addr, tuh_msc_complete_data_t const *d);
static bool cb_read0(uint8_t addr, tuh_msc_complete_data_t const *d);
static bool cb_write1(uint8_t addr, tuh_msc_complete_data_t const *d);
static bool cb_readback(uint8_t addr, tuh_msc_complete_data_t const *d);

static bool failed(const char *what, tuh_msc_complete_data_t const *d) {
  if (d->csw->status != 0) {
    logf("msc: %s FAIL csw=%u", what, (unsigned)d->csw->status);
    test_finished = true;
    return true;
  }
  return false;
}

static void trim_copy(char *dst, const uint8_t *src, int n) {
  memcpy(dst, src, n);
  dst[n] = 0;
  for (int i = n - 1; i >= 0 && dst[i] == ' '; i--) dst[i] = 0;
}

static bool cb_inquiry(uint8_t addr, tuh_msc_complete_data_t const *d) {
  if (failed("inquiry", d)) return true;
  char vendor[9], product[17];
  trim_copy(vendor, inquiry_buf + 8, 8);
  trim_copy(product, inquiry_buf + 16, 16);
  logf("msc: inquiry %s %s", vendor, product);
  logf("msc: capacity blocks=%u size=%u",
         (unsigned)tuh_msc_get_block_count(addr, 0),
         (unsigned)tuh_msc_get_block_size(addr, 0));
  tuh_msc_read10(addr, 0, rbuf, 0, 1, cb_read0, 0);
  return true;
}

static bool cb_read0(uint8_t addr, tuh_msc_complete_data_t const *d) {
  if (failed("read0", d)) return true;
  char hex[16 * 3 + 1];
  for (int i = 0; i < 16; i++) snprintf(hex + i * 3, 4, " %02x", rbuf[i]);
  logf("msc: read0%s", hex);
  for (int i = 0; i < BLK; i++) wbuf[i] = (uint8_t)(i * 7 + 0x5a);
  tuh_msc_write10(addr, 0, wbuf, 1, 1, cb_write1, 0);
  return true;
}

static bool cb_write1(uint8_t addr, tuh_msc_complete_data_t const *d) {
  if (failed("write1", d)) return true;
  logf("msc: write1 ok");
  memset(vbuf, 0, BLK);
  tuh_msc_read10(addr, 0, vbuf, 1, 1, cb_readback, 0);
  return true;
}

static bool cb_readback(uint8_t addr, tuh_msc_complete_data_t const *d) {
  (void)addr;
  if (failed("readback", d)) return true;
  logf(memcmp(wbuf, vbuf, BLK) == 0 ? "msc: readback ok" : "msc: readback FAIL");
  logf("msc: done");
  test_finished = true;
  return true;
}

void tuh_mount_cb(uint8_t daddr) { logf("usbh: mount addr=%u", daddr); }
void tuh_umount_cb(uint8_t daddr) { logf("usbh: unmount addr=%u", daddr); }

void tuh_msc_mount_cb(uint8_t addr) {
  device_mounted = true;
  logf("msc: mounted addr=%u", addr);
  if (!tuh_msc_inquiry(addr, 0, (scsi_inquiry_resp_t *)inquiry_buf, cb_inquiry, 0)) {
    logf("msc: inquiry FAIL submit");
    test_finished = true;
  }
}

void tuh_msc_umount_cb(uint8_t addr) { logf("msc: unmounted addr=%u", addr); }

static void led_set(bool on) { gpio_put(PICO_DEFAULT_LED_PIN, on); }

// Runs the host stack while blinking the LED with the given half period.
static void blink_host(uint32_t duration_ms, uint32_t half_period_ms) {
  uint32_t start = to_ms_since_boot(get_absolute_time());
  uint32_t last = start;
  bool on = false;
  while (to_ms_since_boot(get_absolute_time()) - start < duration_ms) {
    tuh_task();
    uint32_t now = to_ms_since_boot(get_absolute_time());
    if (now - last >= half_period_ms) {
      last = now;
      on = !on;
      led_set(on);
    }
    sleep_us(200);
  }
}

static void collect_phase(void) {
  logf("usbh: start");
  tuh_init(0);
  uint32_t start = to_ms_since_boot(get_absolute_time());
  while (!test_finished) {
    tuh_task();
    uint32_t elapsed = to_ms_since_boot(get_absolute_time()) - start;
    if (!device_mounted && elapsed > NO_DEVICE_TIMEOUT_MS) {
      logf("usbh: no device");
      break;
    }
    if (elapsed > TEST_TIMEOUT_MS) {
      logf("msc: timeout");
      break;
    }
    sleep_us(200);
  }
}

static void report_log(void) {
  tud_cdc_write_str("=== results ===\r\n");
  // The log lines end in \n; CDC terminals expect \r\n.
  for (size_t i = 0; i < log_len; i++) {
    if (log_buf[i] == '\n') tud_cdc_write_char('\r');
    tud_cdc_write_char(log_buf[i]);
    // Keep draining the FIFO while it fills.
    if (tud_cdc_write_available() == 0) {
      tud_cdc_write_flush();
      while (tud_cdc_write_available() < 32 && tud_cdc_connected()) tud_task();
    }
  }
  tud_cdc_write_str("=== end ===\r\n");
  tud_cdc_write_flush();
}

// Same trigger as pico_stdio_usb: host sets the magic baud rate (1200) -> BOOTSEL.
void tud_cdc_line_coding_cb(uint8_t itf, cdc_line_coding_t const *p_line_coding) {
  (void)itf;
  if (p_line_coding->bit_rate == 1200) reset_usb_boot(0, 0);
}

static void report_phase(void) {
  tuh_deinit(0);
  const tusb_rhport_init_t dev_init = {.role = TUSB_ROLE_DEVICE, .speed = TUSB_SPEED_FULL};
  tusb_init(0, &dev_init);

  uint32_t last = to_ms_since_boot(get_absolute_time());
  bool on = false;
  while (true) {
    tud_task();
    uint32_t now = to_ms_since_boot(get_absolute_time());
    if (now - last >= 500) {
      last = now;
      on = !on;
      led_set(on);
    }
    if (!tud_cdc_connected()) {
      sleep_us(200);
      continue;
    }
    report_log();
    uint32_t until = to_ms_since_boot(get_absolute_time()) + 1000;
    while (to_ms_since_boot(get_absolute_time()) < until) {
      tud_task();
      sleep_us(200);
    }
  }
}

int main(void) {
  stdio_init_all();
  gpio_init(PICO_DEFAULT_LED_PIN);
  gpio_set_dir(PICO_DEFAULT_LED_PIN, GPIO_OUT);

  collect_phase();
  blink_host(FAST_BLINK_MS, 100);
  report_phase();
}
