import { describe, expect, it } from 'vitest';
import { RP2350 } from '../../rp2350';

// Cycle counts measured on the Hazard3 cores of an RP2350A.
const SRAM = 0x20000000;
const LI_A5_8 = 0x47a1; // c.li a5, 8
const ADDI_A5 = 0x17fd; // c.addi a5, -1
const NOP = 0x0001;
const ADD = [0x0333, 0x0073]; // add t1, t1, t2

/** Cycles until execution leaves `halfwords`. */
function cycles(halfwords: number[], a0 = 0): number {
  const chip = new RP2350({ coreArch: 'riscv' });
  const cpu = chip.riscvCore0;
  halfwords.forEach((h, i) => chip.writeUint16(SRAM + i * 2, h));
  cpu.pc = SRAM;
  cpu.setRegister(10, a0);
  const start = cpu.cycles;
  while (cpu.pc < SRAM + halfwords.length * 2) cpu.executeInstruction();
  return cpu.cycles - start;
}

describe('Hazard3 branch and load timing', () => {
  it('a loop exit costs a cycle more if a 32-bit instruction straddles two words there', () => {
    const loop = [LI_A5_8, ADDI_A5, 0xfffd]; // ... c.bnez a5, -2
    expect(cycles([...loop, NOP, ...ADD])).toBe(21);
    expect(cycles([...loop, ...ADD, NOP])).toBe(22);
  });

  it('a predicted jump to such an instruction costs nothing extra', () => {
    const body = [...ADD, ADDI_A5, 0xffed]; // ... c.bnez a5, -6
    expect(cycles([NOP, LI_A5_8, ...body, NOP, NOP])).toBe(30);
    // Only the first jump back, which is not predicted yet, costs more
    expect(cycles([LI_A5_8, ...body, NOP, NOP, NOP])).toBe(31);
  });

  it('a load from the USB RAM takes two cycles, a store one', () => {
    const LW = [0x2283, 0x0005]; // lw t0, 0(a0)
    const SW = [0x2023, 0x0055]; // sw t0, 0(a0)
    expect(cycles(LW, 0x50100100)).toBe(2);
    expect(cycles(SW, 0x50100100)).toBe(1);
    expect(cycles(LW, 0x50110040)).toBe(1);
    expect(cycles(LW, SRAM + 0x200)).toBe(1);
  });
});
