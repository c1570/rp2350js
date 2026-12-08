# Builds the Cortex-M33 timing calibration firmware (test/m33_timing) for an RP2350A.
#
#   cmake -S test/m33_timing/src -B build/m33_timing -DPICO_SDK_PATH=<pico-sdk >= 2.3.1>
#   cmake --build build/m33_timing
#
# Output goes to both UART0 (GP0/GP1) and USB CDC.
cmake_minimum_required(VERSION 3.13)

if(NOT PICO_PLATFORM)
  set(PICO_PLATFORM rp2350-arm-s)
endif()
set(PICO_BOARD pico2)
set(PICO_NO_PICOTOOL 1)

include(${PICO_SDK_PATH}/external/pico_sdk_import.cmake)

project(m33_timing C CXX ASM)
pico_sdk_init()

add_executable(m33_timing m33_timing.c)
# Everything runs from SRAM, so no XIP traffic shows in the counts
pico_set_binary_type(m33_timing copy_to_ram)
target_link_libraries(m33_timing pico_stdlib hardware_irq)
pico_enable_stdio_uart(m33_timing 1)
pico_enable_stdio_usb(m33_timing 1)
pico_add_hex_output(m33_timing)
pico_add_bin_output(m33_timing)
pico_add_dis_output(m33_timing)
