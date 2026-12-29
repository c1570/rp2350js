// What the HSTX puts on GPIO 12 to 19, sampled by a PIO at clk_sys while clk_hstx = clk_sys / 4:
// every half of an HSTX cycle gives two samples. Lines are "value*samples" in hex, bit 0 = GPIO 12.
#include "hardware/clocks.h"
#include "hardware/dma.h"
#include "hardware/pio.h"
#include "hardware/resets.h"
#include "hardware/structs/dma_debug.h"
#include "hardware/structs/hstx_ctrl.h"
#include "hardware/structs/hstx_fifo.h"
#include "hardware/sync.h"
#include "probe.h"

#define RAW 0x0000u
#define RAW_REPEAT 0x1000u
#define TMDS 0x2000u
#define TMDS_REPEAT 0x3000u
#define NOP 0xf000u

#define EN HSTX_CTRL_CSR_EN_BITS
#define EXPAND HSTX_CTRL_CSR_EXPAND_EN_BITS
#define CSR(div, phase, n, shift)                                                    \
  ((div) << HSTX_CTRL_CSR_CLKDIV_LSB | (phase) << HSTX_CTRL_CSR_CLKPHASE_LSB |       \
   (n) << HSTX_CTRL_CSR_N_SHIFTS_LSB | (shift) << HSTX_CTRL_CSR_SHIFT_LSB)
#define DVI (CSR(5u, 0u, 5u, 2u) | EXPAND)
#define SEL(p, n) ((p) << HSTX_CTRL_BIT0_SEL_P_LSB | (n) << HSTX_CTRL_BIT0_SEL_N_LSB)
#define INV HSTX_CTRL_BIT0_INV_BITS
#define CLK HSTX_CTRL_BIT0_CLK_BITS
#define ES(en, es, rn, rs)                                                           \
  ((en) << HSTX_CTRL_EXPAND_SHIFT_ENC_N_SHIFTS_LSB | (es) << HSTX_CTRL_EXPAND_SHIFT_ENC_SHIFT_LSB | \
   (rn) << HSTX_CTRL_EXPAND_SHIFT_RAW_N_SHIFTS_LSB | (rs) << HSTX_CTRL_EXPAND_SHIFT_RAW_SHIFT_LSB)
#define RGB332 0x00405d3au

#define CH_FEED 0
#define CH_FEED2 1
#define CH_SAMPLE 4
#define MAX_SAMPLES 32768
static uint32_t samples[MAX_SAMPLES / 4];
static uint sm;

static void hstx_reset(void) { reset_unreset_block_num_wait_blocking(RESET_HSTX); }

static void pins_default(void) {
  hstx_ctrl_hw->bit[0] = SEL(0, 1);        // lane 0
  hstx_ctrl_hw->bit[1] = SEL(0, 1) | INV;
  hstx_ctrl_hw->bit[2] = CLK;
  hstx_ctrl_hw->bit[3] = CLK | INV;
  hstx_ctrl_hw->bit[4] = SEL(20, 21);      // lane 2
  hstx_ctrl_hw->bit[5] = SEL(31, 31);
  hstx_ctrl_hw->bit[6] = SEL(10, 11);      // lane 1
  hstx_ctrl_hw->bit[7] = SEL(30, 30);
}

static void sample_start(uint count) {
  pio_sm_set_enabled(pio0, sm, false);
  pio_sm_clear_fifos(pio0, sm);
  pio_sm_restart(pio0, sm);
  dma_channel_config c = dma_channel_get_default_config(CH_SAMPLE);
  channel_config_set_read_increment(&c, false);
  channel_config_set_write_increment(&c, true);
  channel_config_set_high_priority(&c, true);
  channel_config_set_dreq(&c, pio_get_dreq(pio0, sm, false));
  dma_channel_configure(CH_SAMPLE, &c, samples, &pio0->rxf[sm], count / 4, true);
  pio_sm_set_enabled(pio0, sm, true);
}

static void sample_print(const char *name, uint count) {
  dma_channel_wait_for_finish_blocking(CH_SAMPLE);
  const uint8_t *s = (const uint8_t *)samples;
  printf("%s:", name);
  for (uint i = 0; i < count;) {
    uint n = 1;
    while (i + n < count && s[i + n] == s[i]) n++;
    printf(" %02x*%u", s[i], n);
    i += n;
  }
  printf("\n");
  stdio_flush();
}

static void feed(int ch, const uint32_t *words, uint n) {
  dma_channel_config c = dma_channel_get_default_config(ch);
  channel_config_set_dreq(&c, DREQ_HSTX);
  dma_channel_configure(ch, &c, &hstx_fifo_hw->fifo, words, n, true);
}

static void show(const char *name, uint32_t csr, uint32_t es, uint32_t et, const uint32_t *a,
                 uint na, const uint32_t *b, uint nb, uint count) {
  hstx_reset();
  pins_default();
  hstx_ctrl_hw->expand_shift = es;
  hstx_ctrl_hw->expand_tmds = et;
  hstx_ctrl_hw->csr = csr;
  feed(CH_FEED, a, na);
  busy_wait_us(2);
  uint32_t save = save_and_disable_interrupts();
  sample_start(count);
  hstx_ctrl_hw->csr = csr | EN;
  if (nb) {
    busy_wait_us(5);
    feed(CH_FEED, b, nb);
  }
  restore_interrupts(save);
  sample_print(name, count);
  printf("  STAT %03lx CSR %08lx fed %lu\n", hstx_fifo_hw->stat, hstx_ctrl_hw->csr,
         (na + nb) ? (unsigned long)(dma_hw->ch[CH_FEED].read_addr - (uintptr_t)(nb ? b : a)) / 4 : 0);
  dma_channel_abort(CH_FEED);
}
#define N(a) (a), count_of(a)
#define SHOW(name, csr, es, et, count, ...)                                           \
  do {                                                                                \
    static const uint32_t w[] = {__VA_ARGS__};                                        \
    show(name, csr, es, et, N(w), 0, 0, count);                                       \
  } while (0)

static void floating(void) {
  uint32_t up, down;
  for (int i = 12; i < 20; i++) {
    gpio_init(i);
    gpio_pull_up(i);
  }
  busy_wait_us(100);
  up = gpio_get_all() >> 12 & 0xff;
  for (int i = 12; i < 20; i++) gpio_pull_down(i);
  busy_wait_us(100);
  down = gpio_get_all() >> 12 & 0xff;
  printf("pins with pull-ups %02lx, with pull-downs %02lx\n", up, down);
  if (up != 0xff || down != 0) {
    printf("FAIL: something drives GPIO 12-19, not going on\n");
    probe_end();
    while (true) tight_loop_contents();
  }
}

static void registers(void) {
  hstx_reset();
  volatile uint32_t *r = (volatile uint32_t *)hstx_ctrl_hw;
  printf("reset values:");
  for (int i = 0; i < 11; i++) printf(" %08lx", r[i]);
  printf("\nwritable:    ");
  for (int i = 0; i < 11; i++) {
    r[i] = i ? 0xffffffff : 0xfffffffe;
    printf(" %08lx", r[i]);
  }
  hstx_reset();
  printf("\nSTAT %08lx, FIFO reads %08lx\n", hstx_fifo_hw->stat, hstx_fifo_hw->fifo);
}

static void dividers(void) {
  for (int d = 0; d < 4; d++) {
    clocks_hw->clk[clk_hstx].div = (uint32_t)d << 16;
    clocks_hw->clk[clk_peri].div = (uint32_t)d << 16;
    busy_wait_us(10);
    printf("DIV.INT %d: clk_hstx %lu kHz, clk_peri %lu kHz\n", d,
           frequency_count_khz(CLOCKS_FC0_SRC_VALUE_CLK_HSTX),
           frequency_count_khz(CLOCKS_FC0_SRC_VALUE_CLK_PERI));
  }
  clocks_hw->clk[clk_peri].div = 1u << 16;
}

static void levels(void) {
  static uint32_t w[32];
  hstx_reset();
  pins_default();
  hstx_ctrl_hw->csr = CSR(5u, 0u, 5u, 2u);
  printf("STAT after n words with EN = 0:");
  for (int i = 0; i < 11; i++) {
    printf(" %03lx", hstx_fifo_hw->stat);
    hstx_fifo_hw->fifo = i;
  }
  busy_wait_us(1);
  uint32_t s1 = hstx_fifo_hw->stat;
  hstx_fifo_hw->stat = 0x400;
  printf(" | %03lx, WOF cleared %03lx\n", s1, hstx_fifo_hw->stat);
  feed(CH_FEED, w, 32);
  busy_wait_us(2);
  printf("trigger with a full FIFO: left %lu CTDREQ %lu STAT %03lx\n",
         dma_hw->ch[CH_FEED].transfer_count, dma_debug_hw->ch[CH_FEED].dbg_ctdreq, hstx_fifo_hw->stat);
  dma_channel_abort(CH_FEED);

  hstx_reset();
  hstx_fifo_hw->fifo = 1;
  hstx_fifo_hw->fifo = 1;
  hstx_fifo_hw->fifo = 1;
  feed(CH_FEED, w, 32);
  busy_wait_us(2);
  printf("trigger with 3 words in the FIFO: left %lu CTDREQ %lu STAT %03lx\n",
         dma_hw->ch[CH_FEED].transfer_count, dma_debug_hw->ch[CH_FEED].dbg_ctdreq, hstx_fifo_hw->stat);
  dma_channel_abort(CH_FEED);

  hstx_reset();
  feed(CH_FEED, w, 32);
  busy_wait_us(2);
  feed(CH_FEED2, w, 32);
  busy_wait_us(2);
  printf("empty FIFO, channel 0, then 1: left %lu %lu CTDREQ %lu %lu STAT %03lx\n",
         dma_hw->ch[CH_FEED].transfer_count, dma_hw->ch[CH_FEED2].transfer_count,
         dma_debug_hw->ch[CH_FEED].dbg_ctdreq, dma_debug_hw->ch[CH_FEED2].dbg_ctdreq, hstx_fifo_hw->stat);
  dma_channel_abort(CH_FEED);
  dma_channel_abort(CH_FEED2);

  // Prepared but idle channel: does it collect requests?
  hstx_reset();
  dma_channel_config c = dma_channel_get_default_config(CH_FEED2);
  channel_config_set_dreq(&c, DREQ_HSTX);
  dma_channel_configure(CH_FEED2, &c, &hstx_fifo_hw->fifo, w, 5, false);
  feed(CH_FEED, w, 6);
  busy_wait_us(2);
  printf("channel 0 (6 words) with 1 idle: CTDREQ %lu %lu STAT %03lx\n",
         dma_debug_hw->ch[CH_FEED].dbg_ctdreq, dma_debug_hw->ch[CH_FEED2].dbg_ctdreq, hstx_fifo_hw->stat);
  dma_channel_start(CH_FEED2);
  busy_wait_us(2);
  printf("then 1 (5 words): left %lu CTDREQ %lu %lu STAT %03lx\n", dma_hw->ch[CH_FEED2].transfer_count,
         dma_debug_hw->ch[CH_FEED].dbg_ctdreq, dma_debug_hw->ch[CH_FEED2].dbg_ctdreq, hstx_fifo_hw->stat);
  dma_channel_abort(CH_FEED2);

  // EN toggles with words in the FIFO
  hstx_reset();
  for (int i = 0; i < 6; i++) hstx_fifo_hw->fifo = 0;
  hstx_ctrl_hw->csr = CSR(5u, 0u, 0u, 2u) | EN;  // 32 cycles per word
  hstx_ctrl_hw->csr = CSR(5u, 0u, 0u, 2u);
  busy_wait_us(1);
  uint32_t s2 = hstx_fifo_hw->stat;
  hstx_reset();
  printf("6 words, EN on and off: STAT %03lx, after a reset %03lx\n", s2, hstx_fifo_hw->stat);
}

// The FIFO level once per HSTX cycle, along with the pins (both start within some cycles).
static void level_timeline(const char *name, uint32_t csr, const uint32_t *w, uint n) {
  static uint8_t level[512];
  hstx_reset();
  pins_default();
  hstx_ctrl_hw->expand_shift = ES(4u, 8u, 1u, 0u);
  hstx_ctrl_hw->csr = csr;
  for (uint i = 0; i < n; i++) hstx_fifo_hw->fifo = w[i];
  dma_channel_config c = dma_channel_get_default_config(CH_FEED2);
  channel_config_set_transfer_data_size(&c, DMA_SIZE_8);
  channel_config_set_read_increment(&c, false);
  channel_config_set_write_increment(&c, true);
  channel_config_set_dreq(&c, DREQ_DMA_TIMER0);
  dma_hw->timer[0] = 1u << 16 | 4;
  dma_channel_configure(CH_FEED2, &c, level, &hstx_fifo_hw->stat, sizeof level, false);
  uint32_t save = save_and_disable_interrupts();
  sample_start(2048);
  dma_channel_start(CH_FEED2);
  hstx_ctrl_hw->csr = csr | EN;
  restore_interrupts(save);
  dma_channel_wait_for_finish_blocking(CH_FEED2);
  sample_print(name, 2048);
  printf("  level*HSTX cycles:");
  for (uint i = 0; i < sizeof level;) {
    uint k = 1;
    while (i + k < sizeof level && level[i + k] == level[i]) k++;
    printf(" %x*%u", level[i], k);
    i += k;
  }
  printf("\n");
}

static void latency(void) {
  // GPIO 19 marks the FIFO write; bit 0 of the word comes out on GPIO 12.
  hstx_reset();
  pins_default();
  hstx_ctrl_hw->csr = CSR(5u, 0u, 5u, 2u) | EN;
  gpio_put(19, 0);
  gpio_set_dir(19, true);
  gpio_set_function(19, GPIO_FUNC_SIO);
  busy_wait_us(1);
  uint32_t save = save_and_disable_interrupts();
  sample_start(1024);
  for (int i = 0; i < 4; i++) {
    busy_wait_at_least_cycles(97);
    sio_hw->gpio_togl = 1u << 19;
    hstx_fifo_hw->fifo = 0x3ff;
  }
  restore_interrupts(save);
  sample_print("latency, expander off", 1024);
  hstx_reset();
  pins_default();
  hstx_ctrl_hw->csr = CSR(5u, 0u, 5u, 2u) | EN | EXPAND;
  hstx_fifo_hw->fifo = RAW;  // endless
  busy_wait_us(1);
  save = save_and_disable_interrupts();
  sample_start(1024);
  for (int i = 0; i < 4; i++) {
    busy_wait_at_least_cycles(97);
    sio_hw->gpio_togl = 1u << 19;
    hstx_fifo_hw->fifo = 0x3ff;
  }
  restore_interrupts(save);
  sample_print("latency, endless RAW", 1024);
  for (uint div = 1; div < 4; div++) {
    clocks_hw->clk[clk_hstx].div = div << 16;
    hstx_reset();
    pins_default();
    hstx_ctrl_hw->csr = CSR(5u, 0u, 5u, 2u) | EN;
    busy_wait_us(1);
    save = save_and_disable_interrupts();
    sample_start(1024);
    for (int i = 0; i < 4; i++) {
      busy_wait_at_least_cycles(97);
      sio_hw->gpio_togl = 1u << 19;
      hstx_fifo_hw->fifo = 0x3ff;
    }
    restore_interrupts(save);
    char name[40];
    snprintf(name, sizeof name, "latency, clk_hstx = clk_sys / %u", div);
    sample_print(name, 1024);
  }
  clocks_hw->clk[clk_hstx].div = 0;
  gpio_set_function(19, GPIO_FUNC_HSTX);
}

int main(void) {
  stdio_init_all();
  printf("p_hstx: clk_sys %lu kHz\n", clock_get_hz(clk_sys) / 1000);
  floating();
  registers();
  dividers();
  clocks_hw->clk[clk_hstx].ctrl = CLOCKS_CLK_HSTX_CTRL_ENABLE_BITS;  // clk_sys
  clocks_hw->clk[clk_hstx].div = 0;                                  // the largest
  levels();

  static const uint16_t in8[] = {0x4008};  // in pins, 8
  static const struct pio_program program = {.instructions = in8, .length = 1, .origin = -1};
  sm = pio_claim_unused_sm(pio0, true);
  uint offset = pio_add_program(pio0, &program);
  pio_sm_config c = pio_get_default_sm_config();
  sm_config_set_wrap(&c, offset, offset);
  sm_config_set_in_pins(&c, 12);
  sm_config_set_in_shift(&c, true, true, 32);
  sm_config_set_fifo_join(&c, PIO_FIFO_JOIN_RX);
  pio_sm_init(pio0, sm, offset, &c);
  for (int i = 12; i < 20; i++) {
    gpio_set_drive_strength(i, GPIO_DRIVE_STRENGTH_2MA);
    gpio_set_function(i, GPIO_FUNC_HSTX);
  }

  // Words, underrun, words again; the clock runs over 3 cycles, words take 5
  static const uint32_t w3[] = {0x0f0f0155, 0xc00aa2f3, 0x40000001};
  static const uint32_t w1[] = {0x800ff0cc, 0x00000000};
  show("raw, clkdiv 3", CSR(3u, 0u, 5u, 2u), 0, 0, N(w3), N(w1), 2048);
  show("raw, clkdiv 5 phase 3", CSR(5u, 3u, 5u, 2u), 0, 0, N(w3), N(w1), 2048);
  show("raw, clkdiv 5 phase 5", CSR(5u, 5u, 5u, 2u), 0, 0, N(w3), N(w1), 2048);
  show("raw, clkdiv 1 phase 15", CSR(1u, 15u, 5u, 2u), 0, 0, N(w3), N(w1), 2048);
  show("raw, clkdiv 0 phase 15", CSR(0u, 15u, 5u, 2u), 0, 0, N(w3), N(w1), 2048);

  // The running balance over command boundaries
  const uint32_t es = ES(4u, 8u, 1u, 0u);
  SHOW("TMDS 4, sync, TMDS 4", DVI, es, RGB332, 1024, TMDS | 4, 0x49454524, RAW_REPEAT | 2, 0x354d52ab,
       TMDS | 4, 0x49454524);
  SHOW("TMDS 3, TMDS 3", DVI, es, RGB332, 1024, TMDS | 3, 0x49454524, TMDS | 3, 0x49454524);
  SHOW("TMDS 3, NOP, TMDS 3", DVI, es, RGB332, 1024, TMDS | 3, 0x49454524, NOP, TMDS | 3, 0x49454524);
  SHOW("TMDS 3, TMDS_REPEAT 6", DVI, es, RGB332, 1024, TMDS | 3, 0x49454524, TMDS_REPEAT | 6, 0x49454524);
  static const uint32_t t3[] = {TMDS | 3, 0x49454524};
  show("TMDS 3, underrun, TMDS 3", DVI, es, RGB332, N(t3), N(t3), 2048);
  static const uint32_t t9a[] = {TMDS | 9, 0x49454524, 0x24454549};
  static const uint32_t t9b[] = {0x11223344, RAW | 1, 0x354d52ab};
  show("TMDS 9 with an underrun inside", DVI, es, RGB332, N(t9a), N(t9b), 2048);

  // Lane fields: 1 to 8 bits of all ones, and all of a word rotated
  SHOW("TMDS bits 1 2 3 of ffffffff", DVI, es, 0x00402000, 512, TMDS | 1, 0xffffffff);
  SHOW("TMDS bits 4 6 8 of ffffffff", DVI, es, 0x00e0a060, 512, TMDS | 1, 0xffffffff);
  SHOW("TMDS rot 8 16 24 of 89abcdef", DVI, es, 0x00f8f0e8, 512, TMDS | 1, 0x89abcdef);

  // Words left in the expansion shifter when a command ends; repeats that rotate
  SHOW("RAW 3 with 2 per word, RAW 1", DVI, ES(4u, 8u, 2u, 16u), RGB332, 1024, RAW | 3, 0x01230155, 0x030f0333,
       RAW | 1, 0x000002aa);
  SHOW("RAW_REPEAT 5 shift 4", DVI, ES(4u, 8u, 1u, 4u), RGB332, 1024, RAW_REPEAT | 5, 0x12345678);
  SHOW("RAW_REPEAT 7 shift 4, 3 per word", DVI, ES(4u, 8u, 3u, 4u), RGB332, 1024, RAW_REPEAT | 7, 0x12345678,
       RAW | 1, 0x3ff);
  SHOW("RAW_REPEAT 7 shift 4, 32 per word", DVI, ES(4u, 8u, 0u, 4u), RGB332, 1024, RAW_REPEAT | 7, 0x12345678,
       RAW | 1, 0x3ff);
  SHOW("TMDS_REPEAT 7 shift 8, 3 per word", DVI, ES(3u, 8u, 1u, 0u), RGB332, 1024, TMDS_REPEAT | 7, 0x49e54524,
       RAW | 1, 0x3ff);
  SHOW("RAW 4, n_shifts 0, shift 1", DVI, ES(4u, 8u, 0u, 1u), RGB332, 1024, RAW | 4, 0x12345678);

  // Cost of NOPs and commands with fast output shifters
  for (uint n = 1; n <= 6; n++) {
    char name[40];
    snprintf(name, sizeof name, "NOPs, n_shifts %u", n);
    SHOW(name, CSR(5u, 0u, n, 1u) | EXPAND, es, RGB332, 768, RAW | 1, 0x3ff, RAW | 1, 0x3ff, NOP, RAW | 1, 0x3ff,
         NOP, NOP, RAW | 1, 0x3ff, NOP, NOP, NOP, RAW | 3, 0x3ff, 0x3ff, 0x3ff);
  }

  // Reserved opcodes, each followed by words that tell how it was taken
  for (uint op = 4; op < 15; op++) {
    char name[40];
    snprintf(name, sizeof name, "opcode %x", op);
    // The third word is data, or a command for a repeat
    uint32_t w[] = {op << 12 | 6, 0x12345678, RAW | 1, RAW | 1, 0x000002aa};
    show(name, DVI, es, RGB332, N(w), 0, 0, 1024);
  }
  SHOW("NOP with a count and high bits", DVI, es, RGB332, 1024, 0xffff0000 | NOP | 7, 0xabcd0000 | RAW | 1,
       0x3ff, RAW | 1, 0x155);

  static const uint32_t l8[] = {1, 2, 3, 4, 5, 6, 7, 8};
  level_timeline("levels, expander off, 32 shifts", CSR(5u, 0u, 0u, 1u), N(l8));
  static const uint32_t lr[] = {RAW | 3, 1, 2, 3, RAW | 2, 1, 2, NOP};
  level_timeline("levels, RAW 3, RAW 2, NOP, 32 shifts", CSR(5u, 0u, 0u, 1u) | EXPAND, N(lr));
  static const uint32_t lt[] = {TMDS | 8, 1, 2, RAW_REPEAT | 3, 1, NOP, RAW | 1, 5};
  level_timeline("levels, TMDS 8, RAW_REPEAT 3, NOP, RAW 1, 5 shifts", DVI, N(lt));
  static const uint32_t l3[] = {RAW_REPEAT | 3, 1, RAW_REPEAT | 1, 2, TMDS_REPEAT | 6, 3, RAW | 1, 4};
  level_timeline("levels, RAW_REPEAT 3, RAW_REPEAT 1, TMDS_REPEAT 6, RAW 1, 5 shifts", DVI, N(l3));
  latency();

  // Narrow writes to the FIFO
  hstx_reset();
  pins_default();
  hstx_ctrl_hw->csr = CSR(5u, 0u, 0u, 1u);
  *(volatile uint8_t *)&hstx_fifo_hw->fifo = 0x35;
  *((volatile uint8_t *)&hstx_fifo_hw->fifo + 1) = 0x71;
  *(volatile uint16_t *)&hstx_fifo_hw->fifo = 0x1234;
  sample_start(1024);
  hstx_ctrl_hw->csr = CSR(5u, 0u, 0u, 1u) | EN;
  sample_print("byte 35, byte 71 at +1, halfword 1234", 1024);

  // EN = 0 in the middle of a command, then again EN = 1
  hstx_reset();
  pins_default();
  hstx_ctrl_hw->expand_shift = es;
  static const uint32_t cut[] = {RAW_REPEAT, 0x0ff00155, RAW | 1, 0x3ff, RAW | 1, 0x0f0};
  for (uint i = 0; i < count_of(cut); i++) hstx_fifo_hw->fifo = cut[i];
  uint32_t save = save_and_disable_interrupts();
  sample_start(4096);
  hstx_ctrl_hw->csr = DVI | EN;
  busy_wait_us(3);
  hstx_ctrl_hw->csr = DVI;
  busy_wait_us(3);
  hstx_ctrl_hw->csr = DVI | EN;
  busy_wait_us(3);
  reset_block_mask(1u << RESET_HSTX);
  restore_interrupts(save);
  sample_print("endless repeat, EN off, on, block reset", 4096);

  // The balance over EN = 0: the same three pixels before and after
  hstx_reset();
  pins_default();
  hstx_ctrl_hw->expand_shift = es;
  hstx_ctrl_hw->expand_tmds = RGB332;
  hstx_ctrl_hw->csr = DVI;
  hstx_fifo_hw->fifo = TMDS | 3;
  hstx_fifo_hw->fifo = 0x49454524;
  save = save_and_disable_interrupts();
  sample_start(2048);
  hstx_ctrl_hw->csr = DVI | EN;
  busy_wait_us(3);
  hstx_ctrl_hw->csr = DVI;
  busy_wait_us(3);
  hstx_ctrl_hw->csr = DVI | EN;
  hstx_fifo_hw->fifo = TMDS | 3;
  hstx_fifo_hw->fifo = 0x49454524;
  restore_interrupts(save);
  sample_print("TMDS 3, EN off and on, TMDS 3", 2048);

  for (int i = 12; i < 20; i++) gpio_deinit(i);
  probe_end();
  while (true) tight_loop_contents();
}
