import * as fs from 'fs';
import { describe, expect, it } from 'vitest';
import { GPIOPinState } from '../gpio-pin';
import { RP2350 } from '../rp2350';
import { LogLevel, ConsoleLogger } from '../utils/logging';

const CTRL = 0x400c0000;
const CSR = CTRL;
const BIT0 = CTRL + 0x04;
const EXPAND_SHIFT = CTRL + 0x24;
const EXPAND_TMDS = CTRL + 0x28;
const STAT = 0x50600000;
const FIFO = 0x50600004;
const CLK_HSTX_CTRL = 0x40010054;
const CLK_HSTX_DIV = 0x40010058;
const CLK_PERI_CTRL = 0x40010048;
const CLK_PERI_DIV = 0x4001004c;
const RESETS_SET = 0x40022000;
const RESETS_CLR = 0x40023000;
const DMA = 0x50000000;
const IO_BANK0 = 0x40028000;
const SRAM = 0x20010000;

const EN = 1;
const EXPAND = 2;
const RAW = 0x0000;
const RAW_REPEAT = 0x1000;
const TMDS = 0x2000;
const TMDS_REPEAT = 0x3000;
const NOP = 0xf000;
const RGB332 = 0x00405d3a;

const csr = (clkdiv: number, phase: number, count: number, shift: number) =>
  ((clkdiv << 28) | (phase << 24) | (count << 16) | (shift << 8)) >>> 0;
const DVI = csr(5, 0, 5, 2) | EXPAND;
const expandShift = (encCount: number, encShift: number, rawCount: number, rawShift: number) =>
  (encCount << 24) | (encShift << 16) | (rawCount << 8) | rawShift;
const ES = expandShift(4, 8, 1, 0);

/** clk_hstx = clk_sys / 4, and the pins that the probe uses. */
function createChip() {
  const chip = new RP2350();
  chip.logger = new ConsoleLogger(LogLevel.Error);
  chip.writeUint32(CLK_HSTX_CTRL, 1 << 11);
  chip.writeUint32(CLK_HSTX_DIV, 0);
  const select = (first: number, second: number) => first | (second << 8);
  const inverted = 1 << 16;
  const clock = 1 << 17;
  [
    select(0, 1),
    select(0, 1) | inverted,
    clock,
    clock | inverted,
    select(20, 21),
    select(31, 31),
    select(10, 11),
    select(30, 30),
  ].forEach((control, i) => chip.writeUint32(BIT0 + 4 * i, control));
  return chip;
}

function advance(chip: RP2350, hstxCycles: number) {
  chip.clock.tick((hstxCycles * 1e9) / chip.hstx.clockFrequency);
}

type Runs = [value: number, halfCycles: number][];

/** The pins in halves of clk_hstx cycles while the words go out, without the idle time around them. */
function play(chip: RP2350, words: number[]): Runs {
  const levels: number[] = [];
  let outputs: number[] = [];
  let loaded = -1;
  const halfCycle = 5e8 / chip.hstx.clockFrequency;
  const fillUp = () => {
    const count = Math.round((chip.clock.nanos - loaded) / halfCycle);
    for (let i = 0; i < count; i++) {
      const last = 2 * chip.hstx.shiftCount;
      levels.push(i < last ? outputs[i] : outputs[last + (i & 1)]);
    }
  };
  chip.hstx.onShift = () => {
    if (loaded >= 0) fillUp();
    loaded = chip.clock.nanos;
    outputs = Array.from({ length: 2 * chip.hstx.shiftCount + 2 }, (_, i) => chip.hstx.outputs(i));
  };
  const rest = [...words];
  while (rest.length && !(chip.readUint32(STAT) & 0x100)) chip.writeUint32(FIFO, rest.shift()!);
  chip.writeUint32(CSR, chip.readUint32(CSR) | EN);
  for (let i = 0; i < 600; i++) {
    advance(chip, 1);
    while (rest.length && !(chip.readUint32(STAT) & 0x100)) chip.writeUint32(FIFO, rest.shift()!);
  }
  fillUp();
  const runs: Runs = [];
  for (const level of levels) {
    if (runs.length && runs[runs.length - 1][0] === level) runs[runs.length - 1][1]++;
    else runs.push([level, 1]);
  }
  return runs;
}

const board = new Map(
  fs
    .readFileSync('test/hstx_probe/results/p_hstx_run1.txt', 'utf-8')
    .split('\n')
    .map((line) => line.split(/: (?=\w\w\*)/) as [string, string])
);

/** What the probe sampled, with two samples per half of a cycle. */
function sampled(name: string): Runs {
  const runs = board
    .get(name)!
    .split(' ')
    .map((run) => run.split('*'))
    .map(([value, count]) => [parseInt(value, 16), Number(count)] as [number, number]);
  for (let i = runs.length - 2; i >= 0; i--) {
    if (runs[i][1] === 1) {
      // One pin was a sample earlier than another
      runs[i + 1][1]++;
      runs.splice(i, 1);
    }
  }
  return runs.map(([value, count]) => [value, Math.round(count / 2)]);
}

/** The first run of a symbol may look like the idle pins before it, so these don't count. */
function withoutIdle(runs: Runs, idle: number): Runs {
  return (runs[0][0] === idle ? runs.slice(1) : runs).slice(0, -1);
}

describe('RP2350 HSTX', () => {
  const pixels = 0x49454524;
  const word = 0x12345678;
  const count = (n: number) => csr(5, 0, n, 1) | EXPAND;
  const nops = [RAW | 1, 0x3ff, RAW | 1, 0x3ff, NOP, RAW | 1, 0x3ff, NOP, NOP, RAW | 1, 0x3ff];
  nops.push(NOP, NOP, NOP, RAW | 3, 0x3ff, 0x3ff, 0x3ff);
  const opcodes = [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14];

  it.each<[name: string, csr: number, expandShift: number, expandTmds: number, words: number[]]>([
    [
      'TMDS 4, sync, TMDS 4',
      DVI,
      ES,
      RGB332,
      [TMDS | 4, pixels, RAW_REPEAT | 2, 0x354d52ab, TMDS | 4, pixels],
    ],
    ['TMDS 3, TMDS 3', DVI, ES, RGB332, [TMDS | 3, pixels, TMDS | 3, pixels]],
    ['TMDS 3, NOP, TMDS 3', DVI, ES, RGB332, [TMDS | 3, pixels, NOP, TMDS | 3, pixels]],
    ['TMDS 3, TMDS_REPEAT 6', DVI, ES, RGB332, [TMDS | 3, pixels, TMDS_REPEAT | 6, pixels]],
    ['TMDS bits 1 2 3 of ffffffff', DVI, ES, 0x00402000, [TMDS | 1, 0xffffffff]],
    ['TMDS rot 8 16 24 of 89abcdef', DVI, ES, 0x00f8f0e8, [TMDS | 1, 0x89abcdef]],
    [
      'RAW 3 with 2 per word, RAW 1',
      DVI,
      expandShift(4, 8, 2, 16),
      RGB332,
      [RAW | 3, 0x01230155, 0x030f0333, RAW | 1, 0x2aa],
    ],
    [
      'RAW_REPEAT 7 shift 4, 3 per word',
      DVI,
      expandShift(4, 8, 3, 4),
      RGB332,
      [RAW_REPEAT | 7, word, RAW | 1, 0x3ff],
    ],
    [
      'RAW_REPEAT 7 shift 4, 32 per word',
      DVI,
      expandShift(4, 8, 0, 4),
      RGB332,
      [RAW_REPEAT | 7, word, RAW | 1, 0x3ff],
    ],
    [
      'TMDS_REPEAT 7 shift 8, 3 per word',
      DVI,
      expandShift(3, 8, 1, 0),
      RGB332,
      [TMDS_REPEAT | 7, 0x49e54524, RAW | 1, 0x3ff],
    ],
    ...[1, 2, 3, 4, 5, 6].map(
      (n) =>
        [`NOPs, n_shifts ${n}`, count(n), ES, RGB332, nops] as [
          string,
          number,
          number,
          number,
          number[]
        ]
    ),
    ...opcodes.map(
      (op) =>
        [
          `opcode ${op.toString(16)}`,
          DVI,
          ES,
          RGB332,
          [(op << 12) | 6, word, RAW | 1, RAW | 1, 0x2aa],
        ] as [string, number, number, number, number[]]
    ),
    [
      'NOP with a count and high bits',
      DVI,
      ES,
      RGB332,
      [0xfffff007, 0xabcd0001, 0x3ff, RAW | 1, 0x155],
    ],
  ])('drives the pins like the board: %s', (name, control, shift, tmds, words) => {
    const chip = createChip();
    chip.writeUint32(EXPAND_SHIFT, shift);
    chip.writeUint32(EXPAND_TMDS, tmds);
    chip.writeUint32(CSR, control);
    const idle = chip.hstx.outputs(0);
    const expected = sampled(name);
    expect(expected[0][0]).toBe(idle);
    const actual = withoutIdle(play(chip, words), idle);
    expect(actual.length).toBeGreaterThan(2);
    expect(actual).toEqual(withoutIdle(expected, idle));
  });

  it.each([
    ['raw, clkdiv 3', csr(3, 0, 5, 2)],
    ['raw, clkdiv 5 phase 3', csr(5, 3, 5, 2)],
    ['raw, clkdiv 5 phase 5', csr(5, 5, 5, 2)],
    ['raw, clkdiv 1 phase 15', csr(1, 15, 5, 2)],
    ['raw, clkdiv 0 phase 15', csr(0, 15, 5, 2)],
  ])('generates the clock and holds the pins like the board: %s', (name, control) => {
    const chip = createChip();
    chip.writeUint32(CSR, control);
    const idle = chip.hstx.outputs(0);
    const expected = sampled(name);
    expect(expected[0][0]).toBe(idle);
    const actual = play(chip, [0x0f0f0155, 0xc00aa2f3, 0x40000001]);
    // The three words, and the idle pins after them
    expect(actual.slice(0, 40)).toEqual(expected.slice(1, 41));
  });

  it('has the reset values and writable bits of the board', () => {
    const chip = new RP2350();
    const registers = () =>
      Array.from({ length: 11 }, (_, i) => chip.readUint32(CTRL + 4 * i) >>> 0);
    const [reset, writable] = ['reset values', 'writable'].map((name) => {
      const line = fs
        .readFileSync('test/hstx_probe/results/p_hstx_run1.txt', 'utf-8')
        .split('\n')
        .find((l) => l.startsWith(name))!;
      return line
        .split(/:\s+/)[1]
        .split(' ')
        .map((v) => parseInt(v, 16));
    });
    expect(registers()).toEqual(reset);
    chip.logger = new ConsoleLogger(LogLevel.Error);
    for (let i = 0; i < 11; i++) chip.writeUint32(CTRL + 4 * i, i ? 0xffffffff : 0xfffffffe);
    expect(registers()).toEqual(writable);
    chip.writeUint32(RESETS_SET, 1 << 3);
    chip.writeUint32(RESETS_CLR, 1 << 3);
    expect(registers()).toEqual(reset);
  });

  it('has a FIFO of 8 words, whose overflow flag is cleared by writing 1', () => {
    const chip = createChip();
    const levels = [];
    for (let i = 0; i < 10; i++) {
      levels.push(chip.readUint32(STAT));
      chip.writeUint32(FIFO, i);
    }
    expect(levels).toEqual([0x200, 1, 2, 3, 4, 5, 6, 7, 0x108, 0x508]);
    chip.writeUint32(STAT, 0x400);
    expect(chip.readUint32(STAT)).toBe(0x108);
  });

  it('repeats narrow writes over the word', () => {
    const chip = createChip();
    chip.writeUint32(CSR, csr(5, 0, 0, 1));
    const words: number[] = [];
    chip.hstx.onShift = (word) => words.push(word);
    chip.writeUint8(FIFO, 0x35);
    chip.writeUint8(FIFO + 1, 0x71);
    chip.writeUint16(FIFO, 0x1234);
    chip.writeUint32(CSR, csr(5, 0, 0, 1) | EN);
    advance(chip, 200);
    expect(words).toEqual([0x35353535, 0x71717171, 0x12341234]);
  });

  it('keeps the FIFO but nothing else when EN is cleared', () => {
    const chip = createChip();
    const words: number[] = [];
    chip.hstx.onShift = (word) => words.push(word);
    for (let i = 1; i <= 6; i++) chip.writeUint32(FIFO, i);
    chip.writeUint32(CSR, csr(5, 0, 0, 1) | EN);
    advance(chip, 10);
    chip.writeUint32(CSR, csr(5, 0, 0, 1));
    expect(words).toEqual([1]);
    expect(chip.readUint32(STAT)).toBe(4); // one shifting, one prepared
    expect(chip.hstx.outputs(0)).toBe(0x0a);
    chip.writeUint32(CSR, csr(5, 0, 0, 1) | EN);
    advance(chip, 200);
    expect(words).toEqual([1, 3, 4, 5, 6]);
  });

  it('never takes the word of an endless repeat', () => {
    const chip = createChip();
    chip.writeUint32(EXPAND_SHIFT, ES);
    [RAW_REPEAT, 0x0ff00155, 1, 2].forEach((word) => chip.writeUint32(FIFO, word));
    chip.writeUint32(CSR, DVI | EN);
    advance(chip, 1000);
    expect(chip.readUint32(STAT)).toBe(3);
  });

  it('shows on the GPIOs 12 to 19 with function 0', () => {
    const chip = createChip();
    chip.writeUint32(CSR, csr(5, 0, 0, 0)); // 32 cycles of the same bits
    chip.writeUint32(FIFO, 0x1); // first half of a cycle 1, second half 0
    const setFunction = (pin: number, value: number) =>
      chip.writeUint32(IO_BANK0 + 8 * pin + 4, value);
    for (let pin = 11; pin < 21; pin++) setFunction(pin, 0);
    expect(chip.gpio[12].value).toBe(GPIOPinState.Low);
    expect(chip.gpio[13].value).toBe(GPIOPinState.High);
    expect(chip.gpio[11].outputEnable).toBe(false);
    expect(chip.gpio[20].outputEnable).toBe(false);
    chip.writeUint32(CSR, csr(5, 0, 0, 0) | EN);
    let shifting = false;
    chip.hstx.onShift = () => (shifting = true);
    while (!shifting) advance(chip, 0.125);
    advance(chip, 1.25 - (((chip.clock.nanos * chip.hstx.clockFrequency) / 1e9) % 1));
    expect(chip.gpio[12].value).toBe(GPIOPinState.High);
    expect(chip.gpio[13].value).toBe(GPIOPinState.Low);
    advance(chip, 0.5);
    expect(chip.gpio[12].value).toBe(GPIOPinState.Low);
    setFunction(12, 1 << 12); // OUTOVER: inverted
    expect(chip.gpio[12].value).toBe(GPIOPinState.High);
    setFunction(12, 0x1f);
    expect(chip.gpio[12].outputEnable).toBe(false);
  });

  it('runs from clk_sys, PLL_SYS or PLL_USB, divided by 1 to 4', () => {
    const chip = new RP2350();
    chip.logger = new ConsoleLogger(LogLevel.Error);
    expect(chip.hstx.clockFrequency).toBe(0);
    chip.writeUint32(CLK_HSTX_CTRL, 1 << 11);
    const clkSys = chip.clocks.sysFreq;
    expect(chip.hstx.clockFrequency).toBe(clkSys);
    for (const [divider, divisor] of [
      [1, 1],
      [2, 2],
      [3, 3],
      [0, 4],
    ]) {
      chip.writeUint32(CLK_HSTX_DIV, divider << 16);
      expect(chip.hstx.clockFrequency).toBe(clkSys / divisor);
    }
    chip.writeUint32(CLK_HSTX_DIV, 1 << 16);
    chip.writeUint32(CLK_HSTX_CTRL, (1 << 11) | (2 << 5));
    expect(chip.hstx.clockFrequency).toBe(chip.getPllUsbFrequency());
    chip.writeUint32(CLK_HSTX_CTRL, 0);
    expect(chip.hstx.clockFrequency).toBe(0);
    // CLK_PERI_DIV has the same two bits
    chip.writeUint32(CLK_PERI_CTRL, 1 << 11);
    chip.writeUint32(CLK_PERI_DIV, 0);
    expect(chip.clocks.periFreq).toBe(clkSys / 4);
  });

  const DREQ_HSTX = 52;
  const startDma = (chip: RP2350, channel: number, count: number) => {
    const base = DMA + 0x40 * channel;
    chip.writeUint32(base, SRAM);
    chip.writeUint32(base + 4, FIFO);
    chip.writeUint32(base + 8, count);
    chip.writeUint32(base + 12, 1 | (2 << 2) | (1 << 4) | (channel << 13) | (DREQ_HSTX << 17));
  };

  it('requests a DMA transfer for each free entry of the FIFO at a trigger, like the board', () => {
    const chip = createChip();
    for (let i = 0; i < 3; i++) chip.writeUint32(FIFO, 1);
    startDma(chip, 0, 32);
    chip.clock.tick(2000);
    expect(chip.readUint32(DMA + 8)).toBe(27);
    expect(chip.readUint32(STAT)).toBe(0x108);
    startDma(chip, 1, 32);
    chip.clock.tick(2000);
    expect(chip.readUint32(DMA + 0x48)).toBe(32);
  });

  it('is fed by DMA without a gap', () => {
    const chip = createChip();
    chip.writeUint32(CLK_HSTX_DIV, 1 << 16);
    const count = 1000;
    for (let i = 0; i < count; i++) chip.writeUint32(SRAM + 4 * i, i);
    const words: number[] = [];
    const times: number[] = [];
    chip.hstx.onShift = (word) => {
      words.push(word);
      times.push((chip.clock.nanos * chip.hstx.clockFrequency) / 1e9);
    };
    chip.writeUint32(CSR, csr(5, 0, 2, 2) | EN);
    startDma(chip, 0, count);
    advance(chip, 2 * count + 100);
    expect(words).toEqual(Array.from({ length: count }, (_, i) => i));
    expect(times[count - 1] - times[0]).toBeCloseTo(2 * (count - 1), 3);
    expect(chip.readUint32(STAT)).toBe(0x200);
  });

  it('goes on from a save state in the middle of a command', () => {
    const chip = createChip();
    chip.writeUint32(EXPAND_SHIFT, ES);
    chip.writeUint32(EXPAND_TMDS, RGB332);
    chip.writeUint32(CSR, DVI);
    [TMDS | 13, 0x11223344, 0x55667788, 0x99aabbcc, 0xddeeff00].forEach((word) =>
      chip.writeUint32(FIFO, word)
    );
    chip.writeUint32(CSR, DVI | EN);
    advance(chip, 32.3);
    const state = new Uint8Array(chip.serializeSize());
    expect(chip.serialize(state, state.length)).toBe(true);
    const finish = (target: RP2350) => {
      const log: number[][] = [];
      target.hstx.onShift = (word) => log.push([target.clock.nanos, word]);
      log.push([target.hstx.outputs(3), +target.hstx.getPinValue(0)]);
      advance(target, 100);
      return log;
    };
    const expected = finish(chip);
    expect(expected.length).toBeGreaterThan(5);
    const copy = new RP2350();
    expect(copy.unserialize(state, state.length)).toBe(true);
    expect(finish(copy)).toEqual(expected);
  });
});
