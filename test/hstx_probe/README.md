# HSTX probe

A RAM-only program that records what the RP2350's HSTX puts on GPIO 12 to 19, for comparison with
the emulator. It loads over SWD and prints over RTT; flash and OTP are never written. It drives the
pins, so nothing else may: it stops if they don't follow the pulls. Build and run commands are in
`CMakeLists.txt`. Outputs of an RP2350A (`*_runN`) and the emulator are in `results/`;
`compare.py` compares two of them. `src/peripherals/hstx_rp2350.spec.ts` checks the emulator
against the recorded output.

Measured on the board, beyond the datasheet:

- The running balance of the TMDS encoder goes on over TMDS commands, NOPs and underruns. RAW
  commands and EN = 0 reset it.
- `x_REPEAT` commands do use `x_N_SHIFTS`: the expansion shifter reloads the same word each time.
  The word leaves the FIFO with the last reload, never for an endless repeat.
- The other opcodes (4 to 14) work like RAW, but with the shift settings of the encoder.
- After its last shift, the output shifter rotates once more and holds. The two halves of the cycle
  still select different bits, so pins with SEL_P != SEL_N may go on toggling. The clock holds.
- The expander takes one word per clk_hstx cycle, NOPs as well, and works one output word ahead.
- EN = 0 leaves the FIFO alone, but the word in the shifter and the one prepared are lost.
- Triggering a DMA channel requests as many transfers as the FIFO has room for.
- A word written to an idle HSTX reaches the pins after about 5 cycles of clk_hstx.
- A divisor of 0 in CLK_HSTX_DIV and CLK_PERI_DIV means 4.

Known differences of the emulator: it has no frequency counter, and accesses to the control
registers take no extra time, so EN changes sooner after another.
