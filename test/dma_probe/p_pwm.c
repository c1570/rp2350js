// DMA channels paced by a PWM wrap: when each transfer happens, and what becomes of wraps that
// no transfer uses. The channels copy the microsecond timer, so the data are the times.
#include "dma.h"
#include "hardware/clocks.h"
#include "hardware/pwm.h"

#define SLICE 0
#define WRAP_US 10
#define N 8

static uint32_t t[2][128];

// Restarts the slice at 0 with a period in clk_sys cycles.
static void pwm_start(uint32_t cycles) {
  reset_unreset_block_num_wait_blocking(RESET_PWM);
  pwm_config c = pwm_get_default_config();
  pwm_config_set_wrap(&c, cycles - 1);
  pwm_init(SLICE, &c, true);
}

static void clear(void) {
  dma_reset();
  for (int c = 0; c < 2; c++)
    for (int i = 0; i < 128; i++) t[c][i] = 0;
}

static void times(const char *name, int ch, uint32_t start) {
  char line[90];
  int len = 0;
  for (int i = 0; i < N; i++)
    len += t[ch][i] ? snprintf(line + len, sizeof line - len, " %3lu", (unsigned long)(t[ch][i] - start))
                    : snprintf(line + len, sizeof line - len, "   -");
  log_line("%-34s ch%d%s  left %lu", name, ch, line,
           (unsigned long)dma_hw->ch[ch].transfer_count);
}

#define CREDITS(n) ((unsigned long)dma_debug_hw->ch[n].dbg_ctdreq)
#define PACED(ch) CTRL(ch, DREQ_PWM_WRAP0, ch)

int main(void) {
  stdio_init_all();
  uint32_t period = clock_get_hz(clk_sys) / 1000000 * WRAP_US, start;
  log_line("p_pwm: a wrap every %d us; times in us after the trigger", WRAP_US);

  clear();
  prepare(0, &timer_hw->timerawl, t[0], N, PACED(0));
  pwm_start(period);
  dma_hw->multi_channel_trigger = 1;
  start = time_us_32();
  busy_wait_us(35);
  unsigned long during = CREDITS(0);
  busy_wait_us(100);
  unsigned long finished = CREDITS(0);
  times("PWM started with the channel", 0, start);
  log_line("  credits: %lu during, %lu 5 wraps after the last transfer", during, finished);

  clear();
  pwm_start(period);
  busy_wait_us(54);
  prepare(0, &timer_hw->timerawl, t[0], N, PACED(0));
  dma_hw->multi_channel_trigger = 1;
  start = time_us_32();
  busy_wait_us(120);
  times("set up after 5 wraps", 0, start);

  clear();
  prepare(0, &timer_hw->timerawl, t[0], N, PACED(0));
  pwm_start(period);
  busy_wait_us(54);
  unsigned long before = CREDITS(0);
  dma_hw->multi_channel_trigger = 1;
  start = time_us_32();
  unsigned long after = CREDITS(0);
  busy_wait_us(120);
  times("selected during 5 wraps", 0, start);
  log_line("  credits: %lu before, %lu after the trigger", before, after);

  clear();
  prepare(0, &timer_hw->timerawl, t[0], N, PACED(0) & ~DMA_CH0_CTRL_TRIG_EN_BITS);
  pwm_start(period);
  busy_wait_us(34);
  before = CREDITS(0);
  dma_debug_hw->ch[0].dbg_ctdreq = 0;
  after = CREDITS(0);
  busy_wait_us(20);
  log_line("disabled channel, 3 wraps: credits %lu, %lu when cleared, %lu after 2 more wraps", before,
           after, CREDITS(0));
  busy_wait_us(800);
  log_line("  after 80 more wraps: %lu", CREDITS(0));

  clear();
  pwm_start(period);
  busy_wait_us(34);
  pwm_set_enabled(SLICE, false);
  prepare(0, &timer_hw->timerawl, t[0], N, PACED(0));
  dma_hw->multi_channel_trigger = 1;
  start = time_us_32();
  busy_wait_us(50);
  times("PWM stopped after 3 wraps", 0, start);

  clear();
  prepare(0, &timer_hw->timerawl, t[0], N, PACED(0));
  pwm_start(period);
  dma_hw->multi_channel_trigger = 1;
  start = time_us_32();
  busy_wait_us(34);
  pwm_set_enabled(SLICE, false);
  busy_wait_us(50);
  times("PWM stopped during the transfers", 0, start);

  clear();
  prepare(0, &timer_hw->timerawl, t[0], N, PACED(0));
  prepare(1, &timer_hw->timerawl, t[1], N, PACED(1));
  pwm_start(period);
  dma_hw->multi_channel_trigger = 3;
  start = time_us_32();
  busy_wait_us(120);
  times("two channels on one slice", 0, start);
  times("", 1, start);

  // The wrap rate against what the DMA can do
  static const uint8_t cycles[] = {100, 10, 4, 2, 1};
  for (uint i = 0; i < count_of(cycles); i++) {
    clear();
    prepare(0, &timer_hw->timerawl, t[0], 100, PACED(0));
    prepare(1, t[0], t[1], 100, PACED(1));
    pwm_start(cycles[i]);
    uint32_t save = save_and_disable_interrupts();
    uint32_t took[2];
    for (int c = 0; c < 2; c++) {
      start = time_us_32();
      for (int r = 0; r < 100; r++) {
        dma_hw->ch[c].write_addr = (uintptr_t)t[c];
        dma_hw->multi_channel_trigger = 1u << c;
        while (BUSY(c)) tight_loop_contents();
      }
      took[c] = time_us_32() - start;
    }
    restore_interrupts(save);
    uint32_t mhz = clock_get_hz(clk_sys) / 1000000;
    log_line("a wrap every %3u cycles: %6.2f cycles per word from APB, %6.2f from SRAM", cycles[i],
             took[0] * mhz / 10000.0, took[1] * mhz / 10000.0);
  }

  probe_end();
  while (true) tight_loop_contents();
}
