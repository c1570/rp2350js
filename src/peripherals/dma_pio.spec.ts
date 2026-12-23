import { describe, expect, it } from 'vitest';
import { RP2040 } from '../rp2040';
import { RP2350 } from '../rp2350';
import { StateMachine } from './pio';

// DMA requests of the PIO FIFOs. The expected values come from an RP2350A; the RP2040
// datasheet describes the same request counter.
const SRC = 0x20001000;
const DST = 0x20002000;
const DMA = 0x50000000;
const CTDREQ = DMA + 0x800;
const PIO0 = 0x50200000;
const FDEBUG = PIO0 + 0x08;
const TXF0 = PIO0 + 0x10;
const RXF0 = PIO0 + 0x20;
const SM0_SHIFTCTRL = 0xd0;
const SM0_INSTR = 0xd8;

const PUSH = 0x8020;
const PULL = 0x80a0;
const MOV_RXFIFO0_ISR = 0x8018;
const FJOIN_TX = 1 << 30;
const FJOIN_RX = (1 << 31) >>> 0;
const FJOIN_RX_PUT = 1 << 15;
const FJOIN_RX_GET = 1 << 14;
const SHIFTCTRL_RESET = 0xc0000;
const RXUNDER = 1 << 8;
const TXOVER = 1 << 16;

const DREQ_TX0 = 0;
const DREQ_RX0 = 4;
const DREQ_RX1 = 5;
const INCR_READ = 1 << 4;
const EN = 1;

const chips = [
  {
    name: 'RP2040',
    create: () => new RP2040(),
    trigger: 0x430,
    treqShift: 15,
    chainShift: 11,
    incrWrite: 1 << 5,
  },
  {
    name: 'RP2350',
    create: () => new RP2350({ coreArch: 'riscv' }),
    trigger: 0x450,
    treqShift: 17,
    chainShift: 13,
    incrWrite: 1 << 6,
  },
];
type ChipInfo = (typeof chips)[0];

function setup(info: ChipInfo, rxWords = 0) {
  const chip = info.create();
  const w = (address: number, value: number) => chip.writeUint32(address, value);
  const cycles = (n: number) => chip.clock.tick((n * 1e9) / chip.clkSys);
  const sm: StateMachine = chip.pio[0].machines[0];
  const instr = (code: number, count = 1) => {
    for (let i = 0; i < count; i++) {
      w(PIO0 + SM0_INSTR, code);
      cycles(20);
    }
  };
  const ctrl = (treq: number, chain: number) =>
    ((treq << info.treqShift) | (chain << info.chainShift) | (2 << 2)) >>> 0;
  /** Sets up a channel for the TX or RX FIFO of machine 0; `enable` = 0 leaves it disabled. */
  const prepare = (ch: number, treq: number, count: number, chain = ch, enable = EN) => {
    const base = DMA + ch * 0x40;
    const tx = treq === DREQ_TX0;
    w(base + 0x10, ctrl(treq, chain) | (tx ? INCR_READ : info.incrWrite) | enable);
    w(base, tx ? SRC : RXF0);
    w(base + 4, tx ? TXF0 : DST + ch * 0x100);
    w(base + 8, count);
  };
  const trigger = (mask: number) => {
    w(DMA + info.trigger, mask);
    cycles(50);
  };
  /** Transfers left and requests stored. */
  const state = (ch: number) => {
    cycles(50);
    return [chip.readUint32(DMA + ch * 0x40 + 8), chip.readUint32(CTDREQ + ch * 0x40)];
  };
  const shiftctrl = (bits: number) => w(PIO0 + SM0_SHIFTCTRL, (SHIFTCTRL_RESET | bits) >>> 0);
  instr(PUSH, rxWords);
  return { chip, w, cycles, sm, instr, prepare, trigger, state, shiftctrl };
}

describe.each(chips)('$name PIO DMA requests', (info) => {
  it('fills the TX FIFO, then sends a word per pull', () => {
    for (const [join, room] of [
      [0, 4],
      [FJOIN_TX, 8],
      [FJOIN_RX, 0],
    ]) {
      const { prepare, trigger, state, shiftctrl, sm, instr } = setup(info);
      shiftctrl(join);
      prepare(1, DREQ_TX0, 32);
      trigger(2);
      expect([state(1), sm.txFIFO.itemCount]).toEqual([[32 - room, 0], room]);
      if (room) {
        instr(PULL, 2);
        expect([state(1), sm.txFIFO.itemCount]).toEqual([[30 - room, 0], room]);
      }
    }
  });

  it('counts pushes and pulls while the channel is off, whatever the CPU does to the FIFO', () => {
    const { chip, w, prepare, trigger, state, instr } = setup(info);
    prepare(1, DREQ_RX0, 8, 1, 0);
    instr(PUSH, 2);
    expect(state(1)[1]).toBe(2);
    w(CTDREQ + 0x40, 0);
    expect(state(1)[1]).toBe(0);
    instr(PUSH);
    chip.readUint32(RXF0);
    expect(state(1)[1]).toBe(1);
    // A trigger replaces the count by what the FIFO holds
    prepare(1, DREQ_RX0, 8);
    expect(state(1)[1]).toBe(1);
    trigger(2);
    expect(state(1)).toEqual([6, 0]);
  });

  it('keeps the requests of a finished sequence', () => {
    const { prepare, trigger, state, instr } = setup(info, 3);
    prepare(1, DREQ_RX0, 2);
    trigger(2);
    expect(state(1)).toEqual([0, 1]);
    trigger(2);
    expect(state(1)).toEqual([1, 0]);
    instr(PUSH, 2);
    expect(state(1)).toEqual([0, 1]);
  });

  it('stops counting at 63', () => {
    const { chip, prepare, state, instr } = setup(info);
    prepare(1, DREQ_RX0, 8, 1, 0);
    for (let i = 0; i < 70; i++) {
      instr(PUSH);
      chip.readUint32(RXF0);
    }
    expect(state(1)[1]).toBe(63);
  });

  it('keeps the requests when the channel is disabled or selects another source', () => {
    const { w, prepare, trigger, state, instr } = setup(info);
    const al1Ctrl = DMA + 0x40 + 0x10;
    prepare(1, DREQ_RX0, 8);
    trigger(2);
    const enabled = ((DREQ_RX0 << info.treqShift) | (1 << info.chainShift) | (2 << 2) | EN) >>> 0;
    w(al1Ctrl, enabled & ~EN);
    instr(PUSH, 2);
    expect(state(1)).toEqual([8, 2]);
    w(al1Ctrl, ((DREQ_RX1 << info.treqShift) | (1 << info.chainShift) | (2 << 2)) >>> 0);
    expect(state(1)).toEqual([8, 2]);
    w(al1Ctrl, enabled);
    expect(state(1)).toEqual([6, 0]);
  });

  it('does not notice words that arrive while it selects another source', () => {
    const { prepare, trigger, state, instr, sm, w } = setup(info);
    prepare(1, DREQ_RX0, 8);
    trigger(2);
    const other = ((DREQ_RX1 << info.treqShift) | (1 << info.chainShift) | (2 << 2) | EN) >>> 0;
    const own = ((DREQ_RX0 << info.treqShift) | (1 << info.chainShift) | (2 << 2) | EN) >>> 0;
    w(DMA + 0x50, other);
    instr(PUSH, 2);
    w(DMA + 0x50, own);
    expect(state(1)).toEqual([8, 0]);
    instr(PUSH);
    expect([state(1), sm.rxFIFO.itemCount]).toEqual([[7, 0], 2]);
  });

  it('sends every request to all channels that select the FIFO', () => {
    const { chip, prepare, trigger, state, instr } = setup(info);
    prepare(1, DREQ_RX0, 8);
    prepare(2, DREQ_RX0, 8);
    trigger(6);
    instr(PUSH, 3);
    expect([state(1), state(2)]).toEqual([
      [5, 0],
      [5, 0],
    ]);
    expect(chip.readUint32(FDEBUG) & RXUNDER).toBe(RXUNDER);
  });

  it('answers a trigger to the other channels as well, but simultaneous triggers once', () => {
    const { prepare, trigger, state } = setup(info, 3);
    prepare(1, DREQ_RX0, 8, 1, 0);
    prepare(2, DREQ_RX0, 0);
    trigger(4);
    expect([state(1)[1], state(2)[1]]).toEqual([3, 3]);
    trigger(4);
    expect([state(1)[1], state(2)[1]]).toEqual([6, 3]);
    prepare(1, DREQ_RX0, 0);
    trigger(6);
    expect([state(1)[1], state(2)[1]]).toEqual([3, 3]);
  });

  it('works for two chained channels that take turns', () => {
    const { prepare, trigger, state, instr } = setup(info);
    prepare(1, DREQ_RX0, 2, 2);
    prepare(2, DREQ_RX0, 8);
    trigger(2);
    instr(PUSH);
    expect([state(1), state(2)[1]]).toEqual([[1, 0], 1]);
    instr(PUSH);
    expect([state(1), state(2)]).toEqual([
      [0, 0],
      [8, 0],
    ]);
    instr(PUSH, 2);
    expect([state(1), state(2)]).toEqual([
      [0, 2],
      [6, 0],
    ]);
  });

  it('gets no new requests from a FIFO that is cleared or resized', () => {
    for (const join of [0, FJOIN_TX]) {
      const { prepare, trigger, state, shiftctrl, sm } = setup(info);
      prepare(1, DREQ_TX0, 32);
      trigger(2);
      shiftctrl(FJOIN_RX);
      shiftctrl(join);
      expect([state(1), sm.txFIFO.itemCount]).toEqual([[28, 0], 0]);
    }
    const { prepare, trigger, state, shiftctrl, instr } = setup(info);
    prepare(1, DREQ_RX0, 8, 1, 0);
    instr(PUSH, 3);
    shiftctrl(FJOIN_TX);
    shiftctrl(0);
    expect(state(1)[1]).toBe(3);
    prepare(1, DREQ_RX0, 8);
    trigger(2);
    expect(state(1)).toEqual([8, 0]);
  });

  it('overfills the FIFO with two channels that send', () => {
    const { chip, prepare, trigger, state, sm } = setup(info);
    prepare(1, DREQ_TX0, 16);
    prepare(2, DREQ_TX0, 16);
    trigger(6);
    expect([state(1), state(2), sm.txFIFO.itemCount]).toEqual([[12, 0], [12, 0], 4]);
    expect(chip.readUint32(FDEBUG) & TXOVER).toBe(TXOVER);
  });

  it('keeps the requests in a save state', () => {
    const { chip, prepare, state, instr } = setup(info, 0);
    prepare(1, DREQ_RX0, 8, 1, 0);
    instr(PUSH, 3);
    const saved = new Uint8Array(chip.serializeSize());
    expect(chip.serialize(saved, saved.length)).toBe(true);
    const other = setup(info);
    expect(other.chip.unserialize(saved, saved.length)).toBe(true);
    expect(other.state(1)).toEqual(state(1));
    other.prepare(1, DREQ_RX0, 8);
    other.trigger(2);
    expect(other.state(1)).toEqual([5, 0]);
  });
});

describe('RP2350 PIO DMA requests without an RX FIFO', () => {
  it('requests for every push and MOV to the storage', () => {
    for (const mode of [FJOIN_RX_PUT, FJOIN_RX_GET, FJOIN_RX_PUT | FJOIN_RX_GET]) {
      for (const code of [PUSH, MOV_RXFIFO0_ISR]) {
        const { prepare, trigger, state, shiftctrl, instr } = setup(chips[1]);
        shiftctrl(mode);
        prepare(1, DREQ_RX0, 8);
        trigger(2);
        instr(code, 6);
        expect(state(1)).toEqual([2, 0]);
      }
    }
  });
});
