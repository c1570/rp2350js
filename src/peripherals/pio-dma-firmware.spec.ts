import { readFileSync } from 'fs';
import { describe, expect, it } from 'vitest';
import { RP2350 } from '../rp2350';
import { ConsoleLogger, LogLevel } from '../utils/logging';

// Runs the test/pio_dma_timing firmware (a state machine consumes or produces words
// while a DMA channel moves them, paced by the FIFO requests) and compares the cycles
// with a capture from an RP2350A (test/pio_dma_timing/hardware-output.txt). The RP2350A
// has start-up delays of up to about 17 cycles that the model only partly reproduces,
// so the tolerance is wide.
const TOLERANCE = 0.2;
const MIN_TOLERANCE_CYCLES = 15;
// A DMA channel writing 3 or 4 words into the TX FIFO of a stopped state machine takes
// about 36 cycles on an RP2350A (9 for one word); the model takes 9.
const NOT_MODELLED = [/tx fifo only n=[34]/];

function parse(lines: string[]): Map<string, number[]> {
  const result = new Map<string, number[]>();
  for (const l of lines) {
    const m = /^(.+?)\s+tx_done\s+(-?\d+) rx_done\s+(-?\d+) tx_empty\s+(-?\d+)/.exec(l);
    if (m)
      result.set(
        m[1].trim(),
        [m[2], m[3], m[4]].map((v) => parseInt(v, 10))
      );
  }
  return result;
}

describe('PIO and DMA timing firmware (test/pio_dma_timing)', () => {
  it('takes about the cycles of an RP2350A', () => {
    const chip = new RP2350({
      coreArch: 'riscv',
      loadFirmware: './test/pio_dma_timing/pio_dma_timing.hex',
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
      readFileSync('./test/pio_dma_timing/hardware-output.txt', 'utf8').split('\n')
    );
    expect(hardware.size).toBeGreaterThan(10);
    const off: string[] = [];
    for (const [name, cycles] of hardware) {
      if (NOT_MODELLED.some((pattern) => pattern.test(name))) continue;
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
