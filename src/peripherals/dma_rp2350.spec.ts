import { describe, expect, it } from 'vitest';
import { RP2350 } from '../rp2350';
import { RP2350DMAChannel } from './dma_rp2350';

// CTRL.INCR_READ_REV / INCR_WRITE_REV; the expected values come from an RP2350A.
const DMA = 0x50000000;
const SRC = 0x20010000;
const DST = 0x20010100;

const INCR_READ = 1 << 4;
const INCR_READ_REV = 1 << 5;
const INCR_WRITE = 1 << 6;
const INCR_WRITE_REV = 1 << 7;
const RING_SEL_WRITE = 1 << 12;
const BUSY = 1 << 26;

// Copies `count` units of 1 << size bytes on channel 0 (source bytes are 0, 1, 2, ...,
// the destination is filled with 0xee) and returns the final addresses and destination.
function copy(
  flags: number,
  size: number,
  ring: number,
  readOffset: number,
  writeOffset: number,
  count: number
) {
  const chip = new RP2350({ coreArch: 'riscv' });
  for (let i = 0; i < 64; i++) {
    chip.writeUint8(SRC + i, i);
    chip.writeUint8(DST + i, 0xee);
  }
  chip.writeUint32(DMA + 0x00, SRC + readOffset);
  chip.writeUint32(DMA + 0x04, DST + writeOffset);
  chip.writeUint32(DMA + 0x08, count);
  // CHAIN_TO is channel 0 (no chaining); TREQ_SEL is permanent
  const ctrl = (0x3f << 17) | (ring << 8) | (size << 2) | flags | 1;
  chip.writeUint32(DMA + 0x0c, ctrl);
  for (let steps = 0; chip.readUint32(DMA + 0x0c) & BUSY; steps++) {
    expect(steps).toBeLessThan(10_000);
    chip.step();
  }
  const dst: number[] = [];
  for (let i = 0; i < 32; i++) dst.push(chip.readUint8(DST + i));
  return {
    readAddr: (chip.readUint32(DMA + 0x00) | 0) - SRC,
    writeAddr: (chip.readUint32(DMA + 0x04) | 0) - DST,
    dst,
  };
}

const hex = (s: string) => s.split(' ').map((v) => parseInt(v, 16));
const ee = (n: number) => Array(n).fill(0xee);

describe('RP2350 DMA reverse increment', () => {
  it('counts up without REV', () => {
    const r = copy(INCR_READ | INCR_WRITE, 0, 0, 4, 0, 4);
    expect(r.dst.slice(0, 4)).toEqual([4, 5, 6, 7]);
    expect(r.readAddr).toBe(8);
  });

  it('counts the read address down with INCR_READ_REV', () => {
    const byte = copy(INCR_READ | INCR_READ_REV | INCR_WRITE, 0, 0, 7, 0, 4);
    expect(byte.dst.slice(0, 5)).toEqual([7, 6, 5, 4, 0xee]);
    expect([byte.readAddr, byte.writeAddr]).toEqual([3, 4]);
    const half = copy(INCR_READ | INCR_READ_REV | INCR_WRITE, 1, 0, 6, 0, 4);
    expect(half.dst.slice(0, 8)).toEqual(hex('06 07 04 05 02 03 00 01'));
    expect(half.readAddr).toBe(-2);
    const word = copy(INCR_READ | INCR_READ_REV | INCR_WRITE, 2, 0, 12, 0, 4);
    expect(word.dst.slice(0, 16)).toEqual(hex('0c 0d 0e 0f 08 09 0a 0b 04 05 06 07 00 01 02 03'));
    expect(word.readAddr).toBe(-4);
  });

  it('counts the write address down with INCR_WRITE_REV', () => {
    const byte = copy(INCR_READ | INCR_WRITE | INCR_WRITE_REV, 0, 0, 0, 7, 4);
    expect(byte.dst.slice(0, 8)).toEqual([...ee(4), 3, 2, 1, 0]);
    expect([byte.readAddr, byte.writeAddr]).toEqual([4, 3]);
    const word = copy(INCR_READ | INCR_WRITE | INCR_WRITE_REV, 2, 0, 0, 12, 4);
    expect(word.dst.slice(0, 16)).toEqual(hex('0c 0d 0e 0f 08 09 0a 0b 04 05 06 07 00 01 02 03'));
    expect(word.writeAddr).toBe(-4);
  });

  it('reverses both addresses', () => {
    const r = copy(INCR_READ | INCR_READ_REV | INCR_WRITE | INCR_WRITE_REV, 0, 0, 7, 7, 4);
    expect(r.dst.slice(0, 8)).toEqual([...ee(4), 4, 5, 6, 7]);
    expect([r.readAddr, r.writeAddr]).toEqual([3, 3]);
  });

  it('counts up by twice the size with REV alone', () => {
    const byte = copy(INCR_READ_REV | INCR_WRITE, 0, 0, 7, 0, 4);
    expect(byte.dst.slice(0, 4)).toEqual([7, 9, 11, 13]);
    expect(byte.readAddr).toBe(15);
    const half = copy(INCR_READ_REV | INCR_WRITE, 1, 0, 6, 0, 4);
    expect(half.dst.slice(0, 8)).toEqual(hex('06 07 0a 0b 0e 0f 12 13'));
    expect(half.readAddr).toBe(22);
    const word = copy(INCR_READ_REV | INCR_WRITE, 2, 0, 12, 0, 4);
    expect(word.dst.slice(0, 16)).toEqual(hex('0c 0d 0e 0f 14 15 16 17 1c 1d 1e 1f 24 25 26 27'));
    expect(word.readAddr).toBe(44);
    const write = copy(INCR_READ | INCR_WRITE_REV, 1, 0, 0, 6, 4);
    expect(write.dst.slice(0, 20)).toEqual([
      ...ee(6),
      0,
      1,
      ...ee(2),
      2,
      3,
      ...ee(2),
      4,
      5,
      ...ee(2),
      6,
      7,
    ]);
    expect(write.writeAddr).toBe(22);
  });

  it('wraps a read ring in both directions', () => {
    const fwd = copy(INCR_READ | INCR_WRITE, 0, 3, 4, 0, 12);
    expect(fwd.dst.slice(0, 12)).toEqual(hex('04 05 06 07 00 01 02 03 04 05 06 07'));
    const rev = copy(INCR_READ | INCR_READ_REV | INCR_WRITE, 0, 3, 5, 0, 12);
    expect(rev.dst.slice(0, 12)).toEqual(hex('05 04 03 02 01 00 07 06 05 04 03 02'));
    expect(rev.readAddr).toBe(1);
    const word = copy(INCR_READ_REV | INCR_WRITE, 2, 4, 8, 0, 6);
    expect(word.dst.slice(0, 24)).toEqual(
      hex('08 09 0a 0b 00 01 02 03 08 09 0a 0b 00 01 02 03 08 09 0a 0b 00 01 02 03')
    );
    const alone = copy(INCR_READ_REV | INCR_WRITE, 0, 3, 5, 0, 8);
    expect(alone.dst.slice(0, 8)).toEqual(hex('05 07 01 03 05 07 01 03'));
    expect(alone.readAddr).toBe(5);
  });

  it('wraps a write ring in both directions', () => {
    const rev = copy(INCR_READ | INCR_WRITE | INCR_WRITE_REV | RING_SEL_WRITE, 0, 3, 0, 5, 12);
    expect(rev.dst.slice(0, 8)).toEqual(hex('05 04 0b 0a 09 08 07 06'));
    expect(rev.writeAddr).toBe(1);
    const alone = copy(INCR_READ | INCR_WRITE_REV | RING_SEL_WRITE, 0, 3, 0, 5, 8);
    expect(alone.dst.slice(0, 8)).toEqual([0xee, 6, 0xee, 7, 0xee, 4, 0xee, 5]);
  });

  it('does not apply a write ring to the read address', () => {
    const r = copy(INCR_READ | INCR_READ_REV | INCR_WRITE | RING_SEL_WRITE, 0, 3, 7, 0, 8);
    expect(r.dst.slice(0, 8)).toEqual([7, 6, 5, 4, 3, 2, 1, 0]);
    expect(r.readAddr).toBe(-1);
  });
});

describe('RP2350 DMA arbitration', () => {
  it('does not spin while a channel waits for another one to be ready', () => {
    let fires = 0;
    const fire = RP2350DMAChannel.prototype.fire;
    RP2350DMAChannel.prototype.fire = function (this: RP2350DMAChannel) {
      fires++;
      fire.call(this);
    };
    try {
      const chip = new RP2350({ coreArch: 'riscv' });
      chip.writeUint32(DMA + 0x440, (1 << 16) | 7); // TIMER0: a request every 7 cycles
      // Channel 1: paced by TIMER0, 200 words
      chip.writeUint32(DMA + 0x40, SRC);
      chip.writeUint32(DMA + 0x44, DST);
      chip.writeUint32(DMA + 0x48, 200);
      chip.writeUint32(DMA + 0x4c, (0x3b << 17) | (1 << 13) | (2 << 2) | 1);
      // Channel 0: permanent request, 2000 words
      chip.writeUint32(DMA + 0x00, SRC);
      chip.writeUint32(DMA + 0x04, DST);
      chip.writeUint32(DMA + 0x08, 2000);
      chip.writeUint32(DMA + 0x0c, (0x3f << 17) | (2 << 2) | INCR_READ | INCR_WRITE | 1);
      while ((chip.readUint32(DMA + 0x0c) | chip.readUint32(DMA + 0x4c)) & BUSY) chip.step();
    } finally {
      RP2350DMAChannel.prototype.fire = fire;
    }
    // One alarm per transfer, plus a few retries for each time the channels meet
    expect(fires).toBeLessThan(2200 * 3);
  });
});

// The expected values of the tests below come from an RP2350A (test/dma_probe).
const CTRL_TRIG = 0x0c;
const AL1_CTRL = 0x10;
const AL1_TRANS_COUNT_TRIG = 0x1c;
const INTR = 0x400;
const INTE0 = 0x404;
const MULTI_CHAN_TRIGGER = 0x450;
const DBG_CTDREQ = 0x800;
const IRQ_QUIET = 1 << 23;
const PERMANENT = 0x3f;
const PWM_WRAP0 = 32;
const TRIGGER_SELF = 1 << 28;
const ENDLESS = 0xf << 28;

const RESETS_SET = 0x40020000 + 0x2000;
const RESETS_CLR = 0x40020000 + 0x3000;
const RESET_DMA = 1 << 2;

const PWM = 0x400a8000;
const PWM_CSR = 0x00;
const PWM_DIV = 0x04;
const PWM_TOP = 0x10;
const PERIOD = 1500;

function dmaSetup() {
  const chip = new RP2350({ coreArch: 'riscv' });
  chip.writeUint32(SRC, 0x600d);
  const w = (offset: number, value: number) => chip.writeUint32(DMA + offset, value);
  const r = (offset: number) => chip.readUint32(DMA + offset);
  // Each channel writes to its own 256 bytes; returns the words written
  const written = (ch: number) => {
    let n = 0;
    while (n < 64 && chip.readUint32(DST + ch * 0x100 + n * 4)) n++;
    return n;
  };
  const prepare = (ch: number, count: number, treq: number, chainTo = ch, flags = INCR_WRITE) => {
    w(ch * 0x40 + AL1_CTRL, (treq << 17) | (chainTo << 13) | (2 << 2) | flags | 1);
    w(ch * 0x40 + 0x00, SRC);
    w(ch * 0x40 + 0x04, DST + ch * 0x100);
    w(ch * 0x40 + 0x08, count);
  };
  const cycles = (n: number) => {
    const end = chip.clock.getNanos() + (n * 1e9) / chip.clkSys;
    while (chip.clock.getNanos() < end) chip.step();
  };
  const trigger = (channels: number) => {
    w(MULTI_CHAN_TRIGGER, channels);
    cycles(100);
  };
  const busy = (ch: number) => (r(ch * 0x40 + CTRL_TRIG) & BUSY) !== 0;
  const pwm = (offset: number, value: number) => chip.writeUint32(PWM + offset, value);
  const startPwm = () => {
    pwm(PWM_DIV, 1 << 4);
    pwm(PWM_TOP, PERIOD - 1);
    pwm(PWM_CSR, 1);
  };
  return { chip, w, r, written, prepare, cycles, trigger, busy, pwm, startPwm };
}

describe('RP2350 DMA transfer count of 0', () => {
  it('completes with an interrupt and without a transfer, also after other transfers', () => {
    const { w, r, written, prepare, trigger, busy } = dmaSetup();
    prepare(0, 0, PERMANENT);
    trigger(1);
    expect([busy(0), r(INTR), written(0)]).toEqual([false, 1, 0]);
    w(INTR, 1);
    w(0x08, 3);
    trigger(1);
    expect([busy(0), r(INTR), written(0)]).toEqual([false, 1, 3]);
    w(INTR, 1);
    w(0x08, 0);
    trigger(1);
    expect([busy(0), r(INTR), written(0)]).toEqual([false, 1, 3]);
  });

  it('is busy for a few cycles', () => {
    const { w, prepare, busy, cycles } = dmaSetup();
    prepare(0, 0, PERMANENT);
    w(MULTI_CHAN_TRIGGER, 1);
    expect(busy(0)).toBe(true);
    cycles(4);
    expect(busy(0)).toBe(false);
  });

  it('completes with an idle DREQ', () => {
    const { r, prepare, trigger, busy } = dmaSetup();
    prepare(0, 0, PWM_WRAP0);
    trigger(1);
    expect([busy(0), r(INTR)]).toEqual([false, 1]);
  });

  it('raises no interrupt with IRQ_QUIET, unlike a null trigger', () => {
    const { w, r, prepare, trigger, cycles } = dmaSetup();
    prepare(0, 0, PERMANENT, 0, IRQ_QUIET);
    trigger(1);
    expect(r(INTR)).toBe(0);
    w(AL1_TRANS_COUNT_TRIG, 0);
    cycles(100);
    expect(r(INTR)).toBe(1);
  });

  it('completes over and over in self-trigger mode, and once in endless mode', () => {
    const { w, r, prepare, trigger, cycles } = dmaSetup();
    prepare(0, TRIGGER_SELF, PERMANENT, 0, 0);
    trigger(1);
    w(INTR, 1);
    cycles(100);
    expect(r(INTR)).toBe(1);

    const other = dmaSetup();
    other.prepare(0, ENDLESS, PERMANENT, 0, 0);
    other.trigger(1);
    expect(other.r(INTR)).toBe(1);
    other.w(INTR, 1);
    other.cycles(100);
    expect(other.r(INTR)).toBe(0);
  });

  it('chains only if the channel was the last one to write (RP2350-E8)', () => {
    const { r, w, written, prepare, trigger } = dmaSetup();
    prepare(0, 0, PERMANENT, 1);
    prepare(1, 2, PERMANENT);
    prepare(2, 1, PERMANENT);
    // Channel 0 counts as the last writer after a reset
    trigger(1);
    expect([r(INTR), written(1)]).toEqual([3, 2]);
    // Now channel 1 is
    w(INTR, 7);
    trigger(1);
    expect(r(INTR)).toBe(1);
    // Channel 0 writes, then another channel
    w(0x08, 1);
    w(AL1_CTRL, (PERMANENT << 17) | (2 << 2) | 1);
    trigger(1);
    trigger(4);
    w(INTR, 7);
    prepare(0, 0, PERMANENT, 1);
    trigger(1);
    expect(r(INTR)).toBe(1);
  });

  it('ends a chain that reaches an empty channel', () => {
    const { r, prepare, trigger, written, busy } = dmaSetup();
    prepare(0, 2, PERMANENT, 1);
    prepare(1, 0, PERMANENT, 2);
    prepare(2, 2, PERMANENT);
    trigger(1);
    expect(r(INTR)).toBe(3);
    expect([0, 1, 2].map(written)).toEqual([2, 0, 0]);
    expect([0, 1, 2].map(busy)).toEqual([false, false, false]);
  });
});

describe('RP2350 DMA paced by a PWM wrap', () => {
  it('transfers one word per wrap on each channel', () => {
    const { prepare, written, cycles, startPwm, w } = dmaSetup();
    prepare(0, 8, PWM_WRAP0);
    prepare(1, 8, PWM_WRAP0);
    startPwm();
    w(MULTI_CHAN_TRIGGER, 3);
    cycles(PERIOD / 2);
    for (let wraps = 0; wraps < 10; wraps++) {
      expect([written(0), written(1)]).toEqual([Math.min(wraps, 8), Math.min(wraps, 8)]);
      cycles(PERIOD);
    }
  });

  it('stops with the PWM', () => {
    const { prepare, written, cycles, startPwm, pwm, trigger, busy } = dmaSetup();
    prepare(0, 8, PWM_WRAP0);
    startPwm();
    trigger(1);
    cycles(PERIOD * 3.5);
    pwm(PWM_CSR, 0);
    cycles(PERIOD * 3);
    expect([written(0), busy(0)]).toEqual([3, true]);
  });

  it('counts wraps up to 63 while the channel is idle; a trigger clears them', () => {
    const { prepare, written, r, w, cycles, startPwm, trigger } = dmaSetup();
    prepare(0, 8, PWM_WRAP0);
    w(AL1_CTRL, r(AL1_CTRL) & ~1); // counts while disabled, too
    startPwm();
    cycles(PERIOD * 3.5);
    expect(r(DBG_CTDREQ)).toBe(3);
    w(DBG_CTDREQ, 0);
    expect(r(DBG_CTDREQ)).toBe(0);
    cycles(PERIOD * 70);
    expect(r(DBG_CTDREQ)).toBe(63);
    w(AL1_CTRL, r(AL1_CTRL) | 1);
    trigger(1);
    expect([written(0), r(DBG_CTDREQ)]).toEqual([0, 0]);
    cycles(PERIOD);
    expect(written(0)).toBe(1);
  });

  it('keeps stored requests in a save state', () => {
    const { chip, prepare, r, cycles, startPwm } = dmaSetup();
    prepare(0, 8, PWM_WRAP0);
    startPwm();
    cycles(PERIOD * 3.5);
    const state = new Uint8Array(chip.serializeSize());
    expect(chip.serialize(state, state.length)).toBe(true);
    const other = new RP2350({ coreArch: 'riscv' });
    expect(other.unserialize(state, state.length)).toBe(true);
    expect(r(DBG_CTDREQ)).toBe(3);
    expect(other.readUint32(DMA + DBG_CTDREQ)).toBe(3);
  });
});

describe('RP2350 DMA reset', () => {
  it('stops running channels and clears the registers', () => {
    const { chip, prepare, w, r, written, trigger, busy, cycles, startPwm } = dmaSetup();
    prepare(0, 8, PWM_WRAP0);
    prepare(1, 1, PERMANENT);
    w(INTE0, 3);
    w(0x440, 0x00010007);
    startPwm();
    trigger(3);
    expect([busy(0), r(INTR)]).toEqual([true, 2]);
    chip.writeUint32(RESETS_SET, RESET_DMA);
    chip.writeUint32(RESETS_CLR, RESET_DMA);
    cycles(PERIOD * 2);
    expect([busy(0), written(0), r(INTR), r(INTE0), r(0x440)]).toEqual([false, 0, 0, 0, 0]);
    for (const offset of [0x00, 0x04, 0x08, CTRL_TRIG, 0x4c, DBG_CTDREQ]) expect(r(offset)).toBe(0);
    // and the channel works again
    prepare(0, 2, PERMANENT);
    trigger(1);
    expect(written(0)).toBe(2);
  });

  it('leaves the DMA alone when another block is reset', () => {
    const { chip, prepare, r } = dmaSetup();
    prepare(0, 8, PWM_WRAP0);
    chip.writeUint32(RESETS_SET, 1 << 28);
    expect(r(0x08) + r(0x00)).not.toBe(0);
  });

  it('is part of a chip reset', () => {
    const { chip, prepare, trigger, busy } = dmaSetup();
    prepare(0, 8, PWM_WRAP0);
    trigger(1);
    chip.reset();
    expect(busy(0)).toBe(false);
  });
});

const CHAN_ABORT = 0x464;
const NEVER = 27; // DREQ_SPI1_RX, which stays idle

describe('RP2350 DMA abort (RP2350-E5)', () => {
  /** Channel 3 waits for a request, chained to channel 4; `writer` has made the last write. */
  function abortSetup(writer: number, flags = 0) {
    const s = dmaSetup();
    const warnings: string[] = [];
    s.chip.logger.warn = (_component: string, message: string) => {
      warnings.push(message);
    };
    s.prepare(writer, 1, PERMANENT, writer, 0);
    s.trigger(1 << writer);
    s.w(INTR, 0xffff);
    s.prepare(3, 8, NEVER, 4, INCR_WRITE | flags);
    s.prepare(4, 4, PERMANENT);
    s.trigger(1 << 3);
    const abort = (channels: number) => {
      s.w(CHAN_ABORT, channels);
      s.cycles(100);
    };
    const left = (ch: number) => s.r(ch * 0x40 + 0x08);
    return { ...s, warnings, abort, left };
  }

  it('ends the sequence without an interrupt', () => {
    const { w, r, abort, busy, left, written, cycles, warnings, trigger } = abortSetup(5);
    expect([busy(3), left(3)]).toEqual([true, 8]);
    w(CHAN_ABORT, 1 << 3);
    expect([r(CHAN_ABORT), busy(3), left(3)]).toEqual([1 << 3, true, 0]);
    cycles(5);
    expect([r(CHAN_ABORT), busy(3), left(3)]).toEqual([0, false, 0]);
    expect([r(INTR), written(4), warnings]).toEqual([0, 0, []]);
    // The next trigger starts over, and an idle channel ignores an abort
    trigger(1 << 3);
    expect([busy(3), left(3)]).toEqual([true, 8]);
    abort(1 << 3);
    w(CHAN_ABORT, 1 << 3);
    expect(r(CHAN_ABORT)).toBe(0);
  });

  it('triggers the chained channel if the aborted one made the last write', () => {
    for (const enabled of [true, false]) {
      const { w, r, abort, busy, written, warnings } = abortSetup(3);
      if (!enabled) w(3 * 0x40 + AL1_CTRL, r(3 * 0x40 + AL1_CTRL) & ~1);
      abort(1 << 3);
      expect([busy(3), busy(4), r(INTR), written(4)]).toEqual([false, false, 1 << 4, 4]);
      expect(warnings.length).toBe(1);
      expect(warnings[0]).toContain('RP2350-E5');
    }
  });

  it('leaves a disabled chained channel alone', () => {
    const { w, r, abort, written } = abortSetup(3);
    w(4 * 0x40 + AL1_CTRL, r(4 * 0x40 + AL1_CTRL) & ~1);
    abort(1 << 3);
    expect([r(INTR), written(4)]).toEqual([0, 0]);
  });

  it('completes at once when triggered in the last cycle of the abort', () => {
    // Cycles from the abort to the trigger; interrupts of a channel that wrote last and one
    // that did not; whether the trigger starts a new sequence
    for (const [delay, own, other, restarted] of [
      [1, 1 << 4, 0, false],
      [2, (1 << 3) | (1 << 4), 1 << 3, false],
      [3, 1 << 4, 0, true],
    ] as [number, number, number, boolean][]) {
      for (const [writer, interrupts] of [
        [3, own],
        [5, other],
      ]) {
        const { chip, w, r, busy, left, trigger } = abortSetup(writer);
        w(CHAN_ABORT, 1 << 3);
        chip.clock.tick((delay * 1e9) / chip.clkSys);
        trigger(1 << 3);
        expect([delay, r(INTR), busy(3), left(3)]).toEqual([
          delay,
          interrupts,
          restarted,
          restarted ? 8 : 0,
        ]);
      }
    }
  });

  it('takes longer while data is moving', () => {
    const { w, r, cycles, prepare, busy, left, written } = abortSetup(5);
    prepare(6, 1000, PERMANENT, 7, 0);
    prepare(7, 2, PERMANENT);
    w(MULTI_CHAN_TRIGGER, 1 << 6);
    cycles(20);
    w(CHAN_ABORT, 1 << 6);
    cycles(7);
    expect([r(CHAN_ABORT), busy(6)]).toEqual([1 << 6, true]);
    cycles(50);
    expect([r(CHAN_ABORT), busy(6), left(6), written(7)]).toEqual([0, false, 0, 2]);
  });

  it('does not stop two channels that chain to each other', () => {
    const { r, abort, prepare, trigger, busy } = abortSetup(5);
    prepare(6, 1000, PERMANENT, 7, 0);
    prepare(7, 1000, PERMANENT, 6, 0);
    trigger(1 << 6);
    abort((1 << 6) | (1 << 7));
    expect(busy(6) || busy(7)).toBe(true);
    expect(r(CHAN_ABORT)).toBe(0);
  });

  it('keeps the mode bits of TRANS_COUNT', () => {
    const { prepare, trigger, abort, left } = abortSetup(5);
    prepare(6, (ENDLESS | 4) >>> 0, NEVER, 6, 0);
    trigger(1 << 6);
    expect(left(6)).toBe((ENDLESS | 4) >>> 0);
    abort(1 << 6);
    expect(left(6)).toBe(ENDLESS >>> 0);
  });
});
