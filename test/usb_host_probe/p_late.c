// Transactions started late in a frame: when does the token appear on the bus? Needs a
// connected device only for SOFs to run; the tokens go to an unused address, so no
// device has to answer.
#include "host.h"

#define UNUSED_ADDR 9

static uint32_t wait_frame_start(void) {
  uint32_t f = usb_hw->sof_rd, t = now();
  while (usb_hw->sof_rd == f && now() - t < us_to_cyc(3000)) {}
  return now();
}

// Starts one transaction `offset` us after SOF_RD stepped and reports the first bursts.
static void one(uint32_t flags, uint len, uint32_t offset) {
  sie_clear();
  put_setup(0x80, 6, 0x0100, 0, 8);
  usb_hw->dev_addr_ctrl = UNUSED_ADDR | (flags == USB_SIE_CTRL_SEND_SETUP_BITS
                                             ? 0 : 1u << USB_ADDR_ENDP_ENDPOINT_LSB);
  bool out = flags == USB_SIE_CTRL_SEND_DATA_BITS;
  if (flags != USB_SIE_CTRL_SEND_SETUP_BITS) {
    epx_ctrl(EPX_BUF, EP_CTRL_INTERRUPT_PER_BUFFER);
    bc_arm(&usbh_dpram->epx_buf_ctrl, len | BC_LAST | BC_AVAIL | (out ? BC_FULL : 0));
  }
  rec_start(REC_LINES);
  uint32_t sof = wait_frame_start();
  while (now() - sof < us_to_cyc(offset)) {}
  uint32_t t0 = sie_start(flags);
  uint32_t rxto = 0;
  while (now() - t0 < us_to_cyc(250)) {
    if (!rxto && (usb_hw->sie_status & USB_SIE_STATUS_RX_TIMEOUT_BITS)) rxto = now() - t0;
  }
  hw_set_bits(&usb_hw->sie_ctrl, USB_SIE_CTRL_STOP_TRANS_BITS);
  rec_stop();
  usbh_dpram->epx_buf_ctrl = 0;

  uint32_t i = 0;
  while (i < n_bursts && (int32_t)(bursts[i].start + bursts[i].len - t0) < 0) i++;
  if (i == n_bursts) {
    say("  at %4lu us: nothing on the bus within 250 us", (unsigned long)offset);
    return;
  }
  burst_t *a = &bursts[i], *b = i + 1 < n_bursts ? &bursts[i + 1] : a;
  bool early = (int32_t)(a->start - t0) < 0;
  say("  at %4lu us: burst %s%s len %s, next +%s len %s, rx-timeout +%s", (unsigned long)offset,
      early ? "-" : "+", fus(early ? t0 - a->start : a->start - t0), fus(a->len),
      fus(b->start - t0), fus(b->len), fus(rxto));
}

static void series(const char *name, uint32_t flags, uint len) {
  say("-- %s", name);
  static const uint32_t early[] = {10, 500, 800};
  for (uint i = 0; i < count_of(early); i++) one(flags, len, early[i]);
  for (uint32_t off = 920; off <= 1000; off += 2) one(flags, len, off);
}

int main(void) {
  stdio_init_all();
  timer1_hw->source = TIMER_SOURCE_CLK_SYS_BITS;
  multicore_launch_core1(rec_core1);
  if (!host_init()) {
    say("late: no device FAIL");
  } else {
    say("== transactions started at an offset into the frame (offset counted from the SOF_RD");
    say("== step; bursts and rx-timeout relative to the START_TRANS write)");
    series("SETUP", USB_SIE_CTRL_SEND_SETUP_BITS, 0);
    series("IN, 64 bytes armed", USB_SIE_CTRL_RECEIVE_DATA_BITS, 64);
    series("OUT, 64 bytes", USB_SIE_CTRL_SEND_DATA_BITS, 64);
  }
  probe_finish();
}
