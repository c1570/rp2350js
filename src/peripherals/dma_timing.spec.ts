import { describe, expect, it } from 'vitest';
import { RP2040 } from '../rp2040';
import { RP2350 } from '../rp2350';

// Pacing timers, chains, and techniques that build on the DMA request counter. The expected
// values come from an RP2350A; https://www.linusakesson.net/programming/rp2350/dreq.php
// describes the counter and the techniques.
const SRC = 0x20001000;
const DST = 0x20002000;
const DMA = 0x50000000;
const CTDREQ = DMA + 0x800;
const AL1_CTRL = 0x10;
const PIO0 = 0x50200000;
const PIO_CTRL = PIO0;
const TXF0 = PIO0 + 0x10;
const RXF0 = PIO0 + 0x20;
const INSTR_MEM = PIO0 + 0x48;
const SM0_CLKDIV = PIO0 + 0xc8;
const SM0_EXECCTRL = PIO0 + 0xcc;
const SM0_INSTR = PIO0 + 0xd8;
const ATOMIC_SET = 0x2000;
const ATOMIC_CLR = 0x3000;

const EN = 1;
const BUSY_2350 = 1 << 26;
const SIZE_32 = 2 << 2;
const INCR_READ = 1 << 4;
const PERMANENT = 0x3f;
const TREQ_TIMER0 = 0x3b;
const DREQ_TX0 = 0;
const DREQ_TX1 = 1;
const DREQ_RX0 = 4;
const ENDLESS = 0xffffffff;
const TRIGGER_SELF = 1 << 28;

const PULL = 0x80a0;
const PUSH = 0x8020;
const PUSH_NOBLOCK = 0x8000;
const MOV_ISR_OSR = 0xa0c7;
const NOP_31 = 0xbf42;
const SET_X_5 = 0xe025;

const chips = [
  {
    name: 'RP2040',
    create: () => new RP2040(),
    trigger: 0x430,
    timer0: 0x420,
    treqShift: 15,
    chainShift: 11,
    incrWrite: 1 << 5,
    pwm: 0x40050000,
    resets: 0x4000c000,
    resetPio0: 1 << 10,
  },
  {
    name: 'RP2350',
    create: () => new RP2350({ coreArch: 'riscv' }),
    trigger: 0x450,
    timer0: 0x440,
    treqShift: 17,
    chainShift: 13,
    incrWrite: 1 << 6,
    pwm: 0x400a8000,
    resets: 0x40020000,
    resetPio0: 1 << 11,
  },
];
type ChipInfo = (typeof chips)[0];

function setup(info: ChipInfo) {
  const chip = info.create();
  const w = (address: number, value: number) => chip.writeUint32(address, value >>> 0);
  const r = (address: number) => chip.readUint32(address) >>> 0;
  const cycles = (n: number) => chip.clock.tick((n * 1e9) / chip.clkSys);
  /** Runs the PIOs as well; the CPU spends its time in the bootrom. */
  const run = (n: number) => {
    const end = chip.clock.getNanos() + (n * 1e9) / chip.clkSys;
    while (chip.clock.getNanos() < end) chip.step();
  };
  const ctrl = (treq: number, chain: number, flags = 0) =>
    ((treq << info.treqShift) | (chain << info.chainShift) | SIZE_32 | flags) >>> 0;
  const prepare = (ch: number, from: number, to: number, count: number, control: number) => {
    const base = DMA + ch * 0x40;
    w(base + AL1_CTRL, control);
    w(base, from);
    w(base + 4, to);
    w(base + 8, count);
  };
  const trigger = (mask: number) => w(DMA + info.trigger, mask);
  const requests = (ch: number) => r(CTDREQ + ch * 0x40);
  // A PWM counter that runs at the system clock tells when a transfer read it
  const now = info.pwm + 8;
  w(info.pwm + 0x10, 0xffff);
  w(info.pwm + 4, 1 << 4);
  w(info.pwm, 1);
  /** Differences of the times stored in memory. */
  const intervals = (address: number, count: number) => {
    const result = [];
    for (let i = 0; i < count; i++) {
      result.push((r(address + i * 4 + 4) - r(address + i * 4)) & 0xffff);
    }
    return result;
  };
  const instr = (code: number) => {
    w(SM0_INSTR, code);
    cycles(20);
  };
  const startProgram = (code: number[], clkdiv: number) => {
    code.forEach((c, i) => w(INSTR_MEM + i * 4, c));
    w(SM0_EXECCTRL, (code.length - 1) << 12);
    w(SM0_CLKDIV, clkdiv << 16);
    w(SM0_INSTR, 0);
    w(PIO_CTRL, 1);
  };
  return {
    ...{ chip, w, r, cycles, run, ctrl, prepare, trigger, requests, now, intervals },
    ...{ instr, startProgram },
  };
}

describe.each(chips)('$name DMA pacing timers', (info) => {
  const TIMER0 = DMA + info.timer0;

  it('ticks on whole cycles, X times in Y', () => {
    const { w, prepare, trigger, ctrl, now, intervals, cycles } = setup(info);
    w(TIMER0, (3 << 16) | 40);
    prepare(0, now, DST, 20, ctrl(TREQ_TIMER0, 0, EN | info.incrWrite));
    trigger(1);
    cycles(400);
    const got = intervals(DST, 12);
    expect(got.slice(0, 3).sort()).toEqual([13, 13, 14]);
    expect(got.slice(3)).toEqual(got.slice(0, 9));
  });

  it('has the same ticks for all channels, whenever they start', () => {
    const { w, r, prepare, trigger, ctrl, now, cycles } = setup(info);
    const flags = EN | info.incrWrite;
    w(TIMER0, (1 << 16) | 100);
    w(now, 0);
    prepare(0, now, DST, 5, ctrl(TREQ_TIMER0, 0, flags));
    prepare(1, now, DST + 0x100, 5, ctrl(TREQ_TIMER0, 1, flags));
    cycles(30);
    trigger(1);
    cycles(33);
    trigger(2);
    cycles(700);
    for (let i = 0; i < 5; i++) {
      const [a, b] = [r(DST + i * 4), r(DST + 0x100 + i * 4)];
      expect(a).toBeGreaterThanOrEqual((i + 1) * 100);
      expect(a).toBeLessThan((i + 1) * 100 + 10);
      expect(b - a).toBeLessThan(5);
    }
  });

  it('counts requests while the channel is off; clearing them leaves the ticks alone', () => {
    const { w, prepare, trigger, ctrl, cycles, requests } = setup(info);
    w(TIMER0, (1 << 16) | 100);
    prepare(0, SRC, DST, 0, ctrl(TREQ_TIMER0, 0));
    cycles(350);
    expect(requests(0)).toBe(3);
    w(CTDREQ, 0);
    expect(requests(0)).toBe(0);
    cycles(100);
    expect(requests(0)).toBe(1);
    w(DMA + AL1_CTRL, ctrl(TREQ_TIMER0, 0, EN));
    trigger(1);
    expect(requests(0)).toBe(0);
    cycles(100);
    expect(requests(0)).toBe(1);
    cycles(10_000);
    expect(requests(0)).toBe(63);
  });

  it('keeps the requests, and gets no more, when the channel selects another source', () => {
    const { w, prepare, ctrl, cycles, requests } = setup(info);
    w(TIMER0, (1 << 16) | 100);
    prepare(0, SRC, DST, 0, ctrl(TREQ_TIMER0, 0));
    cycles(250);
    w(DMA + AL1_CTRL, ctrl(DREQ_TX0, 0));
    cycles(200);
    expect(requests(0)).toBe(2);
    w(DMA + AL1_CTRL, ctrl(TREQ_TIMER0, 0));
    cycles(100);
    expect(requests(0)).toBe(3);
  });

  it('starts over when its register is written', () => {
    const { w, r, prepare, trigger, ctrl, cycles } = setup(info);
    w(TIMER0, (1 << 16) | 100);
    w(SRC, 1);
    prepare(0, SRC, DST, 5, ctrl(TREQ_TIMER0, 0, EN | info.incrWrite));
    trigger(1);
    cycles(90);
    w(TIMER0, (1 << 16) | 200);
    cycles(190);
    expect(r(DST)).toBe(0);
    cycles(20);
    expect([r(DST), r(DST + 4)]).toEqual([1, 0]);
    w(TIMER0, 0);
    cycles(1000);
    expect(r(DST + 4)).toBe(0);
    expect(r(TIMER0)).toBe(0);
  });

  it('keeps its phase and the requests in a save state', () => {
    const { chip, w, prepare, ctrl, cycles } = setup(info);
    w(TIMER0, (1 << 16) | 100);
    prepare(0, SRC, DST, 0, ctrl(TREQ_TIMER0, 0));
    cycles(280);
    const state = new Uint8Array(chip.serializeSize());
    expect(chip.serialize(state, state.length)).toBe(true);
    const other = setup(info);
    expect(other.chip.unserialize(state, state.length)).toBe(true);
    expect(other.requests(0)).toBe(2);
    other.cycles(15);
    expect(other.requests(0)).toBe(2);
    other.cycles(10);
    expect(other.requests(0)).toBe(3);
  });

  it('counts the permanent request in every cycle', () => {
    const { prepare, ctrl, cycles, requests } = setup(info);
    prepare(0, SRC, DST, 0, ctrl(PERMANENT, 0));
    cycles(10);
    expect(requests(0)).toBe(10);
    cycles(100);
    expect(requests(0)).toBe(63);
  });
});

describe('RP2350 DMA chains', () => {
  const info = chips[1];
  const ring = (9 << 8) | (1 << 12) | info.incrWrite; // writes wrap within 512 bytes

  it('triggers itself 4 cycles after the last transfer', () => {
    for (const [count, ...expected] of [
      [1, 7, 7, 7, 7],
      [2, 3, 7, 3, 7],
      [3, 3, 3, 7, 3],
      [4, 3, 3, 3, 7],
    ]) {
      const { prepare, trigger, ctrl, now, cycles, intervals } = setup(info);
      prepare(0, now, DST, TRIGGER_SELF | count, ctrl(PERMANENT, 0, EN | ring));
      trigger(1);
      cycles(200);
      expect([count, ...intervals(DST, 4)]).toEqual([count, ...expected]);
    }
  });

  it('starts another channel 3 cycles after the last transfer', () => {
    for (const [count, ...expected] of [
      [1, 12, 12, 12, 12],
      [2, 3, 15, 3, 15],
      [3, 3, 3, 18, 3],
    ]) {
      const { r, prepare, trigger, ctrl, now, cycles, intervals } = setup(info);
      prepare(0, now, DST, count, ctrl(PERMANENT, 1, EN | ring));
      prepare(1, now, DST + 0x200, count, ctrl(PERMANENT, 0, EN | ring));
      trigger(1);
      cycles(200);
      expect([count, ...intervals(DST, 4)]).toEqual([count, ...expected]);
      expect(r(DST + 0x200) - r(DST)).toBe(count * 3 + 3);
    }
  });

  it('waits for the bus to take the last write', () => {
    const { prepare, trigger, ctrl, now, cycles, intervals } = setup(info);
    const pwmSlice3Compare = info.pwm + 3 * 0x14 + 0xc;
    prepare(0, now, DST, 1, ctrl(PERMANENT, 1, EN | ring));
    prepare(1, SRC, pwmSlice3Compare, 1, ctrl(PERMANENT, 0, EN));
    trigger(1);
    cycles(200);
    expect(intervals(DST, 4)).toEqual([13, 13, 13, 13]);
  });

  it('completes once when the last transfer writes to the CTRL of its channel', () => {
    const { r, w, prepare, trigger, ctrl, cycles } = setup(info);
    const control = ctrl(PERMANENT, 1, EN);
    w(SRC, control);
    w(SRC + 0x10, 1);
    prepare(0, SRC, DMA + AL1_CTRL, 1, control);
    prepare(1, SRC + 0x10, DST, 1, ctrl(PERMANENT, 1, EN | info.incrWrite));
    trigger(1);
    cycles(200);
    expect([r(DST), r(DST + 4), r(DMA + AL1_CTRL) & BUSY_2350]).toEqual([1, 0, 0]);
  });
});

describe.each(chips)('$name DMA techniques', (info) => {
  // Requests that the PIO sends while the channel selects another source are lost, so the
  // channel leaves that many slots of the TX FIFO free from then on.
  it('gets a fresh value with the second pull when 3 requests are hidden', () => {
    const { chip, w, r, ctrl, prepare, trigger, now, cycles, run, instr, startProgram } =
      setup(info);
    prepare(0, now, TXF0, ENDLESS, ctrl(DREQ_TX0, 0, EN));
    trigger(1);
    cycles(100);
    const { txFIFO } = chip.pio[0].machines[0];
    expect(txFIFO.itemCount).toBe(4);
    w(DMA + AL1_CTRL, ctrl(DREQ_TX1, 0, EN));
    for (let i = 0; i < 3; i++) instr(PULL);
    w(DMA + AL1_CTRL, ctrl(DREQ_TX0, 0, EN));
    cycles(100);
    expect(txFIFO.itemCount).toBe(1);

    const wait = [NOP_31, NOP_31, NOP_31, NOP_31, NOP_31, NOP_31];
    startProgram([PULL, MOV_ISR_OSR, PUSH, PULL, MOV_ISR_OSR, PUSH, ...wait], 1);
    const values: number[] = [];
    while (values.length < 20) {
      run(4);
      if (!chip.pio[0].machines[0].rxFIFO.empty) values.push(r(RXF0));
    }
    // The first pull of a round returns the value read after the second pull of the last one
    for (let i = 4; i < 18; i += 2) {
      const age = (values[i + 1] - values[i]) & 0xffff;
      const pause = (values[i + 2] - values[i + 1]) & 0xffff;
      expect(age).toBeGreaterThan(190);
      expect(pause).toBeLessThan(12);
    }
  });

  // Channel 0 points channel 1 to a TX FIFO with one free slot, so its first transfer
  // happens at once. That one selects the RX FIFO: the second one waits for a push, whoever
  // reads the FIFO. Channel 2 stores the time.
  it('stores the time of every push with a loop of 3 channels', () => {
    for (const period of [200, 64, 32]) {
      const { w, ctrl, prepare, trigger, now, cycles, run, intervals, startProgram } = setup(info);
      const CH1_CTRL = DMA + 0x40 + AL1_CTRL;
      w(SRC, (DREQ_TX0 ^ DREQ_RX0) << info.treqShift);
      for (let i = 0; i < 3; i++) w(TXF0, i);
      prepare(0, SRC, CH1_CTRL + ATOMIC_CLR, 1, ctrl(PERMANENT, 1, EN));
      prepare(1, SRC, CH1_CTRL + ATOMIC_SET, 2, ctrl(DREQ_TX0, 2, EN));
      prepare(2, now, DST, 1, ctrl(PERMANENT, 0, EN | info.incrWrite));
      prepare(3, RXF0, SRC + 0x100, 100_000, ctrl(DREQ_RX0, 3, EN)); // reads the FIFO
      trigger(1 << 3);
      trigger(1 << 0);
      cycles(100);
      startProgram([PUSH_NOBLOCK], period);
      run(period * 24);
      for (const interval of intervals(DST + 4, 20)) {
        expect(Math.abs(interval - period)).toBeLessThan(8);
      }
    }
  });
});

describe.each(chips)('$name PIO block reset', (info) => {
  it('clears everything but the instruction memory', () => {
    const { chip, w, r, instr } = setup(info);
    const pio = chip.pio[0];
    const registers = [PIO_CTRL, PIO0 + 0x04, PIO0 + 0x08, PIO0 + 0x0c, PIO0 + 0x30, PIO0 + 0x38];
    for (let offset = 0xc8; offset <= 0xdc; offset += 4) {
      if (PIO0 + offset !== SM0_INSTR) registers.push(PIO0 + offset);
    }
    const before = registers.map(r);
    w(INSTR_MEM + 7 * 4, SET_X_5);
    instr(SET_X_5);
    instr(0xe081); // set pindirs, 1
    w(TXF0, 0x1234);
    instr(PULL);
    instr(MOV_ISR_OSR);
    instr(PUSH);
    w(TXF0, 1);
    w(PIO0 + 0x34, 3); // IRQ_FORCE
    w(PIO0 + 0x38, 3); // INPUT_SYNC_BYPASS
    w(SM0_CLKDIV, 3 << 16);
    w(PIO0 + 0xd0, 1 << 30); // joined FIFOs
    w(PIO0 + 0xdc, 0);
    w(PIO_CTRL, 1);
    w(info.resets + ATOMIC_SET, info.resetPio0);
    w(info.resets + ATOMIC_CLR, info.resetPio0);
    expect(registers.map(r)).toEqual(before);
    const machine = pio.machines[0];
    expect([machine.x, machine.outputShiftReg, machine.inputShiftReg]).toEqual([0, 0, 0]);
    expect([pio.stopped, pio.pinDirections]).toEqual([true, 0]);
    expect(pio.instructions[7]).toBe(SET_X_5);
  });
});
