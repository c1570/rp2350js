// Transactions that do not succeed: timeouts (Q2), STALL (Q3), STOP_TRANS (Q6) and a
// wrong FULL bit (Q11).
#include "host.h"

#define UNUSED_ADDR 9

static uint32_t act_t0;

static void report(const char *what) {
  uint32_t sc = usb_hw->sie_ctrl;
  say("  %s: SIE_STATUS=%s INTR=%05lx BUFF_STATUS=%lx SIE_CTRL=%05lx(START=%lu)", what,
      sie_str(usb_hw->sie_status), (unsigned long)usb_hw->intr, (unsigned long)usb_hw->buf_status,
      (unsigned long)sc, (unsigned long)(sc & 1));
  say("  %s: epx=%s i1=%s EP_TX_ERROR=%08lx EP_RX_ERROR=%08lx STALL_NAK=%08lx", what,
      bc_str(usbh_dpram->epx_buf_ctrl), half_str(usbh_dpram->int_ep_buffer_ctrl[0].ctrl),
      (unsigned long)usb_hw->ep_tx_error, (unsigned long)usb_hw->ep_rx_error,
      (unsigned long)usb_hw->ep_nak_stall_status);
}

static void quiet_setup(void) {
  usb_hw->int_ep_ctrl = 0;
  usbh_dpram->int_ep_buffer_ctrl[0].ctrl = 0;
  usbh_dpram->epx_buf_ctrl = 0;
  sie_clear();
}

// Each case is run twice: once recording registers (SOFs on), once watching the lines
// (SOFs off, so only the case's own traffic shows).
typedef void (*action_t)(void);
static void unhalt(void);
static void observe(const char *name, action_t prepare, action_t action, uint32_t ms) {
  for (int pass = 0; pass < 2; pass++) {
    if (!recover()) return;
    quiet_setup();
    if (prepare) prepare();
    bool lines = pass == 1;
    if (lines) set_sof(false);
    busy_wait_us(200);
    quiet_setup();
    say("-- %s [%s]", name, lines ? "lines, SOF off" : "registers, SOF on");
    rec_start(lines ? REC_LINES : REC_REGS);
    act_t0 = now();
    action();
    while (now() - act_t0 < us_to_cyc(ms * 1000)) {}
    rec_stop();
    report("end state");
    if (lines)
      dump_around(act_t0, 3, 6);
    else
      dump_regs(act_t0);
    usb_hw->int_ep_ctrl = 0;
    set_sof(true);
    unhalt();
  }
}

// ---- actions ------------------------------------------------------------

static void arm_epx(uint32_t bc, uint32_t extra) {
  epx_ctrl(EPX_BUF, extra);
  bc_arm(&usbh_dpram->epx_buf_ctrl, bc);
}
#define IN64 (64 | BC_PID1 | BC_LAST | BC_AVAIL)
#define DOUBLE (EP_CTRL_DOUBLE_BUFFERED_BITS | EP_CTRL_INTERRUPT_PER_BUFFER)
#define SINGLE EP_CTRL_INTERRUPT_PER_BUFFER
// Both halves armed, no LAST, DATA1 then DATA0.
#define IN_PAIR (64 | BC_PID1 | BC_AVAIL | BC1(64 | BC_AVAIL))

static void start_in(uint addr, uint ep) {
  usb_hw->dev_addr_ctrl = addr | (ep << USB_ADDR_ENDP_ENDPOINT_LSB);
  sie_start(USB_SIE_CTRL_RECEIVE_DATA_BITS);
}
static void start_out(uint addr, uint ep) {
  usb_hw->dev_addr_ctrl = addr | (ep << USB_ADDR_ENDP_ENDPOINT_LSB);
  sie_start(USB_SIE_CTRL_SEND_DATA_BITS);
}

// Q2
static void a_setup_unused(void) {
  usb_hw->dev_addr_ctrl = UNUSED_ADDR;
  sie_start(USB_SIE_CTRL_SEND_SETUP_BITS);
}
static void p_setup_packet(void) { put_setup(0x80, 6, 0x0100, 0, 8); }
static void a_in_unused(void) {
  arm_epx(IN64, SINGLE);
  start_in(UNUSED_ADDR, 1);
}
static void a_in_unused_double(void) {
  arm_epx(IN_PAIR, DOUBLE);
  start_in(UNUSED_ADDR, 1);
}
static void a_out_unused(void) {
  arm_epx(31 | BC_FULL | BC_LAST | BC_AVAIL, SINGLE);
  start_out(UNUSED_ADDR, 2);
}
static void a_int_unused(void) {
  intep_config(0, UNUSED_ADDR, 1, false, 0x200, 0, EP_CTRL_INTERRUPT_PER_BUFFER);
  bc_arm(&usbh_dpram->int_ep_buffer_ctrl[0].ctrl, 64 | BC_LAST | BC_AVAIL);
  intep_enable(0, true);
}

// Q3. A GET_DESCRIPTOR for a type that does not exist: SETUP is ACKed, the data stage
// STALLs.
static void p_bad_descriptor(void) {
  put_setup(0x80, 6, 0x4200, 0, 128);
  setup_stage(dev_addr);
}
static void a_data_single(void) {
  arm_epx(IN64, SINGLE);
  start_in(dev_addr, 0);
}
static void a_data_double(void) {
  arm_epx(IN_PAIR, DOUBLE);
  start_in(dev_addr, 0);
}
static void p_bad_packet(void) { put_setup(0x80, 6, 0x4200, 0, 64); }
static void a_combined(void) {
  arm_epx(IN64, SINGLE);
  usb_hw->dev_addr_ctrl = dev_addr;
  sie_start(USB_SIE_CTRL_SEND_SETUP_BITS | USB_SIE_CTRL_RECEIVE_DATA_BITS);
}
static uint8_t halted_ep;  // bulk endpoint address that a case has halted
static void p_halt_in(void) {
  halted_ep = 0x81;
  if (set_halt(0x81, true) < 0) say("  SET_FEATURE(halt IN) refused FAIL");
}
static void p_halt_out(void) {
  halted_ep = 0x02;
  if (set_halt(0x02, true) < 0) say("  SET_FEATURE(halt OUT) refused FAIL");
}
static void a_bulk_in_single(void) {
  arm_epx(64 | BC_LAST | BC_AVAIL, SINGLE);
  start_in(dev_addr, EP_IN);
}
static void a_bulk_in_double(void) {
  arm_epx(64 | BC_AVAIL | BC1(64 | BC_PID1 | BC_AVAIL), DOUBLE);
  start_in(dev_addr, EP_IN);
}
static void a_bulk_out_single(void) {
  arm_epx(31 | BC_FULL | BC_LAST | BC_AVAIL, SINGLE);
  start_out(dev_addr, EP_OUT);
}
static void a_bulk_out_double(void) {
  arm_epx(64 | BC_FULL | BC_AVAIL | BC1(64 | BC_FULL | BC_PID1 | BC_AVAIL), DOUBLE);
  start_out(dev_addr, EP_OUT);
}
static void a_int_in(void) {
  intep_config(0, dev_addr, EP_IN, false, 0x200, 0, EP_CTRL_INTERRUPT_PER_BUFFER);
  bc_arm(&usbh_dpram->int_ep_buffer_ctrl[0].ctrl, 64 | BC_LAST | BC_AVAIL);
  intep_enable(0, true);
}
static void a_int_out(void) {
  intep_config(0, dev_addr, EP_OUT, true, 0x200, 0, EP_CTRL_INTERRUPT_PER_BUFFER);
  bc_arm(&usbh_dpram->int_ep_buffer_ctrl[0].ctrl, 31 | BC_FULL | BC_LAST | BC_AVAIL);
  intep_enable(0, true);
}

// Q6: the bulk IN endpoint NAKs while no command is outstanding.
static void stop(void) {
  busy_wait_us(2000);
  report("before STOP_TRANS");
  act_t0 = now();
  hw_set_bits(&usb_hw->sie_ctrl, USB_SIE_CTRL_STOP_TRANS_BITS);
  uint32_t sc = usb_hw->sie_ctrl;
  say("  SIE_CTRL right after STOP_TRANS=%05lx", (unsigned long)sc);
}
static void a_stop_single(void) {
  a_bulk_in_single();
  stop();
}
static void a_stop_double(void) {
  a_bulk_in_double();
  stop();
}
static void a_stop_unarmed(void) {
  epx_ctrl(EPX_BUF, SINGLE);
  start_in(dev_addr, EP_IN);
  stop();
}
static void a_stop_int(void) {
  a_int_in();
  stop();
}

// After STOP_TRANS: does the next transfer work, and is the toggle untouched?
static void stop_then_reuse(void) {
  say("-- Q6 reuse after STOP_TRANS during a NAKed IN");
  static const uint delay_us[] = {0, 2, 6, 1000};
  for (uint k = 0; k < count_of(delay_us); k++) {
    if (!recover()) return;
    quiet_setup();
    arm_epx(64 | tog_in | BC_LAST | BC_AVAIL, SINGLE);
    start_in(dev_addr, EP_IN);
    busy_wait_us(delay_us[k]);
    hw_set_bits(&usb_hw->sie_ctrl, USB_SIE_CTRL_STOP_TRANS_BITS);
    uint32_t bc0 = usbh_dpram->epx_buf_ctrl;
    busy_wait_us(100);
    uint32_t st = usb_hw->sie_status, bc1 = usbh_dpram->epx_buf_ctrl;
    usbh_dpram->epx_buf_ctrl = 0;
    bool ok = bot_tur();
    say("  STOP %u us after START: bc at once %s, 100 us later %s, SIE_STATUS=%s; next TUR %s",
        delay_us[k], half_str(bc0), half_str(bc1), sie_str(st), ok ? "ok" : "failed");
  }
}

// How long a transaction without a response goes on, and whether STOP_TRANS ends it.
static void retries(const char *name, action_t prepare, action_t action, bool stop_it) {
  if (!recover()) return;
  quiet_setup();
  if (prepare) prepare();
  set_sof(false);
  busy_wait_us(200);
  quiet_setup();
  rec_start(REC_LINES);
  uint32_t t0 = now();
  action();
  busy_wait_ms(stop_it ? 1 : 12);
  uint32_t ts = now();
  if (stop_it) {
    hw_set_bits(&usb_hw->sie_ctrl, USB_SIE_CTRL_STOP_TRANS_BITS);
    busy_wait_ms(11);
  }
  rec_stop();
  say("-- %s%s: 12 ms", name, stop_it ? ", STOP_TRANS after 1 ms" : "");
  report("end state");
  dump_around(stop_it ? ts : t0, 2, 3);
  usb_hw->int_ep_ctrl = 0;
  set_sof(true);
  unhalt();
}

// Is the retry live? Point the unanswered transaction at the real device while it runs.
static void redirect(const char *name, action_t prepare, action_t action, uint32_t ep) {
  if (!recover()) return;
  quiet_setup();
  if (prepare) prepare();
  action();
  busy_wait_us(1000);
  uint32_t st0 = usb_hw->sie_status;
  sie_clear();
  usb_hw->dev_addr_ctrl = dev_addr | (ep << USB_ADDR_ENDP_ENDPOINT_LSB);
  busy_wait_us(1000);
  say("-- %s to unused address, ADDR_ENDP rewritten after 1 ms: before %s", name, sie_str(st0));
  report("1 ms later");
  hw_set_bits(&usb_hw->sie_ctrl, USB_SIE_CTRL_STOP_TRANS_BITS);
}

// The stick takes long to recover from a bus reset that hits it with a halted endpoint,
// so the halt is cleared first.
static void unhalt(void) {
  if (!halted_ep) return;
  hw_set_bits(&usb_hw->sie_ctrl, USB_SIE_CTRL_STOP_TRANS_BITS);
  usb_hw->int_ep_ctrl = 0;
  usbh_dpram->epx_buf_ctrl = 0;
  busy_wait_ms(30);
  put_setup(0x02, 1, 0, 0, halted_ep);
  int r = setup_stage(dev_addr);
  if (r == X_OK) r = epx_packet(dev_addr, 0, false, BC_PID1, 0, 500000);
  if (r < 0) say("  (clearing the halt: %s)", xname(r));
  halted_ep = 0;
}

// Q11
static void p_tur_cbw(void) {
  uint8_t cbw[31];
  make_tur(cbw);
  dp_write(EPX_BUF, cbw, 31);
}
static void a_out_no_full(void) {
  arm_epx(31 | tog_out | BC_LAST | BC_AVAIL, SINGLE);
  start_out(dev_addr, EP_OUT);
}
static void p_data_stage(void) {
  put_setup(0x80, 6, 0x0100, 0, 18);
  setup_stage(dev_addr);
  dp_fill(EPX_BUF, 0xa5, 64);
}
static void a_in_full(void) {
  arm_epx(IN64 | BC_FULL, SINGLE);
  start_in(dev_addr, 0);
}
static void a_int_out_no_full(void) {
  p_tur_cbw();
  for (uint i = 0; i < 31; i++) DPRAM[0x200 + i] = DPRAM[EPX_BUF + i];
  intep_config(0, dev_addr, EP_OUT, true, 0x200, 0, EP_CTRL_INTERRUPT_PER_BUFFER);
  bc_arm(&usbh_dpram->int_ep_buffer_ctrl[0].ctrl, 31 | tog_out | BC_LAST | BC_AVAIL);
  intep_enable(0, true);
}

// What the device made of an OUT without FULL: a status wrapper means it got a command.
static void full_bit_followup(void) {
  say("-- Q11 what reached the device, and what arrived");
  if (!recover()) return;
  quiet_setup();
  p_tur_cbw();
  a_out_no_full();
  int r = sie_wait(5000);
  say("  OUT without FULL: %s, epx=%s", xname(r), bc_str(usbh_dpram->epx_buf_ctrl));
  if (r >= 0) tog_out ^= BC_PID1;
  usbh_dpram->epx_buf_ctrl = 0;
  uint8_t csw[64];
  r = bulk_in(csw, 13);
  say("  then CSW read: %s, %d bytes, tag %s (status %u)", xname(r), r,
      r == 13 && !memcmp(csw + 4, &bot_tag, 4) ? "matches" : "does not match",
      r == 13 ? csw[12] : 0);

  if (!recover()) return;
  quiet_setup();
  p_data_stage();
  sie_clear();
  a_in_full();
  r = sie_wait(5000);
  say("  IN with FULL: %s, epx=%s, data %02x %02x %02x %02x", xname(r),
      bc_str(usbh_dpram->epx_buf_ctrl), DPRAM[EPX_BUF], DPRAM[EPX_BUF + 1], DPRAM[EPX_BUF + 2],
      DPRAM[EPX_BUF + 3]);
}

// Sets the missing FULL bit on a buffer that is waiting, and clears a surplus one.
static void full_bit_late(void) {
  say("-- Q11 FULL bit corrected 2 ms later");
  if (!recover()) return;
  quiet_setup();
  p_tur_cbw();
  a_out_no_full();
  busy_wait_ms(2);
  usbh_dpram->epx_buf_ctrl |= BC_FULL;
  int r = sie_wait(5000);
  say("  OUT: %s, epx=%s", xname(r), bc_str(usbh_dpram->epx_buf_ctrl));
  if (r >= 0) tog_out ^= BC_PID1;
  if (r >= 0) say("  CSW: status %d", bot_status());

  if (!recover()) return;
  quiet_setup();
  p_data_stage();
  sie_clear();
  a_in_full();
  busy_wait_ms(2);
  usbh_dpram->epx_buf_ctrl = IN64;
  r = sie_wait(5000);
  say("  IN: %s, epx=%s, data %02x %02x", xname(r), bc_str(usbh_dpram->epx_buf_ctrl),
      DPRAM[EPX_BUF], DPRAM[EPX_BUF + 1]);
}

static void halted_recovery(void) {
  say("-- Q3 halted endpoint: CLEAR_FEATURE then normal traffic");
  if (!recover()) return;
  p_halt_in();
  int r1 = set_halt(0x81, false);
  tog_in = 0;
  say("  CLEAR_FEATURE(halt IN): %d; TUR %s", r1, bot_tur() ? "ok" : "failed");
}

int main(void) {
  if (!probe_init()) probe_finish();

  say("== Q2 timeouts");
  observe("SETUP to unused address, EPX", p_setup_packet, a_setup_unused, 4);
  observe("IN to unused address, EPX single", NULL, a_in_unused, 4);
  observe("IN to unused address, EPX double (both armed)", NULL, a_in_unused_double, 4);
  observe("OUT to unused address, EPX single", NULL, a_out_unused, 4);
  observe("IN to unused address, interrupt endpoint 1", NULL, a_int_unused, 4);

  retries("SETUP to unused address", p_setup_packet, a_setup_unused, false);
  retries("SETUP to unused address", p_setup_packet, a_setup_unused, true);
  retries("IN to unused address", NULL, a_in_unused, false);
  retries("IN to unused address", NULL, a_in_unused, true);
  retries("OUT to unused address", NULL, a_out_unused, false);
  retries("OUT to unused address", NULL, a_out_unused, true);
  retries("interrupt IN to unused address", NULL, a_int_unused, false);
  redirect("SETUP", p_setup_packet, a_setup_unused, 0);
  redirect("IN (bulk, idle)", NULL, a_in_unused, EP_IN);

  say("== Q3 STALL");
  observe("control data stage STALL, single", p_bad_descriptor, a_data_single, 2);
  observe("control data stage STALL, double (both armed)", p_bad_descriptor, a_data_double, 2);
  observe("SETUP+RECEIVE_DATA with STALLed data stage", p_bad_packet, a_combined, 2);
  observe("halted bulk IN, EPX single", p_halt_in, a_bulk_in_single, 2);
  observe("halted bulk IN, EPX double", p_halt_in, a_bulk_in_double, 2);
  observe("halted bulk IN, interrupt endpoint", p_halt_in, a_int_in, 4);
  observe("halted bulk OUT, EPX single", p_halt_out, a_bulk_out_single, 2);
  observe("halted bulk OUT, EPX double", p_halt_out, a_bulk_out_double, 2);
  observe("halted bulk OUT, interrupt endpoint", p_halt_out, a_int_out, 4);
  retries("interrupt IN on halted endpoint", p_halt_in, a_int_in, false);
  retries("interrupt OUT on halted endpoint", p_halt_out, a_int_out, false);
  retries("interrupt IN on halted endpoint", p_halt_in, a_int_in, true);
  halted_recovery();

  say("== Q6 STOP_TRANS (time 0 = the STOP_TRANS write)");
  observe("STOP during NAKed IN, single", NULL, a_stop_single, 3);
  observe("STOP during NAKed IN, double", NULL, a_stop_double, 3);
  observe("STOP while no buffer is armed", NULL, a_stop_unarmed, 3);
  observe("STOP_TRANS while an interrupt endpoint is NAKed", NULL, a_stop_int, 4);
  stop_then_reuse();

  say("== Q11 wrong FULL bit");
  observe("EPX OUT, AVAILABLE without FULL", p_tur_cbw, a_out_no_full, 3);
  observe("EPX IN, AVAILABLE with FULL", p_data_stage, a_in_full, 3);
  observe("interrupt OUT, AVAILABLE without FULL", NULL, a_int_out_no_full, 4);
  full_bit_followup();
  full_bit_late();

  recover();
  probe_finish();
}
