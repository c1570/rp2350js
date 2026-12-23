# Benchmark kernels on real RISC-V cores

Times the four CPU kernels of `benchmark.c`, plus a few loads, stores and loops, on the Hazard3
cores of an RP2350 and in the emulator. The images run from SRAM; the board's flash and OTP are
never written. It needs a CMSIS-DAP debug probe and OpenOCD 0.12.0; build steps are in
`CMakeLists.txt`.

    test/benchmark/riscv_hardware/run.py <build>/kernels_scratch.elf
    npx tsx test/benchmark/riscv_hardware/emu.ts <build>/kernels_scratch.hex

Both print the same table: cycles per kernel call (average of 200), then cycles per sequence.
Outputs from an RP2350A (`*_runN`) and the emulator are in `results/`.

- `kernels_scratch` (code in scratch X): the emulator is within one cycle per call.
- `kernels_sram` (code in striped SRAM): `hash` takes 65 cycles more on the board and `sort` 16,
  because instruction fetches and data accesses collide on an SRAM bank. The emulator does not
  model that.

If `run.py` is interrupted, the chip can stay on the RISC-V cores, where the Arm probe scripts
report "Target not examined yet". A power cycle brings the Arm cores back.
