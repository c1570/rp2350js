import { readFileSync } from 'fs';
import { describe, expect, it } from 'vitest';
import { RP2350 } from '../rp2350';
import { ConsoleLogger, LogLevel } from '../utils/logging';

// Runs the test/m33_dcp check firmware, which drives every pico-sdk canned DCP sequence
// with random operands and compares the results with references that do not use the
// DCP (libgcc, the FPU, integer code), then uses doubles from an interrupt handler while
// the main loop is in the middle of canned sequences. The output, including the hash of
// every result and the edge-case and register probes, is also compared line by line with
// a capture from an RP2350A (test/m33_dcp/hardware-output.txt).
describe('DCP check firmware (test/m33_dcp)', () => {
  it('matches the references for every canned sequence', () => {
    const chip = new RP2350({ coreArch: 'arm', loadFirmware: './test/m33_dcp/m33_dcp.hex' });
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

    expect(lines).toContain('printf: 0.10000000000000000 3.250000 -1.500000e-07');
    const checked = lines.filter((l) => / vectors +\d+ mismatches/.test(l));
    // 27 canned operations with random operands, then sdk_dops, fma_exact and irq_main
    expect(checked.length).toBe(30);
    expect(checked.filter((l) => !/ vectors +0 mismatches/.test(l))).toEqual([]);
    const irq = lines.find((l) => l.startsWith('irq_handler'));
    expect(irq).toMatch(/mismatches in dmul 0, dadd 0, sqrt 0, ddiv 0/);
    expect(irq).not.toMatch(/calls, 0 with the DCP engaged/);

    // The interrupt statistics depend on timing; everything else is deterministic
    const deterministic = (all: string[]) => all.filter((l) => !l.startsWith('irq_handler'));
    const hardware = readFileSync('./test/m33_dcp/hardware-output.txt', 'utf8')
      .trimEnd()
      .split('\n');
    expect(deterministic(lines.slice(lines.indexOf('--- DCP check ---')))).toEqual(
      deterministic(hardware)
    );
  }, 120_000);

  // The special-operand part of test/m33_dcp_probe: results on NaN, infinity, zero and
  // denormal operands for the double and single precision sequences, compared with a
  // capture from an RP2350A (test/m33_dcp_probe/hardware-output-specials.txt).
  it('matches the hardware on NaN, infinity, zero and denormal operands', () => {
    const chip = new RP2350({
      coreArch: 'arm',
      loadFirmware: './test/m33_dcp_probe/m33_dcp_probe_specials.hex',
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
    // The firmware waits up to 5 s for a USB host first
    for (let steps = 0; !done && steps < 1_500_000_000; steps++) chip.step();
    expect(done).toBe(true);
    const hardware = readFileSync('./test/m33_dcp_probe/hardware-output-specials.txt', 'utf8')
      .trimEnd()
      .split('\n');
    expect(lines).toEqual(hardware);
  }, 120_000);
});
