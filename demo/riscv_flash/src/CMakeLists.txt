# Builds demo/riscv_flash/flash_test.{hex,dis} for the flash regression test.
#
#   cmake -S demo/riscv_flash/src -B build/riscv_flash \
#     -DPICO_SDK_PATH=<pico-sdk >= 2.3.1> -DPICO_TOOLCHAIN_PATH=<riscv gcc>
#   cmake --build build/riscv_flash
#   cp build/riscv_flash/flash_test.{hex,dis} demo/riscv_flash/
cmake_minimum_required(VERSION 3.13)

set(PICO_PLATFORM rp2350-riscv)
set(PICO_BOARD pico2)
set(PICO_NO_PICOTOOL 1)

include(${PICO_SDK_PATH}/external/pico_sdk_import.cmake)

project(flash_test C CXX ASM)
pico_sdk_init()

add_executable(flash_test flash_test.c)
target_link_libraries(flash_test pico_stdlib hardware_flash)
target_compile_definitions(flash_test PRIVATE
    # Embed boot2, so the SDK flash functions restore XIP through it
    PICO_EMBED_XIP_SETUP=1
    # The test region sits at the top of the detected size (up to 16MB), past
    # the 4MB pico2 default the SDK asserts offsets against
    PICO_FLASH_SIZE_BYTES=16777216
)
pico_enable_stdio_uart(flash_test 1)
pico_enable_stdio_usb(flash_test 0)
pico_add_hex_output(flash_test)
pico_add_dis_output(flash_test)
