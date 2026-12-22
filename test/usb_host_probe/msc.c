// TinyUSB host-mode MSC test: mount, inquiry, capacity, read block 0, write block 1,
// read it back and compare. Block 1 of the stick is overwritten.
#include <string.h>
#include "hardware/structs/usb.h"
#include "probe.h"
#include "tusb.h"

#define NO_DEVICE_TIMEOUT_MS 10000
#define TEST_TIMEOUT_MS 20000
#define BLK 512

static volatile bool test_finished;
static uint8_t msc_addr;  // non-zero once the MSC interface is mounted

static uint8_t inquiry_buf[36] __attribute__((aligned(4)));
static uint8_t rbuf[BLK] __attribute__((aligned(4)));
static uint8_t wbuf[BLK] __attribute__((aligned(4)));
static uint8_t vbuf[BLK] __attribute__((aligned(4)));
static uint8_t desc_buf[256] __attribute__((aligned(4)));

static bool cb_inquiry(uint8_t addr, tuh_msc_complete_data_t const *d);
static bool cb_read0(uint8_t addr, tuh_msc_complete_data_t const *d);
static bool cb_write1(uint8_t addr, tuh_msc_complete_data_t const *d);
static bool cb_readback(uint8_t addr, tuh_msc_complete_data_t const *d);

static void finish_fail(const char *what) {
  log_line("msc: %s FAIL", what);
  test_finished = true;
}

static bool failed(const char *what, tuh_msc_complete_data_t const *d) {
  if (d->csw->status == 0) return false;
  log_line("msc: %s FAIL csw=%u", what, (unsigned)d->csw->status);
  test_finished = true;
  return true;
}

static void trim_copy(char *dst, const uint8_t *src, int n) {
  memcpy(dst, src, n);
  dst[n] = 0;
  for (int i = n - 1; i >= 0 && dst[i] == ' '; i--) dst[i] = 0;
}

static bool cb_inquiry(uint8_t addr, tuh_msc_complete_data_t const *d) {
  if (failed("inquiry", d)) return true;
  char vendor[9], product[17], revision[5];
  trim_copy(vendor, inquiry_buf + 8, 8);
  trim_copy(product, inquiry_buf + 16, 16);
  trim_copy(revision, inquiry_buf + 32, 4);
  log_line("msc: inquiry vendor='%s' product='%s' rev='%s'", vendor, product, revision);
  log_line("msc: capacity blocks=%lu size=%lu",
           (unsigned long)tuh_msc_get_block_count(addr, 0),
           (unsigned long)tuh_msc_get_block_size(addr, 0));
  if (tuh_msc_get_block_size(addr, 0) != BLK) {
    finish_fail("unsupported block size");
  } else if (!tuh_msc_read10(addr, 0, rbuf, 0, 1, cb_read0, 0)) {
    finish_fail("read0 submit");
  }
  return true;
}

static bool cb_read0(uint8_t addr, tuh_msc_complete_data_t const *d) {
  if (failed("read0", d)) return true;
  char hex[16 * 3 + 1];
  for (int i = 0; i < 16; i++) snprintf(hex + i * 3, 4, " %02x", rbuf[i]);
  log_line("msc: read0%s ... sig %02x %02x", hex, rbuf[510], rbuf[511]);
  for (int i = 0; i < BLK; i++) wbuf[i] = (uint8_t)(i * 7 + 0x5a);
  if (!tuh_msc_write10(addr, 0, wbuf, 1, 1, cb_write1, 0)) finish_fail("write1 submit");
  return true;
}

static bool cb_write1(uint8_t addr, tuh_msc_complete_data_t const *d) {
  if (failed("write1", d)) return true;
  log_line("msc: write1 ok");
  memset(vbuf, 0, BLK);
  if (!tuh_msc_read10(addr, 0, vbuf, 1, 1, cb_readback, 0)) finish_fail("readback submit");
  return true;
}

static bool cb_readback(uint8_t addr, tuh_msc_complete_data_t const *d) {
  (void)addr;
  if (failed("readback", d)) return true;
  if (memcmp(wbuf, vbuf, BLK) == 0) {
    log_line("msc: readback ok");
  } else {
    finish_fail("readback compare");
  }
  log_line("msc: done");
  test_finished = true;
  return true;
}

void tuh_mount_cb(uint8_t daddr) { log_line("usbh: mount addr=%u", daddr); }
void tuh_umount_cb(uint8_t daddr) { log_line("usbh: unmount addr=%u", daddr); }
void tuh_msc_mount_cb(uint8_t addr) {
  msc_addr = addr;
  log_line("msc: mounted addr=%u", addr);
}
void tuh_msc_umount_cb(uint8_t addr) { log_line("msc: unmounted addr=%u", addr); }

// Device identity and bulk endpoints. Uses blocking control transfers, so it must run
// outside TinyUSB callbacks.
static void log_descriptors(uint8_t addr) {
  tusb_desc_device_t dev;
  if (tuh_descriptor_get_device_sync(addr, &dev, sizeof dev) != XFER_RESULT_SUCCESS) {
    log_line("desc: device FAIL");
    return;
  }
  log_line("desc: VID=%04x PID=%04x bcdUSB=%04x bcdDevice=%04x bMaxPacketSize0=%u speed=%s",
           dev.idVendor, dev.idProduct, dev.bcdUSB, dev.bcdDevice, dev.bMaxPacketSize0,
           tuh_speed_get(addr) == TUSB_SPEED_FULL ? "full" : "low");

  if (tuh_descriptor_get_configuration_sync(addr, 0, desc_buf, sizeof desc_buf) !=
      XFER_RESULT_SUCCESS) {
    log_line("desc: configuration FAIL");
    return;
  }
  uint16_t total = tu_le16toh(((tusb_desc_configuration_t *)desc_buf)->wTotalLength);
  if (total > sizeof desc_buf) total = sizeof desc_buf;
  for (uint16_t off = 0; off + 2 <= total && desc_buf[off] >= 2; off += desc_buf[off]) {
    uint8_t const *d = desc_buf + off;
    if (d[1] == TUSB_DESC_INTERFACE) {
      log_line("desc: interface %u alt %u class=%02x subclass=%02x protocol=%02x endpoints=%u",
               d[2], d[3], d[5], d[6], d[7], d[4]);
    } else if (d[1] == TUSB_DESC_ENDPOINT && (d[3] & 3) == TUSB_XFER_BULK) {
      log_line("desc: bulk endpoint bEndpointAddress=%02x wMaxPacketSize=%u bInterval=%u", d[2],
               (unsigned)(d[4] | d[5] << 8), d[6]);
    }
  }
}

// Enough state to tell an empty port (speed and line state zero) from a device that is
// present but did not enumerate.
static void log_usb_registers(void) {
  uint32_t status = usb_hw->sie_status;
  log_line("usb: SIE_STATUS=%08lx (speed=%lu line_state=%lu) MAIN_CTRL=%08lx SIE_CTRL=%08lx "
           "INTR=%08lx",
           (unsigned long)status,
           (unsigned long)((status & USB_SIE_STATUS_SPEED_BITS) >> USB_SIE_STATUS_SPEED_LSB),
           (unsigned long)((status & USB_SIE_STATUS_LINE_STATE_BITS) >>
                           USB_SIE_STATUS_LINE_STATE_LSB),
           (unsigned long)usb_hw->main_ctrl, (unsigned long)usb_hw->sie_ctrl,
           (unsigned long)usb_hw->intr);
}

static void run_test(void) {
  log_line("usbh: start");
  tuh_init(0);
  uint32_t start = to_ms_since_boot(get_absolute_time());
  bool started = false;
  while (!test_finished) {
    tuh_task();
    if (msc_addr && !started) {
      started = true;
      log_descriptors(msc_addr);
      if (!tuh_msc_inquiry(msc_addr, 0, (scsi_inquiry_resp_t *)inquiry_buf, cb_inquiry, 0)) {
        finish_fail("inquiry submit");
      }
    }
    uint32_t elapsed = to_ms_since_boot(get_absolute_time()) - start;
    if (!msc_addr && elapsed > NO_DEVICE_TIMEOUT_MS) {
      log_usb_registers();
      finish_fail("usbh: no device mounted");
    } else if (elapsed > TEST_TIMEOUT_MS) {
      log_usb_registers();
      finish_fail("timeout");
    }
    sleep_us(200);
  }
}

int main(void) {
  stdio_init_all();
  run_test();
  probe_end();
  while (true) tuh_task();
}
