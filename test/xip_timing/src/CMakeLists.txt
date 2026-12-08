# Builds the XIP timing calibration firmware (test/xip_timing) for an RP2350A.
#
#   cmake -S test/xip_timing/src -B build/xip_timing_riscv -DPICO_PLATFORM=rp2350-riscv \
#     -DPICO_SDK_PATH=<pico-sdk >= 2.3.1> -DPICO_TOOLCHAIN_PATH=<riscv gcc>
#   cmake -S test/xip_timing/src -B build/xip_timing_arm -DPICO_PLATFORM=rp2350-arm-s \
#     -DPICO_SDK_PATH=<pico-sdk >= 2.3.1>
#   cmake --build build/xip_timing_riscv && cmake --build build/xip_timing_arm
#
# Output goes to both UART0 (GP0/GP1) and USB CDC.
cmake_minimum_required(VERSION 3.13)

if(NOT PICO_PLATFORM)
  set(PICO_PLATFORM rp2350-riscv)
endif()
set(PICO_BOARD pico2)
set(PICO_NO_PICOTOOL 1)

include(${PICO_SDK_PATH}/external/pico_sdk_import.cmake)

project(xip_timing C CXX ASM)
pico_sdk_init()

add_executable(xip_timing xip_timing.c)
target_link_libraries(xip_timing pico_stdlib hardware_flash hardware_xip_cache)
pico_enable_stdio_uart(xip_timing 1)
pico_enable_stdio_usb(xip_timing 1)
pico_add_hex_output(xip_timing)
pico_add_bin_output(xip_timing)
pico_add_dis_output(xip_timing)
