# Builds the PIO interrupt timing calibration firmware (test/pio_irq_timing) for an RP2350A.
#
#   cmake -S test/pio_irq_timing/src -B build/pio_irq_timing_arm -DPICO_PLATFORM=rp2350-arm-s \
#     -DPICO_SDK_PATH=<pico-sdk >= 2.3.1>
#   cmake -S test/pio_irq_timing/src -B build/pio_irq_timing_riscv -DPICO_PLATFORM=rp2350-riscv \
#     -DPICO_SDK_PATH=<pico-sdk >= 2.3.1> -DPICO_TOOLCHAIN_PATH=<riscv gcc>
#   cmake --build build/pio_irq_timing_arm   (and ..._riscv)
#
# Output goes to both UART0 (GP0/GP1) and USB CDC.
cmake_minimum_required(VERSION 3.13)

if(NOT PICO_PLATFORM)
  set(PICO_PLATFORM rp2350-arm-s)
endif()
set(PICO_BOARD pico2)
set(PICO_NO_PICOTOOL 1)

include(${PICO_SDK_PATH}/external/pico_sdk_import.cmake)

project(pio_irq_timing C CXX ASM)
pico_sdk_init()

add_executable(pio_irq_timing pio_irq_timing.c)
target_link_libraries(pio_irq_timing pico_stdlib hardware_pio hardware_irq)
pico_enable_stdio_uart(pio_irq_timing 1)
pico_enable_stdio_usb(pio_irq_timing 1)
pico_add_hex_output(pio_irq_timing)
pico_add_bin_output(pio_irq_timing)
pico_add_dis_output(pio_irq_timing)
