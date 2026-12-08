import { readFileSync } from 'fs';
import { describe, expect, it } from 'vitest';
import { RP2350 } from '../rp2350';
import { ConsoleLogger, LogLevel } from '../utils/logging';

// Runs the test/dcp_timing firmware (cycles per DCP instruction, per operation whose result
// is needed, per interlock, and per pico-sdk canned sequence) and compares it with a capture
// from an RP2350A (test/dcp_timing/hardware-output.txt).
//
// Per-instruction numbers are exact: a DCP instruction is one cycle whatever the operation.
// The canned sequences are only good to a couple of cycles, because their cost is mostly
// their core instructions and those instructions' dependency chains (the firmware's own
// `mul <op>+use` rows show the one-cycle latency the model does model), not the DCP.
const TOLERANCE = 0.3;
const SEQUENCE_TOLERANCE = 2;

// Rows the emulator does not model, because they measure something other than the DCP:
//  - `br ...` and `call empty`: what a bl/bx pair costs (4 cycles on an RP2350A, 6 in the
//    emulator), i.e. ordinary branch timing.
//  - `int ldr+...`: a load from SRAM, whose cost on hardware varies with the SRAM bank the
//    instruction fetch hits (see the note in timing-firmware.spec.ts), so the row is not a
//    DCP measurement.
function unmodelled(name: string): boolean {
  return name.startsWith('br ') || name === 'call empty' || name.startsWith('int ldr+');
}

function tolerance(name: string): number {
  return name.startsWith('call ') ? SEQUENCE_TOLERANCE : TOLERANCE;
}

function parse(lines: string[]): Map<string, number> {
  const result = new Map<string, number>();
  for (const l of lines) {
    const m = /^(.+?)\s+(\d+(?:\.\d+)?) (cyc\/op|cycles)$/.exec(l);
    if (m) result.set(m[1], parseFloat(m[2]));
  }
  return result;
}

describe('DCP timing firmware (test/dcp_timing)', () => {
  it('takes the cycles of an RP2350A', () => {
    const chip = new RP2350({ coreArch: 'arm', loadFirmware: './test/dcp_timing/dcp_timing.hex' });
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
      readFileSync('./test/dcp_timing/hardware-output.txt', 'utf8').split('\n')
    );
    expect(hardware.size).toBeGreaterThan(90);

    const off: string[] = [];
    let compared = 0;
    for (const [name, cycles] of hardware) {
      if (unmodelled(name)) continue;
      compared++;
      const got = emulated.get(name);
      if (got === undefined || Math.abs(got - cycles) > tolerance(name)) {
        off.push(`${name}: hardware ${cycles}, emulator ${got}`);
      }
    }
    // Everything but the rows unmodelled() skips is checked, so a renamed or dropped row
    // cannot silently shrink the comparison
    expect(compared).toBeGreaterThan(80);
    expect(off).toEqual([]);
  }, 120_000);
});
