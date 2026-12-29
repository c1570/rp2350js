import { describe, expect, it } from 'vitest';
import { RP2350 } from '../rp2350';
import { tmdsBalance, tmdsEncode } from '../tmds';
import { captureDvi, DviDecoder, DviFrame, PICO_DVI_SOCK } from './dvi-decoder';
import { ConsoleLogger, LogLevel } from './logging';

const SYNC = [0x354, 0x0ab, 0x154, 0x2ab].map((s) => ((0x354 << 20) | (0x354 << 10) | s) >>> 0);

interface Mode {
  /** Front porch, sync, back porch, picture */
  h: [number, number, number, number];
  v: [number, number, number, number];
  hPositive: boolean;
  vPositive: boolean;
}
const SMALL: Mode = { h: [4, 6, 8, 32], v: [2, 2, 3, 10], hPositive: true, vPositive: false };

/** Calls back with the syncs (bit 0: HSYNC, bit 1: VSYNC) or the place in the picture. */
function scan(
  mode: Mode,
  sync: (levels: number, count: number) => void,
  line: (y: number) => void
) {
  const { h, v } = mode;
  const total = v[0] + v[1] + v[2] + v[3];
  for (let y = 0; y < total; y++) {
    const vsync = (y >= v[0] && y < v[0] + v[1]) === mode.vPositive ? 2 : 0;
    const off = vsync | (mode.hPositive ? 0 : 1);
    const active = y - (total - v[3]);
    sync(off, h[0]);
    sync(off ^ 1, h[1]);
    sync(off, h[2] + (active < 0 ? h[3] : 0));
    if (active >= 0) line(active);
  }
}

/** Levels of GPIO 12 to 19 for one symbol per lane. */
function* bits(symbols: number[], samplesPerBit: number) {
  for (let i = 0; i < 10; i++) {
    const [d0, d1, d2] = symbols.map((s) => (s >>> i) & 1);
    const clock = i < 5 ? 0 : 1;
    const positive = d0 | (clock << 2) | (d2 << 4) | (d1 << 6);
    for (let k = 0; k < samplesPerBit; k++) yield (positive | ((positive ^ 0x55) << 1)) << 12;
  }
}

function decode(
  mode: Mode,
  frames: number,
  samplesPerBit = 1,
  skip = 0,
  change = (l: number) => l
) {
  const result: DviFrame[] = [];
  const decoder = new DviDecoder(PICO_DVI_SOCK);
  decoder.onFrame = (frame) => result.push(frame);
  const balance = [0, 0, 0];
  let nanos = 0;
  let samples = 0;
  const send = (symbols: number[]) => {
    for (const levels of bits(symbols, samplesPerBit)) {
      if (samples++ >= skip) decoder.addSample(change(levels), nanos);
      nanos += 4 / samplesPerBit;
    }
  };
  for (let frame = 0; frame < frames; frame++) {
    scan(
      mode,
      (levels, count) => {
        for (let i = 0; i < count; i++) {
          send([SYNC[levels] & 0x3ff, SYNC[0] & 0x3ff, SYNC[0] & 0x3ff]);
        }
      },
      (y) => {
        for (let x = 0; x < mode.h[3]; x++) {
          const values = [x * 7, y * 20, x ^ y];
          send(
            values.map((value, lane) => {
              const symbol = tmdsEncode(value & 0xff, balance[lane]);
              balance[lane] = tmdsBalance(symbol, balance[lane]);
              return symbol;
            })
          );
        }
      }
    );
  }
  return result;
}

const NO_PROBLEMS = { invalidSymbols: 0, unevenLines: 0, pairErrors: 0, stalls: 0 };

describe('DVI decoder', () => {
  it.each([1, 2, 3])('finds the mode by itself, with %i samples per bit', (samplesPerBit) => {
    const frames = decode(SMALL, 3, samplesPerBit);
    expect(frames.length).toBe(2); // the next VSYNC ends a frame
    const { rgb, pixelClock, refreshRate, ...frame } = frames[1];
    expect(pixelClock).toBeCloseTo(25e6, 0);
    expect(refreshRate).toBeCloseTo(25e6 / 50 / 17, 6);
    expect(frame).toEqual({
      width: 32,
      height: 10,
      totalWidth: 50,
      totalHeight: 17,
      hsyncPositive: true,
      vsyncPositive: false,
      problems: NO_PROBLEMS,
    });
    const expected = [];
    for (let y = 0; y < 10; y++) for (let x = 0; x < 32; x++) expected.push(x ^ y, y * 20, x * 7);
    expect([...rgb]).toEqual(expected);
  });

  it('leaves out a picture that it has not seen from the start', () => {
    const symbols = 50 * 12 + 25; // in the middle of a line
    const frames = decode(SMALL, 3, 1, 10 * symbols + 3);
    expect(frames.length).toBe(1);
    expect([frames[0].width, frames[0].height, frames[0].problems]).toEqual([32, 10, NO_PROBLEMS]);
  });

  it('reports pairs that are not differential', () => {
    const frames = decode(SMALL, 2, 1, 0, (levels) => levels & ~(1 << 13)); // D0- stays low
    expect(frames[0].problems.pairErrors).toBeGreaterThan(1000);
  });
});

describe('DVI from the HSTX', () => {
  const CSR = 0x400c0000;
  const STAT = 0x50600000;
  const FIFO = 0x50600004;

  /** Sends pictures of RGB332 bytes, with each pixel doubled both ways if asked for. */
  function capture(mode: Mode, pllUsb: [number, number, number], doubled: boolean, frames: number) {
    const chip = new RP2350();
    chip.logger = new ConsoleLogger(LogLevel.Error);
    const [feedback, div1, div2] = pllUsb;
    chip.writeUint32(0x40058000, 1);
    chip.writeUint32(0x40058008, feedback);
    chip.writeUint32(0x4005800c, (div1 << 16) | (div2 << 12));
    chip.writeUint32(0x40010054, (1 << 11) | (2 << 5)); // clk_hstx from PLL_USB
    for (let pin = 12; pin < 20; pin++) chip.writeUint32(0x40028004 + 8 * pin, 0);
    // The register settings of pico-examples' dvi_out_hstx_encoder
    chip.writeUint32(CSR + 0x28, 0x00405d3a);
    chip.writeUint32(CSR + 0x24, doubled ? 0x02000100 : 0x04080100);
    [0, 20, 10].forEach((lane, i) => {
      const bit = [0, 4, 6][i];
      chip.writeUint32(CSR + 4 + 4 * bit, lane | ((lane + 1) << 8));
      chip.writeUint32(CSR + 8 + 4 * bit, lane | ((lane + 1) << 8) | (1 << 16));
    });
    chip.writeUint32(CSR + 0x0c, 1 << 17);
    chip.writeUint32(CSR + 0x10, (1 << 17) | (1 << 16));
    chip.writeUint32(CSR, 0x50050203);

    const result: DviFrame[] = [];
    captureDvi(chip).onFrame = (frame) => result.push(frame);
    const waitForRoom = () => {
      while (chip.readUint32(STAT) & 0x100) chip.clock.tick(100);
    };
    const width = mode.h[3];
    for (let frame = 0; frame < frames; frame++) {
      scan(
        mode,
        (levels, count) => {
          waitForRoom();
          chip.writeUint32(FIFO, 0x1000 | count);
          waitForRoom();
          chip.writeUint32(FIFO, SYNC[levels]);
        },
        (y) => {
          waitForRoom();
          chip.writeUint32(FIFO, 0x2000 | width);
          for (let x = 0; x < width; x += doubled ? 2 : 4) {
            waitForRoom();
            if (doubled) {
              chip.writeUint8(FIFO, pixel(x >> 1, y >> 1));
            } else {
              const word = [3, 2, 1, 0].reduce((w, i) => (w << 8) | pixel(x + i, y), 0);
              chip.writeUint32(FIFO, word >>> 0);
            }
          }
        }
      );
    }
    chip.clock.tick(1e6);
    return result;
  }
  const pixel = (x: number, y: number) => ((x ^ y) + ((x * y) >> 6)) & 0xff;

  function wrongPixels({ width, height, rgb }: DviFrame, scale: number) {
    let wrong = 0;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const value = pixel(Math.floor(x / scale), Math.floor(y / scale));
        const at = 3 * (y * width + x);
        if (
          rgb[at] !== (value & 0xe0) ||
          rgb[at + 1] !== ((value << 3) & 0xe0) ||
          rgb[at + 2] !== ((value << 6) & 0xc0)
        ) {
          wrong++;
        }
      }
    }
    return wrong;
  }

  it('gives a 640x480 picture', () => {
    const mode: Mode = {
      h: [16, 96, 48, 640],
      v: [10, 2, 33, 480],
      hPositive: false,
      vPositive: false,
    };
    const frames = capture(mode, [105, 5, 2], false, 2); // 126 MHz
    expect(frames.length).toBe(1);
    expect(frames[0]).toMatchObject({
      width: 640,
      height: 480,
      totalWidth: 800,
      hsyncPositive: false,
    });
    expect(frames[0].problems).toEqual(NO_PROBLEMS);
    expect(wrongPixels(frames[0], 1)).toBe(0);
  });

  it('gives an 800x600 picture at 50 Hz with doubled pixels', () => {
    const mode: Mode = {
      h: [24, 72, 64, 800],
      v: [3, 4, 8, 600],
      hPositive: false,
      vPositive: true,
    };
    const frames = capture(mode, [123, 5, 2], true, 3); // 147.6 MHz
    expect(frames.length).toBe(2);
    expect(frames[1]).toMatchObject({
      width: 800,
      height: 600,
      totalWidth: 960,
      totalHeight: 615,
      hsyncPositive: false,
      vsyncPositive: true,
      problems: NO_PROBLEMS,
    });
    expect(frames[1].pixelClock).toBeCloseTo(29.52e6, 0);
    expect(frames[1].refreshRate).toBeCloseTo(50, 6);
    expect(wrongPixels(frames[1], 2)).toBe(0);
  }, 20000);
});
