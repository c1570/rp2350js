import { readFileSync } from 'fs';
import { describe, expect, it } from 'vitest';
import { RP2350 } from '../rp2350';
import { ConsoleLogger, LogLevel } from '../utils/logging';

// Runs the test/m33_timing firmware (unrolled loads, stores and their uses, cycles per
// operation; the cost of an interrupt and of tail-chaining) and compares it with a
// capture from an RP2350A (test/m33_timing/hardware-output.txt).
// The hardware loses a cycle every few accesses when the instruction fetch and the data
// access hit the same SRAM bank (up to about 0.27 per op here), which the emulator does
// not model; a load-use stall is a whole cycle.
const TOLERANCE = 0.3;
const INTERRUPT_TOLERANCE_CYCLES = 2;

function parse(lines: string[]): Map<string, number> {
  const result = new Map<string, number>();
  for (const l of lines) {
    const m = /^(.+?)\s+(\d+(?:\.\d+)?) (cyc\/op|cycles)$/.exec(l);
    if (m) result.set(m[1], parseFloat(m[2]));
  }
  return result;
}

describe('Cortex-M33 timing firmware (test/m33_timing)', () => {
  it('takes the cycles of an RP2350A', () => {
    const chip = new RP2350({ coreArch: 'arm', loadFirmware: './test/m33_timing/m33_timing.hex' });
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
    for (let steps = 0; !done && steps < 100_000_000; steps++) chip.step();
    expect(done).toBe(true);

    const emulated = parse(lines);
    const hardware = parse(
      readFileSync('./test/m33_timing/hardware-output.txt', 'utf8').split('\n')
    );
    expect(hardware.size).toBeGreaterThan(30);
    const off: string[] = [];
    for (const [name, cycles] of hardware) {
      const got = emulated.get(name);
      const allowed = name.startsWith('irq ') ? INTERRUPT_TOLERANCE_CYCLES : TOLERANCE;
      if (got === undefined || Math.abs(got - cycles) > allowed) {
        off.push(`${name}: hardware ${cycles}, emulator ${got}`);
      }
    }
    expect(off).toEqual([]);
  }, 60_000);
});
