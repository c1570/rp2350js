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

  // Measured with test/usb_host_probe, p_branch and p_access
  const MOV = 0x46c0; // mov r8, r8
  const CMP = 0x2900; // cmp r1, #0
  const ADD_W = [0xf109, 0x0901]; // add.w r9, r9, #1
  const B_OVER_1 = 0xe000; // b.n over one halfword
  const BEQ_OVER_1 = 0xd000;
  const CBZ_OVER_1 = 0xb101; // cbz r1

  it('a taken branch pairs with the narrow instruction before it', () => {
    expect(cycles([MOV, B_OVER_1, NOP, MOV])).toBe(1 + 1 + 1);
    expect(cycles([MOV, BEQ_OVER_1, NOP, MOV])).toBe(2 + 1); // Z clear: MOV, (BEQ), NOP, MOV
    expect(cycles([...ADD_W, B_OVER_1, NOP, MOV])).toBe(1 + 2 + 1);
    expect(cycles([MOV, B_OVER_1, NOP, B_OVER_1, NOP, MOV])).toBe(1 + 1 + 2 + 1);
  });

  it('a conditional branch does not pair with the instruction that sets its flags', () => {
    expect(cycles([CMP, BEQ_OVER_1, NOP, MOV])).toBe(1 + 2 + 1);
    expect(cycles([CMP, MOV, BEQ_OVER_1, NOP, MOV])).toBe(1 + 1 + 1 + 1);
    expect(cycles([CMP, B_OVER_1, NOP, MOV])).toBe(1 + 1 + 1);
  });

  it('CBZ takes two cycles when taken, else one', () => {
    expect(cycles([MOV, CBZ_OVER_1, NOP, MOV])).toBe(1 + 2 + 1);
    expect(cycles([MOV, CBZ_OVER_1, MOV, MOV], { 1: 1 })).toBe(4);
  });

  it('branching to a wide instruction at a halfword address takes a cycle more', () => {
    expect(cycles([B_OVER_1, NOP, ...ADD_W])).toBe(2 + 1);
    expect(cycles([MOV, B_OVER_1, NOP, ...ADD_W])).toBe(1 + 1 + 2);
    expect(cycles([MOV, ...ADD_W])).toBe(2);
  });

  it('loading PC takes four cycles', () => {
    // Returns to the end of the sequence through a stack inside it
    const chip = new RP2350({ coreArch: 'arm' });
    const core = chip.armCore0;
    for (const code of [[0xbd00], [0xe8bd, 0x8000], [0xf85d, 0xfb04]]) {
      core.PC = SRAM;
      core.regs.sp = SRAM + 0x100;
      chip.writeUint32(SRAM + 0x100, SRAM + 0x41);
      code.forEach((h, i) => chip.writeUint16(SRAM + i * 2, h));
      const start = core.cycles;
      core.executeInstruction();
      expect(core.PC & ~1).toBe(SRAM + 0x40);
      expect(core.cycles - start).toBe(4);
    }
  });

  it('USB RAM loads take a cycle more, stores and USB registers do not', () => {
    const LDR = 0x6810; // ldr r0, [r2]
    const STR = 0x6010;
    expect(cycles([LDR], { 2: 0x50100100 })).toBe(2);
    expect(cycles([STR], { 2: 0x50100100 })).toBe(1);
    expect(cycles([LDR], { 2: 0x50110040 })).toBe(1);
    expect(cycles([LDR], { 2: SRAM + 0x200 })).toBe(1);
  });

  // Measured with test/usb_host_probe, p_alu
  it('a shifted operand makes the result late by a cycle, but for LSL #1 to #3', () => {
    const USE = [0xf108, 0x0c01]; // add.w r12, r8, #1
    const shifted = (hw1: number) => [0xeb08, 0x0800 | hw1]; // add.w r8, r8, r9, <shift>
    expect(cycles([...shifted(0x00c9), ...USE])).toBe(2); // lsl #3
    expect(cycles([...shifted(0x1009), ...USE])).toBe(3); // lsl #4
    expect(cycles([...shifted(0x0059), ...USE])).toBe(3); // lsr #1
    expect(cycles([...shifted(0x1009), ...ADD_W, ...USE])).toBe(3); // one instruction between
    expect(cycles([...shifted(0x1009), 0xf8c2, 0x8000], { 2: SRAM + 0x200 })).toBe(2); // str.w
    expect(cycles([0xea4f, 0x1808, ...USE])).toBe(2); // mov.w r8, r8, lsl #4
    // eors.w r8, r8, r9, lsl #13; beq: r8 = 0, so taken
    expect(cycles([0xea98, 0x3849, BEQ_OVER_1, NOP, MOV])).toBe(1 + 1 + 2 + 1);
  });

  it('an accumulator does not wait for the instruction before it', () => {
    const MUL = [0xfb09, 0xf809]; // mul r8, r9, r9
    expect(cycles([...MUL, 0xfb09, 0x8c09])).toBe(2); // mla r12, r9, r9, r8
    expect(cycles([...MUL, 0xfb08, 0x9c09])).toBe(3); // mla r12, r8, r9, r9
    expect(cycles([0xf8d2, 0x8000, 0xfb09, 0x8c09], { 2: SRAM + 0x200 })).toBe(2); // ldr.w, mla
  });
});
