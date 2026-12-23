import { createHash } from 'crypto';
import { describe, expect, it } from 'vitest';
import { RP2040 } from '../rp2040';
import { RP2350 } from '../rp2350';

// DMA requests of UART, I2C, SPI, ADC and SHA-256. The expected values come from an RP2350A;
// the RP2040 has the same UART, I2C and SPI blocks, and a shorter ADC FIFO.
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
    spi: 0x4003c000,
    adc: 0x4004c000,
    adcFifoSize: 4,
    resets: 0x4000c000,
    resetUart0: 1 << 22,
    resetI2c0: 1 << 3,
    resetSpi0: 1 << 16,
    treq: { uartTx: 20, uartRx: 21, i2cTx: 32, i2cRx: 33, spiTx: 16, spiRx: 17, adc: 36 },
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
    spi: 0x40080000,
    adc: 0x400a0000,
    adcFifoSize: 8,
    resets: 0x40020000,
    resetUart0: 1 << 26,
    resetI2c0: 1 << 4,
    resetSpi0: 1 << 18,
    treq: { uartTx: 28, uartRx: 29, i2cTx: 44, i2cRx: 45, spiTx: 24, spiRx: 25, adc: 48 },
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

const RESET_ADC = 1 << 0;
/** Channel 1 with a transfer count of 0 shows the requests that nobody uses. */
const requests = (chip: RP2040 | RP2350, ch = 1) => chip.readUint32(DMA + 0x800 + ch * 0x40);

const SSPCR0 = 0x00;
const SSPCR1 = 0x04;
const SSPDR = 0x08;
const SSPCPSR = 0x10;
const SSPDMACR = 0x24;
const SSE = 1 << 1;

describe.each(chips)('$name SPI DMA', (info) => {
  /** A loopback; with `slow` words stay in the SPI until `finish()`. */
  function spiSetup(cr1: number, dmacr: number, words = 0, slow = false) {
    const s = setup(info);
    const spi = s.chip.spi[0];
    const w = (offset: number, value: number) => s.chip.writeUint32(info.spi + offset, value);
    const read = () => s.chip.readUint32(info.spi + SSPDR);
    let sending = 0;
    spi.onTransmit = (value) => {
      sending = value;
      if (!slow) spi.completeTransmit(value);
    };
    const finish = () => {
      spi.completeTransmit(sending);
      s.cycles(100);
    };
    w(SSPCR0, 7);
    w(SSPCPSR, 2);
    w(SSPCR1, slow ? cr1 : SSE);
    const send = (n: number) => {
      for (let i = 0; i < n; i++) w(SSPDR, 0x10 + i);
      s.cycles(100);
    };
    send(words);
    w(SSPCR1, cr1);
    w(SSPDMACR, dmacr);
    const receiveDMA = (count: number, ch = 1) =>
      s.start(ch, info.treq.spiRx, info.spi + SSPDR, DST + ch * 0x100, count, 2, info.incrWrite);
    const sendDMA = (count: number, ch = 1) =>
      s.start(ch, info.treq.spiTx, SRC, info.spi + SSPDR, count, 2, INCR_READ);
    return { ...s, spi, w, read, send, finish, receiveDMA, sendDMA };
  }

  it('sends only with TXDMAE and SSE', () => {
    for (const [cr1, dmacr, left] of [
      [SSE, TXDMAE, 0],
      [SSE, 0, 32],
      [0, TXDMAE, 32],
      [0, 0, 32],
    ]) {
      const s = spiSetup(cr1, dmacr);
      s.sendDMA(32);
      expect([cr1, dmacr, s.left(1)]).toEqual([cr1, dmacr, left]);
      s.w(SSPDMACR, TXDMAE);
      s.w(SSPCR1, SSE);
      s.cycles(2000);
      expect(s.left(1)).toBe(0);
    }
  });

  it('receives only with RXDMAE and SSE', () => {
    const s = spiSetup(SSE, 0, 3);
    s.receiveDMA(8);
    expect(s.left(1)).toBe(8);
    s.w(SSPDMACR, RXDMAE);
    s.cycles(100);
    expect(s.left(1)).toBe(5);
    s.send(2);
    expect(s.left(1)).toBe(3);
    s.w(SSPDMACR, 0);
    s.send(2);
    expect(s.left(1)).toBe(3);
    s.w(SSPDMACR, RXDMAE);
    s.cycles(100);
    expect(s.left(1)).toBe(1);

    const disabled = spiSetup(0, RXDMAE, 3);
    disabled.receiveDMA(8);
    expect(disabled.left(1)).toBe(8);
  });

  it('requests 4 words at a time, or 1 with fewer in the RX FIFO, after the last read', () => {
    // Requests after the trigger and after each read
    for (const [words, ...expected] of [
      [3, 1, 2, 3, 3, 3],
      [4, 4, 4, 4, 4, 4, 4],
      [5, 4, 4, 4, 4, 5, 5, 5],
      [7, 4, 4, 4, 4, 5, 6, 7, 7],
      [8, 4, 4, 4, 4, 8, 8, 8, 8, 8],
    ]) {
      const { chip, receiveDMA, read } = spiSetup(SSE, RXDMAE, words);
      receiveDMA(0);
      const got = [requests(chip)];
      while (got.length < expected.length) {
        read();
        got.push(requests(chip));
      }
      expect([words, ...got]).toEqual([words, ...expected]);
    }
  });

  it('requests 4 words at a time, or 1 with less room in the TX FIFO, after the last write', () => {
    // `words` written before; one of them is being sent. Requests after the trigger and writes
    for (const [words, ...expected] of [
      [0, 4, 4, 4, 4, 8, 8],
      [2, 4, 4, 4, 4, 5, 6],
      [4, 4, 4, 4, 4, 5, 5],
      [6, 1, 2, 3, 3, 3],
      [8, 1, 1, 1],
    ]) {
      const { chip, sendDMA, send } = spiSetup(SSE, TXDMAE, words, true);
      sendDMA(0);
      const got = [requests(chip)];
      while (got.length < expected.length) {
        send(1);
        got.push(requests(chip));
      }
      expect([words, ...got]).toEqual([words, ...expected]);
    }
  });

  it('keeps the TX FIFO full', () => {
    const { sendDMA, left, finish, spi } = spiSetup(SSE, TXDMAE, 0, true);
    sendDMA(16);
    expect([left(1), spi.txFIFO.itemCount]).toEqual([7, 8]);
    finish();
    finish();
    expect([left(1), spi.txFIFO.itemCount]).toEqual([5, 8]);
  });

  it('keeps an open request when it is disabled meanwhile', () => {
    const { chip, w, receiveDMA, cycles } = spiSetup(SSE, RXDMAE, 1);
    receiveDMA(0);
    for (const [offset, value] of [
      [SSPDMACR, 0],
      [SSPDMACR, RXDMAE],
      [SSPCR1, 0],
      [SSPCR1, SSE],
    ]) {
      w(offset, value);
      cycles(100);
      expect(requests(chip)).toBe(1);
    }
  });

  it('makes no more requests after one that got lost, until the next trigger', () => {
    const { chip, receiveDMA, send, left, cycles } = spiSetup(SSE, RXDMAE);
    receiveDMA(8);
    const ctrl = chip.readUint32(DMA + 0x50);
    const uart = info.treq.uartRx << info.treqShift;
    chip.writeUint32(DMA + 0x50, (ctrl & ~(0x3f << info.treqShift)) | uart);
    send(2);
    chip.writeUint32(DMA + 0x50, ctrl);
    send(1);
    expect(left(1)).toBe(8);
    chip.writeUint32(DMA + info.trigger, 1 << 1); // busy, so not a trigger
    cycles(100);
    expect(left(1)).toBe(8);
  });

  it('loops 32 words back with two channels', () => {
    const { chip, receiveDMA, sendDMA, left } = spiSetup(SSE, TXDMAE | RXDMAE);
    for (let i = 0; i < 32; i++) chip.writeUint32(SRC + i * 4, i + 1);
    receiveDMA(32, 1);
    sendDMA(32, 2);
    expect([left(1), left(2)]).toEqual([0, 0]);
    for (let i = 0; i < 32; i++) expect(chip.readUint32(DST + 0x100 + i * 4)).toBe(i + 1);
  });

  it('is cleared by a reset, with the word in transfer', () => {
    const { chip, spi, finish, send } = spiSetup(SSE, TXDMAE | RXDMAE, 0, true);
    send(3);
    chip.writeUint32(info.resets + ATOMIC_SET, info.resetSpi0);
    chip.writeUint32(info.resets + ATOMIC_CLR, info.resetSpi0);
    finish();
    expect([spi.txFIFO.itemCount, spi.rxFIFO.itemCount]).toEqual([0, 0]);
    expect(chip.readUint32(info.spi + SSPCR1)).toBe(0);
    expect(chip.readUint32(info.spi + SSPDMACR)).toBe(0);
  });

  it('sends the words written before SSE is set', () => {
    const { spi, w, send } = spiSetup(0, 0, 0, true);
    send(3);
    expect(spi.txFIFO.itemCount).toBe(3);
    w(SSPCR1, SSE);
    expect(spi.txFIFO.itemCount).toBe(2);
  });
});

const ADC_CS = 0x00;
const ADC_FCS = 0x08;
const ADC_FIFO = 0x0c;
const ADC_INTR = 0x14;
const ADC_EN = 1;
const START_ONCE = 1 << 2;
const FCS_EN = 1;
const FCS_DREQ_EN = 1 << 3;
const FCS_UNDER = 1 << 10;
const threshold = (n: number) => n << 24;

describe.each(chips)('$name ADC DMA', (info) => {
  function adcSetup(fcs: number) {
    const s = setup(info);
    const w = (offset: number, value: number) => s.chip.writeUint32(info.adc + offset, value);
    const r = (offset: number) => s.chip.readUint32(info.adc + offset);
    w(ADC_CS, ADC_EN);
    w(ADC_FCS, fcs);
    const convert = (n: number) => {
      for (let i = 0; i < n; i++) {
        w(ADC_CS + ATOMIC_SET, START_ONCE);
        s.cycles(1000);
      }
    };
    const level = () => (r(ADC_FCS) >> 16) & 0xf;
    const receiveDMA = (count: number, ch = 1) =>
      s.start(ch, info.treq.adc, info.adc + ADC_FIFO, DST + ch * 0x100, count, 2, info.incrWrite);
    return { ...s, w, r, convert, level, receiveDMA };
  }

  it('makes one transfer per sample, whatever the threshold', () => {
    for (const thresh of [1, 2, 4]) {
      const { receiveDMA, convert, left, level } = adcSetup(
        FCS_EN | FCS_DREQ_EN | threshold(thresh)
      );
      receiveDMA(8);
      expect(left(1)).toBe(8);
      for (let i = 1; i <= 6; i++) {
        convert(1);
        expect([left(1), level()]).toEqual([8 - i, 0]);
      }
    }
  });

  it('requests also without a sample if the threshold is 0', () => {
    const { chip, r, receiveDMA, left } = adcSetup(FCS_EN | FCS_DREQ_EN);
    receiveDMA(8);
    expect([left(1), requests(chip)]).toEqual([0, 1]);
    expect(r(ADC_FCS) & FCS_UNDER).toBe(FCS_UNDER);
  });

  it('makes the next request after a read', () => {
    const { chip, r, receiveDMA, convert } = adcSetup(FCS_EN | FCS_DREQ_EN | threshold(1));
    convert(4);
    receiveDMA(0);
    const got = [requests(chip)];
    for (let i = 0; i < 5; i++) {
      r(ADC_FIFO);
      got.push(requests(chip));
    }
    expect(got).toEqual([1, 2, 3, 4, 4, 4]);
  });

  it('requests with DREQ_EN only', () => {
    const { w, receiveDMA, convert, left, level, cycles } = adcSetup(FCS_EN | threshold(1));
    receiveDMA(8);
    convert(3);
    expect(left(1)).toBe(8);
    w(ADC_FCS + ATOMIC_SET, FCS_DREQ_EN);
    cycles(100);
    expect(left(1)).toBe(5);
    w(ADC_FCS + ATOMIC_CLR, FCS_DREQ_EN);
    convert(2);
    expect([left(1), level()]).toEqual([5, 2]);
  });

  it('stores a FIFO of samples and follows the threshold with its interrupt', () => {
    const { r, convert, level } = adcSetup(FCS_EN | threshold(3));
    for (let i = 1; i <= info.adcFifoSize; i++) {
      convert(1);
      expect([level(), r(ADC_INTR)]).toEqual([i, i >= 3 ? 1 : 0]);
    }
    convert(1);
    expect(level()).toBe(info.adcFifoSize);
  });

  it('converts once per START_ONCE and keeps the error flags on atomic writes', () => {
    const { w, r, convert, level, cycles } = adcSetup(FCS_EN | threshold(1));
    r(ADC_FIFO);
    convert(1);
    w(ADC_CS + ATOMIC_SET, ADC_EN);
    cycles(1000);
    expect(level()).toBe(1);
    w(ADC_FCS + ATOMIC_SET, FCS_DREQ_EN);
    expect(r(ADC_FCS) & FCS_UNDER).toBe(FCS_UNDER);
    w(ADC_FCS + ATOMIC_SET, FCS_UNDER);
    expect(r(ADC_FCS) & FCS_UNDER).toBe(0);
  });

  it('is cleared by a reset, with the conversion in progress', () => {
    const { chip, w, r, convert, level, cycles } = adcSetup(FCS_EN | threshold(1));
    convert(2);
    w(ADC_CS + ATOMIC_SET, START_ONCE);
    chip.writeUint32(info.resets + ATOMIC_SET, RESET_ADC);
    chip.writeUint32(info.resets + ATOMIC_CLR, RESET_ADC);
    cycles(1000);
    expect([level(), r(ADC_FCS) & FCS_EN, r(ADC_CS) & ADC_EN]).toEqual([0, 0, 0]);
  });

  it('keeps the open request in a save state', () => {
    const { chip, receiveDMA, convert } = adcSetup(FCS_EN | FCS_DREQ_EN | threshold(1));
    convert(2);
    receiveDMA(0);
    const state = new Uint8Array(chip.serializeSize());
    expect(chip.serialize(state, state.length)).toBe(true);
    const other = adcSetup(0);
    expect(other.chip.unserialize(state, state.length)).toBe(true);
    other.convert(1);
    expect(requests(other.chip)).toBe(1);
    other.r(ADC_FIFO);
    expect(requests(other.chip)).toBe(2);
  });
});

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
