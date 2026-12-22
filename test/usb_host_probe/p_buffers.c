// Buffer semantics on EPX and interrupt endpoints: short packets without LAST (Q4),
// BUFF_STATUS without interrupt enables (Q5), buffer addresses past 4 KiB (Q8), SETUP
// combined with a data phase (Q9) and double-buffer sequencing (Q10).
#include "host.h"

#define MARK_LBA 2000  // block whose 64-byte packet k is filled with 0x30 + k
#define BUF1 (EPX_BUF + 64)

#define PER_BUF EP_CTRL_INTERRUPT_PER_BUFFER
#define PER_PAIR EP_CTRL_INTERRUPT_PER_DOUBLE_BUFFER
#define DBL EP_CTRL_DOUBLE_BUFFERED_BITS

static uint32_t t_act;

static void report(const char *what) {
  say("  %s: SIE_STATUS=%s INTR=%05lx BUFF_STATUS=%lx CPU_SHOULD_HANDLE=%lx", what,
      sie_str(usb_hw->sie_status), (unsigned long)usb_hw->intr, (unsigned long)usb_hw->buf_status,
      (unsigned long)usb_hw->buf_cpu_should_handle);
  say("  %s: epx=%s i1=%s", what, bc_str(usbh_dpram->epx_buf_ctrl),
      half_str(usbh_dpram->int_ep_buffer_ctrl[0].ctrl));
}

static void stop_all(void) {
  hw_set_bits(&usb_hw->sie_ctrl, USB_SIE_CTRL_STOP_TRANS_BITS);
  usb_hw->int_ep_ctrl = 0;
  usbh_dpram->epx_buf_ctrl = 0;
  usbh_dpram->int_ep_buffer_ctrl[0].ctrl = 0;
}

static void start(uint ep, uint32_t flags) {
  usb_hw->dev_addr_ctrl = dev_addr | (ep << USB_ADDR_ENDP_ENDPOINT_LSB);
  t_act = sie_start(flags);
}

// Puts the device into the data phase: of a control read, a bulk IN, or a status stage.
enum { S_DESC, S_CSW, S_DATA, S_STATUS, S_NONE };
static bool device_ready(int state) {
  if (!recover()) return false;
  uint8_t cbw[31];
  switch (state) {
    case S_DESC:
      put_setup(0x80, 6, 0x0100, 0, 64);
      return setup_stage(dev_addr) == X_OK;
    case S_STATUS:  // SET_CONFIGURATION: the status stage is a zero-length IN
      put_setup(0x00, 9, 1, 0, 0);
      return setup_stage(dev_addr) == X_OK;
    case S_CSW:
      make_tur(cbw);
      return bulk_out(cbw, 31) == X_OK;
    case S_DATA:
      make_rw10(cbw, false, MARK_LBA, 1);
      return bulk_out(cbw, 31) == X_OK;
  }
  return true;
}

// Arms EPX, starts, records registers for 3 ms and then the line activity of a repeat.
static void epx_case(const char *name, int state, uint32_t ctrl, uint32_t bc, uint ep,
                     uint32_t flags) {
  for (int pass = 0; pass < 2; pass++) {
    bool lines = pass == 1;
    if (!device_ready(state)) return;
    if (state == S_CSW || state == S_DATA) {
      busy_wait_ms(5);  // let the device prepare its answer
      bc |= tog_in | (ctrl & DBL ? BC1(tog_in ^ BC_PID1) : 0);
    }
    if (lines) set_sof(false);
    sie_clear();
    dp_fill(EPX_BUF, 0, 128);
    say("-- %s [%s]", name, lines ? "lines, SOF off" : "registers, SOF on");
    rec_start(lines ? REC_LINES : REC_REGS);
    epx_ctrl(EPX_BUF, ctrl);
    bc_arm(&usbh_dpram->epx_buf_ctrl, bc);
    start(ep, flags);
    busy_wait_ms(3);
    rec_stop();
    if (lines) {
      dump_around(t_act, 0, 6);
    } else {
      report("end state");
      dump_regs(t_act);
    }
    stop_all();
    set_sof(true);
  }
}

// The same for interrupt endpoint 1.
static void int_case(const char *name, int state, uint32_t ctrl, uint32_t bc, uint32_t offset) {
  if (!device_ready(state)) return;
  if (state == S_CSW || state == S_DATA) {
    busy_wait_ms(5);
    bc |= tog_in;
  }
  sie_clear();
  say("-- %s", name);
  rec_start(REC_REGS);
  intep_config(0, dev_addr, state == S_DESC ? 0 : EP_IN, false, offset, 0, ctrl);
  bc_arm(&usbh_dpram->int_ep_buffer_ctrl[0].ctrl, bc);
  t_act = now();
  intep_enable(0, true);
  busy_wait_ms(3);
  rec_stop();
  report("end state");
  dump_regs(t_act);
  stop_all();
}

#define A BC_AVAIL
#define IN1(len, last) ((len) | BC_PID1 | (last) | A)
#define IN2(len) (IN1(len, 0) | BC1((len) | A))
#define RX USB_SIE_CTRL_RECEIVE_DATA_BITS
#define TX USB_SIE_CTRL_SEND_DATA_BITS

static void short_packets(void) {
  say("== Q4 short IN packet, no LAST");
  epx_case("18-byte descriptor, single, 64 armed, no LAST", S_DESC, PER_BUF, IN1(64, 0), 0, RX);
  epx_case("18-byte descriptor, double, 64+64, no LAST", S_DESC, DBL | PER_BUF, IN2(64), 0, RX);
  epx_case("18-byte descriptor, double, interrupt per pair", S_DESC, DBL | PER_PAIR, IN2(64), 0,
           RX);
  epx_case("13-byte CSW, double, 64+64, no LAST", S_CSW, DBL | PER_BUF, 64 | A | BC1(64 | A),
           EP_IN, RX);
  int_case("13-byte CSW, interrupt endpoint, no LAST", S_CSW, PER_BUF, 64 | A, 0x200);
  epx_case("zero-length status, armed len 0, no LAST", S_STATUS, PER_BUF, IN1(0, 0), 0, RX);
  epx_case("zero-length status, double, len 0+0, no LAST", S_STATUS, DBL | PER_BUF, IN2(0), 0, RX);
  epx_case("zero-length status, armed len 64, no LAST", S_STATUS, PER_BUF, IN1(64, 0), 0, RX);
  epx_case("zero-length status, armed len 0, LAST", S_STATUS, PER_BUF, IN1(0, BC_LAST), 0, RX);
}

static void no_int_enables(void) {
  say("== Q5 no interrupt-enable bits in the endpoint control word");
  epx_case("short IN, LAST", S_DESC, 0, IN1(64, BC_LAST), 0, RX);
  epx_case("short IN, no LAST", S_DESC, 0, IN1(64, 0), 0, RX);
  epx_case("full 64-byte IN, LAST", S_DATA, 0, 64 | BC_LAST | A, EP_IN, RX);
  epx_case("full 64-byte IN, no LAST", S_DATA, 0, 64 | A, EP_IN, RX);
  epx_case("double, 2 full INs, LAST on buffer 1", S_DATA, DBL, 64 | A | BC1(64 | BC_LAST | A),
           EP_IN, RX);
  epx_case("double, 2 full INs, no LAST", S_DATA, DBL, 64 | A | BC1(64 | A), EP_IN, RX);
  int_case("interrupt endpoint, full IN, LAST", S_DATA, 0, 64 | BC_LAST | A, 0x200);
  int_case("interrupt endpoint, full IN, no LAST", S_DATA, 0, 64 | A, 0x200);
  say("== Q5 for comparison, with enables");
  epx_case("per buffer: 2 full INs, no LAST", S_DATA, DBL | PER_BUF, 64 | A | BC1(64 | A), EP_IN,
           RX);
  epx_case("per pair: 2 full INs, no LAST", S_DATA, DBL | PER_PAIR, 64 | A | BC1(64 | A), EP_IN,
           RX);
  epx_case("per pair: only buffer 0 armed, no LAST", S_DATA, DBL | PER_PAIR, 64 | A, EP_IN, RX);
  epx_case("per pair: only buffer 0 armed, LAST", S_DATA, DBL | PER_PAIR, 64 | BC_LAST | A, EP_IN,
           RX);
}

// OUT from the CBW's point of view: the OUT cases send a TEST UNIT READY wrapper.
static void out_case(const char *name, uint32_t ctrl, uint32_t bc_extra) {
  if (!recover()) return;
  uint8_t cbw[31];
  make_tur(cbw);
  dp_write(EPX_BUF, cbw, 31);
  sie_clear();
  say("-- %s", name);
  rec_start(REC_REGS);
  epx_ctrl(EPX_BUF, ctrl);
  bc_arm(&usbh_dpram->epx_buf_ctrl, 31 | tog_out | BC_FULL | bc_extra | A);
  start(EP_OUT, TX);
  busy_wait_ms(3);
  rec_stop();
  report("end state");
  dump_regs(t_act);
  stop_all();
}

// ---- Q8 -----------------------------------------------------------------

#define FILL 0x5e
static void fill_dpram(void) {
  for (uint i = EPX_BUF; i < 0x1000; i++) DPRAM[i] = FILL;
}

// Where in DPRAM (from 0) the given bytes are now.
static void find(const uint8_t *what, uint n) {
  uint hits = 0;
  for (uint i = 0; i + n <= 0x1000; i++) {
    uint k = 0;
    while (k < n && DPRAM[i + k] == what[k]) k++;
    if (k == n && hits++ < 4) say("    found at DPRAM 0x%03x", i);
  }
  if (!hits) say("    not found anywhere in DPRAM");
}

static void high_addresses(void) {
  say("== Q8 buffer addresses past 4 KiB");
  static const uint16_t offs[] = {0x1200, 0x2200, 0x4200, 0x8200, 0xff80};
  static const uint8_t desc[] = {0x12, 0x01, 0x10, 0x02};
  for (uint k = 0; k < count_of(offs); k++) {
    if (!device_ready(S_DESC)) return;
    fill_dpram();
    sie_clear();
    epx_ctrl(offs[k], PER_BUF);
    bc_arm(&usbh_dpram->epx_buf_ctrl, IN1(64, BC_LAST));
    start(0, RX);
    int r = sie_wait(20000);
    say("-- IN, EPX buffer address 0x%04x: %s, len %lu", offs[k], xname(r),
        (unsigned long)(usbh_dpram->epx_buf_ctrl & 0x3ff));
    find(desc, sizeof desc);
    stop_all();
  }
  for (uint k = 0; k < count_of(offs) - 1; k++) {
    if (!recover()) return;
    uint8_t cbw[31];
    make_tur(cbw);
    fill_dpram();
    dp_write(0x200, cbw, 31);  // where the address lands if it wraps
    sie_clear();
    epx_ctrl(offs[k], PER_BUF);
    bc_arm(&usbh_dpram->epx_buf_ctrl, 31 | tog_out | BC_FULL | BC_LAST | A);
    start(EP_OUT, TX);
    int r = sie_wait(20000);
    stop_all();
    if (r == X_OK) tog_out ^= BC_PID1;
    int status = r == X_OK ? bot_status() : -1;
    say("-- OUT, EPX buffer address 0x%04x with a CBW at DPRAM 0x200: %s; CSW %s (%d)", offs[k],
        xname(r), status == 0 ? "good: the device got the CBW" : "no valid answer", status);
  }

  if (!device_ready(S_DATA)) return;
  busy_wait_ms(5);
  fill_dpram();
  sie_clear();
  epx_ctrl(0xfc0, DBL | PER_BUF);
  bc_arm(&usbh_dpram->epx_buf_ctrl, 64 | tog_in | A | BC1(64 | (tog_in ^ BC_PID1) | BC_LAST | A));
  start(EP_IN, RX);
  int r = sie_wait(20000);
  say("-- double IN, EPX buffer address 0x0fc0 (buffer 1 would be at 0x1000): %s", xname(r));
  uint8_t m0[64], m1[64];
  memset(m0, 0x30, 64), memset(m1, 0x31, 64);
  say("  packet 0:"), find(m0, 64);
  say("  packet 1:"), find(m1, 64);
  say("  DPRAM 0x000..0x007: %02x %02x %02x %02x %02x %02x %02x %02x", DPRAM[0], DPRAM[1], DPRAM[2],
      DPRAM[3], DPRAM[4], DPRAM[5], DPRAM[6], DPRAM[7]);
  stop_all();

  if (!device_ready(S_DATA)) return;
  busy_wait_ms(5);
  fill_dpram();
  sie_clear();
  intep_config(0, dev_addr, EP_IN, false, 0x1200, 0, PER_BUF);
  bc_arm(&usbh_dpram->int_ep_buffer_ctrl[0].ctrl, 64 | tog_in | BC_LAST | A);
  intep_enable(0, true);
  busy_wait_ms(3);
  say("-- interrupt endpoint IN, buffer address 0x1200: buffer control %s",
      half_str(usbh_dpram->int_ep_buffer_ctrl[0].ctrl));
  find(m0, 64);
  stop_all();
}

// ---- Q9 -----------------------------------------------------------------

static void combined(const char *name, uint8_t type, uint8_t req, uint16_t value, uint16_t len,
                     uint32_t flags, uint32_t bc, uint32_t arm_after_us) {
  for (int pass = 0; pass < 2; pass++) {
    bool lines = pass == 1;
    if (!recover()) return;
    if (lines) set_sof(false);
    put_setup(type, req, value, 0, len);
    dp_fill(EPX_BUF, 0x11, 64);
    sie_clear();
    usbh_dpram->epx_buf_ctrl = 0;
    say("-- %s [%s]", name, lines ? "lines, SOF off" : "registers, SOF on");
    rec_start(lines ? REC_LINES : REC_REGS);
    epx_ctrl(EPX_BUF, PER_BUF);
    if (!arm_after_us) bc_arm(&usbh_dpram->epx_buf_ctrl, bc);
    start(0, USB_SIE_CTRL_SEND_SETUP_BITS | flags);
    if (arm_after_us) {
      busy_wait_us(arm_after_us);
      bc_arm(&usbh_dpram->epx_buf_ctrl, bc);
    }
    busy_wait_ms(3);
    rec_stop();
    if (lines) {
      dump_around(t_act, 0, 5);
    } else {
      report("end state");
      dump_regs(t_act);
    }
    stop_all();
    set_sof(true);
  }
}

// ---- Q10 ----------------------------------------------------------------

#define HALF(i) (((volatile uint16_t *)&usbh_dpram->epx_buf_ctrl)[i])

static void arm_half(uint half, uint32_t v) {
  HALF(half) = v & ~BC_AVAIL;
  busy_wait_at_least_cycles(12);
  HALF(half) = v;
}
// Buffer control for packet k of the marked block.
static uint32_t pkt(uint k) {
  return 64 | (k & 1 ? tog_in ^ BC_PID1 : tog_in) | BC_AVAIL | (k == 7 ? BC_LAST : 0);
}

// Waits up to 2 ms for one of the halves in `mask` to lose AVAILABLE; -1 if none does.
static int wait_half(uint mask) {
  uint32_t t = now();
  while (now() - t < us_to_cyc(2000)) {
    for (int h = 0; h < 2; h++)
      if ((mask & (1u << h)) && !(HALF(h) & BC_AVAIL)) return h;
  }
  return -1;
}

static void done_line(const char *what, int h) {
  if (h < 0) {
    say("  %s: nothing completes within 2 ms; epx=%s", what, bc_str(usbh_dpram->epx_buf_ctrl));
    return;
  }
  uint32_t cpu = usb_hw->buf_cpu_should_handle, bs = usb_hw->buf_status;
  say("  %s: buffer %d done (%s), its data %02x; BUFF_STATUS=%lx CPU_SHOULD_HANDLE=%lx", what, h,
      half_str(HALF(h)), DPRAM[h ? BUF1 : EPX_BUF], (unsigned long)bs, (unsigned long)cpu);
  usb_hw->buf_status = 1;
}

static bool begin_read(const char *name) {
  if (!device_ready(S_DATA)) return false;
  busy_wait_ms(5);
  sie_clear();
  dp_fill(EPX_BUF, 0, 128);
  usbh_dpram->epx_buf_ctrl = 0;
  epx_ctrl(EPX_BUF, DBL | PER_BUF);
  say("-- %s", name);
  return true;
}

static void double_buffers(void) {
  say("== Q10 double buffering, interrupt per buffer (data byte = 0x30 + packet)");

  if (begin_read("both armed; each finished half re-armed at once")) {
    arm_half(0, pkt(0)), arm_half(1, pkt(1));
    start(EP_IN, RX);
    uint armed[2] = {0, 1}, next = 2;
    for (uint n = 0; n < 8; n++) {
      int h = wait_half((armed[0] < 8 ? 1 : 0) | (armed[1] < 8 ? 2 : 0));
      done_line("step", h);
      if (h < 0) break;
      armed[h] = 8;
      if (next < 8) armed[h] = next, arm_half(h, pkt(next)), next++;
    }
    say("  SIE_STATUS=%s", sie_str(usb_hw->sie_status));
  }

  if (begin_read("only buffer 0 armed, twice; then the SEL bit")) {
    arm_half(0, pkt(0));
    start(EP_IN, RX);
    done_line("first", wait_half(1));
    arm_half(0, pkt(1));
    int h = wait_half(1);
    done_line("buffer 0 again", h);
    if (h < 0) {
      arm_half(0, pkt(1) | BC_SEL);
      done_line("buffer 0 with SEL", wait_half(1));
      bc_arm(&usbh_dpram->epx_buf_ctrl, pkt(1) | BC_SEL);
      done_line("buffer 0 with SEL, 32-bit write", wait_half(1));
      arm_half(1, pkt(2));
      done_line("after arming buffer 1 too", wait_half(3));
      done_line("and then", wait_half(1));
    }
  }

  if (begin_read("only buffer 1 armed at first")) {
    arm_half(1, pkt(0));
    start(EP_IN, RX);
    int h = wait_half(2);
    done_line("buffer 1 alone", h);
    if (h < 0) {
      arm_half(0, pkt(1));
      done_line("after arming buffer 0 too", wait_half(3));
      done_line("and then", wait_half(2));
    }
  }

  for (int sel = 0; sel < 2; sel++) {
    if (begin_read(sel ? "one buffer, then a new START with both armed and SEL"
                       : "one buffer, then a new START with both armed")) {
      arm_half(0, pkt(0) | BC_LAST);
      start(EP_IN, RX);
      done_line("first transfer", wait_half(1));
      say("  first transfer: %s", sie_str(usb_hw->sie_status));
      sie_clear();
      DPRAM[EPX_BUF] = DPRAM[BUF1] = 0;
      arm_half(0, pkt(1) | (sel ? BC_SEL : 0)), arm_half(1, pkt(2));
      start(EP_IN, RX);
      busy_wait_us(500);
      say("  second transfer after 500 us: epx=%s data b0=%02x b1=%02x CPU_SHOULD_HANDLE=%lx %s",
          bc_str(usbh_dpram->epx_buf_ctrl), DPRAM[EPX_BUF], DPRAM[BUF1],
          (unsigned long)usb_hw->buf_cpu_should_handle, sie_str(usb_hw->sie_status));
    }
  }

  // The device's first data packet is DATA<tog_in>; the buffer expects the other one.
  if (begin_read("buffer expects the wrong data toggle")) {
    sie_clear();
    arm_half(0, 64 | (tog_in ^ BC_PID1) | BC_LAST | BC_AVAIL);
    rec_start(REC_REGS);
    uint32_t t0 = now();
    start(EP_IN, RX);
    busy_wait_ms(3);
    rec_stop();
    say("  after 3 ms: epx=%s data %02x SIE_STATUS=%s INTR=%05lx", bc_str(usbh_dpram->epx_buf_ctrl),
        DPRAM[EPX_BUF], sie_str(usb_hw->sie_status), (unsigned long)usb_hw->intr);
    dump_regs(t0);
  }

  if (begin_read("both complete before BUFF_STATUS is cleared")) {
    arm_half(0, pkt(0)), arm_half(1, pkt(1));
    start(EP_IN, RX);
    busy_wait_us(1000);
    for (int i = 0; i < 3; i++) {
      say("  read %d: BUFF_STATUS=%lx CPU_SHOULD_HANDLE=%lx epx=%s", i,
          (unsigned long)usb_hw->buf_status, (unsigned long)usb_hw->buf_cpu_should_handle,
          bc_str(usbh_dpram->epx_buf_ctrl));
      usb_hw->buf_status = 1;
      busy_wait_us(5);
    }
  }
}

int main(void) {
  if (!probe_init()) probe_finish();

  static uint8_t block[512];
  for (uint i = 0; i < 512; i++) block[i] = 0x30 + i / 64;
  uint8_t cbw[31];
  make_rw10(cbw, true, MARK_LBA, 1);
  if (bulk_out(cbw, 31) || bulk_out(block, 512) || bot_status()) say("marker write FAIL");

  short_packets();
  no_int_enables();
  out_case("OUT 31, LAST, no enables", 0, BC_LAST);
  out_case("OUT 31, no LAST, no enables", 0, 0);
  out_case("OUT 31, no LAST, per buffer", PER_BUF, 0);
  high_addresses();
  say("== Q9 SETUP with a data phase in one START_TRANS");
  combined("GET_DESCRIPTOR 18 + RECEIVE_DATA", 0x80, 6, 0x0100, 18, RX, IN1(64, BC_LAST), 0);
  combined("same, buffer armed 200 us later", 0x80, 6, 0x0100, 18, RX, IN1(64, BC_LAST), 200);
  combined("SET_CONFIGURATION + RECEIVE_DATA (status)", 0x00, 9, 1, 0, RX, IN1(0, BC_LAST), 0);
  combined("SET_DESCRIPTOR 8 + SEND_DATA", 0x00, 7, 0x0100, 8, TX,
           8 | BC_PID1 | BC_FULL | BC_LAST | A, 0);
  double_buffers();

  recover();
  probe_finish();
}
