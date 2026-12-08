cmake_minimum_required(VERSION 3.12)
include(pico_sdk_import.cmake)

project(benchmark C CXX ASM)
set(CMAKE_C_STANDARD 11)
set(CMAKE_CXX_STANDARD 17)

pico_sdk_init()

add_executable(benchmark
        benchmark.c
)

target_compile_options(benchmark PRIVATE -Wall -O2)

target_link_libraries(benchmark
        pico_stdlib
        hardware_pio
)

pico_enable_stdio_usb(benchmark 0)
pico_enable_stdio_uart(benchmark 1)

pico_add_extra_outputs(benchmark)
