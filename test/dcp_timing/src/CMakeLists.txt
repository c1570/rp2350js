# Builds the DCP timing calibration firmware (test/dcp_timing) for an RP2350A.
#
#   cmake -S test/dcp_timing/src -B build/dcp_timing -DPICO_SDK_PATH=<pico-sdk>
#   cmake --build build/dcp_timing
#
# Output goes to both UART0 (GP0/GP1) and USB CDC. The build makes a .hex and a .bin; make
# the .uf2 the same way picotool would with
#
#   python3 build-scripts/bin2uf2.py build/dcp_timing/dcp_timing.bin \
#       build/dcp_timing/dcp_timing.uf2
cmake_minimum_required(VERSION 3.13)

if(NOT PICO_PLATFORM)
  set(PICO_PLATFORM rp2350-arm-s)
endif()
set(PICO_BOARD pico2)
set(PICO_NO_PICOTOOL 1)

include(${PICO_SDK_PATH}/external/pico_sdk_import.cmake)

project(dcp_timing C CXX ASM)
pico_sdk_init()

add_executable(dcp_timing dcp_timing.c dcp_seq.S)
# Everything runs from SRAM, so no XIP traffic shows in the counts
pico_set_binary_type(dcp_timing copy_to_ram)
target_link_libraries(dcp_timing pico_stdlib hardware_dcp)
pico_enable_stdio_uart(dcp_timing 1)
pico_enable_stdio_usb(dcp_timing 1)
pico_add_hex_output(dcp_timing)
pico_add_bin_output(dcp_timing)
pico_add_dis_output(dcp_timing)
