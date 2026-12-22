// Interrupt endpoint pacing (Q7): how many packets per frame, depending on the interval
// field, SOF_EN, a second endpoint, traffic on EPX and double buffering.
#include "host.h"

#define LBA 2100
#define PKTS 16

static uint8_t block[512];
static uint32_t stamp[PKTS], stamp_frame_us[PKTS];

#define HALF(i, h) (((volatile uint16_t *)&usbh_dpram->int_ep_buffer_ctrl[i].ctrl)[h])
#define BUF(i) (0x200u + 0x100u * (i))

static void arm_int(uint i, uint32_t v) {
  bc_arm(&usbh_dpram->int_ep_buffer_ctrl[i].ctrl, v);
}
static void all_off(void) {
  usb_hw->int_ep_ctrl = 0;
  hw_set_bits(&usb_hw->sie_ctrl, USB_SIE_CTRL_STOP_TRANS_BITS);
  usbh_dpram->epx_buf_ctrl = 0;
  for (int i = 0; i < 2; i++) usbh_dpram->int_ep_buffer_ctrl[i].ctrl = 0;
}

// Classifies a burst by its length: SOF or lone token, token with handshake, data packet.
static const char *kind(uint32_t len) {
  return len < us_to_cyc(36) / 10 ? "sof/token" : len < us_to_cyc(12) ? "handshake" : "data";
}

// Positions of the bursts within their frame. The reference is the moment SOF_RD last
// changed, so a burst at phase 0 starts with the SOF itself (which merges with a token
// following it closely).
static uint32_t sof_ref;
static void take_sof_ref(void) {
  uint32_t f = usb_hw->sof_rd, t = now();
  while (usb_hw->sof_rd == f && now() - t < us_to_cyc(3000)) {}
  sof_ref = now();
}
static void dump_frames(uint32_t t0, uint32_t max) {
  for (uint32_t i = 0; i < n_bursts && i < max; i++) {
    uint32_t phase = (bursts[i].start - sof_ref + us_to_cyc(2)) % us_to_cyc(1000);
    bool early = (int32_t)(bursts[i].start - t0) < 0;
    say("    %s%s us  frame phase %s us  len %s (%s)", early ? "-" : "+",
        fus(early ? t0 - bursts[i].start : bursts[i].start - t0),
        fus(phase >= us_to_cyc(2) ? phase - us_to_cyc(2) : 0), fus(bursts[i].len),
        kind(bursts[i].len));
  }
}

static void spacing(const char *what, const uint32_t *t, uint n) {
  if (n < 2) {
    say("  %s: %u completions", what, n);
    return;
  }
  uint32_t lo = ~0u, hi = 0;
  for (uint i = 1; i < n; i++) lo = MIN(lo, t[i] - t[i - 1]), hi = MAX(hi, t[i] - t[i - 1]);
  say("  %s: %u completions, spacing min %s mean %s max %s us", what, n, fus(lo),
      fus((t[n - 1] - t[0]) / (n - 1)), fus(hi));
}

// Starts a READ10 of one block; the data phase (8 packets) is then pending.
static bool start_read(uint blocks) {
  uint8_t cbw[31];
  make_rw10(cbw, false, LBA, blocks);
  if (bulk_out(cbw, 31)) return false;
  busy_wait_ms(5);
  return true;
}

// Keeps EPX busy with SETUP stages, which a device always ACKs.
static uint epx_setups;
static void epx_busy_step(void) {
  put_setup(0x80, 6, 0x0100, 0, 18);
  usb_hw->dev_addr_ctrl = dev_addr;
  hw_clear_bits(&usb_hw->sie_status, SIE_CLEAR);
  sie_start(USB_SIE_CTRL_SEND_SETUP_BITS);
  if (sie_wait(5000) == X_OK) epx_setups++;
}

static uint32_t buff_seen;  // BUFF_STATUS bits found set at the completions

// Waits for nothing: returns true once if the armed buffer of endpoint 0 is done.
static bool int_done(void) {
  if (usbh_dpram->int_ep_buffer_ctrl[0].ctrl & BC_AVAIL) return false;
  busy_wait_at_least_cycles(20);
  buff_seen |= usb_hw->buf_status;
  usb_hw->buf_status = INTEP_BUFF_BIT(0, false) | INTEP_BUFF_BIT(0, true);
  return true;
}

// Reads PKTS packets on interrupt endpoint 1, re-arming at once.
static void read_case(const char *name, uint interval, bool sof, bool busy_epx) {
  if (!recover() || !start_read(PKTS / 8)) return;
  if (!sof) set_sof(false);
  sie_clear();
  uint32_t tog = tog_in;
  intep_config(0, dev_addr, EP_IN, false, BUF(0), interval, EP_CTRL_INTERRUPT_PER_BUFFER);
  arm_int(0, 64 | tog | BC_AVAIL);
  epx_setups = 0;
  buff_seen = 0;
  if (sof) take_sof_ref();
  rec_start(REC_LINES);
  uint32_t t0 = now();
  intep_enable(0, true);
  uint n = 0;
  while (n < PKTS && now() - t0 < us_to_cyc(400000)) {
    if (int_done()) {
      stamp[n++] = now();
      tog ^= BC_PID1;
      if (n < PKTS) arm_int(0, 64 | tog | BC_AVAIL);
    } else if (busy_epx) {
      epx_busy_step();
    }
  }
  intep_enable(0, false);
  rec_stop();
  say("-- %s", name);
  spacing("int EP1 IN", stamp, n);
  say("  BUFF_STATUS bits seen: %lx", (unsigned long)buff_seen);
  if (busy_epx) say("  SETUP stages ACKed on EPX meanwhile: %u", epx_setups);
  dump_frames(t0, busy_epx ? 14 : 6);
  all_off();
  set_sof(true);
}

// Writes one block on an interrupt endpoint (number idx + 1), optionally with the CSW
// read already pending, and NAKed, on EPX or on another interrupt endpoint.
enum { W_ALONE, W_EPX_NAKED, W_INT_NAKED };
static void write_case(const char *name, uint idx, int load) {
  if (!recover()) return;
  uint8_t cbw[31];
  make_rw10(cbw, true, LBA + 4, 1);
  if (bulk_out(cbw, 31)) return;
  sie_clear();
  uint32_t tog = tog_out;
  intep_config(idx, dev_addr, EP_OUT, true, BUF(0), 0, EP_CTRL_INTERRUPT_PER_BUFFER);
  dp_write(BUF(0), block, 64);
  io_rw_32 *bc = &usbh_dpram->int_ep_buffer_ctrl[idx].ctrl;
  bc_arm(bc, 64 | tog | BC_FULL | BC_AVAIL);
  if (load == W_INT_NAKED) {
    intep_config(1 - idx, dev_addr, EP_IN, false, BUF(1), 0, EP_CTRL_INTERRUPT_PER_BUFFER);
    bc_arm(&usbh_dpram->int_ep_buffer_ctrl[1 - idx].ctrl, 64 | tog_in | BC_AVAIL);
  }
  buff_seen = 0;
  take_sof_ref();
  rec_start(REC_LINES);
  uint32_t t0 = now();
  if (load == W_EPX_NAKED) {
    usb_hw->dev_addr_ctrl = dev_addr | (EP_IN << USB_ADDR_ENDP_ENDPOINT_LSB);
    epx_ctrl(EPX_BUF, EP_CTRL_INTERRUPT_PER_BUFFER);
    bc_arm(&usbh_dpram->epx_buf_ctrl, 64 | tog_in | BC_LAST | BC_AVAIL);
    sie_start(USB_SIE_CTRL_RECEIVE_DATA_BITS);
  }
  intep_enable(idx, true);
  if (load == W_INT_NAKED) intep_enable(1 - idx, true);
  uint n = 0;
  while (n < 8 && now() - t0 < us_to_cyc(400000)) {
    if (!(*bc & BC_AVAIL)) {
      busy_wait_at_least_cycles(20);
      stamp[n++] = now();
      buff_seen |= usb_hw->buf_status & (idx ? 0x30 : 0x0c);
      usb_hw->buf_status = idx ? 0x30 : 0x0c;
      tog ^= BC_PID1;
      if (n < 8) bc_arm(bc, 64 | tog | BC_FULL | BC_AVAIL);
    }
  }
  intep_enable(idx, false);
  rec_stop();
  say("-- %s", name);
  spacing("int OUT", stamp, n);
  say("  BUFF_STATUS bits seen for endpoint %u: %lx (its IN bit is %x, its OUT bit %x)", idx + 1,
      (unsigned long)buff_seen, 1 << (2 * idx + 2), 1 << (2 * idx + 3));
  tog_out = tog;
  if (load != W_ALONE) {
    busy_wait_ms(200);
    io_rw_32 *in = load == W_EPX_NAKED ? &usbh_dpram->epx_buf_ctrl
                                       : &usbh_dpram->int_ep_buffer_ctrl[1 - idx].ctrl;
    say("  the pending CSW read: %s, signature %c%c%c%c", half_str(*in & 0xffff),
        DPRAM[load == W_EPX_NAKED ? EPX_BUF : BUF(1)],
        DPRAM[(load == W_EPX_NAKED ? EPX_BUF : BUF(1)) + 1],
        DPRAM[(load == W_EPX_NAKED ? EPX_BUF : BUF(1)) + 2],
        DPRAM[(load == W_EPX_NAKED ? EPX_BUF : BUF(1)) + 3]);
  } else if (n == 8) {
    say("  CSW status %d", bot_status());
  }
  dump_frames(t0, 4);
  all_off();
}

// Endpoints that only ever get NAKs: bulk IN with no command outstanding.
static void nak_case(const char *name, int n_int, uint iv0, uint iv1, bool with_epx, bool sof,
                     uint int_addr_override) {
  if (!recover()) return;
  if (!sof) set_sof(false);
  sie_clear();
  for (int i = 0; i < n_int; i++) {
    intep_config(i, int_addr_override ? int_addr_override : dev_addr, EP_IN, false, BUF(i),
                 i ? iv1 : iv0, EP_CTRL_INTERRUPT_PER_BUFFER);
    arm_int(i, 64 | tog_in | BC_AVAIL);
  }
  if (sof) take_sof_ref();
  rec_start(REC_LINES);
  uint32_t t0 = now();
  if (with_epx) {
    usb_hw->dev_addr_ctrl = dev_addr | (EP_IN << USB_ADDR_ENDP_ENDPOINT_LSB);
    epx_ctrl(EPX_BUF, EP_CTRL_INTERRUPT_PER_BUFFER);
    bc_arm(&usbh_dpram->epx_buf_ctrl, 64 | tog_in | BC_LAST | BC_AVAIL);
    sie_start(USB_SIE_CTRL_RECEIVE_DATA_BITS);
  }
  for (int i = 0; i < n_int; i++) intep_enable(i, true);
  busy_wait_ms(20);
  usb_hw->int_ep_ctrl = 0;
  rec_stop();
  uint32_t lone = 0, shake = 0, data = 0;
  for (uint32_t i = 0; i < n_bursts; i++) {
    uint32_t l = bursts[i].len;
    if (l < us_to_cyc(36) / 10) lone++;
    else if (l < us_to_cyc(12)) shake++;
    else data++;
  }
  say("-- %s: 20 ms: %lu short bursts, %lu token+handshake, %lu longer", name, (unsigned long)lone,
      (unsigned long)shake, (unsigned long)data);
  if (sof) dump_frames(t0, with_epx ? 50 : 16);
  else dump_bursts(t0, 8);
  all_off();
  set_sof(true);
}

static void double_case(const char *name, uint32_t ctrl) {
  if (!recover() || !start_read(1)) return;
  sie_clear();
  dp_fill(BUF(0), 0xee, 128);
  intep_config(0, dev_addr, EP_IN, false, BUF(0), 0, ctrl);
  uint32_t tog = tog_in;
  usbh_dpram->int_ep_buffer_ctrl[0].ctrl = (64 | tog) | BC1(64 | (tog ^ BC_PID1));
  busy_wait_at_least_cycles(12);
  usbh_dpram->int_ep_buffer_ctrl[0].ctrl |= BC_AVAIL | BC1(BC_AVAIL);
  say("-- %s", name);
  intep_enable(0, true);
  // First leave both as armed, then re-arm only buffer 0 as often as it completes.
  for (int step = 0; step < 4; step++) {
    busy_wait_us(5000);
    say("  step %d: i1=%s BUFF_STATUS=%lx CPU_SHOULD_HANDLE=%lx data b0 %02x, b0+64 %02x", step,
        bc_str(usbh_dpram->int_ep_buffer_ctrl[0].ctrl), (unsigned long)usb_hw->buf_status,
        (unsigned long)usb_hw->buf_cpu_should_handle, DPRAM[BUF(0)], DPRAM[BUF(0) + 64]);
    usb_hw->buf_status = ~0u;
    if (!(HALF(0, 0) & BC_AVAIL)) {
      tog ^= BC_PID1;
      HALF(0, 0) = 64 | tog;
      busy_wait_at_least_cycles(12);
      HALF(0, 0) = 64 | tog | BC_AVAIL;
    }
  }
  all_off();
}

int main(void) {
  if (!probe_init()) probe_finish();
  for (uint i = 0; i < 512; i++) block[i] = 0x30 + i / 64;
  uint8_t cbw[31];
  for (uint b = 0; b < 2; b++) {
    make_rw10(cbw, true, LBA + b, 1);
    if (bulk_out(cbw, 31) || bulk_out(block, 512) || bot_status()) say("marker write FAIL");
  }

  say("== Q7 data on one interrupt endpoint");
  read_case("IN, interval field 0, SOF on", 0, true, false);
  read_case("IN, interval field 1", 1, true, false);
  read_case("IN, interval field 3", 3, true, false);
  read_case("IN, interval field 9", 9, true, false);
  read_case("IN, interval field 0, SOF_EN off", 0, false, false);
  read_case("IN, interval field 0, EPX busy with control transfers", 0, true, true);
  write_case("OUT on interrupt endpoint 1", 0, W_ALONE);
  write_case("OUT on interrupt endpoint 2", 1, W_ALONE);
  write_case("OUT on interrupt endpoint 1, CSW read NAKed on EPX", 0, W_EPX_NAKED);
  write_case("OUT on interrupt endpoint 1, CSW read NAKed on endpoint 2", 0, W_INT_NAKED);

  say("== Q7 NAKed endpoints");
  nak_case("one int endpoint, interval 0", 1, 0, 0, false, true, 0);
  nak_case("one int endpoint, interval 0, SOF_EN off", 1, 0, 0, false, false, 0);
  nak_case("two int endpoints, intervals 0 and 0", 2, 0, 0, false, true, 0);
  nak_case("two int endpoints, intervals 0 and 3", 2, 0, 3, false, true, 0);
  say("== Q7 double-buffered interrupt endpoint");
  double_case("DOUBLE_BUFFERED, interrupt per buffer",
              EP_CTRL_DOUBLE_BUFFERED_BITS | EP_CTRL_INTERRUPT_PER_BUFFER);
  double_case("DOUBLE_BUFFERED, interrupt per pair",
              EP_CTRL_DOUBLE_BUFFERED_BITS | EP_CTRL_INTERRUPT_PER_DOUBLE_BUFFER);

  recover();
  probe_finish();
}
