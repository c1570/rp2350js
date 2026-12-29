import { describe, expect, it } from 'vitest';
import { RP2350 } from '../rp2350';
import { ConsoleLogger, LogLevel } from '../utils/logging';

// The expected orders and counts were recorded on an RP2350A.
const DMA = 0x50000000;
const MULTI_CHAN_TRIGGER = DMA + 0x450;
const TIMER0 = DMA + 0x440;
/** A register, as reads from SRAM would add waits for its banks on the board. */
const SOURCE = DMA + 8;
const TARGET = 0x20040000;
const TREQ_TIMER0 = 0x3b;
const TREQ_PERMANENT = 0x3f;
/** The counter of PWM slice 0; transfers from there take three cycles on the board. */
const SLOW_SOURCE = 0x400a8008;
const COUNT = 1000;
const TARGET_SIZE = 0x1000;

/** Starts channels together; the order in which they transfer, as hexadecimal digits. */
function transfers(high: number, normal: number, cycles: number, highPeriod = 0, source = SOURCE) {
  const chip = new RP2350();
  chip.logger = new ConsoleLogger(LogLevel.Error);
  if (highPeriod) chip.writeUint32(TIMER0, 0x10000 | highPeriod);
  for (let ch = 0; ch < 16; ch++) {
    if (!((high | normal) & (1 << ch))) continue;
    const isHigh = (high >> ch) & 1;
    const treq = isHigh && highPeriod ? TREQ_TIMER0 : TREQ_PERMANENT;
    const base = DMA + 0x40 * ch;
    chip.writeUint32(base, source);
    chip.writeUint32(base + 4, TARGET + TARGET_SIZE * ch);
    chip.writeUint32(base + 8, COUNT);
    // AL1_CTRL: 32 bits, incrementing the write address, chained to itself
    const ctrl = 1 | (isHigh << 1) | (2 << 2) | (1 << 6) | (ch << 13) | (treq << 17);
    chip.writeUint32(base + 0x10, ctrl >>> 0);
  }
  let order = '';
  const write = chip.writeUint32.bind(chip);
  chip.writeUint32 = (address: number, value: number) => {
    if (address >= TARGET && address < TARGET + 16 * TARGET_SIZE) {
      order += Math.floor((address - TARGET) / TARGET_SIZE).toString(16);
    }
    write(address, value);
  };
  write(MULTI_CHAN_TRIGGER, high | normal);
  chip.clock.tick((cycles * 1e9) / chip.clkSys);
  return order;
}

/** Leaves out the start, where the phase of paced requests is arbitrary. */
const steady = (order: string) => order.slice(24);

describe('RP2350 DMA priorities', () => {
  it.each([
    [0x0000, 0x0059, '0346'],
    [0x0001, 0x0058, '0'],
    [0x0002, 0x0010, '14'],
    [0x0002, 0x0058, '131416'],
    [0x8000, 0x0059, 'f0f3f4f6'],
    [0x0003, 0x0058, '01'],
    [0x0007, 0x0058, '012'],
    [0xc000, 0x0058, 'ef'],
    [0x0021, 0x0058, '053054056'],
    [0x0022, 0x0058, '153154156'],
    [0x0026, 0x0058, '125312541256'],
    [0x8001, 0x0058, '0f30f40f6'],
    [0x8023, 0x0058, '015f3015f4015f6'],
  ])('transfers in the order of the board, high %i, normal %i', (high, normal, period) => {
    const order = transfers(high, normal, 400);
    expect(order.length).toBeGreaterThan(200);
    expect(period.repeat(order.length).startsWith(order)).toBe(true);
  });

  it('leaves normal channels out if the last high priority channel follows another one', () => {
    const lowestBit = (mask: number) => mask & -mask;
    for (let high = 1; high < 0xffff; high += high < 64 ? 1 : 977) {
      const normal = lowestBit(~high);
      const last = 31 - Math.clz32(high);
      const starves = last === 0 || (high & (1 << (last - 1))) !== 0;
      const order = transfers(high, normal, 100);
      expect([high, !order.includes((31 - Math.clz32(normal)).toString(16))]).toEqual([
        high,
        starves,
      ]);
    }
  });

  it('passes the slot unused without a normal channel, but not for channel 0', () => {
    const cycles = 600;
    expect(transfers(0x0001, 0, cycles).length).toBeGreaterThan(cycles - 10);
    expect(transfers(0x0002, 0, cycles).length / cycles).toBeCloseTo(1 / 2, 1);
    expect(transfers(0x8000, 0, cycles).length / cycles).toBeCloseTo(1 / 2, 1);
  });

  it.each([3, 4, 5, 8, 15])(
    'uses the cycles between requests every %i cycles for a normal channel',
    (period) => {
      const order = steady(transfers(0x0002, 0x0008, 900, period));
      expect(
        new Set(
          order
            .split('1')
            .slice(1, -1)
            .map((run) => run.length)
        )
      ).toEqual(new Set([period - 1]));
    }
  );

  it.each([
    [2, '131416131416'],
    [5, '131416131416'],
    [8, '3416314163146131461341613'],
    [15, '3461346314634163'],
  ])(
    'shares slow transfers between paced and normal channels like the board, every %i cycles',
    (period, part) => {
      expect(steady(transfers(0x0002, 0x0058, 600, period, SLOW_SOURCE))).toContain(part);
    }
  );

  it('goes on in the same order from a save state', () => {
    const chip = new RP2350();
    chip.logger = new ConsoleLogger(LogLevel.Error);
    const channels = [0, 3, 4, 5, 6];
    for (const ch of channels) {
      const base = DMA + 0x40 * ch;
      chip.writeUint32(base, SOURCE);
      chip.writeUint32(base + 4, TARGET + TARGET_SIZE * ch);
      chip.writeUint32(base + 8, COUNT);
      const high = ch === 0 || ch === 5 ? 2 : 0;
      chip.writeUint32(
        base + 0x10,
        (1 | high | (2 << 2) | (1 << 6) | (ch << 13) | (0x3f << 17)) >>> 0
      );
    }
    chip.writeUint32(MULTI_CHAN_TRIGGER, 0x79);
    const cycle = 1e9 / chip.clkSys;
    const states: Uint8Array[] = [];
    for (let i = 0; i < 6; i++) {
      chip.clock.tick(7 * cycle);
      states.push(new Uint8Array(chip.serializeSize()));
      chip.serialize(states[i], states[i].length);
    }
    const counts = (target: RP2350) => channels.map((ch) => target.readUint32(DMA + 0x40 * ch + 8));
    const run = (target: RP2350) =>
      Array.from({ length: 12 }, () => {
        target.clock.tick(cycle);
        return counts(target);
      });
    for (const state of states) {
      chip.unserialize(state, state.length);
      const copy = new RP2350();
      copy.unserialize(state, state.length);
      expect(run(copy)).toEqual(run(chip));
    }
  });
});
