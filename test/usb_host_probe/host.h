// Register-level USB host access to a mass-storage device, and a recorder on core 1 that
// watches the bus lines or the controller registers. No TinyUSB.
//
// All timestamps are clk_sys cycles from TIMER1, which both cores can read.
#ifndef HOST_H_
#define HOST_H_

#include <string.h>
#include "hardware/clocks.h"
#include "hardware/resets.h"
#include "hardware/structs/timer.h"
#include "hardware/structs/usb.h"
#include "hardware/structs/usb_dpram.h"
#include "hardware/sync.h"
#include "pico/multicore.h"
#include "probe.h"

#define SIE_BASE (USB_SIE_CTRL_SOF_EN_BITS | USB_SIE_CTRL_KEEP_ALIVE_EN_BITS | \
                  USB_SIE_CTRL_PULLDOWN_EN_BITS | USB_SIE_CTRL_EP0_INT_1BUF_BITS)

// The SIE_CTRL bits every transaction is started with; probes drop SOF_EN from it to get
// a quiet bus.
static uint32_t sie_base = SIE_BASE;
#define SOF_BITS (USB_SIE_CTRL_SOF_EN_BITS | USB_SIE_CTRL_KEEP_ALIVE_EN_BITS)
static void set_sof(bool on) {
  sie_base = on ? SIE_BASE : SIE_BASE & ~SOF_BITS;
  usb_hw->sie_ctrl = sie_base;
}

// Write-to-clear bits of SIE_STATUS, leaving SPEED alone.
#define SIE_CLEAR 0xff0f1800u

#define BC_FULL USB_BUF_CTRL_FULL
#define BC_LAST USB_BUF_CTRL_LAST
#define BC_PID1 USB_BUF_CTRL_DATA1_PID
#define BC_SEL 0x1000u
#define BC_STALL USB_BUF_CTRL_STALL
#define BC_AVAIL USB_BUF_CTRL_AVAIL
#define BC1(half) ((uint32_t)(half) << 16)

#define DPRAM ((volatile uint8_t *)USBCTRL_DPRAM_BASE)
#define DPRAM32 ((volatile uint32_t *)USBCTRL_DPRAM_BASE)
#define EPX_BUF 0x180u

#define CYC_PER_US 150u

// DPRAM is Device memory, where the unaligned accesses of memcpy and memset fault.
static void dp_write(uint32_t off, const void *src, uint n) {
  for (uint i = 0; i < n; i++) DPRAM[off + i] = ((const uint8_t *)src)[i];
}
static void dp_read(void *dst, uint32_t off, uint n) {
  for (uint i = 0; i < n; i++) ((uint8_t *)dst)[i] = DPRAM[off + i];
}
static void dp_fill(uint32_t off, uint8_t v, uint n) {
  for (uint i = 0; i < n; i++) DPRAM[off + i] = v;
}

static inline uint32_t now(void) { return timer1_hw->timerawl; }
static inline uint32_t us_to_cyc(uint32_t us) { return us * CYC_PER_US; }
static inline void wait_cyc(uint32_t c) {
  uint32_t s = now();
  while (now() - s < c) {}
}
// Formats a cycle count as microseconds with two decimals into one of a few static buffers.
static inline const char *fus(uint32_t cyc) {
  static char buf[6][16];
  static int n;
  n = (n + 1) % 6;
  uint32_t c = cyc * 100ull / CYC_PER_US;
  snprintf(buf[n], sizeof buf[n], "%lu.%02lu", (unsigned long)(c / 100), (unsigned long)(c % 100));
  return buf[n];
}

#define say(...) log_line(__VA_ARGS__)

// ---- Decoding -----------------------------------------------------------

static const char *sie_str(uint32_t s) {
  static char buf[4][128];
  static int n;
  n = (n + 1) % 4;
  char *p = buf[n];
  static const struct { uint32_t bit; const char *name; } bits[] = {
      {1u << 31, "DSEQ"},  {1u << 30, "ACK"},   {1u << 29, "STALL"}, {1u << 28, "NAK"},
      {1u << 27, "RXTO"},  {1u << 26, "RXOVF"}, {1u << 25, "STUFF"}, {1u << 24, "CRC"},
      {1u << 23, "EPERR"}, {1u << 19, "BUSRST"}, {1u << 18, "TRANS"}, {1u << 16, "CONN"},
      {1u << 12, "SHORT"}, {1u << 11, "RESUME"}, {1u << 4, "SUSP"}};
  int len = snprintf(p, sizeof buf[0], "%08lx(spd%lu", (unsigned long)s,
                     (unsigned long)((s >> 8) & 3));
  for (uint i = 0; i < count_of(bits); i++)
    if (s & bits[i].bit) len += snprintf(p + len, sizeof buf[0] - len, " %s", bits[i].name);
  snprintf(p + len, sizeof buf[0] - len, ")");
  return p;
}

// One buffer-control half: F full, L last, D0/D1, S stall, A available, then the length.
static const char *half_str(uint32_t h) {
  static char buf[8][24];
  static int n;
  n = (n + 1) % 8;
  snprintf(buf[n], sizeof buf[0], "%c%cD%u%c%c:%lu", h & BC_FULL ? 'F' : '-',
           h & BC_LAST ? 'L' : '-', h & BC_PID1 ? 1 : 0, h & BC_STALL ? 'S' : '-',
           h & BC_AVAIL ? 'A' : '-', (unsigned long)(h & 0x3ff));
  return buf[n];
}
static const char *bc_str(uint32_t v) {
  static char buf[4][56];
  static int n;
  n = (n + 1) % 4;
  snprintf(buf[n], sizeof buf[0], "[b1 %s | b0 %s]", half_str(v >> 16), half_str(v & 0xffff));
  return buf[n];
}

// ---- Recorder on core 1 -------------------------------------------------

#define PHY_MASK (USB_USBPHY_DIRECT_RX_DP_BITS | USB_USBPHY_DIRECT_RX_DM_BITS)
#define PHY_J USB_USBPHY_DIRECT_RX_DP_BITS  // full-speed idle: D+ high, D- low

enum { REC_IDLE, REC_LINES, REC_REGS };

// A stretch of bus activity: from leaving J until the last return to it.
typedef struct { uint32_t start, len, se0, first; } burst_t;
typedef struct { uint32_t t, sie, intr, buff, ctrl, epx, int0, int1; } regev_t;

#define MAX_BURSTS 3000
#define MAX_REGEV 600
static burst_t bursts[MAX_BURSTS];
static regev_t regev[MAX_REGEV];
static volatile uint32_t n_bursts, n_regev;
static volatile int rec_request, rec_running;
static volatile uint32_t rec_gap_cyc = 120;  // J longer than this ends a burst
static volatile uint32_t rec_t0, rec_loop_max;

static void __not_in_flash_func(rec_lines)(void) {
  uint32_t start = 0, last = 0, se0_from = 0, se0_max = 0, first = 0;
  bool in = false, se0 = false;
  uint32_t n = 0, gap = rec_gap_cyc;
  while (rec_request == REC_LINES) {
    uint32_t s = usb_hw->phy_direct & PHY_MASK;
    uint32_t t = now();
    if (s == 0) {
      if (!se0) se0_from = t, se0 = true;
    } else if (se0) {
      if (t - se0_from > se0_max) se0_max = t - se0_from;
      se0 = false;
    }
    if (s != PHY_J) {
      if (!in) in = true, start = t, se0_max = 0, first = s;
      last = t;
    } else if (in && t - last > gap) {
      if (n < MAX_BURSTS) bursts[n] = (burst_t){start, last - start, se0_max, first >> 17}, n++;
      in = false;
    }
  }
  if (in && n < MAX_BURSTS) {
    uint32_t t = now();
    if (se0 && t - se0_from > se0_max) se0_max = t - se0_from;
    bursts[n] = (burst_t){start, last - start, se0_max, first >> 17}, n++;
  }
  n_bursts = n;
}

static void __not_in_flash_func(rec_regs)(void) {
  uint32_t n = 0, prev_t = now(), worst = 0;
  regev_t p = {0};
  bool have = false;
  while (rec_request == REC_REGS) {
    regev_t e;
    e.t = now();
    e.sie = usb_hw->sie_status & ~USB_SIE_STATUS_LINE_STATE_BITS;
    e.intr = usb_hw->intr & ~USB_INTR_HOST_SOF_BITS;
    e.buff = usb_hw->buf_status;
    e.ctrl = usb_hw->sie_ctrl;
    e.epx = usbh_dpram->epx_buf_ctrl;
    e.int0 = usbh_dpram->int_ep_buffer_ctrl[0].ctrl;
    e.int1 = usbh_dpram->int_ep_buffer_ctrl[1].ctrl;
    if (e.t - prev_t > worst && have) worst = e.t - prev_t;
    prev_t = e.t;
    if (!have || e.sie != p.sie || e.intr != p.intr || e.buff != p.buff || e.ctrl != p.ctrl ||
        e.epx != p.epx || e.int0 != p.int0 || e.int1 != p.int1) {
      if (n < MAX_REGEV) regev[n++] = e;
      p = e;
      have = true;
    }
  }
  n_regev = n;
  rec_loop_max = worst;
}

static void __not_in_flash_func(rec_core1)(void) {
  while (true) {
    int mode = rec_request;
    if (mode == REC_IDLE) continue;
    rec_running = mode;
    __dmb();
    if (mode == REC_LINES) rec_lines();
    else rec_regs();
    __dmb();
    rec_running = REC_IDLE;
    while (rec_request != REC_IDLE) {}
  }
}

static void rec_start(int mode) {
  rec_request = mode;
  while (rec_running != mode) {}
  wait_cyc(300);
  rec_t0 = now();
}
static void rec_stop(void) {
  rec_request = REC_IDLE;
  while (rec_running != REC_IDLE) {}
  __dmb();
}

// Prints bursts relative to t0: start, gap to the previous start, length, longest SE0.
static void dump_bursts(uint32_t t0, uint32_t max) {
  say("  lines: %lu bursts", (unsigned long)n_bursts);
  for (uint32_t i = 0; i < n_bursts && i < max; i++) {
    burst_t *b = &bursts[i];
    bool early = (int32_t)(b->start - t0) < 0;
    say("  burst %3lu at %s%s d=%s len=%s se0=%s", (unsigned long)i, early ? "-" : "",
        fus(early ? t0 - b->start : b->start - t0),
        fus(i ? b->start - bursts[i - 1].start : 0), fus(b->len), fus(b->se0));
  }
}

// Summary of the bursts around t0, with the last `before` and first `after` of them.
static void dump_around(uint32_t t0, uint32_t before, uint32_t after) {
  uint32_t i0 = 0;
  while (i0 < n_bursts && (int32_t)(bursts[i0].start - t0) < 0) i0++;
  say("  lines: %lu bursts before time 0, %lu after%s%s", (unsigned long)i0,
      (unsigned long)(n_bursts - i0), n_bursts > i0 ? ", last at +" : "",
      n_bursts > i0 ? fus(bursts[n_bursts - 1].start - t0) : "");
  for (uint32_t i = i0 > before ? i0 - before : 0; i < n_bursts && i < i0 + after; i++) {
    burst_t *b = &bursts[i];
    bool early = i < i0;
    say("  burst %3lu at %s%s d=%s len=%s se0=%s", (unsigned long)i, early ? "-" : "+",
        fus(early ? t0 - b->start : b->start - t0),
        fus(i ? b->start - bursts[i - 1].start : 0), fus(b->len), fus(b->se0));
  }
}

// Prints register changes relative to t0; only fields differing from the previous line.
static void dump_regs(uint32_t t0) {
  for (uint32_t i = 0; i < n_regev; i++) {
    regev_t *e = &regev[i], *p = i ? &regev[i - 1] : NULL;
    char line[150];
    int len = 0;
#define FIELD(f, fmt, ...) \
  if (!p || e->f != p->f) len += snprintf(line + len, sizeof line - len, " " fmt, __VA_ARGS__)
    FIELD(sie, "sie=%s", sie_str(e->sie));
    FIELD(intr, "intr=%05lx", (unsigned long)e->intr);
    FIELD(buff, "buff=%lx", (unsigned long)e->buff);
    FIELD(ctrl, "ctrl=%05lx", (unsigned long)e->ctrl);
    FIELD(epx, "epx=%s", bc_str(e->epx));
    FIELD(int0, "i1=%s", half_str(e->int0));
    FIELD(int1, "i2=%s", half_str(e->int1));
#undef FIELD
    say("  reg %s%s:%s", (int32_t)(e->t - t0) < 0 ? "-" : "+",
        fus((int32_t)(e->t - t0) < 0 ? t0 - e->t : e->t - t0), line);
  }
}

// ---- Controller and transactions ----------------------------------------

static inline uint32_t speed(void) {
  return (usb_hw->sie_status & USB_SIE_STATUS_SPEED_BITS) >> USB_SIE_STATUS_SPEED_LSB;
}

static void sie_clear(void) {
  hw_clear_bits(&usb_hw->sie_status, SIE_CLEAR);
  usb_hw->buf_status = ~0u;
  hw_clear_bits(&usb_hw->buf_status, ~0u);
}

// Writes SIE_CTRL, then START_TRANS a few cycles later. Returns the time of the latter.
static uint32_t __not_in_flash_func(sie_start)(uint32_t flags) {
  usb_hw->sie_ctrl = sie_base | flags;
  busy_wait_at_least_cycles(12);
  uint32_t t = now();
  usb_hw->sie_ctrl = sie_base | flags | USB_SIE_CTRL_START_TRANS_BITS;
  return t;
}

// Writes a buffer control word with AVAILABLE set a few cycles after the rest.
static void bc_arm(io_rw_32 *bc, uint32_t value) {
  *bc = value & ~(BC_AVAIL | BC1(BC_AVAIL));
  busy_wait_at_least_cycles(12);
  *bc = value;
}

static void epx_ctrl(uint32_t offset, uint32_t extra) {
  usbh_dpram->epx_ctrl = EP_CTRL_ENABLE_BITS | (2u << EP_CTRL_BUFFER_TYPE_LSB) | extra | offset;
}

#define SIE_END (USB_SIE_STATUS_TRANS_COMPLETE_BITS | USB_SIE_STATUS_RX_TIMEOUT_BITS | \
                 USB_SIE_STATUS_STALL_REC_BITS | USB_SIE_STATUS_DATA_SEQ_ERROR_BITS)

enum { X_OK = 0, X_TIMEOUT = -1, X_STALL = -2, X_HUNG = -3, X_SEQ = -4 };
static const char *xname(int r) {
  return r >= 0 ? "ok" : r == X_TIMEOUT ? "rx-timeout" : r == X_STALL ? "stall" :
         r == X_HUNG ? "no completion" : "data-seq";
}

static uint32_t last_start, last_end;  // times of the latest transaction

static int __not_in_flash_func(sie_wait)(uint32_t limit_us) {
  uint32_t t = now(), status;
  do {
    status = usb_hw->sie_status;
    if (status & SIE_END) {
      last_end = now();
      if (status & USB_SIE_STATUS_STALL_REC_BITS) return X_STALL;
      if (status & USB_SIE_STATUS_DATA_SEQ_ERROR_BITS) return X_SEQ;
      if (status & USB_SIE_STATUS_RX_TIMEOUT_BITS) return X_TIMEOUT;
      return X_OK;
    }
  } while (now() - t < us_to_cyc(limit_us));
  last_end = now();
  hw_set_bits(&usb_hw->sie_ctrl, USB_SIE_CTRL_STOP_TRANS_BITS);
  return X_HUNG;
}

static void put_setup(uint8_t type, uint8_t request, uint16_t value, uint16_t index,
                      uint16_t length) {
  uint8_t const p[8] = {type,          request,      value & 0xff,  value >> 8,
                        index & 0xff,  index >> 8,   length & 0xff, length >> 8};
  for (int i = 0; i < 8; i++) usbh_dpram->setup_packet[i] = p[i];
}

static uint32_t dev_addr;  // address the control and bulk helpers talk to

// One SETUP stage, without retry.
static int setup_stage(uint addr) {
  sie_clear();
  usb_hw->dev_addr_ctrl = addr;
  last_start = sie_start(USB_SIE_CTRL_SEND_SETUP_BITS);
  return sie_wait(20000);
}

// One packet on EPX, single-buffered with LAST. For IN, len is the armed length and the
// result the received length.
static int __not_in_flash_func(epx_packet)(uint addr, uint ep, bool out, uint32_t pid,
                                           uint len, uint32_t limit_us) {
  sie_clear();
  usb_hw->dev_addr_ctrl = addr | (ep << USB_ADDR_ENDP_ENDPOINT_LSB);
  epx_ctrl(EPX_BUF, EP_CTRL_INTERRUPT_PER_BUFFER);
  bc_arm(&usbh_dpram->epx_buf_ctrl, len | pid | BC_LAST | BC_AVAIL | (out ? BC_FULL : 0));
  last_start = sie_start(out ? USB_SIE_CTRL_SEND_DATA_BITS : USB_SIE_CTRL_RECEIVE_DATA_BITS);
  int r = sie_wait(limit_us);
  return r < 0 ? r : (int)(usbh_dpram->epx_buf_ctrl & 0x3ff);
}

// A control transfer; SETUP is repeated if it gets no response. Returns the number of
// data bytes or an X_ code.
static int control(uint addr, uint8_t type, uint8_t request, uint16_t value, uint16_t index,
                   void *data, uint16_t length) {
  put_setup(type, request, value, index, length);
  int r = X_TIMEOUT;
  for (int i = 0; i < 6 && r == X_TIMEOUT; i++) r = setup_stage(addr);
  if (r < 0) return r;
  bool in = type & 0x80;
  uint pid = BC_PID1, got = 0;
  while (got < length) {
    uint chunk = MIN(64u, length - got);
    if (!in) dp_write(EPX_BUF, (uint8_t *)data + got, chunk);
    r = epx_packet(addr, 0, !in, pid, chunk, 2000000);
    if (r < 0) return r;
    if (in) dp_read((uint8_t *)data + got, EPX_BUF, r);
    pid ^= BC_PID1;
    got += r;
    if (in && r < 64) break;
  }
  r = epx_packet(addr, 0, in && length, BC_PID1, 0, 2000000);
  return r < 0 ? r : (int)got;
}

static void controller_reset(void) {
  reset_block_num(RESET_USBCTRL);
  busy_wait_us(1000);
  unreset_block_num_wait_blocking(RESET_USBCTRL);
  dp_fill(0, 0, sizeof *usbh_dpram);
  usb_hw->muxing = USB_USB_MUXING_TO_PHY_BITS | USB_USB_MUXING_SOFTCON_BITS;
  usb_hw->pwr = USB_USB_PWR_VBUS_DETECT_BITS | USB_USB_PWR_VBUS_DETECT_OVERRIDE_EN_BITS;
}

static bool host_init(void) {
  controller_reset();
  usb_hw->main_ctrl = USB_MAIN_CTRL_CONTROLLER_EN_BITS | USB_MAIN_CTRL_HOST_NDEVICE_BITS;
  set_sof(true);
  uint32_t t = now();
  while (!speed() && now() - t < us_to_cyc(1000000)) {}
  busy_wait_ms(100);
  return speed() != 0;
}

// ---- Interrupt ("asynchronous") endpoints -------------------------------

// Endpoint i (0..14, shown as i+1 in the datasheet) with its data at `offset`; `interval`
// is the raw HOST_INTERRUPT_INTERVAL field. The caller arms the buffer and enables it.
static void intep_config(uint i, uint addr, uint ep, bool out, uint32_t offset, uint interval,
                         uint32_t extra) {
  usbh_dpram->int_ep_ctrl[i].ctrl = EP_CTRL_ENABLE_BITS | (2u << EP_CTRL_BUFFER_TYPE_LSB) |
                                    (interval << EP_CTRL_HOST_INTERRUPT_INTERVAL_LSB) | extra |
                                    offset;
  usb_hw->int_ep_addr_ctrl[i] = addr | (ep << USB_ADDR_ENDP1_ENDPOINT_LSB) |
                                (out ? USB_ADDR_ENDP1_INTEP_DIR_BITS : 0);
}
static void intep_enable(uint i, bool on) {
  if (on) hw_set_bits(&usb_hw->int_ep_ctrl, 2u << i);
  else hw_clear_bits(&usb_hw->int_ep_ctrl, 2u << i);
}
#define INTEP_BUFF_BIT(i, out) (1u << (2 * ((i) + 1) + ((out) ? 1 : 0)))

// Requests on the bulk endpoints' halt feature; 0x81 is bulk IN, 0x02 bulk OUT.
static int set_halt(uint8_t ep_addr, bool halt) {
  return control(dev_addr, 0x02, halt ? 3 : 1, 0, ep_addr, NULL, 0);
}

// Whether the device ACKs a SETUP sent to `addr`, in up to `tries` attempts.
static bool answers(uint addr, int tries) {
  put_setup(0x80, 6, 0x0100, 0, 8);
  while (tries--)
    if (setup_stage(addr) == X_OK) return true;
  return false;
}

// ---- Mass storage -------------------------------------------------------

#define EP_IN 1   // bulk IN 0x81
#define EP_OUT 2  // bulk OUT 0x02

static uint32_t tog_in, tog_out, bot_tag;

static int enum_step, enum_error;  // where the latest enumeration failed

static bool enumerate(void) {
  uint8_t d[18];
  int r;
#define STEP(n, expr, ok) \
  do {                    \
    r = (expr);           \
    if (!(ok)) return enum_step = n, enum_error = r, false; \
  } while (0)
  dev_addr = 0;
  STEP(1, control(0, 0x80, 6, 0x0100, 0, d, 8), r == 8);
  STEP(2, control(0, 0x00, 5, 1, 0, NULL, 0), r >= 0);
  busy_wait_ms(10);
  dev_addr = 1;
  STEP(3, control(1, 0x80, 6, 0x0100, 0, d, 18), r == 18);
  STEP(4, control(1, 0x00, 9, 1, 0, NULL, 0), r >= 0);
#undef STEP
  tog_in = tog_out = 0;
  return true;
}

// Sends len bytes to the bulk OUT endpoint, one transaction per packet.
static int bulk_out(const void *data, uint len) {
  for (uint off = 0; off < len; off += 64) {
    uint n = MIN(64u, len - off);
    dp_write(EPX_BUF, (const uint8_t *)data + off, n);
    int r = epx_packet(dev_addr, EP_OUT, true, tog_out, n, 1000000);
    if (r < 0) return r;
    tog_out ^= BC_PID1;
  }
  return X_OK;
}

static int bulk_in(void *data, uint len) {
  uint got = 0;
  while (got < len) {
    int r = epx_packet(dev_addr, EP_IN, false, tog_in, MIN(64u, len - got), 1000000);
    if (r < 0) return r;
    if (data) dp_read((uint8_t *)data + got, EPX_BUF, r);
    tog_in ^= BC_PID1;
    got += r;
    if (r < 64) break;
  }
  return got;
}

// Fills a 31-byte command block wrapper.
static void make_cbw(uint8_t *cbw, uint32_t length, bool in, const uint8_t *cdb, uint cdb_len) {
  memset(cbw, 0, 31);
  memcpy(cbw, "USBC", 4);
  bot_tag++;
  memcpy(cbw + 4, &bot_tag, 4);
  memcpy(cbw + 8, &length, 4);
  cbw[12] = in ? 0x80 : 0;
  cbw[14] = cdb_len;
  memcpy(cbw + 15, cdb, cdb_len);
}
static void make_rw10(uint8_t *cbw, bool write, uint32_t lba, uint16_t blocks) {
  uint8_t cdb[10] = {write ? 0x2a : 0x28, 0, lba >> 24, lba >> 16, lba >> 8, lba, 0,
                     blocks >> 8, blocks, 0};
  make_cbw(cbw, blocks * 512u, !write, cdb, sizeof cdb);
}
static void make_tur(uint8_t *cbw) {
  uint8_t cdb[6] = {0};
  make_cbw(cbw, 0, false, cdb, sizeof cdb);
}

// Reads the status wrapper; returns bCSWStatus or an X_ code.
static int bot_status(void) {
  uint8_t csw[64];
  int r = bulk_in(csw, 13);
  if (r < 0) return r;
  return r == 13 && !memcmp(csw, "USBS", 4) ? csw[12] : X_SEQ;
}

static bool bot_tur(void) {
  uint8_t cbw[31];
  make_tur(cbw);
  return bulk_out(cbw, 31) == X_OK && bot_status() >= 0;
}

// A controller reset makes the controller reset the bus once it reconnects, which sends
// the device back to address 0, so this recovers from any state. A device that was left
// in the middle of something can take longer to answer.
static bool recover(void) {
  for (int i = 0; i < 10; i++) {
    if (!host_init()) {
      say("host: recover attempt %d: no device", i);
      continue;
    }
    busy_wait_ms(i * 300);
    if (!enumerate()) {
      say("host: recover attempt %d: enumeration step %d: %s (%d), %s", i, enum_step,
          xname(enum_error), enum_error, sie_str(usb_hw->sie_status));
      continue;
    }
    bool t1 = bot_tur(), t2 = bot_tur();
    if (t1 && t2) return true;
    say("host: recover attempt %d: TEST UNIT READY %d %d, %s", i, t1, t2,
        sie_str(usb_hw->sie_status));
  }
  say("host: could not recover the device FAIL");
  return false;
}

static bool probe_init(void) {
  stdio_init_all();
  timer1_hw->source = TIMER_SOURCE_CLK_SYS_BITS;
  multicore_launch_core1(rec_core1);
  if (clock_get_hz(clk_sys) != CYC_PER_US * 1000000u) say("host: unexpected clk_sys FAIL");
  return recover();
}

static void probe_finish(void) {
  probe_end();
  while (true) tight_loop_contents();
}

#endif
