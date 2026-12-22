#ifndef TUSB_CONFIG_H_
#define TUSB_CONFIG_H_

#ifdef __cplusplus
extern "C" {
#endif

#define CFG_TUSB_OS             OPT_OS_PICO
#define CFG_TUSB_DEBUG          0

// Both stacks are compiled in; the role of root hub port 0 (native controller, no
// PIO-USB) is chosen at run time with tusb_init(0, &tusb_rhport_init_t): host for the
// MSC test, then device (CDC) to report the results.
#define CFG_TUH_ENABLED         1
#define CFG_TUD_ENABLED         1
#define BOARD_TUH_RHPORT        0
#define BOARD_TUD_RHPORT        0
#define CFG_TUD_MAX_SPEED       OPT_MODE_FULL_SPEED
#define CFG_TUH_MAX_SPEED       OPT_MODE_FULL_SPEED

#define CFG_TUSB_MEM_SECTION
#define CFG_TUSB_MEM_ALIGN      __attribute__((aligned(4)))

#define CFG_TUH_ENUMERATION_BUFSIZE 256
#define CFG_TUH_HUB             0
#define CFG_TUH_DEVICE_MAX      1
#define CFG_TUH_ENDPOINT_MAX    8

#define CFG_TUH_MSC             1
#define CFG_TUH_MSC_MAXLUN      1
#define CFG_TUH_CDC             0
#define CFG_TUH_HID             0
#define CFG_TUH_VENDOR          0

#define CFG_TUD_ENDPOINT0_SIZE  64
#define CFG_TUD_CDC             1
#define CFG_TUD_CDC_RX_BUFSIZE  64
#define CFG_TUD_CDC_TX_BUFSIZE  256
#define CFG_TUD_CDC_EP_BUFSIZE  64
#define CFG_TUD_MSC             0
#define CFG_TUD_HID             0
#define CFG_TUD_MIDI            0
#define CFG_TUD_VENDOR          0

#ifdef __cplusplus
}
#endif

#endif
