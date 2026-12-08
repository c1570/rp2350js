# Builds the DCP check firmware (test/m33_dcp) for an RP2350A.
#
#   cmake -S test/m33_dcp/src -B build/m33_dcp -DPICO_SDK_PATH=<pico-sdk >= 2.3.1>
#   cmake --build build/m33_dcp
#
# Output goes to both UART0 (GP0/GP1) and USB CDC.
cmake_minimum_required(VERSION 3.13)

set(PICO_PLATFORM rp2350-arm-s)
set(PICO_BOARD pico2)
set(PICO_NO_PICOTOOL 1)

include(${PICO_SDK_PATH}/external/pico_sdk_import.cmake)

project(m33_dcp C CXX ASM)
pico_sdk_init()

add_executable(m33_dcp dcp_check.c dcp_ops.S)
target_link_libraries(m33_dcp pico_stdlib hardware_dcp)
pico_enable_stdio_uart(m33_dcp 1)
pico_enable_stdio_usb(m33_dcp 1)
pico_add_hex_output(m33_dcp)
pico_add_bin_output(m33_dcp)
pico_add_dis_output(m33_dcp)
