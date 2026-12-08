import { readFileSync } from 'fs';
import { describe, expect, it } from 'vitest';
import { RP2350 } from '../rp2350';
import { ConsoleLogger, LogLevel } from '../utils/logging';

// Runs the test/riscv_timing firmware (one tight loop per instruction class, mcycle per
// operation) and compares it with a capture from an RP2350A
// (test/riscv_timing/hardware-output.txt).
const TOLERANCE = 0.1;
// Loads and stores in a loop that runs from SRAM lose a cycle whenever the fetch and
// the data access hit the same SRAM bank (about 0.25 per access). The emulator does not
// model bank contention.
const BANK_CONTENTION = [
  'load_indep',
  'load_use_gap (triple)',
  'load_byte',
  'store_indep',
  'store_load (pair)',
  'store_store (pair)',
  'amoadd',
];

function parse(lines: string[]): Map<string, number> {
  const result = new Map<string, number>();
  for (const l of lines) {
    const m = /^(.+?)\s+(\d+\.\d+) cyc\/op/.exec(l);
    if (m) result.set(m[1], parseFloat(m[2]));
  }
  return result;
}

describe('RISC-V timing firmware (test/riscv_timing)', () => {
  it('takes the cycles per operation of an RP2350A', () => {
    const chip = new RP2350({
      coreArch: 'riscv',
      loadFirmware: './test/riscv_timing/riscv_timing.hex',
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
      readFileSync('./test/riscv_timing/hardware-output.txt', 'utf8').split('\n')
    );
    expect(hardware.size).toBeGreaterThan(30);
    const off: string[] = [];
    for (const [name, cycles] of hardware) {
      if (BANK_CONTENTION.includes(name)) continue;
      const got = emulated.get(name);
      if (got === undefined || Math.abs(got - cycles) > TOLERANCE) {
        off.push(`${name}: hardware ${cycles}, emulator ${got}`);
      }
    }
    expect(off).toEqual([]);
  }, 60_000);
});
