// DMA channels triggered with a transfer count of 0: whether and when they finish, raise their
// interrupt and trigger the channel they chain to, depending on who wrote last (RP2350-E8).
#include "dma.h"

static uint32_t from = 0x600d;
static uint32_t to[4][8];

static void clear(void) {
  dma_reset();
  for (int c = 0; c < 4; c++)
    for (int i = 0; i < 8; i++) to[c][i] = 0;
}

static int written(int ch) {
  int n = 0;
  while (n < 8 && to[ch][n]) n++;
  return n;
}

// Channels 0 to 2: B busy, else -; I if INTR is set; the words written.
static void state(const char *name) {
  char line[80];
  int len = 0;
  uint32_t intr = dma_hw->intr;
  for (int c = 0; c < 3; c++)
    len += snprintf(line + len, sizeof line - len, "  ch%d %c%c %d", c, BUSY(c) ? 'B' : '-',
                    intr >> c & 1 ? 'I' : '-', written(c));
  log_line("%-44s%s", name, line);
}

// Triggers channel 0 and samples INTR and its BUSY bit right after.
static void __no_inline_not_in_flash_func(sample)(const char *name) {
  uint32_t intr[8], ctrl[8];
  uint32_t save = save_and_disable_interrupts();
  volatile uint32_t *trigger = &dma_hw->multi_channel_trigger;
  volatile uint32_t *c = &dma_hw->ch[0].ctrl_trig, *i = &dma_hw->intr;
  *trigger = 1;
  ctrl[0] = *c, ctrl[1] = *c, ctrl[2] = *c, ctrl[3] = *c;
  ctrl[4] = *c, ctrl[5] = *c, ctrl[6] = *c, ctrl[7] = *c;
  busy_wait_us(5);
  dma_hw->intr = 1;
  *trigger = 1;
  intr[0] = *i, intr[1] = *i, intr[2] = *i, intr[3] = *i;
  intr[4] = *i, intr[5] = *i, intr[6] = *i, intr[7] = *i;
  restore_interrupts(save);
  char line[40];
  int len = 0;
  for (int k = 0; k < 8; k++) line[len++] = ctrl[k] & DMA_CH0_CTRL_TRIG_BUSY_BITS ? 'B' : '-';
  line[len++] = ' ';
  for (int k = 0; k < 8; k++) line[len++] = intr[k] & 1 ? 'I' : '-';
  line[len] = 0;
  log_line("%-44s  BUSY, INTR in the next 8 reads: %s", name, line);
}

static void run(int ch) {
  dma_hw->multi_channel_trigger = 1u << ch;
  busy_wait_us(20);
}

int main(void) {
  stdio_init_all();
  log_line("p_zero: state 20 us after the trigger (B busy, I interrupt, words written)");

  clear();
  prepare(0, &from, to[0], 1, CTRL(0, PERMANENT, 0));
  sample("1 word");
  clear();
  prepare(0, &from, to[0], 0, CTRL(0, PERMANENT, 0));
  sample("0 words");

  clear();
  prepare(0, &from, to[0], 0, CTRL(0, PERMANENT, 0));
  run(0);
  state("0 words, MULTI_CHAN_TRIGGER");
  dma_hw->intr = 1;
  dma_hw->ch[0].transfer_count = 3;
  run(0);
  state("then 3 words");
  dma_hw->intr = 1;
  dma_hw->ch[0].transfer_count = 0;
  run(0);
  state("then 0 words again");

  clear();
  prepare(0, &from, to[0], 0, CTRL(0, PERMANENT, 0));
  dma_hw->ch[0].ctrl_trig = CTRL(0, PERMANENT, 0);
  busy_wait_us(20);
  state("0 words, CTRL_TRIG");
  clear();
  prepare(0, &from, to[0], 5, CTRL(0, PERMANENT, 0));
  dma_hw->ch[0].al1_transfer_count_trig = 0;
  busy_wait_us(20);
  state("0 written to TRANS_COUNT_TRIG");
  clear();
  prepare(0, &from, to[0], 5, CTRL(0, PERMANENT, 0) | DMA_CH0_CTRL_TRIG_IRQ_QUIET_BITS);
  dma_hw->ch[0].al1_transfer_count_trig = 0;
  busy_wait_us(20);
  state("0 written to TRANS_COUNT_TRIG, IRQ_QUIET");
  clear();
  prepare(0, &from, to[0], 0, CTRL(0, PERMANENT, 0) | DMA_CH0_CTRL_TRIG_IRQ_QUIET_BITS);
  run(0);
  state("0 words, IRQ_QUIET");
  clear();
  prepare(0, &from, to[0], 0, CTRL(0, DREQ_PWM_WRAP0, 0));
  run(0);
  state("0 words, paced by an idle DREQ");

  // Count modes with a count of 0; to a fixed address, since they may never stop
  static const struct {
    const char *name;
    uint32_t mode;
  } modes[] = {{"0 words, TRIGGER_SELF", DMA_CH0_TRANS_COUNT_MODE_VALUE_TRIGGER_SELF},
               {"0 words, ENDLESS", DMA_CH0_TRANS_COUNT_MODE_VALUE_ENDLESS}};
  for (uint i = 0; i < count_of(modes); i++) {
    clear();
    prepare(0, &from, to[0], modes[i].mode << DMA_CH0_TRANS_COUNT_MODE_LSB,
            CTRL(0, PERMANENT, 0) & ~DMA_CH0_CTRL_TRIG_INCR_WRITE_BITS);
    run(0);
    state(modes[i].name);
    dma_hw->intr = 1;
    busy_wait_us(20);
    state("  interrupt cleared, 20 us later");
  }

  // Chaining: channel 0 (0 words) to channel 1 (2 words)
  clear();
  prepare(1, &from, to[1], 2, CTRL(1, PERMANENT, 1));
  prepare(0, &from, to[0], 0, CTRL(0, PERMANENT, 1));
  run(0);
  state("0 words, chain to 1; no write since reset");
  clear();
  prepare(0, &from, to[0], 1, CTRL(0, PERMANENT, 0));
  run(0);
  dma_hw->intr = 7;
  prepare(1, &from, to[1], 2, CTRL(1, PERMANENT, 1));
  prepare(0, &from, to[0], 0, CTRL(0, PERMANENT, 1));
  run(0);
  state("0 words, chain to 1; channel 0 wrote last");
  dma_hw->intr = 7;
  run(0);
  state("again (channel 1 or 0 wrote last)");
  clear();
  prepare(0, &from, to[0], 1, CTRL(0, PERMANENT, 0));
  run(0);
  prepare(2, &from, to[2], 1, CTRL(2, PERMANENT, 2));
  run(2);
  dma_hw->intr = 7;
  prepare(1, &from, to[1], 2, CTRL(1, PERMANENT, 1));
  prepare(0, &from, to[0], 0, CTRL(0, PERMANENT, 1));
  run(0);
  state("0 words, chain to 1; channel 2 wrote last");

  clear();
  prepare(0, &from, to[0], 2, CTRL(0, PERMANENT, 1));
  prepare(1, &from, to[1], 0, CTRL(1, PERMANENT, 2));
  prepare(2, &from, to[2], 2, CTRL(2, PERMANENT, 2));
  run(0);
  state("2 words, chain to 1 (0 words), chain to 2");

  probe_end();
  while (true) tight_loop_contents();
}
