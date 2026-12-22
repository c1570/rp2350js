// Tries to bring back a device that has stopped answering, without power cycling it:
// scans all addresses, then holds the bus in reset (SE0) or leaves it idle (suspend) for
// ever longer times, attempting enumeration after each.
#include "host.h"

#define OVERRIDES (USB_USBPHY_DIRECT_OVERRIDE_TX_DP_OVERRIDE_EN_BITS |    \
                   USB_USBPHY_DIRECT_OVERRIDE_TX_DM_OVERRIDE_EN_BITS |    \
                   USB_USBPHY_DIRECT_OVERRIDE_TX_DP_OE_OVERRIDE_EN_BITS | \
                   USB_USBPHY_DIRECT_OVERRIDE_TX_DM_OE_OVERRIDE_EN_BITS | \
                   USB_USBPHY_DIRECT_OVERRIDE_TX_DIFFMODE_OVERRIDE_EN_BITS)

static void hold_se0(uint32_t ms) {
  controller_reset();
  usb_hw->phy_direct = USB_USBPHY_DIRECT_TX_DP_OE_BITS | USB_USBPHY_DIRECT_TX_DM_OE_BITS;
  usb_hw->phy_direct_override = OVERRIDES;
  busy_wait_ms(1);
  say("revive: holding SE0 for %lu ms, lines DP/DM=%lu", (unsigned long)ms,
      (unsigned long)((usb_hw->phy_direct & PHY_MASK) >> 17));
  busy_wait_ms(ms);
  usb_hw->phy_direct_override = 0;
  usb_hw->phy_direct = 0;
}

static bool attempt(void) {
  if (!host_init()) {
    say("revive: no device");
    return false;
  }
  busy_wait_ms(2000);
  if (enumerate() && bot_tur() && bot_tur()) {
    say("revive: the device answers again");
    return true;
  }
  say("revive: enumeration step %d: %s, %s", enum_step, xname(enum_error),
      sie_str(usb_hw->sie_status));
  return false;
}

int main(void) {
  stdio_init_all();
  timer1_hw->source = TIMER_SOURCE_CLK_SYS_BITS;
  if (!attempt()) {
    uint found = 0;
    for (uint a = 0; a < 128; a++)
      if (answers(a, 3)) say("revive: address %u answers", a), found++;
    say("revive: %u addresses answer a SETUP", found);
    static const uint32_t se0[] = {500, 3000, 15000};
    bool ok = false;
    for (uint i = 0; !ok && i < count_of(se0); i++) {
      hold_se0(se0[i]);
      ok = attempt();
    }
    static const uint32_t idle[] = {10000, 60000};
    for (uint i = 0; !ok && i < count_of(idle); i++) {
      controller_reset();
      say("revive: bus idle for %lu ms", (unsigned long)idle[i]);
      busy_wait_ms(idle[i]);
      ok = attempt();
    }
    if (!ok) say("revive: the device does not come back FAIL");
  }
  probe_finish();
}
