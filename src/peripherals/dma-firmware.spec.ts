import { readFileSync } from 'fs';
import { describe, expect, it } from 'vitest';
import { RP2350 } from '../rp2350';
import { ConsoleLogger, LogLevel } from '../utils/logging';

// Runs the test/dma_timing firmware (cycles from a DMA trigger to the end of the
// transfer, for different sizes, concurrent channels, priorities and pacing) and compares
// it with a capture from an RP2350A (test/dma_timing/hardware-output.txt).
const TOLERANCE = 0.1;
const MIN_TOLERANCE_CYCLES = 3;
// Not modelled: accesses that wait for each other at an SRAM bank. It makes channels that
// alternate slower (1.0 to 1.8 cycles per transfer on an RP2350A), and also a channel while the
// core uses SRAM, as the loop does that waits for two channels: with a loop that stays off the
// SRAM, the high priority channel takes 1043 cycles instead of 1294. The first read of flash
// needs the XIP model.
const NOT_MODELLED = [
  /^two same banks/,
  /^two shift/,
  /^four /,
  /with cpu loop/,
  /from flash$/,
  /high priority ch/,
  /^fast \+ paced 1\/8 ch0/,
];

function parse(lines: string[]): Map<string, number> {
  const result = new Map<string, number>();
  for (const l of lines) {
    const m = /^(.+?)\s+(\d+) cyc /.exec(l);
    if (m) result.set(m[1].trim(), parseInt(m[2], 10));
  }
  return result;
}

describe('DMA timing firmware (test/dma_timing)', () => {
  it('takes the cycles of an RP2350A', () => {
    const chip = new RP2350({
      coreArch: 'riscv',
      loadFirmware: './test/dma_timing/dma_timing.hex',
    });
    chip.logger = new ConsoleLogger(LogLevel.Error, true);
    const lines: string[] = [];
    let line = '';
    let done = false;
    chip.uart[0].onByte = (v: number) => {
      if (v === 10) {
        lines.push(line);
        if (line === '--- done ---') done = true;
        line = '';
      } else if (v !== 13) {
        line += String.fromCharCode(v);
      }
    };
    for (let steps = 0; !done && steps < 200_000_000; steps++) chip.step();
    expect(done).toBe(true);

    const emulated = parse(lines);
    const hardware = parse(
      readFileSync('./test/dma_timing/hardware-output.txt', 'utf8').split('\n')
    );
    expect(hardware.size).toBeGreaterThan(25);
    const off: string[] = [];
    for (const [name, cycles] of hardware) {
      if (NOT_MODELLED.some((pattern) => pattern.test(name))) continue;
      const got = emulated.get(name);
      const allowed = Math.max(MIN_TOLERANCE_CYCLES, cycles * TOLERANCE);
      if (got === undefined || Math.abs(got - cycles) > allowed) {
        off.push(`${name}: hardware ${cycles}, emulator ${got}`);
      }
    }
    expect(off).toEqual([]);
  }, 60_000);
});
