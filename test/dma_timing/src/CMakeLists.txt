# Builds the DMA timing calibration firmware (test/dma_timing) for an RP2350A.
#
#   cmake -S test/dma_timing/src -B build/dma_timing -DPICO_PLATFORM=rp2350-riscv \
#     -DPICO_SDK_PATH=<pico-sdk >= 2.3.1> -DPICO_TOOLCHAIN_PATH=<riscv gcc>
#   cmake --build build/dma_timing
#
# Output goes to both UART0 (GP0/GP1) and USB CDC.
cmake_minimum_required(VERSION 3.13)

if(NOT PICO_PLATFORM)
  set(PICO_PLATFORM rp2350-riscv)
endif()
set(PICO_BOARD pico2)
set(PICO_NO_PICOTOOL 1)

include(${PICO_SDK_PATH}/external/pico_sdk_import.cmake)

project(dma_timing C CXX ASM)
pico_sdk_init()

add_executable(dma_timing dma_timing.c)
target_link_libraries(dma_timing pico_stdlib hardware_dma)
pico_enable_stdio_uart(dma_timing 1)
pico_enable_stdio_usb(dma_timing 1)
pico_add_hex_output(dma_timing)
pico_add_bin_output(dma_timing)
pico_add_dis_output(dma_timing)
