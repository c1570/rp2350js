# DMA probes

RAM-only programs that record how the RP2350's DMA behaves, for comparison with the emulator.
They load over SWD and print over RTT; flash and OTP are never written. Build and run commands
are in `CMakeLists.txt`. Outputs from an RP2350A (`*_runN`) and the emulator are in `results/`.

- `p_zero`: channels triggered with a transfer count of 0: completion, interrupt and chaining.
- `p_pwm`: channels paced by a PWM wrap: transfer times, stored requests, highest rate.

Measured on the board:

- A channel with a count of 0 finishes about one register read after the trigger, even if its
  DREQ is idle. It raises its interrupt unless IRQ_QUIET is set.
- It triggers its CHAIN_TO channel only if it was the last channel to write (RP2350-E8). After a
  DMA reset, channel 0 chained without having written.
- Each PWM wrap requests one transfer from every channel that selects it. Wraps are counted
  (DBG_CTDREQ, up to 63) even while the channel is disabled or idle; a trigger clears the count.
