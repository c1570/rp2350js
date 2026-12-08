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
