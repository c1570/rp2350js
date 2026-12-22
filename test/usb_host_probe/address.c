// Which device address does the attached device answer on, and what makes it forget an
// assigned one? Drives the host controller by register polling, never drives a bus reset
// itself, and assigns TEST_ADDR again before each disturbance that needs it.
//
// The controller retries a timed-out transaction until STOP_TRANS, so its RX_TIMEOUT can show
// up again during the next one. Hence repeated sampling.
#include <string.h>
#include "hardware/resets.h"
#include "hardware/structs/usb.h"
#include "hardware/structs/usb_dpram.h"
#include "probe.h"

#define TEST_ADDR 5
#define DATA_OFFSET 0x180
#define TRIES 16
#define SIE_BASE (USB_SIE_CTRL_SOF_EN_BITS | USB_SIE_CTRL_KEEP_ALIVE_EN_BITS | \
                  USB_SIE_CTRL_PULLDOWN_EN_BITS | USB_SIE_CTRL_EP0_INT_1BUF_BITS)
#define SIE_DONE (USB_SIE_STATUS_TRANS_COMPLETE_BITS | USB_SIE_STATUS_RX_TIMEOUT_BITS | \
                  USB_SIE_STATUS_STALL_REC_BITS)

static uint speed(void) {
  return (usb_hw->sie_status & USB_SIE_STATUS_SPEED_BITS) >> USB_SIE_STATUS_SPEED_LSB;
}

// Brings up the controller in host mode and waits for a connected device.
static bool host_init(void) {
  reset_block_num(RESET_USBCTRL);
  sleep_ms(1);
  unreset_block_num_wait_blocking(RESET_USBCTRL);
  memset((void *)usbh_dpram, 0, sizeof *usbh_dpram);
  usb_hw->muxing = USB_USB_MUXING_TO_PHY_BITS | USB_USB_MUXING_SOFTCON_BITS;
  usb_hw->pwr = USB_USB_PWR_VBUS_DETECT_BITS | USB_USB_PWR_VBUS_DETECT_OVERRIDE_EN_BITS;
  usb_hw->main_ctrl = USB_MAIN_CTRL_CONTROLLER_EN_BITS | USB_MAIN_CTRL_HOST_NDEVICE_BITS;
  usb_hw->sie_ctrl = SIE_BASE;
  uint32_t start = time_us_32();
  while (!speed() && time_us_32() - start < 1000000) tight_loop_contents();
  log_line("addr: speed=%u %lu us after enabling the controller", speed(),
           (unsigned long)(time_us_32() - start));
  sleep_ms(600);
  return speed() != 0;
}

// Runs one transaction on the shared endpoint and names its outcome.
static const char *transact(uint32_t flags) {
  hw_clear_bits(&usb_hw->sie_status, SIE_DONE);
  usb_hw->sie_ctrl = SIE_BASE | flags;
  busy_wait_at_least_cycles(12);
  usb_hw->sie_ctrl = SIE_BASE | flags | USB_SIE_CTRL_START_TRANS_BITS;
  absolute_time_t deadline = make_timeout_time_ms(100);
  while (!time_reached(deadline)) {
    uint32_t status = usb_hw->sie_status;
    if (status & USB_SIE_STATUS_STALL_REC_BITS) return "stall";
    if (status & USB_SIE_STATUS_RX_TIMEOUT_BITS) return "no response";
    if (status & USB_SIE_STATUS_TRANS_COMPLETE_BITS) return "ack";
  }
  hw_set_bits(&usb_hw->sie_ctrl, USB_SIE_CTRL_STOP_TRANS_BITS);
  return "incomplete";
}

static const char *setup(uint addr, uint8_t type, uint8_t request, uint16_t value,
                         uint16_t length) {
  uint8_t const packet[8] = {type,           request, value & 0xff, value >> 8, 0, 0,
                             length & 0xff, length >> 8};
  for (int i = 0; i < 8; i++) usbh_dpram->setup_packet[i] = packet[i];
  usb_hw->dev_addr_ctrl = addr;
  return transact(USB_SIE_CTRL_SEND_SETUP_BITS);
}

// A device ignores SETUP packets for other addresses, so an ACK identifies its address.
// Records TRIES attempts, 2 ms apart, as 'A' (ack), '.' (no response) or '?'.
static const char *sample(uint addr, char *out) {
  for (int i = 0; i < TRIES; i++) {
    const char *result = setup(addr, 0x80, 6 /* GET_DESCRIPTOR */, 0x0100, 8);
    out[i] = !strcmp(result, "ack") ? 'A' : !strcmp(result, "no response") ? '.' : '?';
    sleep_ms(2);
  }
  out[TRIES] = 0;
  return out;
}

static bool answers(uint addr) {
  char out[TRIES + 1];
  return strchr(sample(addr, out), 'A') != NULL;
}

static void check(const char *when) {
  char at_test[TRIES + 1], at_0[TRIES + 1];
  sample(TEST_ADDR, at_test);
  sample(0, at_0);
  log_line("addr: %-32s addr%u=%s addr0=%s", when, TEST_ADDR, at_test, at_0);
}

// SET_ADDRESS from address 0, including the IN status stage.
static void assign_address(void) {
  const char *result = setup(0, 0x00, 5 /* SET_ADDRESS */, TEST_ADDR, 0);
  log_line("addr: SET_ADDRESS(%u) setup stage: %s", TEST_ADDR, result);
  usbh_dpram->epx_ctrl = EP_CTRL_ENABLE_BITS | EP_CTRL_INTERRUPT_PER_BUFFER | DATA_OFFSET;
  usbh_dpram->epx_buf_ctrl = USB_BUF_CTRL_DATA1_PID | USB_BUF_CTRL_LAST;
  busy_wait_at_least_cycles(12);
  usbh_dpram->epx_buf_ctrl |= USB_BUF_CTRL_AVAIL;
  result = transact(USB_SIE_CTRL_RECEIVE_DATA_BITS);
  log_line("addr: SET_ADDRESS(%u) status stage: %s", TEST_ADDR, result);
  sleep_ms(10);
}

// Re-assigns TEST_ADDR if the device has dropped back to address 0.
static void ensure_assigned(void) {
  if (answers(0)) assign_address();
}

// Toggles bits in a register for 10 ms, restores it and samples the addresses.
static void disturb(const char *what, io_rw_32 *reg, uint32_t bits) {
  ensure_assigned();
  hw_xor_bits(reg, bits);
  sleep_ms(10);
  hw_xor_bits(reg, bits);
  sleep_ms(600);
  check(what);
}

int main(void) {
  stdio_init_all();

  if (!host_init()) {
    log_line("addr: no device FAIL");
  } else {
    check("at start of run");
    ensure_assigned();
    check("after SET_ADDRESS");

    sleep_ms(500);
    check("after 500 ms of SOFs");

    disturb("after 10 ms without SOFs", &usb_hw->sie_ctrl,
            USB_SIE_CTRL_SOF_EN_BITS | USB_SIE_CTRL_KEEP_ALIVE_EN_BITS);
    disturb("after 10 ms without pull-downs", &usb_hw->sie_ctrl, USB_SIE_CTRL_PULLDOWN_EN_BITS);
    disturb("after 10 ms transceiver off", &usb_hw->sie_ctrl, USB_SIE_CTRL_TRANSCEIVER_PD_BITS);
    disturb("after 10 ms controller disabled", &usb_hw->main_ctrl,
            USB_MAIN_CTRL_CONTROLLER_EN_BITS);
    disturb("after 10 ms PHY isolated", &usb_hw->main_ctrl, USB_MAIN_CTRL_PHY_ISO_BITS);

    ensure_assigned();
    host_init();
    check("after 1 ms controller reset");
  }
  probe_end();
  while (true) tight_loop_contents();
}
