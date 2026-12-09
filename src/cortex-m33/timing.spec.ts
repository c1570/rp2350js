/**
 * Instruction cycle counts measured on an RP2350A (test probes m33t2/m33t3):
 * divide length, dual-issued NOP/IT/branches, FPU latency and the busy VDIV.
 */

import { describe, expect, it } from 'vitest';
import { RP2350 } from '../rp2350';

const SRAM = 0x20000000;

/** Cycles taken by `halfwords` (run from SRAM) with the given register values. */
function cycles(halfwords: number[], regs: Record<number, number> = {}): number {
  const chip = new RP2350({ coreArch: 'arm' });
  const core = chip.armCore0;
  core.PC = SRAM;
  core.ppb().cpacr = 0x00ffcf03;
  for (const [r, v] of Object.entries(regs)) core.regs.r[Number(r)] = v >>> 0;
  halfwords.forEach((h, i) => chip.writeUint16(SRAM + i * 2, h));
  const start = core.cycles;
  const count = halfwords.length;
  // Run until the PC passes the sequence (the instructions here are a mix of 16 and 32 bits).
  while (core.PC < SRAM + count * 2) core.executeInstruction();
  return core.cycles - start;
}

const UDIV = [0xfbb2, 0xf1f3]; // udiv r1, r2, r3
const SDIV = [0xfb92, 0xf1f3]; // sdiv r1, r2, r3
const NOP = 0xbf00;
const VDIV = [0xee80, 0x0a81]; // vdiv.f32 s0, s1, s2
const VADD_S4 = [0xee30, 0x2a81]; // vadd.f32 s4, s1, s2
const VADD_S4_FROM_S0 = [0xee30, 0x2a00]; // vadd.f32 s4, s0, s0

describe('Cortex-M33 instruction timing', () => {
  it('divides take longer the more quotient bits there are', () => {
    expect(cycles(UDIV, { 2: 100, 3: 7 })).toBe(5);
    expect(cycles(UDIV, { 2: 0xffffffff, 3: 1 })).toBe(11);
    expect(cycles(UDIV, { 2: 0xffffffff, 3: 0x10000001 })).toBe(4);
    expect(cycles(UDIV, { 2: 5, 3: 100 })).toBe(2);
    expect(cycles(UDIV, { 2: 5, 3: 0 })).toBe(1);
    expect(cycles(SDIV, { 2: -100, 3: 7 })).toBe(5);
    expect(cycles(SDIV, { 2: 0x80000000, 3: -1 })).toBe(11);
  });

  it('a divide result is late by a cycle for its user', () => {
    // adds r4, r1, #1
    expect(cycles([...UDIV, 0x1c4c], { 2: 100, 3: 7 })).toBe(5 + 1 + 1);
  });

  it('every other NOP is free', () => {
    expect(cycles([NOP, NOP, NOP, NOP])).toBe(2);
    expect(cycles([0x3101, NOP, 0x3101, NOP])).toBe(2); // adds r1,#1; nop; ...
  });

  it('MRS and MSR take one cycle', () => {
    expect(cycles([0xf3ef, 0x8110])).toBe(1);
  });

  it('dependent FP arithmetic takes two cycles, independent one', () => {
    expect(cycles([...VADD_S4, ...VADD_S4])).toBe(2);
    expect(cycles([...VADD_S4, 0xee30, 0x2a82])).toBe(3); // vadd s4, s1, s4 uses s4
  });

  it('VDIV occupies the FPU for 14 cycles and delays its user by one more', () => {
    expect(cycles([...VDIV, ...VADD_S4])).toBe(15);
    expect(cycles([...VDIV, ...VADD_S4_FROM_S0])).toBe(16);
    expect(cycles([...VDIV, ...VDIV])).toBe(15);
  });
});
