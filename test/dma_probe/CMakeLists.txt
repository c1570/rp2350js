# RAM-only DMA probes for a real RP2350 board, loaded over SWD, stdio over RTT.
#
#   export PICO_SDK_PATH=<pico-sdk>
#   cmake -G Ninja -S test/dma_probe -B <build> && cmake --build <build>
#   test/usb_host_probe/run.py <build>/p_zero.elf                              (board)
#   npx tsx test/usb_host_probe/emu.ts <build>/p_zero.hex <build>/p_zero.elf 60   (emulator)
cmake_minimum_required(VERSION 3.13)

set(PICO_PLATFORM rp2350-arm-s)
set(PICO_BOARD pico2)
set(PICO_NO_PICOTOOL 1)

include($ENV{PICO_SDK_PATH}/external/pico_sdk_import.cmake)

project(dma_probe C CXX ASM)
pico_sdk_init()

foreach(p p_zero p_pwm)
  add_executable(${p} ${p}.c)
  pico_set_binary_type(${p} no_flash)
  target_include_directories(${p} PRIVATE ${CMAKE_CURRENT_LIST_DIR}/../usb_host_probe)
  target_link_libraries(${p} pico_stdlib hardware_clocks hardware_dma hardware_pwm hardware_resets)
  pico_enable_stdio_rtt(${p} 1)
  pico_enable_stdio_uart(${p} 0)
  pico_enable_stdio_usb(${p} 0)
  target_compile_definitions(${p} PRIVATE BUFFER_SIZE_UP=16384
                             SEGGER_RTT_MODE_DEFAULT=SEGGER_RTT_MODE_BLOCK_IF_FIFO_FULL)
  pico_add_hex_output(${p})
endforeach()
