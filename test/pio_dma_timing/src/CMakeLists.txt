# Builds the PIO and DMA timing calibration firmware (test/pio_dma_timing) for an RP2350A.
#
#   cmake -S test/pio_dma_timing/src -B build/pio_dma_timing -DPICO_PLATFORM=rp2350-riscv \
#     -DPICO_SDK_PATH=<pico-sdk >= 2.3.1> -DPICO_TOOLCHAIN_PATH=<riscv gcc>
#   cmake --build build/pio_dma_timing
#
# Output goes to both UART0 (GP0/GP1) and USB CDC.
cmake_minimum_required(VERSION 3.13)

if(NOT PICO_PLATFORM)
  set(PICO_PLATFORM rp2350-riscv)
endif()
set(PICO_BOARD pico2)
set(PICO_NO_PICOTOOL 1)

include(${PICO_SDK_PATH}/external/pico_sdk_import.cmake)

project(pio_dma_timing C CXX ASM)
pico_sdk_init()

add_executable(pio_dma_timing pio_dma_timing.c)
target_link_libraries(pio_dma_timing pico_stdlib hardware_dma hardware_pio)
pico_enable_stdio_uart(pio_dma_timing 1)
pico_enable_stdio_usb(pio_dma_timing 1)
pico_add_hex_output(pio_dma_timing)
pico_add_bin_output(pio_dma_timing)
pico_add_dis_output(pio_dma_timing)
