import { describe, expect, it } from 'vitest';
import { RP2350 } from '../rp2350';

// Expected values were measured on an RP2350A.

const DWT_CTRL = 0xe0001000;
const DWT_CYCCNT = 0xe0001004;
const DEMCR = 0xe000edfc;
const TRCENA = 1 << 24;

const SRAM = 0x20000000;
const NOP = 0xbf00;
const LDR_R0 = 0x6810; // ldr r0, [r2]
const LDR_R1 = 0x6811; // ldr r1, [r2]
const STR_R3 = 0x6013; // str r3, [r2]
const DSB = [0xf3bf, 0x8f4f];
const ISB = [0xf3bf, 0x8f6f];
const ADDS_R3 = 0x3301; // adds r3, #1
const UDIV = [0xfbb2, 0xf3f2]; // udiv r3, r2, r2
const MOV_R4_R0 = 0x4604;

function setup() {
  const chip = new RP2350({ coreArch: 'arm' });
  chip.currentCore = 0;
  const run = (cycles: number) => chip.core[chip.currentCore].addCycles(cycles);
  const enable = () => {
    chip.writeUint32(DEMCR, TRCENA);
    chip.writeUint32(DWT_CTRL, 1);
    run(1); // the store itself
  };
  const count = () => chip.readUint32(DWT_CYCCNT);
  /** Runs instructions with r2 = &DWT_CYCCNT. */
  const execute = (halfwords: number[], r3 = 0) => {
    const core = chip.armCore0;
    core.PC = SRAM;
    core.regs.r[2] = DWT_CYCCNT;
    core.regs.r[3] = r3;
    halfwords.forEach((h, i) => chip.writeUint16(SRAM + i * 2, h));
    while (core.PC < SRAM + halfwords.length * 2) core.executeInstruction();
    return core.regs.r;
  };
  return { chip, enable, run, count, execute };
}

describe('RP2350 DWT cycle counter', () => {
  it('needs both DEMCR.TRCENA and DWT_CTRL.CYCCNTENA to count', () => {
    const { chip, run, count } = setup();
    for (const trcena of [0, TRCENA]) {
      for (const cyccntena of [0, 1]) {
        chip.writeUint32(DEMCR, trcena);
        chip.writeUint32(DWT_CTRL, cyccntena);
        run(10);
        const before = count();
        run(1000);
        expect(count() - before).toBe(trcena && cyccntena ? 1000 : 0);
      }
    }
  });

  it('keeps its value while stopped and goes on from it', () => {
    const { chip, enable, run, count } = setup();
    chip.writeUint32(DWT_CYCCNT, 0x89abcdef);
    run(1000);
    expect(count()).toBe(0x89abcdef);
    enable();
    run(100);
    expect(count()).toBe(0x89abcdef + 100);
  });

  it('wraps at 32 bits', () => {
    const { chip, enable, run, count } = setup();
    enable();
    chip.writeUint32(DWT_CYCCNT, 0xffffffff);
    run(1);
    expect(count()).toBe(0xffffffff);
    run(5);
    expect(count()).toBe(4);
    run(3 * 0x100000000);
    expect(count()).toBe(4);
  });

  it.each([
    ['nothing', [], 1],
    ['a NOP', [NOP], 1],
    ['2 NOPs', [NOP, NOP], 2],
    ['8 NOPs', new Array(8).fill(NOP), 5],
    ['10 ADDS', new Array(10).fill(ADDS_R3), 11],
    ['DSB', DSB, 3],
    ['ISB', ISB, 3],
    ['UDIV', UDIV, 5],
    ['a use of the result', [MOV_R4_R0], 3],
  ])('two reads with %s in between', (_, between, cycles) => {
    const { enable, execute } = setup();
    enable();
    const r = execute([LDR_R0, ...between, LDR_R1]);
    expect(r[1] - r[0]).toBe(cycles);
  });

  it('a read right after a write returns the value written', () => {
    const { enable, execute } = setup();
    enable();
    expect(execute([STR_R3, LDR_R0], 100)[0]).toBe(100);
  });

  it('is separate for each core', () => {
    const { chip, enable, run, count } = setup();
    enable();
    run(50);
    chip.currentCore = 1;
    expect(chip.readUint32(DWT_CTRL)).toBe(0x40000000);
    run(50);
    expect(count()).toBe(0);
  });

  it('DWT_CTRL and DEMCR read back what the silicon implements', () => {
    const { chip } = setup();
    const ctrl = (value: number) => {
      chip.writeUint32(DWT_CTRL, value);
      return chip.readUint32(DWT_CTRL) >>> 0;
    };
    expect(ctrl(0)).toBe(0x40000000);
    expect(ctrl(0xffffffff)).toBe(0x40bf1fff);
    // POSTINIT is locked while PC sampling or cycle count events are on
    expect(ctrl(0)).toBe(0x400001e0);
    expect(ctrl(0)).toBe(0x40000000);
    expect(ctrl(1 << 22)).toBe(0x40400000);
    expect(ctrl(0xffffefff)).toBe(0x40ff0e1f);
    chip.writeUint32(DEMCR, 0x010d0ff1);
    expect(chip.readUint32(DEMCR)).toBe(0x011d0ff1);
    chip.writeUint32(DEMCR, 0);
    expect(chip.readUint32(DEMCR)).toBe(0x00100000);
  });

  it('is off after a reset', () => {
    const { chip, enable, run, count } = setup();
    enable();
    run(100);
    chip.reset();
    run(100);
    expect(count()).toBe(0);
    expect(chip.readUint32(DWT_CTRL)).toBe(0x40000000);
  });
});
