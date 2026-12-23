# RAM-only probe firmwares for a real RP2350 board, loaded over SWD by run.py, stdio over RTT.
#
#   export PICO_SDK_PATH=<pico-sdk>
#   cmake -G Ninja -S test/usb_host_probe -B <build>
#   cmake --build <build>
#   test/usb_host_probe/run.py <build>/bringup.elf
cmake_minimum_required(VERSION 3.13)

set(PICO_PLATFORM rp2350-arm-s)
set(PICO_BOARD pico2)
set(PICO_NO_PICOTOOL 1)

include($ENV{PICO_SDK_PATH}/external/pico_sdk_import.cmake)

project(usb_host_probe C CXX ASM)
pico_sdk_init()

# add_probe(<name> <library>...) builds <name>.c into an SRAM image.
function(add_probe name)
  add_executable(${name} ${name}.c)
  pico_set_binary_type(${name} no_flash)
  target_include_directories(${name} PRIVATE ${CMAKE_CURRENT_LIST_DIR})
  target_link_libraries(${name} pico_stdlib ${ARGN})
  pico_enable_stdio_rtt(${name} 1)
  pico_enable_stdio_uart(${name} 0)
  pico_enable_stdio_usb(${name} 0)
  # Nothing is dropped: printing waits for the host once the buffer is full, so programs
  # record measurements in RAM and print them afterwards.
  target_compile_definitions(${name} PRIVATE BUFFER_SIZE_UP=32768
                             SEGGER_RTT_MODE_DEFAULT=SEGGER_RTT_MODE_BLOCK_IF_FIFO_FULL)
  pico_add_bin_output(${name})
  pico_add_dis_output(${name})
endfunction()

add_probe(bringup hardware_clocks)
add_probe(msc tinyusb_host)
add_probe(irqload tinyusb_host hardware_clocks)
add_probe(address hardware_resets)
foreach(p p_bus p_fail p_buffers p_intep p_first p_late p_timing p_access p_branch p_alu revive)
  add_probe(${p} hardware_resets hardware_clocks pico_multicore)
endforeach()
# Their test code takes the place of the unused core 1 stack in scratch X.
foreach(p p_access p_branch p_alu)
  target_compile_definitions(${p} PRIVATE PICO_CORE1_STACK_SIZE=0x100)
endforeach()
