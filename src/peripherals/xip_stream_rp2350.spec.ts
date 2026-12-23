import { describe, expect, it } from 'vitest';
import { RP2350 } from '../rp2350';
import { DREQChannel2350 } from './dma_rp2350';

// Expected values were measured on an RP2350A.

const XIP_STAT = 0x400c8008;
const XIP_CTR_HIT = 0x400c800c;
const XIP_CTR_ACC = 0x400c8010;
const STREAM_ADDR = 0x400c8014;
const STREAM_CTR = 0x400c8018;
const STREAM_FIFO = 0x400c801c;
const AUX_STREAM = 0x50500000;
const M0_TIMING = 0x400d000c;
const M0_RFMT = 0x400d0010;

const EMPTY = 3;
const ONE_WORD = 1;
const FULL = 5;

const DWT_CTRL = 0xe0001000;
const DWT_CYCCNT = 0xe0001004;
const DEMCR = 0xe000edfc;
const TRCENA = 1 << 24;

const DMA = 0x50000000;
const DMA_TRIGGER = DMA + 0x450;
const DBG_CTDREQ = DMA + 0x800;
const BUFFER = 0x20001000;
const DMA_CTRL = 1 | (2 << 2) | (1 << 6) | (0 << 13) | (DREQChannel2350.DREQ_XIP_STREAM << 17);

// Quad I/O read (EBh) as the bootrom sets it up
const QUAD_RFMT = 0x000492a8;
const quadTiming = (clkdiv: number, rxdelay = 2) => (0x60007000 | (rxdelay << 8) | clkdiv) >>> 0;
const HEADER_CLOCKS = 20;
const WORD_CLOCKS = 8;
const FRESH_WORD = (HEADER_CLOCKS + WORD_CLOCKS) * 2 + 11;
const NEXT_WORD = WORD_CLOCKS * 2 + 3;

const word = (index: number) => (0x5a000000 | index) >>> 0;

function setup(options = {}) {
  const chip = new RP2350({ coreArch: 'arm', xipTiming: true, ...options });
  chip.logger.warn = () => undefined;
  chip.currentCore = 0;
  chip.clkSys = 125e6; // whole nanoseconds per cycle
  for (let i = 0; i < 4096; i++) chip.flash32[i] = word(i);
  chip.writeUint32(M0_RFMT, QUAD_RFMT);
  chip.writeUint32(M0_TIMING, quadTiming(2));
  chip.writeUint32(DEMCR, TRCENA);
  chip.writeUint32(DWT_CTRL, 1);
  const cycleCount = () => chip.readUint32(DWT_CYCCNT);
  const run = (cycles: number) => {
    for (let i = 0; i < cycles; i++) {
      chip.core[0].addCycles(1);
      chip.stepThings(1);
    }
  };
  // Long after any core access to the flash
  run(100);
  const start = (address: number, words: number) => {
    chip.writeUint32(STREAM_ADDR, address);
    chip.writeUint32(STREAM_CTR, words);
  };
  const state = () => [XIP_STAT, STREAM_ADDR, STREAM_CTR].map((r) => chip.readUint32(r));
  /** Reads each word as soon as it arrives; returns the cycles between arrivals. */
  const arrivals = (words: number) => {
    const steps: number[] = [];
    let last = cycleCount();
    for (let i = 0; i < words; i++) {
      while (chip.readUint32(XIP_STAT) & 2) {
        run(1);
        if (cycleCount() - last > 5000) throw new Error('no word arrives');
      }
      chip.readUint32(AUX_STREAM);
      steps.push(cycleCount() - last);
      last = cycleCount();
    }
    return steps;
  };
  /** A core access that takes its time, as in an instruction. */
  const coreRead = (address: number) => {
    const before = cycleCount();
    chip.readUint32(address);
    const stall = cycleCount() - before;
    chip.stepThings(stall);
    return stall;
  };
  const startDMA = (words: number, from = AUX_STREAM) => {
    chip.writeUint32(DMA + 0x10, DMA_CTRL);
    chip.writeUint32(DMA, from);
    chip.writeUint32(DMA + 4, BUFFER);
    chip.writeUint32(DMA + 8, words);
    chip.writeUint32(DMA_TRIGGER, 1);
  };
  const dmaBusy = () => (chip.readUint32(DMA + 0x10) & (1 << 26)) !== 0;
  return { chip, cycleCount, run, start, state, arrivals, coreRead, startDMA, dmaBusy };
}

describe('RP2350 XIP stream reader', () => {
  it('fills its two-word FIFO and goes on as words are taken', () => {
    const { chip, run, start, state } = setup();
    expect(state()).toEqual([EMPTY, 0, 0]);
    start(0x10000100, 5);
    run(1000);
    expect(state()).toEqual([FULL, 0x108, 3]);
    const expected = [
      [FULL, 0x10c, 2],
      [FULL, 0x110, 1],
      [FULL, 0x114, 0],
      [ONE_WORD, 0x114, 0],
      [EMPTY, 0x114, 0],
    ];
    for (let i = 0; i < 5; i++) {
      expect(chip.readUint32(i & 1 ? STREAM_FIFO : AUX_STREAM)).toBe(word(0x40 + i));
      run(1000);
      expect(state()).toEqual(expected[i]);
    }
    // An empty FIFO returns the older of the last two words
    expect(chip.readUint32(AUX_STREAM)).toBe(word(0x43));
    expect(state()).toEqual([EMPTY, 0x114, 0]);
  });

  it('keeps the address bits 25:2 and 22 bits of the count', () => {
    const { chip } = setup();
    chip.writeUint32(STREAM_ADDR, 0xffffffff);
    expect(chip.readUint32(STREAM_ADDR)).toBe(0x03fffffc);
    chip.writeUint32(STREAM_CTR, 0xffffffff);
    expect(chip.readUint32(STREAM_CTR)).toBe(0x3fffff);
  });

  it('halts at a count of 0 and keeps the words it has', () => {
    const { chip, run, start, state } = setup();
    start(0x200, 100);
    run(1000);
    chip.writeUint32(STREAM_CTR, 0);
    run(1000);
    expect(state()).toEqual([FULL, 0x208, 0]);
    expect(chip.readUint32(AUX_STREAM)).toBe(word(0x80));
    run(1000);
    expect(state()).toEqual([ONE_WORD, 0x208, 0]);
    chip.writeUint32(STREAM_CTR, 1);
    run(1000);
    expect(state()).toEqual([FULL, 0x20c, 0]);
  });

  it('drops the word being read when it is halted', () => {
    const { chip, run, start, state } = setup();
    start(0x200, 100);
    run(FRESH_WORD - 2);
    chip.writeUint32(STREAM_CTR, 0);
    run(1000);
    expect(state()).toEqual([EMPTY, 0x200, 0]);
  });

  it('goes on at a new address after the words it has', () => {
    const { chip, run, start } = setup();
    start(0x300, 10);
    run(1000);
    chip.writeUint32(STREAM_ADDR, 0x400);
    const got = [0, 1, 2, 3].map(() => {
      const value = chip.readUint32(AUX_STREAM);
      run(1000);
      return value;
    });
    expect(got).toEqual([word(0xc0), word(0xc1), word(0x100), word(0x101)]);
  });

  it('bypasses the cache and its counters', () => {
    const { chip, run, start } = setup();
    start(0x10000000, 2);
    run(1000);
    expect(chip.readUint32(XIP_CTR_ACC)).toBe(0);
    expect(chip.readUint32(XIP_CTR_HIT)).toBe(0);
  });

  it('reads PSRAM in the second window', () => {
    const { chip, run, start } = setup();
    chip.psram32[4] = 0x12345678;
    start(0x11000010, 1);
    run(2000);
    expect(chip.readUint32(AUX_STREAM)).toBe(0x12345678);
  });

  it.each([true, false])('takes its time on the QMI (xipTiming %s)', (xipTiming) => {
    const { start, arrivals } = setup({ xipTiming });
    start(0, 4);
    expect(arrivals(4)).toEqual([FRESH_WORD, NEXT_WORD, NEXT_WORD, NEXT_WORD]);
  });

  it.each([
    [2, 2, 19],
    [2, 4, 20],
    [3, 2, 26],
    [3, 4, 27],
    [4, 1, 33],
    [4, 2, 34],
    [4, 4, 35],
    [5, 2, 41],
    [6, 2, 49],
    [8, 2, 65],
    [12, 2, 97],
  ])('CLKDIV %i and RXDELAY %i: %i cycles per word', (clkdiv, rxdelay, cycles) => {
    const { chip, start, arrivals } = setup();
    chip.writeUint32(M0_TIMING, quadTiming(clkdiv, rxdelay));
    start(0, 3);
    expect(arrivals(3).slice(1)).toEqual([cycles, cycles]);
  });

  it.each([
    [0, 0x1000, false],
    [1, 0x100, true],
    [2, 0x100, false],
    [2, 0x400, true],
    [3, 0x400, false],
    [3, 0x1000, true],
  ])('PAGEBREAK %i at byte %i: new transfer %s', (pagebreak, boundary, breaks) => {
    const { chip, start, arrivals } = setup();
    chip.writeUint32(M0_TIMING, ((quadTiming(2) & ~(3 << 28)) | (pagebreak << 28)) >>> 0);
    start(boundary - 8, 3);
    expect(arrivals(3)).toEqual([FRESH_WORD, NEXT_WORD, breaks ? FRESH_WORD : NEXT_WORD]);
  });

  it('starts a new transfer for each word with COOLDOWN 0', () => {
    const { chip, start, arrivals } = setup();
    chip.writeUint32(M0_TIMING, (quadTiming(2) & 0x3fffffff) >>> 0);
    start(0, 3);
    expect(arrivals(3)).toEqual([FRESH_WORD, FRESH_WORD, FRESH_WORD]);
  });

  it('takes turns with core reads that leave the QMI free in between', () => {
    const { chip, run, start, coreRead, startDMA } = setup();
    startDMA(100);
    start(0, 100);
    run(1);
    const alone = FRESH_WORD + 2;
    for (let i = 0; i < 20; i++) {
      const before = chip.readUint32(STREAM_CTR);
      const stall = coreRead(0x14002000 + i * 20);
      expect(stall).toBeGreaterThan(alone);
      expect(stall).toBeLessThanOrEqual(alone + FRESH_WORD);
      run(12);
      expect(before - chip.readUint32(STREAM_CTR)).toBeLessThanOrEqual(1);
    }
    expect(100 - chip.readUint32(STREAM_CTR)).toBeGreaterThanOrEqual(19);
  });

  it('waits while core reads follow each other closely', () => {
    const { chip, run, start, coreRead, startDMA } = setup();
    startDMA(100);
    start(0, 100);
    run(1);
    coreRead(0x14002000);
    const left = chip.readUint32(STREAM_CTR);
    for (let i = 1; i < 50; i++) {
      run(5);
      expect(coreRead(0x14002000 + i * 4)).toBe(WORD_CLOCKS * 2 + 2);
    }
    expect(chip.readUint32(STREAM_CTR)).toBe(left);
    run(1000);
    expect(chip.readUint32(STREAM_CTR)).toBeLessThan(left);
  });

  it.each([AUX_STREAM, STREAM_FIFO])('feeds a DMA channel from address %i', (from) => {
    const { chip, cycleCount, run, start, startDMA, dmaBusy } = setup();
    startDMA(1024, from);
    run(10);
    expect(dmaBusy()).toBe(true);
    const before = cycleCount();
    start(0, 1024);
    while (dmaBusy() && cycleCount() - before < 30000) run(1);
    const cycles = cycleCount() - before;
    // Board: 19663, with a new transfer every 1 KiB
    expect(Math.abs(cycles - 19663)).toBeLessThan(20);
    for (let i = 0; i < 1024; i++) expect(chip.readUint32(BUFFER + 4 * i)).toBe(word(i));
  });

  it('sends one DMA request per word, and those in the FIFO again after a trigger', () => {
    const { chip, run, start, startDMA, dmaBusy } = setup();
    chip.writeUint32(DMA + 0x10, DMA_CTRL & ~1);
    start(0, 6);
    run(1000);
    const counts = [chip.readUint32(DBG_CTDREQ)];
    for (let i = 0; i < 6; i++) {
      chip.readUint32(AUX_STREAM);
      run(1000);
      counts.push(chip.readUint32(DBG_CTDREQ));
    }
    expect(counts).toEqual([2, 3, 4, 5, 6, 6, 6]);
    chip.writeUint32(STREAM_CTR, 2);
    run(1000);
    expect(chip.readUint32(DBG_CTDREQ)).toBe(8);
    startDMA(1);
    run(1000);
    expect([dmaBusy(), chip.readUint32(DBG_CTDREQ)]).toEqual([false, 1]);
    chip.writeUint32(DMA_TRIGGER, 1);
    run(1000);
    expect([dmaBusy(), chip.readUint32(DBG_CTDREQ)]).toEqual([false, 0]);
    chip.writeUint32(DMA_TRIGGER, 1);
    run(1000);
    expect([dmaBusy(), chip.readUint32(DBG_CTDREQ)]).toEqual([true, 0]);
  });

  it('continues from a save state in the middle of a stream', () => {
    const a = setup();
    a.startDMA(100);
    a.start(0, 100);
    a.run(700);
    const size = a.chip.serializeSize();
    const saved = new Uint8Array(size);
    expect(a.chip.serialize(saved, size)).toBe(true);
    const b = setup();
    expect(b.chip.unserialize(saved, size)).toBe(true);
    for (let i = 0; i < 40; i++) {
      a.run(37);
      b.run(37);
      expect(b.state()).toEqual(a.state());
    }
    for (let i = 0; i < 100; i++) expect(b.chip.readUint32(BUFFER + 4 * i)).toBe(word(i));
  });

  it('stops at a chip reset', () => {
    const { chip, run, start, state } = setup();
    start(0x100, 50);
    run(1000);
    chip.reset();
    run(1000);
    expect(state()).toEqual([EMPTY, 0, 0]);
  });
});
