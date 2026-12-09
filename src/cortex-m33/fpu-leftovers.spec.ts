/**
 * FPU instructions swept against the RP2350A: double-precision VLDM/VSTM, the scalar
 * VMOV Dd[x] lane mapping, and VSCCLRM, which the core treats as undefined.
 */

import { describe, expect, it } from 'vitest';
import { RP2350 } from '../rp2350';

const SRAM = 0x20000000;

/** Runs one halfword-encoded instruction from SRAM and returns the core after it. */
function runOne(hw0: number, hw1: number, regs: Record<number, number> = {}) {
  const chip = new RP2350({ coreArch: 'arm' });
  const core = chip.armCore0;
  core.PC = SRAM;
  core.ppb().cpacr = 0x00ffcf03;
  for (const [r, v] of Object.entries(regs)) core.regs.r[Number(r)] = v >>> 0;
  chip.writeUint16(SRAM, hw0);
  chip.writeUint16(SRAM + 2, hw1);
  core.executeInstruction();
  return { chip, core };
}

describe('Cortex-M33 FPU leftovers', () => {
  it('VLDMIA with a double-precision list loads both words of each D register', () => {
    const chip = new RP2350({ coreArch: 'arm' });
    const core = chip.armCore0;
    core.PC = SRAM;
    core.ppb().cpacr = 0x00ffcf03;
    for (let i = 0; i < 8; i++) chip.writeUint32(0x20010000 + i * 4, 0x1000 + i);
    core.regs.r[0] = 0x20010000;
    chip.writeUint16(SRAM, 0xec90); // vldmia r0, {d0-d3}
    chip.writeUint16(SRAM + 2, 0x0b08);
    core.executeInstruction();
    expect(Array.from(core.regs.s.slice(0, 8))).toEqual([
      0x1000, 0x1001, 0x1002, 0x1003, 0x1004, 0x1005, 0x1006, 0x1007,
    ]);
    expect(core.PC).toBe(SRAM + 4);
  });

  it('VLDMDB with writeback moves the base down by the list size', () => {
    const { core } = runOne(0xed32, 0x6b04, { 2: 0x20010010 }); // vldmdb r2!, {d6-d7}
    expect(core.regs.r[2]).toBe(0x20010000);
  });

  it('VMOV Dd[x] maps lane x of Dd onto S(2*Dd + x)', () => {
    // vmov d1[0], r6 writes s2; vmov.32 d3[1], r8 writes s7.
    const a = runOne(0xee01, 0x6b10, { 6: 0xabcd0001 });
    expect(a.core.regs.s[2]).toBe(0xabcd0001);
    const b = runOne(0xee23, 0x8b10, { 8: 0xabcd0008 });
    expect(b.core.regs.s[7]).toBe(0xabcd0008);
  });

  it('VMOV r7, Dd[x] reads the lane back into a core register', () => {
    const chip = new RP2350({ coreArch: 'arm' });
    const core = chip.armCore0;
    core.PC = SRAM;
    core.ppb().cpacr = 0x00ffcf03;
    core.regs.s[5] = 0x40000005;
    chip.writeUint16(SRAM, 0xee32); // vmov r7, d2[1]
    chip.writeUint16(SRAM + 2, 0x7b10);
    core.executeInstruction();
    expect(core.regs.r[7]).toBe(0x40000005);
  });

  it('VSCCLRM raises a UsageFault with UNDEFINSTR on the Cortex-M33', () => {
    for (const hw1 of [0x8a04, 0x8b04]) {
      const { core } = runOne(0xec9f, hw1, { 13: 0x20020000 }); // SP for the exception frame
      expect(core.ppb().cfsr & (1 << 16)).toBe(1 << 16);
    }
  });
});
