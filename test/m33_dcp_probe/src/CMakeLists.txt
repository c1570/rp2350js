# Builds the DCP probe firmware (test/m33_dcp_probe) for an RP2350A.
#
#   cmake -S test/m33_dcp_probe/src -B build/m33_dcp_probe -DPICO_SDK_PATH=<pico-sdk >= 2.3.1>
#   cmake --build build/m33_dcp_probe
#
# probe_ops.S includes a copy of the SDK's dcp_instr.inc.S in which every instruction
# macro ends in SNAP_HOOK, so the canned sequences can be traced instruction by
# instruction. The copy is generated into the build directory.
cmake_minimum_required(VERSION 3.13)

set(PICO_PLATFORM rp2350-arm-s)
set(PICO_BOARD pico2)
set(PICO_NO_PICOTOOL 1)

include(${PICO_SDK_PATH}/external/pico_sdk_import.cmake)

project(m33_dcp_probe C CXX ASM)
pico_sdk_init()

set(HOOKED_DIR ${CMAKE_BINARY_DIR}/hooked)
file(READ ${PICO_SDK_PATH}/src/rp2_common/hardware_dcp/include/hardware/dcp_instr.inc.S DCP_INSTR)
string(REPLACE ".endm" "  SNAP_HOOK\n.endm" DCP_INSTR_HOOKED "${DCP_INSTR}")
file(WRITE ${HOOKED_DIR}/probe_dcp_instr.inc.S "${DCP_INSTR_HOOKED}")

# PROBE_PART 0: register traces and seed tables; 1: results on special operands. Each is
# sized to fit in one 20 s capture.
set(PROBE_PART 0 CACHE STRING "Which part of the probe output to build")

add_executable(m33_dcp_probe probe.c probe_ops.S)
target_compile_definitions(m33_dcp_probe PRIVATE PROBE_PART=${PROBE_PART})
target_include_directories(m33_dcp_probe PRIVATE ${HOOKED_DIR})
target_link_libraries(m33_dcp_probe pico_stdlib hardware_dcp)
pico_enable_stdio_uart(m33_dcp_probe 1)
pico_enable_stdio_usb(m33_dcp_probe 1)
pico_add_hex_output(m33_dcp_probe)
pico_add_bin_output(m33_dcp_probe)
pico_add_dis_output(m33_dcp_probe)
