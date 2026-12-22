# Builds usb_host_msc.hex: TinyUSB host-mode MSC exerciser (UART0 log, then CDC report in device mode).
#
#   export PICO_SDK_PATH=<pico-sdk>
#   cmake -G Ninja -S demo/usb_host_msc -B build/usb_host_msc \
#     -DPICO_BOARD=pico2 -DPICO_PLATFORM=rp2350-arm-s
#   cmake --build build/usb_host_msc
#   cp build/usb_host_msc/usb_host_msc.hex demo/usb_host_msc/
cmake_minimum_required(VERSION 3.13)

set(PICO_PLATFORM rp2350-arm-s)
set(PICO_BOARD pico2)
set(PICO_NO_PICOTOOL 1)

include($ENV{PICO_SDK_PATH}/external/pico_sdk_import.cmake)

project(usb_host_msc C CXX ASM)
pico_sdk_init()

add_executable(usb_host_msc src/main.c src/usb_descriptors.c)
target_include_directories(usb_host_msc PRIVATE ${CMAKE_CURRENT_LIST_DIR}/src)
target_link_libraries(usb_host_msc pico_stdlib pico_unique_id tinyusb_host tinyusb_device)
pico_enable_stdio_uart(usb_host_msc 1)
pico_enable_stdio_usb(usb_host_msc 0)
pico_add_hex_output(usb_host_msc)
pico_add_dis_output(usb_host_msc)
