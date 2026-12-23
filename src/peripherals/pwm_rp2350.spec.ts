import { describe, expect, it } from 'vitest';
import { IRQ2350 } from '../irq_rp2350';
import { DREQChannel2350 } from './dma_rp2350';
import { RP2350 } from '../rp2350';
import { FUNCTION_PWM } from '../gpio-pin';

// The RP2350 has 12 PWM slices (registers CH0..CH11, then EN, INTR and the interrupt
// registers of IRQ 0 and IRQ 1); the offsets and behaviour match an RP2350A.
const PWM = 0x400a8000;
const EN = 0xf0;
const INTR = 0xf4;
const IRQ0_INTE = 0xf8;
const IRQ0_INTF = 0xfc;
const IRQ0_INTS = 0x100;
const IRQ1_INTE = 0x104;
const IRQ1_INTF = 0x108;
const IRQ1_INTS = 0x10c;
const CH_STRIDE = 0x14;
const CSR = 0x00;
const DIV = 0x04;
const TOP = 0x10;

function setup() {
  const chip = new RP2350({ coreArch: 'riscv' });
  const w = (offset: number, value: number) => chip.writeUint32(PWM + offset, value);
  const r = (offset: number) => chip.readUint32(PWM + offset);
  return { chip, w, r };
}

// Lets every enabled slice wrap a few times
function run(chip: RP2350) {
  for (let i = 0; i < 2000; i++) chip.step();
}

describe('RP2350 PWM', () => {
  it('has the registers of 12 slices', () => {
    const { w, r } = setup();
    for (let slice = 0; slice < 12; slice++) {
      w(slice * CH_STRIDE + TOP, 100 + slice);
      w(slice * CH_STRIDE + DIV, 1 << 4);
    }
    for (let slice = 0; slice < 12; slice++) {
      expect(r(slice * CH_STRIDE + TOP)).toBe(100 + slice);
    }
    w(EN, 0xfff);
    expect(r(EN)).toBe(0xfff);
    expect(r(11 * CH_STRIDE + CSR) & 1).toBe(1);
    w(EN, 0x800 | 0x1);
    expect(r(EN)).toBe(0x801);
    w(EN, 0);
  });

  it('wraps every slice and sets its INTR bit', () => {
    const { chip, w, r } = setup();
    for (let slice = 0; slice < 12; slice++) {
      w(slice * CH_STRIDE + TOP, 9);
      w(slice * CH_STRIDE + DIV, 1 << 4);
    }
    w(EN, 0x600); // slices 9 and 10
    run(chip);
    expect(r(INTR)).toBe(0x600);
    w(INTR, 0x200);
    w(EN, 0);
    expect(r(INTR) & 0x200).toBe(0);
    expect(r(INTR) & 0x400).toBe(0x400);
  });

  it('routes IRQ 0 and IRQ 1 separately', () => {
    const { chip, w, r } = setup();
    for (const slice of [9, 10]) {
      w(slice * CH_STRIDE + TOP, 9);
      w(slice * CH_STRIDE + DIV, 1 << 4);
    }
    w(IRQ0_INTE, 1 << 9);
    w(IRQ1_INTE, 1 << 10);
    w(EN, 0x600);
    run(chip);
    w(EN, 0);
    expect(r(INTR)).toBe(0x600);
    expect(r(IRQ0_INTS)).toBe(1 << 9);
    expect(r(IRQ1_INTS)).toBe(1 << 10);
    expect(chip.core0.meipa[IRQ2350.PWM_IRQ_WRAP_0]).toBeTruthy();
    expect(chip.core0.meipa[IRQ2350.PWM_IRQ_WRAP_1]).toBeTruthy();
    w(INTR, 0x400);
    expect(r(IRQ1_INTS)).toBe(0);
    expect(chip.core0.meipa[IRQ2350.PWM_IRQ_WRAP_1]).toBeFalsy();
    expect(chip.core0.meipa[IRQ2350.PWM_IRQ_WRAP_0]).toBeTruthy();
    w(INTR, 0x200);
    expect(chip.core0.meipa[IRQ2350.PWM_IRQ_WRAP_0]).toBeFalsy();
  });

  it('forces interrupts per IRQ', () => {
    const { chip, w, r } = setup();
    w(IRQ0_INTF, 1 << 11);
    expect(r(IRQ0_INTF)).toBe(0x800);
    expect(r(IRQ0_INTS)).toBe(0x800);
    expect(r(IRQ1_INTS)).toBe(0);
    expect(chip.core0.meipa[IRQ2350.PWM_IRQ_WRAP_0]).toBeTruthy();
    expect(chip.core0.meipa[IRQ2350.PWM_IRQ_WRAP_1]).toBeFalsy();
    w(IRQ0_INTF, 0);
    w(IRQ1_INTF, 1 << 8);
    expect(r(IRQ1_INTS)).toBe(0x100);
    expect(r(IRQ0_INTS)).toBe(0);
    expect(chip.core0.meipa[IRQ2350.PWM_IRQ_WRAP_1]).toBeTruthy();
  });

  it('masks the interrupt registers to 12 bits', () => {
    const { w, r } = setup();
    w(IRQ0_INTE, 0xffffffff);
    w(IRQ1_INTE, 0xffffffff);
    w(IRQ0_INTF, 0xffffffff);
    expect(r(IRQ0_INTE)).toBe(0xfff);
    expect(r(IRQ1_INTE)).toBe(0xfff);
    expect(r(IRQ0_INTF)).toBe(0xfff);
  });

  it('requests DMA transfers from slices 8-11', () => {
    const { chip, w } = setup();
    w(11 * CH_STRIDE + TOP, 9);
    w(11 * CH_STRIDE + DIV, 1 << 4);
    // DMA channel 0, not triggered: selects the DREQ, which counts in DBG_CTDREQ
    chip.writeUint32(0x50000010, DREQChannel2350.DREQ_PWM_WRAP11 << 17);
    w(EN, 0x800);
    run(chip);
    expect(chip.readUint32(0x50000800)).toBeGreaterThan(0);
  });

  it('maps slices to pins like the SDK', () => {
    const { chip } = setup();
    const pins = (slice: number) => {
      const c = chip.pwm.channels[slice];
      return [c.pinA1, c.pinB1, c.pinA2, c.pinB2];
    };
    expect(pins(0)).toEqual([0, 1, 16, 17]);
    expect(pins(7)).toEqual([14, 15, 30, 31]);
    expect(pins(8)).toEqual([32, 33, 40, 41]);
    expect(pins(11)).toEqual([38, 39, 46, 47]);
  });
});

// Counter and output behaviour measured on an RP2350A (also the RP2040's PWM block).
describe('PWM counter and outputs', () => {
  const CSR_PH_CORRECT = 1 << 1;
  const CC = 0x0c;

  // Runs slice 0 one counter count at a time (at DIV 1) and records the counter and output A
  function trace(csr: number, top: number, cc: number, counts: number) {
    const { chip, w } = setup();
    w(DIV, 1 << 4);
    w(TOP, top);
    w(CC, cc);
    w(CSR, csr | 1);
    const cycleNanos = 1e9 / chip.clkSys;
    const seen: Array<{ ctr: number; a: boolean }> = [];
    chip.clock.tick(cycleNanos / 10); // the counter rounds to the nearest count
    for (let i = 0; i < counts; i++) {
      seen.push({ ctr: chip.pwm.channels[0].timer.counter, a: chip.pwm.getPinValue(0) });
      chip.clock.tick(cycleNanos);
    }
    return seen;
  }

  it('holds a phase-correct counter at both ends for two counts', () => {
    const seen = trace(CSR_PH_CORRECT, 3, 1, 20);
    expect(seen.map((s) => s.ctr)).toEqual([
      0, 1, 2, 3, 3, 2, 1, 0, 0, 1, 2, 3, 3, 2, 1, 0, 0, 1, 2, 3,
    ]);
  });

  it('has a phase-correct period of 2 * (TOP + 1) counts', () => {
    const { chip, w, r } = setup();
    w(DIV, 1 << 4);
    w(TOP, 29);
    w(CSR, CSR_PH_CORRECT | 1);
    const cycleNanos = 1e9 / chip.clkSys;
    chip.clock.tick(100 * 60 * cycleNanos + cycleNanos / 2);
    // 100 periods of 60 counts: the INTR bit was set at every wrap
    expect(r(INTR) & 1).toBe(1);
    expect(chip.pwm.channels[0].timer.counter).toBeLessThanOrEqual(1);
  });

  it('drives a phase-correct output high while the counter is below CC', () => {
    const seen = trace(CSR_PH_CORRECT, 9, 3, 60);
    let highCounts = 0;
    for (const { ctr, a } of seen) {
      if (a) highCounts++;
      expect(a).toBe(ctr < 3);
    }
    // 2 * CC counts per period of 20
    expect(highCounts).toBe(18);
  });

  it('keeps a phase-correct output low for CC=0 and high for CC above TOP', () => {
    expect(trace(CSR_PH_CORRECT, 9, 0, 40).every((s) => !s.a)).toBe(true);
    expect(trace(CSR_PH_CORRECT, 9, 12, 40).every((s) => s.a)).toBe(true);
  });

  it('divides by 256 + fraction / 16 - 16 * fraction for an integer part of 0 (RP2350A)', () => {
    const { chip, w } = setup();
    const prescaler = (div: number) => {
      w(DIV, div);
      return chip.pwm.channels[0].timer.prescaler;
    };
    expect(prescaler(0x000)).toBe(256);
    expect(prescaler(0x001)).toBe(240 + 1 / 16);
    expect(prescaler(0x002)).toBe(224 + 2 / 16);
    expect(prescaler(0x008)).toBe(128 + 8 / 16);
    expect(prescaler(0x00f)).toBe(16 + 15 / 16);
    expect(prescaler(0x010)).toBe(1);
    expect(prescaler(0x011)).toBe(1 + 1 / 16);
    expect(prescaler(0x01f)).toBe(1 + 15 / 16);
    expect(prescaler(0xff0)).toBe(255);
  });

  it('keeps a disabled slice stopped when DIV is written', () => {
    const { chip, w } = setup();
    w(DIV, 1 << 4);
    w(DIV, 2 << 4);
    chip.clock.tick(1000);
    expect(chip.pwm.channels[0].timer.counter).toBe(0);
  });

  it('reports OETOPAD and leaves the reserved OEFROMPERI bit 0 in the GPIO status of an output PWM pin (RP2350)', () => {
    const { chip } = setup();
    chip.gpio[0].ctrl = FUNCTION_PWM;
    const status = chip.readUint32(0x40028000);
    expect(status & (1 << 13)).toBe(1 << 13);
    expect(status & (1 << 12)).toBe(0);
  });
});
