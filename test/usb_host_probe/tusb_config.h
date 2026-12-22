#ifndef TUSB_CONFIG_H_
#define TUSB_CONFIG_H_

#ifdef __cplusplus
extern "C" {
#endif

#define CFG_TUSB_OS             OPT_OS_PICO
#define CFG_TUSB_DEBUG          0

// Host only, on the native controller (root hub port 0).
#define CFG_TUH_ENABLED         1
#define BOARD_TUH_RHPORT        0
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

#ifdef __cplusplus
}
#endif

#endif
