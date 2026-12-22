// The missing response to a first transaction (Q12): does it depend on the length of a
// pause, on SOFs, on the token type, on the connect, or on an earlier timeout?
#include "host.h"

enum { SETUP, BULK_IN, BULK_OUT };

typedef struct { uint32_t rxto, done, nak; } seen_t;  // cycles after START, 0 = never

// One START_TRANS, watched for 600 us without stopping the hardware's own retries.
static seen_t watch(int token, uint addr, bool stop) {
  static uint8_t cbw[31];
  sie_clear();
  if (token == SETUP) {
    put_setup(0x80, 6, 0x0100, 0, 8);
    usb_hw->dev_addr_ctrl = addr;
  } else {
    bool out = token == BULK_OUT;
    usb_hw->dev_addr_ctrl = addr | ((out ? EP_OUT : EP_IN) << USB_ADDR_ENDP_ENDPOINT_LSB);
    epx_ctrl(EPX_BUF, EP_CTRL_INTERRUPT_PER_BUFFER);
    if (out) make_tur(cbw), dp_write(EPX_BUF, cbw, 31);
    bc_arm(&usbh_dpram->epx_buf_ctrl, out ? 31 | tog_out | BC_FULL | BC_LAST | BC_AVAIL
                                          : 64 | tog_in | BC_LAST | BC_AVAIL);
  }
  uint32_t t0 = sie_start(token == SETUP ? USB_SIE_CTRL_SEND_SETUP_BITS
                          : token == BULK_OUT ? USB_SIE_CTRL_SEND_DATA_BITS
                                              : USB_SIE_CTRL_RECEIVE_DATA_BITS);
  seen_t s = {0};
  uint32_t t;
  while ((t = now() - t0) < us_to_cyc(600)) {
    uint32_t st = usb_hw->sie_status;
    if (!s.rxto && (st & USB_SIE_STATUS_RX_TIMEOUT_BITS)) s.rxto = t;
    if (!s.nak && (st & USB_SIE_STATUS_NAK_REC_BITS)) s.nak = t;
    if (!s.done && (st & USB_SIE_STATUS_TRANS_COMPLETE_BITS)) {
      s.done = t;
      break;
    }
  }
  if (stop) {
    hw_set_bits(&usb_hw->sie_ctrl, USB_SIE_CTRL_STOP_TRANS_BITS);
    busy_wait_us(20);
    usbh_dpram->epx_buf_ctrl = 0;
  }
  if (token == BULK_OUT && s.done) {
    tog_out ^= BC_PID1;
    bot_status();
  }
  return s;
}

typedef struct { uint n, clean, late, timeout, nak, nothing, second_bad; uint32_t lo, hi; } tally_t;

static void count(tally_t *y, seen_t s) {
  y->n++;
  if (s.rxto) {
    if (s.done) y->late++;
    else y->timeout++;
  } else if (s.done) {
    y->clean++;
    y->lo = y->lo ? MIN(y->lo, s.done) : s.done;
    y->hi = MAX(y->hi, s.done);
  } else if (s.nak) {
    y->nak++;
  } else {
    y->nothing++;
  }
}

static void print_tally(const char *what, tally_t *y) {
  say("  %-34s n=%2u ack=%2u nak=%2u rxto=%2u rxto-then-ack=%u none=%u 2nd-bad=%u ack at %s..%s",
      what, y->n, y->clean, y->nak, y->timeout, y->late, y->nothing, y->second_bad, fus(y->lo),
      fus(y->hi));
}

static void pause_us(uint32_t us, bool sof_off_during) {
  if (sof_off_during) set_sof(false);
  busy_wait_us(us);
  if (sof_off_during) {
    set_sof(true);
    busy_wait_ms(us > 3000 ? 30 : 2);  // past the resume signalling a suspend needs
  }
}

static const uint32_t pauses[] = {0, 100, 1000, 2000, 2900, 3100, 4000, 5000, 10000, 50000,
                                  500000};

// A transaction after a pause, then a second one straight away.
static void pause_series(const char *title, int token, bool sof_off_during, bool sof_off_always,
                         uint32_t max_pause, int trials) {
  say("-- %s", title);
  if (!recover()) return;
  for (uint k = 0; k < count_of(pauses) && pauses[k] <= max_pause; k++) {
    tally_t y = {0};
    for (int i = 0; i < trials; i++) {
      if (sof_off_always) set_sof(false);
      watch(token, dev_addr, true);  // warm-up: the pause starts after a transaction
      pause_us(pauses[k], sof_off_during);
      seen_t s = watch(token, dev_addr, true);
      count(&y, s);
      seen_t s2 = watch(token, dev_addr, true);
      if (s2.rxto || !(s2.done || s2.nak)) y.second_bad++;
    }
    set_sof(true);
    char name[32];
    snprintf(name, sizeof name, "pause %lu us", (unsigned long)pauses[k]);
    print_tally(name, &y);
  }
}

static void after_connect(void) {
  say("-- SETUP to address 0 at a delay after SPEED appears (controller reset each time)");
  // Tokens within the 10 ms a device may take to recover from a bus reset can leave a stick
  // unresponsive until it is power cycled, so every delay stays well above that.
  static const uint32_t delays[] = {20000, 100000};
  for (uint k = 0; k < count_of(delays); k++) {
    tally_t y = {0};
    for (int i = 0; i < 6; i++) {
      controller_reset();
      usb_hw->main_ctrl = USB_MAIN_CTRL_CONTROLLER_EN_BITS | USB_MAIN_CTRL_HOST_NDEVICE_BITS;
      set_sof(true);
      uint32_t t = now();
      while (!speed() && now() - t < us_to_cyc(1000000)) {}
      busy_wait_us(delays[k]);
      count(&y, watch(SETUP, 0, true));
      seen_t s2 = watch(SETUP, 0, true);
      if (s2.rxto || !s2.done) y.second_bad++;
    }
    char name[32];
    snprintf(name, sizeof name, "delay %lu us", (unsigned long)delays[k]);
    print_tally(name, &y);
  }
}

// A probe of an unused address, stopped or left retrying, then a SETUP to the device.
static void after_timeout(bool stop, bool sof) {
  if (!recover()) return;
  if (!sof) set_sof(false);
  tally_t y = {0};
  for (int i = 0; i < 20; i++) {
    watch(SETUP, 9, stop);
    seen_t s = watch(SETUP, dev_addr, true);
    count(&y, s);
    seen_t s2 = watch(SETUP, dev_addr, true);
    if (s2.rxto || !s2.done) y.second_bad++;
  }
  set_sof(true);
  char name[48];
  snprintf(name, sizeof name, "%s, SOF %s", stop ? "after STOP_TRANS" : "left retrying",
           sof ? "on" : "off");
  print_tally(name, &y);
}

int main(void) {
  if (!probe_init()) probe_finish();
  say("== Q12 (times in us after START_TRANS)");
  pause_series("SETUP, SOFs running throughout", SETUP, false, false, 500000, 20);
  pause_series("SETUP, SOFs off during the pause", SETUP, true, false, 50000, 20);
  pause_series("SETUP, SOFs off throughout (> 3 ms is a suspend)", SETUP, false, true, 10000, 20);
  pause_series("bulk IN (NAK expected), SOFs running", BULK_IN, false, false, 500000, 10);
  pause_series("bulk OUT (CBW), SOFs running", BULK_OUT, false, false, 500000, 10);
  say("-- SETUP right after a SETUP to unused address 9");
  after_timeout(true, true);
  after_timeout(false, true);
  after_timeout(true, false);
  after_timeout(false, false);
  after_connect();
  recover();
  probe_finish();
}
