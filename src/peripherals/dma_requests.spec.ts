import { createHash } from 'crypto';
import { describe, expect, it } from 'vitest';
import { RP2040 } from '../rp2040';
import { RP2350 } from '../rp2350';

// DMA requests of UART, I2C and SHA-256. The expected values come from an RP2350A;
// the RP2040 has the same UART and I2C blocks.
const SRC = 0x20001000;
const DST = 0x20002000;

const DMA = 0x50000000;
const ATOMIC_SET = 0x2000;
const ATOMIC_CLR = 0x3000;

const chips = [
  {
    name: 'RP2040',
    create: () => new RP2040(),
    uart: 0x40034000,
    i2c: 0x40044000,
    resets: 0x4000c000,
    resetUart0: 1 << 22,
    resetI2c0: 1 << 3,
    treq: { uartTx: 20, uartRx: 21, i2cTx: 32, i2cRx: 33 },
    trigger: 0x430,
    treqShift: 15,
    chainShift: 11,
    incrWrite: 1 << 5,
    busy: 1 << 24,
  },
  {
    name: 'RP2350',
    create: () => new RP2350({ coreArch: 'riscv' }),
    uart: 0x40070000,
    i2c: 0x40090000,
    resets: 0x40020000,
    resetUart0: 1 << 26,
    resetI2c0: 1 << 4,
    treq: { uartTx: 28, uartRx: 29, i2cTx: 44, i2cRx: 45 },
    trigger: 0x450,
    treqShift: 17,
    chainShift: 13,
    incrWrite: 1 << 6,
    busy: 1 << 26,
  },
];
type ChipInfo = (typeof chips)[0];

const INCR_READ = 1 << 4;
const EN = 1;

function setup(info: ChipInfo) {
  const chip = info.create();
  const cycles = (n: number) => chip.clock.tick((n * 1e9) / chip.clkSys);
  /** Triggers a channel with units of 1 << size bytes. */
  const start = (
    ch: number,
    treq: number,
    from: number,
    to: number,
    count: number,
    size: number,
    flags: number
  ) => {
    const base = DMA + ch * 0x40;
    const ctrl = (treq << info.treqShift) | (ch << info.chainShift) | (size << 2) | flags | EN;
    chip.writeUint32(base + 0x10, ctrl);
    chip.writeUint32(base, from);
    chip.writeUint32(base + 4, to);
    chip.writeUint32(base + 8, count);
    chip.writeUint32(DMA + info.trigger, 1 << ch);
    cycles(2000);
  };
  const left = (ch: number) => chip.readUint32(DMA + ch * 0x40 + 8);
  const busy = (ch: number) => (chip.readUint32(DMA + ch * 0x40 + 0xc) & info.busy) !== 0;
  return { chip, cycles, start, left, busy };
}

const UARTDR = 0x00;
const UARTCR = 0x30;
const UARTDMACR = 0x48;
const UARTEN = 1;
const LBE = 1 << 7;
const TXE_RXE = 3 << 8;
const TXDMAE = 2;
const RXDMAE = 1;

describe.each(chips)('$name UART DMA', (info) => {
  function uartSetup(dmacr: number, cr = UARTEN | TXE_RXE) {
    const s = setup(info);
    const reg = (offset: number) => info.uart + offset;
    s.chip.writeUint32(reg(UARTDMACR), dmacr);
    s.chip.writeUint32(reg(UARTCR), cr);
    const receive = (count: number) =>
      s.start(0, info.treq.uartRx, reg(UARTDR), DST, count, 0, info.incrWrite);
    const send = (count: number) =>
      s.start(1, info.treq.uartTx, SRC, reg(UARTDR), count, 0, INCR_READ);
    const feed = (...bytes: number[]) => {
      for (const b of bytes) s.chip.uart[0].feedByte(b);
      s.cycles(100);
    };
    const received = (n: number) => Array.from({ length: n }, (_, i) => s.chip.readUint8(DST + i));
    return { ...s, reg, receive, send, feed, received };
  }

  it('makes one transfer per received byte', () => {
    const { receive, feed, received, left, busy } = uartSetup(TXDMAE | RXDMAE);
    feed(1, 2, 3, 4, 5);
    receive(8);
    expect([left(0), busy(0)]).toEqual([3, true]);
    feed(6, 7);
    expect(left(0)).toBe(1);
    feed(8, 9);
    expect([left(0), busy(0)]).toEqual([0, false]);
    expect(received(9)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 0]);
  });

  it('receives only with RXDMAE and UARTEN', () => {
    const { chip, reg, receive, feed, left, cycles } = uartSetup(TXDMAE);
    feed(1, 2, 3, 4, 5);
    receive(8);
    expect(left(0)).toBe(8);
    chip.writeUint32(reg(UARTDMACR), TXDMAE | RXDMAE);
    cycles(100);
    expect(left(0)).toBe(3);
    chip.writeUint32(reg(UARTDMACR), 0);
    feed(6, 7);
    expect(left(0)).toBe(3);
    chip.writeUint32(reg(UARTCR), TXE_RXE);
    chip.writeUint32(reg(UARTDMACR), RXDMAE);
    cycles(100);
    expect(left(0)).toBe(3);
    chip.writeUint32(reg(UARTCR), TXE_RXE | UARTEN);
    cycles(100);
    expect(left(0)).toBe(1);
  });

  it('sends only with TXDMAE and UARTEN', () => {
    for (const [dmacr, cr, expected] of [
      [TXDMAE, UARTEN | TXE_RXE, 0],
      [RXDMAE, UARTEN | TXE_RXE, 64],
      [TXDMAE, TXE_RXE, 64],
    ]) {
      const { send, left } = uartSetup(dmacr, cr);
      send(64);
      expect(left(1)).toBe(expected);
    }
  });

  it('receives by DMA what it sends by DMA in loopback mode', () => {
    const { chip, receive, send, feed, received, busy } = uartSetup(
      TXDMAE | RXDMAE,
      UARTEN | TXE_RXE | LBE
    );
    for (let i = 0; i < 64; i++) chip.writeUint8(SRC + i, i + 1);
    receive(64);
    feed(0xee); // the pin is disconnected
    send(64);
    expect(busy(0)).toBe(false);
    expect(received(64)).toEqual(Array.from({ length: 64 }, (_, i) => i + 1));
  });

  it('stops requesting on a reset', () => {
    const { chip, reg, receive, feed, left } = uartSetup(RXDMAE);
    feed(1, 2);
    chip.writeUint32(info.resets + ATOMIC_SET, info.resetUart0);
    chip.writeUint32(info.resets + ATOMIC_CLR, info.resetUart0);
    expect(chip.readUint32(reg(UARTDMACR))).toBe(0);
    receive(2);
    expect(left(0)).toBe(2);
  });
});

const IC_CON = 0x00;
const IC_TAR = 0x04;
const IC_DATA_CMD = 0x10;
const IC_ENABLE = 0x6c;
const IC_TXFLR = 0x74;
const IC_RXFLR = 0x78;
const IC_DMA_CR = 0x88;
const IC_DMA_TDLR = 0x8c;
const IC_DMA_RDLR = 0x90;
const TDMAE = 2;
const RDMAE = 1;
const TX_CMD_BLOCK = 4;
const READ = 1 << 8;
const STOP = 1 << 9;

describe.each(chips)('$name I2C DMA', (info) => {
  function i2cSetup(dmaCr: number, enable = 1) {
    const s = setup(info);
    const reg = (offset: number) => info.i2c + offset;
    const i2c = s.chip.i2c[0];
    const written: number[] = [];
    let next = 0xa0;
    i2c.onConnect = (address) => i2c.completeConnect(address === 0x42);
    i2c.onWriteByte = (value) => {
      written.push(value);
      i2c.completeWrite(true);
    };
    i2c.onReadByte = () => i2c.completeRead(next++);
    s.chip.writeUint32(reg(IC_TAR), 0x42);
    s.chip.writeUint32(reg(IC_DMA_CR), dmaCr);
    s.chip.writeUint32(reg(IC_ENABLE), enable);
    const send = (commands: number[]) => {
      commands.forEach((c, i) => s.chip.writeUint32(SRC + i * 4, c));
      s.start(1, info.treq.i2cTx, SRC, reg(IC_DATA_CMD), commands.length, 2, INCR_READ);
    };
    const receive = (count: number) =>
      s.start(0, info.treq.i2cRx, reg(IC_DATA_CMD), DST, count, 2, info.incrWrite);
    return { ...s, reg, written, send, receive };
  }
  const bytes = (n: number) => Array.from({ length: n }, (_, i) => i | (i === n - 1 ? STOP : 0));
  const reads = (n: number) => Array.from({ length: n }, (_, i) => READ | (i === n - 1 ? STOP : 0));

  it('fills the TX FIFO whatever IC_DMA_TDLR says', () => {
    for (const level of [0, 4, 15]) {
      const { chip, reg, send, left } = i2cSetup(TDMAE | RDMAE, 1 | TX_CMD_BLOCK);
      chip.writeUint32(reg(IC_DMA_TDLR), level);
      expect(chip.readUint32(reg(IC_DMA_TDLR))).toBe(level);
      send(bytes(24));
      expect([left(1), chip.readUint32(reg(IC_TXFLR))]).toEqual([8, 16]);
    }
  });

  it('sends only with TDMAE and IC_ENABLE', () => {
    for (const [dmaCr, enable, expected] of [
      [TDMAE, 1, 0],
      [RDMAE, 1, 24],
      [TDMAE, 0, 24],
    ]) {
      const { send, left, written } = i2cSetup(dmaCr, enable);
      send(bytes(24));
      expect([left(1), written.length]).toEqual([expected, 24 - expected]);
    }
  });

  it('reads every byte whatever IC_DMA_RDLR says', () => {
    for (const [count, level] of [
      [8, 0],
      [20, 0],
      [8, 3],
      [6, 3],
    ]) {
      const { chip, reg, send, receive, left } = i2cSetup(TDMAE | RDMAE);
      chip.writeUint32(reg(IC_DMA_RDLR), level);
      receive(count);
      expect(left(0)).toBe(count);
      send(reads(count));
      expect([left(0), left(1), chip.readUint32(reg(IC_RXFLR))]).toEqual([0, 0, 0]);
      for (let i = 0; i < count; i++) {
        expect(chip.readUint32(DST + i * 4) & 0xff).toBe(0xa0 + i);
      }
    }
  });

  it('receives once RDMAE is set', () => {
    const { chip, reg, send, receive, left, cycles } = i2cSetup(TDMAE);
    receive(4);
    send(reads(4));
    expect([left(0), chip.readUint32(reg(IC_RXFLR))]).toEqual([4, 4]);
    chip.writeUint32(reg(IC_DMA_CR), TDMAE | RDMAE);
    cycles(100);
    expect([left(0), chip.readUint32(reg(IC_RXFLR))]).toEqual([0, 0]);
  });

  it('is cleared by a reset', () => {
    const { chip, reg, send, left } = i2cSetup(TDMAE);
    const control = info.create().readUint32(reg(IC_CON));
    chip.writeUint32(reg(IC_CON), 0x63);
    chip.writeUint32(info.resets + ATOMIC_SET, info.resetI2c0);
    chip.writeUint32(info.resets + ATOMIC_CLR, info.resetI2c0);
    expect([IC_CON, IC_TAR, IC_ENABLE, IC_DMA_CR].map((r) => chip.readUint32(reg(r)))).toEqual([
      control,
      0x55,
      0,
      0,
    ]);
    send(bytes(4));
    expect(left(1)).toBe(4);
  });
});

const SHA = 0x400f8000;
const CSR = SHA;
const WDATA = SHA + 0x04;
const SUM0 = SHA + 0x08;
const START = 1;
const SUM_VLD = 1 << 2;
const WDATA_RDY = 1 << 1;
const ERR_WDATA_NOT_RDY = 1 << 4;
const DREQ_SHA256 = 54;
const RESET_SHA256 = 1 << 17;

describe('RP2350 SHA-256 DMA', () => {
  const message = Uint8Array.from({ length: 192 }, (_, i) => (i * 7 + 3) & 0xff);
  // One block and three blocks of the message, without padding (RP2350A)
  const SUM0_ONE = 0xefd29b43;
  const SUM0_THREE = 0x54ac04f9;

  function shaSetup(dmaSize = 2) {
    const s = setup(chips[1]);
    const chip = s.chip as RP2350;
    message.forEach((b, i) => chip.writeUint8(SRC + i, b));
    const csr = () => chip.readUint32(CSR);
    const begin = () => chip.writeUint32(CSR, (1 << 12) | (dmaSize << 8) | START);
    const sum0 = () => chip.readUint32(SUM0) >>> 0;
    const hash = (size: number, count: number) => {
      s.start(0, DREQ_SHA256, SRC, WDATA, count, size, INCR_READ);
      s.cycles(400);
    };
    begin();
    return { ...s, chip, csr, begin, sum0, hash };
  }

  it('hashes with every transfer size', () => {
    for (const size of [0, 1, 2]) {
      const { hash, busy, sum0, csr } = shaSetup(size);
      hash(size, 192 >> size);
      expect([busy(0), sum0(), csr()]).toEqual([
        false,
        SUM0_THREE,
        (1 << 12) | (size << 8) | SUM_VLD | WDATA_RDY,
      ]);
    }
  });

  it('gives the digest of a padded message', () => {
    const { chip, hash } = shaSetup(0);
    const text = Buffer.from('The quick brown fox jumps over the lazy dog');
    const block = Buffer.alloc(64);
    text.copy(block);
    block[text.length] = 0x80;
    block.writeUInt32BE(text.length * 8, 60);
    block.forEach((b, i) => chip.writeUint8(SRC + i, b));
    hash(0, 64);
    const digest = Array.from({ length: 8 }, (_, i) =>
      (chip.readUint32(SUM0 + i * 4) >>> 0).toString(16).padStart(8, '0')
    ).join('');
    expect(digest).toBe(createHash('sha256').update(text).digest('hex'));
  });

  it('requests a block in units of DMA_SIZE', () => {
    // 16 requests for 8-bit transfers: a quarter of a block, then nothing
    const tooFew = shaSetup(2);
    tooFew.hash(0, 192);
    expect([tooFew.left(0), tooFew.busy(0)]).toEqual([176, true]);
    // 64 requests for 32-bit transfers: the core is overrun
    const tooMany = shaSetup(0);
    tooMany.hash(2, 48);
    expect(tooMany.left(0)).toBe(0);
    expect(tooMany.csr() & ERR_WDATA_NOT_RDY).not.toBe(0);
  });

  it('requests a full block again on a trigger in the middle of one', () => {
    const { hash, busy, csr } = shaSetup();
    hash(2, 20);
    expect([busy(0), csr()]).toEqual([false, 0x1202]);
    hash(2, 28);
    expect([busy(0), csr()]).toEqual([false, 0x1212]);
  });

  it('needs no START after a reset', () => {
    const { chip, hash, sum0, csr } = shaSetup();
    hash(2, 7);
    chip.writeUint32(0x40020000 + ATOMIC_SET, RESET_SHA256);
    chip.writeUint32(0x40020000 + ATOMIC_CLR, RESET_SHA256);
    expect(csr()).toBe(0x1206);
    hash(2, 16);
    expect(sum0()).toBe(SUM0_ONE);
  });

  it('collects narrow writes into words', () => {
    const { chip, begin, sum0, cycles } = shaSetup();
    for (const b of message.slice(0, 64)) chip.writeUint8(WDATA, b);
    expect(sum0()).toBe(SUM0_ONE);
    cycles(100);
    begin();
    for (let i = 0; i < 64; i += 2) {
      chip.writeUint16(WDATA, message[i] | (message[i + 1] << 8));
    }
    expect(sum0()).toBe(SUM0_ONE);
  });

  it('is busy after a block and flags a write that comes too early', () => {
    const { chip, csr, sum0, cycles } = shaSetup();
    expect(csr()).toBe(0x1206);
    for (let i = 0; i < 16; i++) {
      chip.writeUint32(WDATA, chip.readUint32(SRC + i * 4));
      expect(csr() & SUM_VLD).toBe(0);
    }
    expect(csr()).toBe(0x1200);
    chip.writeUint32(WDATA, 1);
    cycles(50);
    expect(csr()).toBe(0x1210);
    cycles(10);
    expect([csr(), sum0()]).toEqual([0x1216, SUM0_ONE]);
    chip.writeUint32(CSR + ATOMIC_SET, 1 << 8); // changes DMA_SIZE, keeps the error
    expect(csr() & ERR_WDATA_NOT_RDY).not.toBe(0);
    chip.writeUint32(CSR + ATOMIC_SET, ERR_WDATA_NOT_RDY);
    expect(csr() & ERR_WDATA_NOT_RDY).toBe(0);
  });

  it('continues a DMA hash from a save state taken while the core is busy', () => {
    const { chip, busy, csr } = shaSetup(0);
    chip.writeUint32(DMA + 0x10, (DREQ_SHA256 << 17) | INCR_READ | EN);
    chip.writeUint32(DMA, SRC);
    chip.writeUint32(DMA + 4, WDATA);
    chip.writeUint32(DMA + 0x1c, 192);
    while (csr() & WDATA_RDY) chip.clock.tick(10);
    expect(busy(0)).toBe(true);
    const state = new Uint8Array(chip.serializeSize());
    expect(chip.serialize(state, state.length)).toBe(true);
    const other = new RP2350({ coreArch: 'riscv' });
    expect(other.unserialize(state, state.length)).toBe(true);
    other.clock.tick(10_000);
    expect(other.readUint32(SUM0) >>> 0).toBe(SUM0_THREE);
  });
});
