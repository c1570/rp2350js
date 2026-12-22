// Transaction durations on EPX, back-to-back bulk packets in double-buffered transfers,
// and the retry spacing after a NAK. Writes blocks ZERO_LBA.. and ONES_LBA.. of the stick.
//
// Durations run from the START_TRANS write to TRANS_COMPLETE seen by a polling loop.
// Every timed transaction starts 20..620 us into a frame, so none is held back for the
// next SOF.
#include <stdlib.h>
#include "host.h"

#define ZERO_LBA 3000
#define ONES_LBA 3100
#define BLOCKS 18
#define MAX_SAMPLES 320

typedef struct { uint32_t d[MAX_SAMPLES]; uint32_t n; } set_t;
static set_t clean, naked;
static uint32_t failures, seq;

static int compare_u32(const void *a, const void *b) {
  uint32_t x = *(const uint32_t *)a, y = *(const uint32_t *)b;
  return x < y ? -1 : x > y;
}
static void print_set(const char *what, const char *which, set_t *s) {
  if (!s->n) return;
  qsort(s->d, s->n, 4, compare_u32);
  say("  %-28s %-7s n=%3lu min %s median %s max %s", what, which, (unsigned long)s->n,
      fus(s->d[0]), fus(s->d[s->n / 2]), fus(s->d[s->n - 1]));
}
static void begin(void) { clean.n = naked.n = failures = 0; }
static void report(const char *what) {
  print_set(what, "no NAK", &clean);
  print_set(what, "NAKed", &naked);
  if (failures) say("  %s: %lu transactions failed FAIL", what, (unsigned long)failures);
}

// Waits for the next frame and then for a varying part of it.
static void frame_offset(void) {
  uint32_t f = usb_hw->sof_rd, t = now();
  while (usb_hw->sof_rd == f && now() - t < us_to_cyc(3000)) {}
  wait_cyc(us_to_cyc(20 + seq++ * 37 % 600));
}

// Starts the prepared transaction and files its duration.
static bool __not_in_flash_func(timed)(uint32_t flags) {
  frame_offset();
  uint32_t t0 = sie_start(flags), status;
  do status = usb_hw->sie_status;
  while (!(status & SIE_END) && now() - t0 < us_to_cyc(500000));
  uint32_t d = now() - t0;
  if (!(status & USB_SIE_STATUS_TRANS_COMPLETE_BITS) || (status & (SIE_END & ~USB_SIE_STATUS_TRANS_COMPLETE_BITS))) {
    hw_set_bits(&usb_hw->sie_ctrl, USB_SIE_CTRL_STOP_TRANS_BITS);
    failures++;
    return false;
  }
  set_t *s = status & USB_SIE_STATUS_NAK_REC_BITS ? &naked : &clean;
  if (s->n < MAX_SAMPLES) s->d[s->n++] = d;
  return true;
}

// Prepares one single-buffered packet with LAST.
static void prepare(uint ep, bool out, uint32_t pid, uint len) {
  sie_clear();
  usb_hw->dev_addr_ctrl = dev_addr | (ep << USB_ADDR_ENDP_ENDPOINT_LSB);
  epx_ctrl(EPX_BUF, EP_CTRL_INTERRUPT_PER_BUFFER);
  bc_arm(&usbh_dpram->epx_buf_ctrl, len | pid | BC_LAST | BC_AVAIL | (out ? BC_FULL : 0));
}

static void setup_and_control_in(uint len, uint32_t data_delay_us, const char *what) {
  begin();
  for (int i = 0; i < 110; i++) {
    put_setup(0x80, 6, 0x0100, 0, len);
    if (setup_stage(dev_addr) != X_OK) { failures++; continue; }
    busy_wait_us(data_delay_us);
    prepare(0, false, BC_PID1, 64);
    if (!timed(USB_SIE_CTRL_RECEIVE_DATA_BITS)) continue;
    epx_packet(dev_addr, 0, true, BC_PID1, 0, 100000);
  }
  report(what);
}

static void setups(void) {
  begin();
  for (int i = 0; i < 150; i++) {
    put_setup(0x80, 6, 0x0100, 0, 8);
    sie_clear();
    usb_hw->dev_addr_ctrl = dev_addr;
    timed(USB_SIE_CTRL_SEND_SETUP_BITS);
  }
  report("SETUP");
}

// 64-byte IN packets: the data phase of single-block reads.
static bool bulk_in_64(uint32_t lba, const char *what) {
  begin();
  uint8_t cbw[31];
  for (int b = 0; b < BLOCKS; b++) {
    make_rw10(cbw, false, lba + b, 1);
    if (bulk_out(cbw, 31) != X_OK) return false;
    for (int p = 0; p < 8; p++) {
      prepare(EP_IN, false, tog_in, 64);
      if (!timed(USB_SIE_CTRL_RECEIVE_DATA_BITS)) return false;
      tog_in ^= BC_PID1;
    }
    if (bot_status() != 0) return false;
  }
  report(what);
  return true;
}

// 64-byte OUT packets: the data phase of one multi-block write.
static bool bulk_out_64(uint32_t lba, uint8_t fill, const char *what) {
  begin();
  uint8_t cbw[31];
  make_rw10(cbw, true, lba, BLOCKS);
  if (bulk_out(cbw, 31) != X_OK) return false;
  dp_fill(EPX_BUF, fill, 64);
  for (int p = 0; p < BLOCKS * 8; p++) {
    prepare(EP_OUT, true, tog_out, 64);
    if (!timed(USB_SIE_CTRL_SEND_DATA_BITS)) return false;
    tog_out ^= BC_PID1;
  }
  if (bot_status() != 0) return false;
  report(what);
  return true;
}

// 31-byte OUT (a TEST UNIT READY wrapper) and the 13-byte IN that answers it.
static bool cbw_and_csw(void) {
  static set_t csw_clean, csw_naked;
  begin();
  csw_clean.n = csw_naked.n = 0;
  uint8_t cbw[31];
  for (int i = 0; i < 120; i++) {
    make_tur(cbw);
    dp_write(EPX_BUF, cbw, 31);
    prepare(EP_OUT, true, tog_out, 31);
    if (!timed(USB_SIE_CTRL_SEND_DATA_BITS)) return false;
    tog_out ^= BC_PID1;
    static set_t keep_clean, keep_naked;
    keep_clean = clean, keep_naked = naked, clean.n = naked.n = 0;
    prepare(EP_IN, false, tog_in, 64);
    if (!timed(USB_SIE_CTRL_RECEIVE_DATA_BITS)) return false;
    tog_in ^= BC_PID1;
    if (clean.n) csw_clean.d[csw_clean.n++] = clean.d[0];
    if (naked.n) csw_naked.d[csw_naked.n++] = naked.d[0];
    clean = keep_clean, naked = keep_naked;
  }
  report("OUT 31 (CBW)");
  print_set("IN 13 (CSW)", "no NAK", &csw_clean);
  print_set("IN 13 (CSW)", "NAKed", &csw_naked);
  return true;
}

// ---- The stick's own latency -------------------------------------------

// One IN packet started right after the previous transaction, timed from that one's end.
static int in_after(set_t *s, uint len) {
  uint32_t from = last_end;
  int r = epx_packet(dev_addr, EP_IN, false, tog_in, len, 2000000);
  if (r >= 0) {
    tog_in ^= BC_PID1;
    if (s->n < MAX_SAMPLES) s->d[s->n++] = last_end - from;
  }
  return r;
}

static bool stick_latency(void) {
  static set_t first_data, read_csw, write_csw;
  first_data.n = read_csw.n = write_csw.n = 0;
  uint8_t cbw[31], block[512];
  memset(block, 0x5a, sizeof block);
  for (int i = 0; i < 120; i++) {
    make_rw10(cbw, false, ZERO_LBA + i % BLOCKS, 1);
    if (bulk_out(cbw, 31) != X_OK) return false;
    if (in_after(&first_data, 64) != 64 || bulk_in(NULL, 448) != 448) return false;
    if (in_after(&read_csw, 64) != 13) return false;
    make_rw10(cbw, true, ZERO_LBA + 40 + i % BLOCKS, 1);
    if (bulk_out(cbw, 31) != X_OK || bulk_out(block, 512) != X_OK) return false;
    if (in_after(&write_csw, 64) != 13) return false;
  }
  print_set("CBW sent -> first data in", "", &first_data);
  print_set("data read -> CSW in", "", &read_csw);
  print_set("data written -> CSW in", "", &write_csw);
  return true;
}

// ---- Back-to-back packets ----------------------------------------------

#define STREAM (BLOCKS * 8)
#define HALF(i) (((volatile uint16_t *)&usbh_dpram->epx_buf_ctrl)[i])
static uint32_t stream_t[STREAM];
static uint16_t stream_frame[STREAM];
static uint8_t stream_nak[STREAM];

// One START_TRANS for the whole data phase; each half is re-armed as it completes.
static bool stream(bool out, uint32_t lba, uint8_t fill, const char *what) {
  uint8_t cbw[31];
  make_rw10(cbw, out, lba, BLOCKS);
  if (bulk_out(cbw, 31) != X_OK) return false;
  if (!out) busy_wait_ms(5);
  dp_fill(EPX_BUF, fill, 128);
  uint32_t first = out ? tog_out : tog_in;
#define PACKET(k) (64 | ((k) & 1 ? first ^ BC_PID1 : first) | BC_AVAIL | \
                   ((k) == STREAM - 1 ? BC_LAST : 0) | (out ? BC_FULL : 0))
  sie_clear();
  usb_hw->dev_addr_ctrl = dev_addr | ((out ? EP_OUT : EP_IN) << USB_ADDR_ENDP_ENDPOINT_LSB);
  epx_ctrl(EPX_BUF, EP_CTRL_DOUBLE_BUFFERED_BITS | EP_CTRL_INTERRUPT_PER_BUFFER);
  bc_arm(&usbh_dpram->epx_buf_ctrl, PACKET(0) | BC1(PACKET(1)));
  frame_offset();
  uint32_t t0 = sie_start(out ? USB_SIE_CTRL_SEND_DATA_BITS : USB_SIE_CTRL_RECEIVE_DATA_BITS);
  uint k = 0;
  while (k < STREAM) {
    uint h = k & 1;
    while ((HALF(h) & BC_AVAIL) && now() - t0 < us_to_cyc(2000000)) {}
    if (HALF(h) & BC_AVAIL) break;
    stream_t[k] = now();
    stream_frame[k] = usb_hw->sof_rd;
    stream_nak[k] = (usb_hw->sie_status & USB_SIE_STATUS_NAK_REC_BITS) != 0;
    hw_clear_bits(&usb_hw->sie_status, USB_SIE_STATUS_NAK_REC_BITS);
    usb_hw->buf_status = 1;
    if (k + 2 < STREAM) {
      uint32_t v = PACKET(k + 2);
      HALF(h) = v & ~BC_AVAIL;
      busy_wait_at_least_cycles(12);
      HALF(h) = v;
    }
    k++;
  }
  if (k < STREAM) {
    say("  %s: stopped after %u packets, %s FAIL", what, k, sie_str(usb_hw->sie_status));
    return false;
  }
  if (out) tog_out = first;  // an even number of packets
  else tog_in = first;
  if (bot_status() != 0) return false;

  begin();
  for (uint i = 1; i < STREAM; i++) {
    set_t *s = stream_nak[i] ? &naked : &clean;
    s->d[s->n++] = stream_t[i] - stream_t[i - 1];
  }
  print_set(what, "no NAK", &clean);
  print_set(what, "NAKed", &naked);
  // Packets completed per frame, over the frames between the first and the last one.
  uint hist[25] = {0}, frames = 0, run = 0;
  uint16_t f = stream_frame[0];
  bool whole = false;
  for (uint i = 0; i < STREAM; i++) {
    if (stream_frame[i] == f) { run++; continue; }
    if (whole) hist[MIN(run, 24u)]++, frames++;
    for (uint16_t g = (f + 1) & 0x7ff; g != stream_frame[i]; g = (g + 1) & 0x7ff)
      hist[0]++, frames++;
    whole = true;
    f = stream_frame[i];
    run = 1;
  }
  char line[140];
  int len = 0;
  for (int i = 0; i <= 24; i++)
    if (hist[i]) len += snprintf(line + len, sizeof line - len, " %u:%u", i, hist[i]);
  say("  %-28s %u whole frames, packets per frame (count:frames):%s; %s us for %u packets", what,
      frames, len ? line : " -", fus(stream_t[STREAM - 1] - t0), STREAM);
  return true;
}

// ---- NAK retry spacing --------------------------------------------------

static void spacing_of_bursts(uint32_t delay_fs) {
  // Token and handshake make one burst; anything shorter than a token is noise.
  static set_t gaps;
  gaps.n = 0;
  uint32_t prev = 0;
  bool have = false;
  for (uint32_t i = 0; i < n_bursts; i++) {
    if (bursts[i].len < us_to_cyc(2)) continue;
    if (have && gaps.n < MAX_SAMPLES) gaps.d[gaps.n++] = bursts[i].start - prev;
    prev = bursts[i].start;
    have = true;
  }
  char what[32];
  snprintf(what, sizeof what, "DELAY_FS %lu", (unsigned long)delay_fs);
  if (!gaps.n) say("  %s: fewer than two bursts", what);
  print_set(what, "spacing", &gaps);
}

static const uint32_t delays[] = {1, 4, 16, 64, 255, 1023};

static void nak_spacing(void) {
  uint32_t reset_value = usb_hw->nak_poll;
  say("-- NAK_POLL reads %08lx before any write", (unsigned long)reset_value);
  say("-- bulk IN with no command outstanding on EPX, SOF off, 8 ms window");
  for (uint i = 0; i < count_of(delays); i++) {
    usb_hw->nak_poll = (delays[i] << 16) | (reset_value & 0xffff);
    set_sof(false);
    prepare(EP_IN, false, tog_in, 64);
    sie_start(USB_SIE_CTRL_RECEIVE_DATA_BITS);
    busy_wait_us(200);
    rec_start(REC_LINES);
    busy_wait_ms(8);
    rec_stop();
    hw_set_bits(&usb_hw->sie_ctrl, USB_SIE_CTRL_STOP_TRANS_BITS);
    usbh_dpram->epx_buf_ctrl = 0;
    set_sof(true);
    spacing_of_bursts(delays[i]);
    busy_wait_ms(2);
  }
  say("-- the same on an interrupt endpoint (interval 0), SOF off, 8 ms window");
  for (uint i = 0; i < count_of(delays); i++) {
    usb_hw->nak_poll = (delays[i] << 16) | (reset_value & 0xffff);
    set_sof(false);
    sie_clear();
    intep_config(0, dev_addr, EP_IN, false, 0x200, 0, EP_CTRL_INTERRUPT_PER_BUFFER);
    bc_arm(&usbh_dpram->int_ep_buffer_ctrl[0].ctrl, 64 | tog_in | BC_AVAIL);
    rec_start(REC_LINES);
    intep_enable(0, true);
    busy_wait_ms(8);
    intep_enable(0, false);
    rec_stop();
    usbh_dpram->int_ep_buffer_ctrl[0].ctrl = 0;
    set_sof(true);
    spacing_of_bursts(delays[i]);
    busy_wait_ms(2);
  }
  usb_hw->nak_poll = reset_value;
}

static bool write_blocks(uint32_t lba, uint8_t fill) {
  uint8_t cbw[31], block[64];
  memset(block, fill, 64);
  make_rw10(cbw, true, lba, BLOCKS);
  if (bulk_out(cbw, 31) != X_OK) return false;
  for (int i = 0; i < BLOCKS * 8; i++)
    if (bulk_out(block, 64) != X_OK) return false;
  return bot_status() == 0;
}

int main(void) {
  if (!probe_init()) probe_finish();
  if (!write_blocks(ZERO_LBA, 0x00) || !write_blocks(ONES_LBA, 0xff)) {
    say("timing: preparing the blocks FAIL");
    probe_finish();
  }

  say("== single transactions, START_TRANS to TRANS_COMPLETE (us)");
  setups();
  setup_and_control_in(8, 2000, "IN 8 (data after 2 ms)");
  setup_and_control_in(18, 2000, "IN 18 (data after 2 ms)");
  setup_and_control_in(8, 0, "IN 8 (straight after SETUP)");
  setup_and_control_in(18, 0, "IN 18 (straight after SETUP)");
  bool ok = cbw_and_csw() &&
            bulk_in_64(ZERO_LBA, "IN 64, all zeros") && bulk_in_64(ONES_LBA, "IN 64, all ones") &&
            bulk_out_64(ZERO_LBA, 0x00, "OUT 64, all zeros") &&
            bulk_out_64(ONES_LBA, 0xff, "OUT 64, all ones");

  say("== double-buffered transfers of %u packets: time between buffer completions (us)",
      STREAM);
  ok = ok && stream(false, ZERO_LBA, 0x00, "IN, all zeros") &&
       stream(false, ONES_LBA, 0x00, "IN, all ones") &&
       stream(true, ZERO_LBA, 0x00, "OUT, all zeros") &&
       stream(true, ONES_LBA, 0xff, "OUT, all ones");
  if (!ok) say("timing: a bulk transfer failed FAIL");

  say("== stick latency, 1-block READ10/WRITE10, from one transaction's end to the next's (us)");
  if (ok && recover()) ok = stick_latency();
  if (!ok) say("timing: a latency transfer failed FAIL");

  say("== NAK retry spacing");
  if (recover()) nak_spacing();
  if (!bot_tur()) say("timing: device does not answer at the end FAIL");
  probe_finish();
}
