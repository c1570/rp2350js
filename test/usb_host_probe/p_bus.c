// Bus state: connect detection and SPEED (Q13), RESET_BUS (Q1), and the frame counter.
#include "hardware/structs/sio.h"
#include "host.h"

static uint32_t phy(void) { return usb_hw->phy_direct & PHY_MASK; }
static const char *line_name(uint32_t p) {
  static const char *const n[] = {"SE0", "J", "K", "SE1"};
  return n[(p >> 17) & 3];
}
static uint32_t pins(void) { return (sio_hw->gpio_hi_in >> 24) & 3; }

// Logs every change of line state, SPEED and HOST_CONN_DIS for `ms` after `t0`.
static void watch(const char *what, uint32_t t0, uint32_t ms) {
  struct { uint32_t t; uint8_t line, pins, spd, conn, susp; } ev[24];
  uint n = 0, changes = 0;
  uint32_t prev = ~0u;
  while (now() - t0 < us_to_cyc(ms * 1000)) {
    uint32_t l = phy(), s = speed(), c = usb_hw->intr & 1, g = pins();
    uint32_t z = (usb_hw->sie_status >> 4) & 1;
    uint32_t key = l | s << 1 | c << 3 | g << 4 | z << 6;
    if (key == prev) continue;
    changes++;
    if (n < count_of(ev)) {
      ev[n].t = now() - t0, ev[n].line = l >> 17, ev[n].pins = g, ev[n].spd = s, ev[n].conn = c, ev[n].susp = z;
      n++;
    }
    prev = key;
  }
  say("%s: %u changes in %lu ms", what, changes, (unsigned long)ms);
  for (uint i = 0; i < n && i < 12; i++)
    say("  +%s us: phy=%s speed=%u conn_dis=%u suspended=%u", fus(ev[i].t),
        line_name((uint32_t)ev[i].line << 17), ev[i].spd, ev[i].conn, ev[i].susp);
}

#define HOST_EN (USB_MAIN_CTRL_CONTROLLER_EN_BITS | USB_MAIN_CTRL_HOST_NDEVICE_BITS)
#define QUIET (USB_SIE_CTRL_EP0_INT_1BUF_BITS)
#define PD USB_SIE_CTRL_PULLDOWN_EN_BITS

static void ack_speed(void) { usb_hw->sie_status = USB_SIE_STATUS_SPEED_BITS; }

static void connect_tests(void) {
  uint32_t t0;
  say("== Q13 connect detection");

  controller_reset();
  usb_hw->main_ctrl = HOST_EN;
  t0 = now();
  usb_hw->sie_ctrl = QUIET;
  watch("A1 CONTROLLER_EN, no pull-downs", t0, 400);
  t0 = now();
  usb_hw->sie_ctrl = QUIET | PD;
  watch("A2 then PULLDOWN_EN", t0, 400);

  controller_reset();
  usb_hw->main_ctrl = USB_MAIN_CTRL_HOST_NDEVICE_BITS;
  t0 = now();
  usb_hw->sie_ctrl = QUIET | PD;
  watch("B1 PULLDOWN_EN, controller disabled", t0, 400);
  t0 = now();
  usb_hw->main_ctrl = HOST_EN;
  watch("B2 then CONTROLLER_EN", t0, 400);

  controller_reset();
  busy_wait_ms(600);
  t0 = now();
  usb_hw->main_ctrl = HOST_EN;
  usb_hw->sie_ctrl = QUIET | PD;
  watch("C both, 600 ms after block reset", t0, 400);

  // D and E start from a connected, running bus.
  host_init();
  ack_speed();
  t0 = now();
  usb_hw->main_ctrl = USB_MAIN_CTRL_HOST_NDEVICE_BITS;
  watch("D1 SOFs running, then CONTROLLER_EN=0", t0, 300);
  ack_speed();
  t0 = now();
  usb_hw->main_ctrl = HOST_EN;
  watch("D2 CONTROLLER_EN=1 again", t0, 400);

  host_init();
  ack_speed();
  t0 = now();
  usb_hw->sie_ctrl = QUIET | SOF_BITS;
  watch("E1 SOFs running, then PULLDOWN_EN=0", t0, 300);
  ack_speed();
  t0 = now();
  usb_hw->sie_ctrl = QUIET | SOF_BITS | PD;
  watch("E2 PULLDOWN_EN=1 again", t0, 400);

  // Lines while the block is held in reset, seen through SIO.
  reset_block_num(RESET_USBCTRL);
  busy_wait_ms(5);
  say("F block held in reset: sio_dm:dp=%lu%lu", (unsigned long)(pins() >> 1),
      (unsigned long)(pins() & 1));
  unreset_block_num_wait_blocking(RESET_USBCTRL);
  busy_wait_ms(1);
  say("F block out of reset, MAIN_CTRL=%08lx: phy=%s sio_dm:dp=%lu%lu",
      (unsigned long)usb_hw->main_ctrl, line_name(phy()), (unsigned long)(pins() >> 1),
      (unsigned long)(pins() & 1));
}

// Does the controller itself drive SE0 when enabled or on connect? SOFs are off, so any
// activity on the lines is worth seeing.
static void enable_sniff(bool sof) {
  controller_reset();
  busy_wait_ms(20);
  usb_hw->main_ctrl = USB_MAIN_CTRL_HOST_NDEVICE_BITS;  // PHY out of isolation
  busy_wait_ms(20);
  rec_start(REC_LINES);
  uint32_t t0 = now();
  usb_hw->main_ctrl = HOST_EN;
  usb_hw->sie_ctrl = QUIET | PD | (sof ? SOF_BITS : 0);
  busy_wait_ms(400);
  uint32_t spd = speed();
  rec_stop();
  uint32_t longest = 0;
  for (uint i = 0; i < n_bursts; i++) longest = MAX(longest, bursts[i].se0);
  say("G enable with SOF %s: speed=%lu, %lu bursts in 400 ms, longest SE0 %s us", sof ? "on" : "off",
      (unsigned long)spd, (unsigned long)n_bursts, fus(longest));
  dump_bursts(t0, 4);
}

// One RESET_BUS with the device at address 1.
static void reset_bus(const char *what, int mode, bool sof) {
  if (!recover()) return;
  set_sof(sof);
  busy_wait_ms(2);
  bool before1 = answers(1, 4), before0 = answers(0, 4);
  say("== Q1 %s (SOF %s); before: addr1=%d addr0=%d", what, sof ? "on" : "off", before1, before0);
  sie_clear();
  usb_hw->sie_status = USB_SIE_STATUS_SPEED_BITS;
  busy_wait_ms(2);
  uint32_t status0 = usb_hw->sie_status, intr0 = usb_hw->intr;
  rec_start(mode);
  uint32_t t0 = now();
  usb_hw->sie_ctrl = sie_base | USB_SIE_CTRL_RESET_BUS_BITS;
  uint32_t first = usb_hw->sie_ctrl, cleared = 0;
  while (now() - t0 < us_to_cyc(100000)) {
    if (!cleared && !(usb_hw->sie_ctrl & USB_SIE_CTRL_RESET_BUS_BITS)) cleared = now() - t0;
  }
  rec_stop();
  say("  SIE_CTRL just after write=%05lx, RESET_BUS cleared after %s us (0 = never)",
      (unsigned long)first, fus(cleared));
  say("  SIE_STATUS before=%s after=%s", sie_str(status0), sie_str(usb_hw->sie_status));
  say("  INTR before=%05lx after=%05lx", (unsigned long)intr0, (unsigned long)usb_hw->intr);
  if (mode == REC_REGS) {
    dump_regs(t0);
  } else {
    uint32_t longest = 0, at = 0;
    for (uint i = 0; i < n_bursts; i++)
      if (bursts[i].se0 > longest) longest = bursts[i].se0, at = i;
    if (n_bursts)
      say("  lines: longest SE0 %s us, burst starting +%s us, len %s us", fus(longest),
          fus(bursts[at].start - t0), fus(bursts[at].len));
    dump_bursts(t0, 4);
  }
  busy_wait_ms(20);
  usb_hw->sie_ctrl = sie_base;
  bool a1 = answers(1, 4), a0 = answers(0, 4);
  say("  after: addr1=%d addr0=%d", a1, a0);
  set_sof(true);
}

// Stops SOFs on a running bus, then tries ways of getting it going again.
static void suspend_tests(void) {
  say("== SOF_EN off and on (suspend)");
  static const uint32_t off_ms[] = {2, 5, 20, 500};
  for (uint k = 0; k < count_of(off_ms); k++) {
    if (!recover()) return;
    ack_speed();
    uint32_t t0 = now();
    set_sof(false);
    say("SOF off for %lu ms", (unsigned long)off_ms[k]);
    watch("  off", t0, off_ms[k]);
    ack_speed();
    uint32_t f0 = usb_hw->sof_rd;
    t0 = now();
    set_sof(true);
    watch("  on again", t0, 60);
    uint32_t f1 = usb_hw->sof_rd;
    say("  SOF_RD advanced by %lu in 60 ms", (unsigned long)((f1 - f0) & 0x7ff));
    rec_start(REC_LINES);
    put_setup(0x80, 6, 0x0100, 0, 8);
    say("  before SETUP: line=%s speed=%lu CONN_DIS pending=%lu", line_name(phy()),
        (unsigned long)speed(), (unsigned long)(usb_hw->intr & 1));
    ack_speed();
    int r1 = setup_stage(1);
    busy_wait_ms(3);
    rec_stop();
    say("  after SETUP: speed=%lu CONN_DIS pending=%lu", (unsigned long)speed(),
        (unsigned long)(usb_hw->intr & 1));
    uint32_t longest = 0;
    for (uint i = 0; i < n_bursts; i++) longest = MAX(longest, bursts[i].len);
    say("  SETUP to addr1: %s; lines: %lu bursts, longest %s us; then %s", xname(r1),
        (unsigned long)n_bursts, fus(longest), sie_str(usb_hw->sie_status));
    int r2 = setup_stage(1);
    busy_wait_ms(3);
    f0 = usb_hw->sof_rd;
    busy_wait_ms(5);
    say("  second SETUP: %s; SOF_RD advanced by %lu in 5 ms; speed=%lu", xname(r2),
        (unsigned long)((usb_hw->sof_rd - f0) & 0x7ff), (unsigned long)speed());
  }
}

// Whether a bus reset raises HOST_CONN_DIS at its end too, and whether the controller
// follows it with its own connect reset.
static void reset_bus_followup(void) {
  if (!recover()) return;
  say("== Q1 RESET_BUS follow-up (SOF on)");
  ack_speed();
  uint32_t t0 = now();
  usb_hw->sie_ctrl = sie_base | USB_SIE_CTRL_RESET_BUS_BITS;
  watch("  first 10 ms", t0, 10);
  ack_speed();
  say("  CONN_DIS acknowledged during the reset: INTR=%05lx", (unsigned long)usb_hw->intr);
  watch("  next 390 ms (times from the RESET_BUS write)", t0, 400);

  if (!recover()) return;
  rec_start(REC_LINES);
  usb_hw->sie_ctrl = sie_base | USB_SIE_CTRL_RESET_BUS_BITS;
  busy_wait_ms(500);
  rec_stop();
  uint32_t resets = 0;
  for (uint i = 0; i < n_bursts; i++)
    if (bursts[i].se0 > us_to_cyc(10)) resets++;
  say("  500 ms of lines after RESET_BUS: %lu bursts, of which SE0 longer than 10 us: %lu",
      (unsigned long)n_bursts, (unsigned long)resets);
}

static void frame_counter(void) {
  if (!recover()) return;
  say("== SOF_RD");
  static uint32_t t[2200];
  static uint16_t v[2200];
  uint32_t prev = usb_hw->sof_rd;
  for (uint i = 0; i < count_of(t);) {
    uint32_t f = usb_hw->sof_rd;
    if (f != prev) t[i] = now(), v[i] = f, i++, prev = f;
  }
  uint32_t lo = ~0u, hi = 0, odd = 0, wraps = 0;
  for (uint i = 1; i < count_of(t); i++) {
    uint32_t d = t[i] - t[i - 1];
    lo = MIN(lo, d), hi = MAX(hi, d);
    if (v[i] != ((v[i - 1] + 1) & 0x7ff)) odd++;
    if (v[i] < v[i - 1]) wraps++, say("  wrap %u -> %u", v[i - 1], v[i]);
  }
  say("  %u steps: spacing min %s max %s us (core poll), steps other than +1 mod 2048: %lu",
      (unsigned)count_of(t) - 1, fus(lo), fus(hi), (unsigned long)odd);
  say("  total for %u steps: %s us", (unsigned)count_of(t) - 1,
      fus(t[count_of(t) - 1] - t[0]));

  rec_start(REC_LINES);
  uint32_t t0 = now();
  busy_wait_us(10500);
  rec_stop();
  dump_bursts(t0, 6);

  uint32_t a = usb_hw->sof_rd;
  set_sof(false);
  busy_wait_ms(5);
  uint32_t b = usb_hw->sof_rd;
  busy_wait_ms(5);
  uint32_t c = usb_hw->sof_rd;
  set_sof(true);
  uint32_t d = usb_hw->sof_rd;
  busy_wait_us(3000);
  uint32_t e = usb_hw->sof_rd;
  say("  SOF_EN off: SOF_RD %lu -> %lu after 5 ms -> %lu after 10 ms; on: %lu -> %lu after 3 ms",
      (unsigned long)a, (unsigned long)b, (unsigned long)c, (unsigned long)d, (unsigned long)e);
  if (!recover()) return;
  uint32_t prev2 = usb_hw->sof_rd;
  usb_hw->sof_wr = 1000;
  uint32_t t1 = now();
  struct { uint32_t t, v; } step[5];
  uint n = 0;
  while (n < count_of(step) && now() - t1 < us_to_cyc(10000)) {
    uint32_t x = usb_hw->sof_rd;
    if (x != prev2) step[n].t = now() - t1, step[n].v = x, n++, prev2 = x;
  }
  say("  SOF_WR=1000 with SOFs running, following SOF_RD changes:");
  for (uint i = 0; i < n; i++) say("    +%s us: %lu", fus(step[i].t), (unsigned long)step[i].v);
}

int main(void) {
  if (!probe_init()) probe_finish();
  connect_tests();
  enable_sniff(false);
  enable_sniff(true);
  reset_bus("RESET_BUS, registers", REC_REGS, true);
  reset_bus("RESET_BUS, lines", REC_LINES, true);
  reset_bus("RESET_BUS, lines", REC_LINES, false);
  reset_bus_followup();
  suspend_tests();
  frame_counter();
  probe_finish();
}
