# Builds the RISC-V instruction timing calibration firmware (test/riscv_timing) for an RP2350A.
#
#   cmake -S test/riscv_timing/src -B build/riscv_timing -DPICO_PLATFORM=rp2350-riscv \
#     -DPICO_SDK_PATH=<pico-sdk >= 2.3.1> -DPICO_TOOLCHAIN_PATH=<riscv gcc>
#   cmake --build build/riscv_timing
#
# Output goes to both UART0 (GP0/GP1) and USB CDC.
cmake_minimum_required(VERSION 3.13)

if(NOT PICO_PLATFORM)
  set(PICO_PLATFORM rp2350-riscv)
endif()
set(PICO_BOARD pico2)
set(PICO_NO_PICOTOOL 1)

include(${PICO_SDK_PATH}/external/pico_sdk_import.cmake)

project(riscv_timing C CXX ASM)
pico_sdk_init()

add_executable(riscv_timing riscv_timing.c)
target_link_libraries(riscv_timing pico_stdlib hardware_timer hardware_watchdog)
pico_enable_stdio_uart(riscv_timing 1)
pico_enable_stdio_usb(riscv_timing 1)
pico_add_hex_output(riscv_timing)
pico_add_bin_output(riscv_timing)
pico_add_dis_output(riscv_timing)
