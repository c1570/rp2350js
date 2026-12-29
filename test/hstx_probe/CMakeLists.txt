# RAM-only HSTX probe for a real RP2350 board, loaded over SWD, stdio over RTT.
#
#   export PICO_SDK_PATH=<pico-sdk>
#   cmake -G Ninja -S test/hstx_probe -B <build> && cmake --build <build>
#   test/usb_host_probe/run.py <build>/p_hstx.elf              (board)
#   npx tsx test/hstx_probe/emu.ts <build>/p_hstx.hex <build>/p_hstx.elf   (emulator)
cmake_minimum_required(VERSION 3.13)

set(PICO_PLATFORM rp2350-arm-s)
set(PICO_BOARD pico2)
set(PICO_NO_PICOTOOL 1)

include($ENV{PICO_SDK_PATH}/external/pico_sdk_import.cmake)

project(hstx_probe C CXX ASM)
pico_sdk_init()

add_executable(p_hstx p_hstx.c)
pico_set_binary_type(p_hstx no_flash)
target_include_directories(p_hstx PRIVATE ${CMAKE_CURRENT_LIST_DIR}/../usb_host_probe)
target_link_libraries(p_hstx pico_stdlib hardware_clocks hardware_dma hardware_pio hardware_resets)
pico_enable_stdio_rtt(p_hstx 1)
pico_enable_stdio_uart(p_hstx 0)
pico_enable_stdio_usb(p_hstx 0)
target_compile_definitions(p_hstx PRIVATE BUFFER_SIZE_UP=16384
                           SEGGER_RTT_MODE_DEFAULT=SEGGER_RTT_MODE_BLOCK_IF_FIFO_FULL)
pico_add_hex_output(p_hstx)
