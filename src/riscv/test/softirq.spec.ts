import { describe, expect, it } from 'vitest';
import { RP2350 } from '../../rp2350';

const SIO = 0xd0000000;
const SOFTIRQ = SIO + 0x1a0;
const SCRATCH = 0x20000000;
const HANDLER = 0x20020000;
const MSIP = 1 << 3;
const MSTATUS_MIE = 1 << 3;

function setup() {
  const chip = new RP2350();
  const cpu = chip.core0;
  chip.writeUint32(SCRATCH, 0x00000013);
  cpu.pc = SCRATCH;
  cpu.next_pc = 0;
  cpu.csrs[0x305] = HANDLER;
  cpu.csrs[0x304] = MSIP;
  cpu.csrs[0x300] = MSTATUS_MIE | (3 << 11);
  return { chip, cpu };
}

describe('SIO RISCV_SOFTIRQ (MIP.MSIP)', () => {
  it('traps with cause 0x80000003 once the core flag is set', () => {
    const { chip, cpu } = setup();
    chip.currentCore = 0;
    chip.writeUint32(SOFTIRQ, 1);
    expect(chip.readUint32(SOFTIRQ)).toBe(0x101);
    cpu.checkForInterrupts();
    expect(cpu.csrs[0x342]).toBe(0x80000003);
    expect(cpu.pc).toBe(HANDLER);
  });

  it('keeps the flag per core and clears it with the CLR bits', () => {
    const { chip, cpu } = setup();
    chip.currentCore = 1;
    chip.writeUint32(SOFTIRQ, 0x1); // core 0 flag, set from core 1
    chip.writeUint32(SOFTIRQ, 0x2);
    expect(chip.readUint32(SOFTIRQ)).toBe(0x303);
    chip.writeUint32(SOFTIRQ, 0x100);
    expect(chip.readUint32(SOFTIRQ)).toBe(0x202);
    cpu.checkForInterrupts();
    expect(cpu.pc).toBe(SCRATCH);
  });

  it('lets a set win over a clear in the same write', () => {
    const { chip } = setup();
    chip.writeUint32(SOFTIRQ, 0x101);
    expect(chip.readUint32(SOFTIRQ)).toBe(0x101);
  });
});

describe('Xh3irq MEIFA', () => {
  it('deasserts a forced IRQ below 46 when the force is written away', () => {
    const { chip, cpu } = setup();
    cpu.csrs[0x300] = 3 << 11;
    cpu.csrs[0x304] = 0;
    // MEIEA window 0 bit 0, then force IRQ 0
    cpu.setCSR(0xbe0, 0x10000, 0);
    cpu.setCSR(0xbe2, 0x10000, 0);
    expect((cpu.csrs[0x344] >>> 11) & 1).toBe(1);
    cpu.setCSR(0xbe2, 0x0, 0);
    expect((cpu.csrs[0x344] >>> 11) & 1).toBe(0);
    expect(chip).toBeDefined();
  });

  it('does not latch an IRQ line when enable or priority writes re-sort a forced IRQ', () => {
    const { cpu } = setup();
    cpu.csrs[0x300] = 3 << 11;
    cpu.csrs[0x304] = 0;
    cpu.setCSR(0xbe2, 0x40000, 0); // force IRQ 2 while it is disabled
    cpu.setCSR(0xbe0, 0x40000, 0); // enable it
    cpu.setCSR(0xbe3, 0x00030000, 0); // set its priority (window 0 holds IRQs 0-3)
    expect((cpu.csrs[0x344] >>> 11) & 1).toBe(1);
    cpu.setCSR(0xbe2, 0x0, 0); // un-force it: no line is behind it
    expect((cpu.csrs[0x344] >>> 11) & 1).toBe(0);
    expect(cpu.irqLine[2]).toBe(0);
  });
});

describe('interrupt during a divide', () => {
  // div x5, x6, x7 at SCRATCH
  const DIV = 0x027342b3;

  function divSetup() {
    const { chip, cpu } = setup();
    chip.writeUint32(SCRATCH, DIV);
    cpu.setRegisterU(6, 100);
    cpu.setRegisterU(7, 7);
    cpu.setRegisterU(5, 0xdead);
    return { chip, cpu };
  }

  it('takes 19 cycles when nothing interrupts it', () => {
    const { cpu } = divSetup();
    cpu.csrs[0x304] = 0;
    const before = cpu.cycles;
    cpu.executeInstruction(); // no alarm is due, so all 19 cycles pass at once
    expect(cpu.cycles - before).toBe(19);
    expect(cpu.getRegisterU(5)).toBe(14);
    expect(cpu.pc).toBe(SCRATCH + 4);
  });

  it('abandons the divide, leaving mepc on it and the result unwritten', () => {
    const { chip, cpu } = divSetup();
    // An alarm inside the divide's cycles makes it run one cycle per step.
    chip.clock.createAlarm({ fire() {} }).schedule(50);
    cpu.executeInstruction(); // issues the divide
    expect(cpu.getRegisterU(5)).toBe(14);
    chip.currentCore = 0;
    chip.writeUint32(SOFTIRQ, 1); // MSIP arrives while the divide still runs
    cpu.checkForInterrupts();
    expect(cpu.csrs[0x342]).toBe(0x80000003);
    expect(cpu.csrs[0x341]).toBe(SCRATCH);
    expect(cpu.getRegisterU(5)).toBe(0xdead);
    expect(cpu.pc).toBe(HANDLER);
  });
});
