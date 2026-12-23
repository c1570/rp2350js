# Times the benchmark's CPU kernels on the RISC-V cores of a real RP2350, from SRAM.
#
#   export PICO_SDK_PATH=<pico-sdk>
#   cmake -G Ninja -S test/benchmark/riscv_hardware -B <build> -DCMAKE_BUILD_TYPE=Release \
#     -DPICO_TOOLCHAIN_PATH=<riscv gcc>
#   cmake --build <build>
#   test/benchmark/riscv_hardware/run.py <build>/kernels_scratch.elf
cmake_minimum_required(VERSION 3.13)

set(PICO_PLATFORM rp2350-riscv)
set(PICO_BOARD pico2)
set(PICO_NO_PICOTOOL 1)

include($ENV{PICO_SDK_PATH}/external/pico_sdk_import.cmake)

project(riscv_hardware C CXX ASM)
pico_sdk_init()

# The kernels in striped SRAM, where fetches and data accesses can collide, and in scratch X,
# where they cannot
foreach(v sram scratch)
  add_executable(kernels_${v} kernels.c)
  pico_set_binary_type(kernels_${v} no_flash)
  target_compile_options(kernels_${v} PRIVATE -O2)
  target_link_libraries(kernels_${v} pico_stdlib hardware_pio hardware_resets)
  pico_enable_stdio_uart(kernels_${v} 0)
  pico_enable_stdio_usb(kernels_${v} 0)
  pico_add_hex_output(kernels_${v})
endforeach()
target_compile_definitions(kernels_sram PRIVATE KERNEL=)
target_compile_definitions(kernels_scratch PRIVATE "KERNEL=__scratch_x(\"kernels\")")
