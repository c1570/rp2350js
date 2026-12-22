// Board check: reports the chip identity and clock frequencies and blinks the LEDs.
#include "hardware/clocks.h"
#include "hardware/sync.h"
#include "hardware/structs/sysinfo.h"
#include "hardware/structs/watchdog.h"
#include "probe.h"

static const uint leds[] = {24, 25};

// The frequency counter measures against clk_ref, which runs from the crystal.
static void report_clock(const char *name, uint src, clock_handle_t clk) {
  log_line("clock: %s measured=%lu kHz configured=%lu kHz", name,
           (unsigned long)frequency_count_khz(src), (unsigned long)(clock_get_hz(clk) / 1000));
}

int main(void) {
  stdio_init_all();

  uint32_t id = sysinfo_hw->chip_id;
  log_line("chip: chip_id=0x%08lx revision=%lu part=0x%04lx gitref=0x%08lx", (unsigned long)id,
           (unsigned long)(id >> 28), (unsigned long)((id >> 12) & 0xffff),
           (unsigned long)sysinfo_hw->gitref_rp2350);
  log_line("chip: package=%s bootrom_version=%u watchdog_reason=%lu",
           (sysinfo_hw->package_sel & 1) ? "QFN60 (RP2350A)" : "QFN80 (RP2350B)",
           rp2040_rom_version(), (unsigned long)watchdog_hw->reason);

  report_clock("clk_ref", CLOCKS_FC0_SRC_VALUE_CLK_REF, clk_ref);
  report_clock("clk_sys", CLOCKS_FC0_SRC_VALUE_CLK_SYS, clk_sys);
  report_clock("clk_usb", CLOCKS_FC0_SRC_VALUE_CLK_USB, clk_usb);

  for (uint i = 0; i < count_of(leds); i++) {
    gpio_init(leds[i]);
    gpio_set_dir(leds[i], GPIO_OUT);
  }
  // Alternate the two LEDs so each can be told apart.
  for (uint step = 0; step < 10; step++) {
    for (uint i = 0; i < count_of(leds); i++) gpio_put(leds[i], (step & 1) == i);
    sleep_ms(100);
  }
  for (uint i = 0; i < count_of(leds); i++) gpio_put(leds[i], false);
  log_line("led: blinked GPIO24/25");

  probe_end();
  while (true) __wfi();
}
