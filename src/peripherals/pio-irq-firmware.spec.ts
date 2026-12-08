import { readFileSync } from 'fs';
import { describe, expect, it } from 'vitest';
import { RP2350 } from '../rp2350';
import { ConsoleLogger, LogLevel } from '../utils/logging';

// Runs the test/pio_irq_timing firmware (cycles from a PIO interrupt trigger to the
// handler, and the cost of entering and leaving the handler, on both cores) and compares
// the cycles with captures from an RP2350A (test/pio_irq_timing/hardware-output-*.txt).
// The model leaves out the 2-3 cycles the interrupt takes from the PIO to the core and
// the position of the state machine clock divider phase, so the tolerance is wide.
const TOLERANCE = 0.15;
const MIN_TOLERANCE_CYCLES = 8;

function parse(lines: string[]): Map<string, number[]> {
  const result = new Map<string, number[]>();
  for (const l of lines) {
    const m =
      /^(.+?)\s+entry\s+(\d+)\.\.\s*(\d+)\s+extra\s+(\d+)\.\.\s*(\d+)\s+total\s+(\d+)\.\.\s*(\d+)/.exec(
        l
      );
    if (m)
      result.set(
        m[1].trim(),
        m.slice(2, 8).map((v) => parseInt(v, 10))
      );
  }
  return result;
}

describe.each(['arm', 'riscv'] as const)('PIO interrupt timing firmware (%s)', (arch) => {
  it('takes about the cycles of an RP2350A', () => {
    const chip = new RP2350({
      coreArch: arch,
      loadFirmware: `./test/pio_irq_timing/pio_irq_timing_${arch}.hex`,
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
      readFileSync(`./test/pio_irq_timing/hardware-output-${arch}.txt`, 'utf8').split('\n')
    );
    expect(hardware.size).toBeGreaterThan(5);
    const off: string[] = [];
    for (const [name, cycles] of hardware) {
      const got = emulated.get(name);
      cycles.forEach((expected, i) => {
        const allowed = Math.max(MIN_TOLERANCE_CYCLES, expected * TOLERANCE);
        if (!got || Math.abs(got[i] - expected) > allowed) {
          off.push(`${name}[${i}]: hardware ${expected}, emulator ${got?.[i]}`);
        }
      });
    }
    expect(off).toEqual([]);
  }, 60_000);
});
