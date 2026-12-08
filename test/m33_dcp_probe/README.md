# DCP probe

Dumps raw RP2350 double-precision coprocessor (DCP) state so the emulator's model
(`src/cortex-m33/dcp.ts`) can be checked against an RP2350A. Output goes to UART0 and USB CDC;
a run ends with `--- done ---` and repeats every 2 s. Each part fits in one 20 s capture at
the USB serial rate of the capture setup used, so there are two parts, selected at configure
time with `-DPROBE_PART=<n>`:

- Part 0 (`m33_dcp_probe.uf2`): `RXVD` for operand classes; a snapshot of the whole DCP state
  (xm, ym, efd, xvd, cmp, taken with the peek instructions) after every DCP instruction of
  the canned add, multiply, divide, square root and conversion sequences; and the
  `RYMR`/`RXMQ` seed for each of the 4096 values of the top twelve mantissa bits.
  The seed tables and the register formats in `dcp.ts` come from this output. The snapshots
  after `NRDD`, `ADD1` and `SQR0` show the hardware's internal normalisation state, which the
  model does not reproduce (its final results are identical).
- Part 1 (`m33_dcp_probe_specials.uf2`): results of the double and single precision
  add, subtract, multiply, divide, square root and conversions over NaN payloads,
  infinities, zeros and denormals. `hardware-output-specials.txt` is the capture from a
  RP2350A; `src/cortex-m33/dcp-firmware.spec.ts` compares the emulator's output with it.

Build (pico-sdk 2.3.1 or newer, with TinyUSB):

    cmake -S test/m33_dcp_probe/src -B build/m33_dcp_probe -DPICO_SDK_PATH=<pico-sdk> -DPROBE_PART=0
    cmake --build build/m33_dcp_probe
