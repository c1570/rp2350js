import { describe, expect, it } from 'vitest';
import { RP2350 } from '../rp2350';
import { DREQChannel2350 } from './dma_rp2350';

// Expected values were measured on an RP2350A.

const CSR = 0x400d0000;
const TX = 0x400d0004;
const RX = 0x400d0008;
const AUX_STREAM = 0x50500000;
const AUX_TX = 0x50500004;
const AUX_RX = 0x50500008;
const STREAM_ADDR = 0x400c8014;
const STREAM_CTR = 0x400c8018;

const EN = 1 << 0;
const BUSY = 1 << 1;
const ASSERT_CS0N = 1 << 2;
const AUTO_CS0N = 1 << 6;
const clkdiv = (n: number) => n << 22;

const NOPUSH = 1 << 20;
const WIDE = 1 << 18;
const DUAL = 1 << 16;
const QUAD = 2 << 16;

const DWT_CTRL = 0xe0001000;
const DWT_CYCCNT = 0xe0001004;
const DEMCR = 0xe000edfc;
const TRCENA = 1 << 24;

const DMA = 0x50000000;
const DMA_TRIGGER = DMA + 0x450;
const TX_CHANNEL = 0;
const RX_CHANNEL = 1;
const SOURCE = 0x20001000;
const TARGET = 0x20002000;
const DMA_EN = 1;
const DMA_WORDS = 2 << 2;
const INCR_READ = 1 << 4;
const INCR_WRITE = 1 << 6;

/** Cycles from a push to an idle interface until its first bit. */
const START = 4;

function setup(options = {}) {
  const chip = new RP2350({ coreArch: 'arm', ...options });
  const warnings: string[] = [];
  chip.logger.warn = (_name: string, message: string) => warnings.push(message);
  chip.currentCore = 0;
  chip.clkSys = 125e6; // whole nanoseconds per cycle
  chip.writeUint32(DEMCR, TRCENA);
  chip.writeUint32(DWT_CTRL, 1);
  const cycleCount = () => chip.readUint32(DWT_CYCCNT);
  const run = (cycles: number) => {
    for (let i = 0; i < cycles; i++) {
      chip.core[0].addCycles(1);
      chip.stepThings(1);
    }
  };
  // The cycle counter starts in the cycle after it is enabled
  run(1);
  /** FIFO levels and flags, like "tx 4F rx 0E busy". */
  const state = () => {
    const csr = chip.readUint32(CSR);
    const flag = (bit: number, name: string) => (csr & (1 << bit) ? name : '');
    const tx = `tx ${(csr >>> 12) & 7}${flag(11, 'E')}${flag(10, 'F')}`;
    const rx = `rx ${(csr >>> 18) & 7}${flag(16, 'E')}${flag(17, 'F')}`;
    return `${tx} ${rx}${csr & BUSY ? ' busy' : ''}`;
  };
  const enable = (bits: number) => chip.writeUint32(CSR, EN | bits);
  const push = (...records: number[]) => records.forEach((r) => chip.writeUint32(TX, r));
  const pop = () => chip.readUint32(RX);
  /** Changes of the state while the interface is busy, with their cycles from now. */
  const trace = () => {
    const start = cycleCount();
    const changes: [number, string][] = [[0, state()]];
    while (chip.readUint32(CSR) & BUSY) {
      run(1);
      if (cycleCount() - start > 20000) throw new Error('stays busy');
      if (state() !== changes[changes.length - 1][1]) {
        changes.push([cycleCount() - start, state()]);
      }
    }
    return changes;
  };
  /** Sets up a channel between memory and a FIFO of XIP_AUX. */
  const prepareDMA = (channel: number, count: number, enabled = true) => {
    const base = DMA + channel * 0x40;
    const isTx = channel === TX_CHANNEL;
    const treq = isTx ? DREQChannel2350.DREQ_XIP_QMITX : DREQChannel2350.DREQ_XIP_QMIRX;
    const ctrl = DMA_WORDS | (isTx ? INCR_READ : INCR_WRITE) | (channel << 13) | (treq << 17);
    chip.writeUint32(base + 0x10, ctrl | (enabled ? DMA_EN : 0));
    chip.writeUint32(base, isTx ? SOURCE : AUX_RX);
    chip.writeUint32(base + 4, isTx ? AUX_TX : TARGET);
    chip.writeUint32(base + 8, count);
  };
  const trigger = (channels: number) => chip.writeUint32(DMA_TRIGGER, channels);
  const requests = () =>
    [TX_CHANNEL, RX_CHANNEL].map((n) => chip.readUint32(DMA + 0x800 + n * 0x40));
  const left = (channel: number) => chip.readUint32(DMA + channel * 0x40 + 8);
  return {
    ...{ chip, warnings, cycleCount, run, state, enable, push, pop, trace },
    ...{ prepareDMA, trigger, requests, left },
  };
}

describe('RP2350 QMI direct-mode FIFOs', () => {
  it('has the reset value of an idle interface', () => {
    const { chip } = setup();
    expect(chip.readUint32(CSR)).toBe(0x01810800);
    chip.writeUint32(CSR, 0xfffffff0);
    expect(chip.readUint32(CSR)).toBe(0xffc108c0);
  });

  it('queues four records while direct mode is off and ignores more', () => {
    const { run, state, enable, push, pop } = setup();
    const states = [0x9f, 0, 0, 0, 0x55, 0x55].map((record) => {
      push(record);
      return state();
    });
    expect(states).toEqual([
      ...['tx 1 rx 0E', 'tx 2 rx 0E', 'tx 3 rx 0E'],
      ...['tx 4F rx 0E', 'tx 4F rx 0E', 'tx 4F rx 0E'],
    ]);
    enable(ASSERT_CS0N | clkdiv(20));
    run(1000);
    expect(state()).toBe('tx 0E rx 4F');
    expect([pop(), pop(), pop(), pop()].slice(1)).toEqual([0xef, 0x40, 0x18]);
    expect(state()).toBe('tx 0E rx 0E');
  });

  it('stalls with BUSY set while the RX FIFO is full', () => {
    const { run, state, enable, push, pop } = setup();
    enable(ASSERT_CS0N | clkdiv(20));
    const states: string[] = [];
    for (let i = 0; i < 9; i++) {
      push(i === 0 ? 0x9f : 0);
      run(500);
      states.push(state());
    }
    expect(states).toEqual([
      ...['tx 0E rx 1', 'tx 0E rx 2', 'tx 0E rx 3', 'tx 0E rx 4F'],
      ...['tx 1 rx 4F busy', 'tx 2 rx 4F busy', 'tx 3 rx 4F busy'],
      ...['tx 4F rx 4F busy', 'tx 4F rx 4F busy'],
    ]);
    const received: number[] = [];
    const after: string[] = [];
    for (let i = 0; i < 8; i++) {
      received.push(pop());
      run(500);
      after.push(state());
    }
    expect(received.slice(1)).toEqual([0xef, 0x40, 0x18, 0xef, 0x40, 0x18, 0xef]);
    expect(after).toEqual([
      ...['tx 3 rx 4F busy', 'tx 2 rx 4F busy', 'tx 1 rx 4F busy', 'tx 0E rx 4F'],
      ...['tx 0E rx 3', 'tx 0E rx 2', 'tx 0E rx 1', 'tx 0E rx 0E'],
    ]);
  });

  it('holds back records without RX data, too, while the RX FIFO is full', () => {
    const { run, state, enable, push, pop } = setup();
    enable(clkdiv(20));
    push(0, 0, 0, 0);
    run(1000);
    push(NOPUSH);
    run(1000);
    expect(state()).toBe('tx 1 rx 4F busy');
    pop();
    run(1000);
    expect(state()).toBe('tx 0E rx 3');
  });

  it('receives one entry per record, with the first byte in the low bits', () => {
    const { run, state, enable, push, pop } = setup();
    enable(ASSERT_CS0N | clkdiv(20));
    push(0x9f | NOPUSH, WIDE, 0);
    run(1000);
    expect(state()).toBe('tx 0E rx 2');
    expect([pop(), pop()]).toEqual([0x40ef, 0x18]);
  });

  it('returns an old entry when the RX FIFO is empty', () => {
    const { run, enable, push, pop } = setup();
    enable(ASSERT_CS0N | clkdiv(20));
    push(0x9f | NOPUSH, 0, 0);
    run(1000);
    push(0, 0);
    run(1000);
    expect([pop(), pop(), pop(), pop()]).toEqual([0xef, 0x40, 0x18, 0xef]);
    expect([pop(), pop()]).toEqual([0xef, 0xef]);
  });

  // Serial clocks per record: the TX entry goes halfway through the last byte, the RX entry
  // comes half a clock before the end.
  it.each([
    ['8 bits', 0, 4, 8],
    ['16 bits', WIDE, 12, 16],
    ['8 bits dual', DUAL, 2, 4],
    ['16 bits dual', DUAL | WIDE, 6, 8],
    ['8 bits quad', QUAD, 1, 2],
    ['16 bits quad', QUAD | WIDE, 3, 4],
  ])('sends %s in time', (_name, record, popped, clocks) => {
    for (const div of [2, 4, 20, 200]) {
      const { enable, push, trace } = setup();
      enable(clkdiv(div));
      push(record, record);
      const end = START + clocks * div;
      expect(trace()).toEqual([
        [0, 'tx 2 rx 0E busy'],
        [START + popped * div, 'tx 1 rx 0E busy'],
        [end - div / 2, 'tx 1 rx 1 busy'],
        [end + popped * div, 'tx 0E rx 1 busy'],
        [end + clocks * div - div / 2, 'tx 0E rx 2 busy'],
        [end + clocks * div, 'tx 0E rx 2'],
      ]);
    }
  });

  it('divides by 256 with CLKDIV 0', () => {
    const { enable, push, trace } = setup();
    enable(0);
    push(NOPUSH);
    expect(trace()).toEqual([
      [0, 'tx 1 rx 0E busy'],
      [START + 1024, 'tx 0E rx 0E busy'],
      [START + 2048, 'tx 0E rx 0E'],
    ]);
  });

  it('takes a new CLKDIV with the next byte', () => {
    const { run, enable, push, trace } = setup();
    enable(clkdiv(20));
    push(WIDE | NOPUSH);
    run(START + 10);
    enable(clkdiv(4));
    const changes = trace();
    expect(changes[changes.length - 1][0]).toBe(8 * 20 - 10 + 8 * 4);
  });

  it('keeps CS0 low with AUTO_CS0N as long as BUSY is set', () => {
    const { run, enable, push, pop } = setup();
    enable(AUTO_CS0N | clkdiv(20));
    push(0x9f | NOPUSH, 0, 0);
    run(1000);
    expect([pop(), pop()]).toEqual([0xef, 0x40]);
    push(0x9f | NOPUSH);
    run(1000);
    push(0);
    run(1000);
    expect(pop()).toBe(0xff); // an opcode
  });

  it('keeps received data when direct mode goes off', () => {
    const { chip, run, state, enable, push, pop } = setup();
    enable(ASSERT_CS0N | clkdiv(20));
    push(0x9f | NOPUSH, 0, 0);
    run(1000);
    chip.writeUint32(CSR, 0);
    expect(state()).toBe('tx 0E rx 2');
    expect([pop(), pop()]).toEqual([0xef, 0x40]);
  });

  it('completes a record when direct mode goes off after its last bit is sampled', () => {
    const { chip, run, state, enable, push, warnings } = setup();
    enable(clkdiv(200));
    push(0);
    run(START + 1500);
    chip.writeUint32(CSR, clkdiv(200));
    expect(state()).toBe('tx 0E rx 1 busy');
    run(100);
    expect(state()).toBe('tx 0E rx 1');
    expect(warnings).toEqual([]);
  });

  it('hangs when direct mode goes off within a record, until the chip is reset', () => {
    const { chip, run, state, enable, push, trace, warnings } = setup();
    enable(clkdiv(200));
    push(0);
    run(START + 1450);
    chip.writeUint32(CSR, clkdiv(200));
    run(5000);
    expect(state()).toBe('tx 0E rx 0E busy');
    enable(clkdiv(200));
    run(5000);
    expect(state()).toBe('tx 0E rx 0E busy');
    expect(warnings.length).toBe(1);
    chip.reset();
    expect(chip.readUint32(CSR)).toBe(0x01810800);
    enable(clkdiv(2));
    push(0);
    run(100);
    expect(trace()).toEqual([[0, 'tx 0E rx 1']]);
  });

  it('hangs at the invalid IWIDTH 3', () => {
    const { run, state, enable, push } = setup();
    enable(clkdiv(20));
    push(3 << 16);
    run(5000);
    expect(state()).toBe('tx 0E rx 0E busy');
  });

  it('waits for a memory-mapped transfer in progress', () => {
    const { chip, run, state, enable, push, trace } = setup();
    chip.flash32[64] = 0x12345678;
    chip.writeUint32(STREAM_ADDR, 0x100);
    chip.writeUint32(STREAM_CTR, 1);
    run(100);
    enable(clkdiv(2));
    expect(state()).toBe('tx 0E rx 0E busy');
    push(0);
    const changes = trace();
    const end = changes[changes.length - 1][0];
    expect(end).toBeGreaterThan(100);
    expect(changes.map((c) => c[1])).toEqual([
      ...['tx 1 rx 0E busy', 'tx 0E rx 0E busy', 'tx 0E rx 1 busy', 'tx 0E rx 1'],
    ]);
    expect(chip.readUint32(AUX_STREAM)).toBe(0x12345678);
  });

  it('refuses the words of the stream reader, which read as 0', () => {
    const { chip, run, enable } = setup();
    chip.flash32.fill(0x12345678, 0, 16);
    enable(clkdiv(2));
    chip.writeUint32(STREAM_ADDR, 0);
    chip.writeUint32(STREAM_CTR, 3);
    run(20);
    chip.writeUint32(CSR, 0);
    const words = [0, 1, 2].map(() => {
      const value = chip.readUint32(AUX_STREAM);
      run(1000);
      return value;
    });
    expect(words).toEqual([0, 0, 0x12345678]);
  });

  it('continues from a save state in the middle of a record', () => {
    const a = setup();
    a.enable(ASSERT_CS0N | clkdiv(20));
    a.push(0x9f | NOPUSH, WIDE, WIDE);
    a.run(400);
    const size = a.chip.serializeSize();
    const saved = new Uint8Array(size);
    expect(a.chip.serialize(saved, size)).toBe(true);
    const b = setup();
    expect(b.chip.unserialize(saved, size)).toBe(true);
    expect(b.trace()).toEqual(a.trace());
    expect([b.pop(), b.pop()]).toEqual([0x40ef, 0xef18]);
  });
});

describe('RP2350 QMI direct-mode DMA requests', () => {
  it('sends one request per record sent and one per entry received', () => {
    const { run, enable, push, pop, prepareDMA, requests } = setup();
    prepareDMA(TX_CHANNEL, 0, false);
    prepareDMA(RX_CHANNEL, 0, false);
    const counts: number[][] = [];
    const note = () => {
      run(3000);
      counts.push(requests());
    };
    push(0, 0, 0);
    note();
    enable(clkdiv(20));
    note();
    for (let i = 0; i < 4; i++) pop(); // the last one from an empty FIFO
    note();
    push(NOPUSH);
    note();
    for (let i = 0; i < 6; i++) {
      push(0);
      run(500);
    }
    note();
    push(0, 0, 0); // one too many
    note();
    pop();
    note();
    expect(counts).toEqual([
      ...[[0, 0], [3, 3], [3, 3], [4, 3]], // prettier-ignore
      ...[[8, 7], [8, 7], [9, 8]], // prettier-ignore
    ]);
  });

  it('asks for the room in the TX FIFO and the entries in the RX FIFO at a trigger', () => {
    const { run, enable, push, pop, prepareDMA, trigger, requests } = setup();
    prepareDMA(TX_CHANNEL, 0);
    prepareDMA(RX_CHANNEL, 0);
    const triggered = () => {
      trigger(3);
      run(100);
      return requests();
    };
    expect(triggered()).toEqual([4, 0]);
    push(0, 0);
    expect(triggered()).toEqual([2, 0]);
    enable(clkdiv(20));
    run(1000);
    expect(requests()).toEqual([4, 2]);
    pop();
    expect(requests()).toEqual([4, 2]);
    expect(triggered()).toEqual([4, 1]);
  });

  it('fills the FIFOs and waits for the other side', () => {
    const { run, state, enable, pop, prepareDMA, trigger, left } = setup();
    prepareDMA(TX_CHANNEL, 10);
    trigger(1 << TX_CHANNEL);
    run(1000);
    expect([left(TX_CHANNEL), state()]).toEqual([6, 'tx 4F rx 0E']);
    enable(clkdiv(20));
    run(3000);
    expect([left(TX_CHANNEL), state()]).toEqual([2, 'tx 4F rx 4F busy']);
    pop();
    run(1000);
    expect([left(TX_CHANNEL), state()]).toEqual([1, 'tx 4F rx 4F busy']);
    prepareDMA(RX_CHANNEL, 9);
    trigger(1 << RX_CHANNEL);
    run(3000);
    expect([left(TX_CHANNEL), left(RX_CHANNEL), state()]).toEqual([0, 0, 'tx 0E rx 0E']);
  });

  it.each([
    [2, 0, 1048],
    [2, WIDE, 2072],
    [2, QUAD | WIDE, 534],
    [4, 0, 2069],
    [6, QUAD | WIDE, 1558],
    [20, WIDE, 20495],
  ])('sends 64 records without gaps (CLKDIV %i, record %i)', (div, record, expected) => {
    const { chip, cycleCount, run, enable, prepareDMA, trigger, left } = setup();
    for (let i = 0; i < 64; i++) chip.writeUint32(SOURCE + 4 * i, record);
    enable(clkdiv(div));
    prepareDMA(TX_CHANNEL, 64);
    prepareDMA(RX_CHANNEL, 64);
    const before = cycleCount();
    trigger(3);
    while (left(RX_CHANNEL) && cycleCount() - before < 30000) run(1);
    // The board's figures include its loop that waits for the channel
    expect(Math.abs(cycleCount() - before - expected)).toBeLessThan(20);
  });

  it('reads flash through XIP_AUX', () => {
    const { chip, run, enable, prepareDMA, trigger } = setup();
    for (let i = 0; i < 32; i++) chip.flash[0x100 + i] = i * 7;
    const command = [0x03, 0, 1, 0].map((b) => b | NOPUSH);
    command.forEach((record, i) => chip.writeUint32(SOURCE + 4 * i, record));
    for (let i = 0; i < 16; i++) chip.writeUint32(SOURCE + 4 * (4 + i), WIDE);
    enable(ASSERT_CS0N | clkdiv(4));
    prepareDMA(TX_CHANNEL, 20);
    prepareDMA(RX_CHANNEL, 16);
    trigger(3);
    run(2000);
    for (let i = 0; i < 16; i++) {
      const [low, high] = [chip.flash[0x100 + 2 * i], chip.flash[0x101 + 2 * i]];
      expect(chip.readUint32(TARGET + 4 * i)).toBe(low | (high << 8));
    }
  });
});
