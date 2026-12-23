import { describe, expect, it } from 'vitest';
import { IRQ } from '../irq';
import { IRQ2350 } from '../irq_rp2350';
import { RP2040 } from '../rp2040';
import { RP2350 } from '../rp2350';

// The expected flags come from an RP2350A; the RP2040 has the same I2C block.
const IC_CON = 0x00;
const IC_TAR = 0x04;
const IC_DATA_CMD = 0x10;
const IC_INTR_STAT = 0x2c;
const IC_INTR_MASK = 0x30;
const IC_RAW_INTR_STAT = 0x34;
const IC_RX_TL = 0x38;
const IC_TX_TL = 0x3c;
const IC_CLR_INTR = 0x40;
const IC_CLR_RX_UNDER = 0x44;
const IC_CLR_TX_ABRT = 0x54;
const IC_CLR_ACTIVITY = 0x5c;
const IC_CLR_STOP_DET = 0x60;
const IC_CLR_START_DET = 0x64;
const IC_ENABLE = 0x6c;
const IC_TXFLR = 0x74;
const IC_RXFLR = 0x78;
const IC_TX_ABRT_SOURCE = 0x80;

const RX_UNDER = 1 << 0;
const RX_OVER = 1 << 1;
const RX_FULL = 1 << 2;
const TX_OVER = 1 << 3;
const TX_EMPTY = 1 << 4;
const TX_ABRT = 1 << 6;
const ACTIVITY = 1 << 8;
const STOP_DET = 1 << 9;
const START_DET = 1 << 10;

const TX_CMD_BLOCK = 1 << 2;
const READ = 1 << 8;
const STOP = 1 << 9;
const TX_EMPTY_CTRL = 1 << 8;
const ABRT_7B_ADDR_NOACK = 1;

const chips = [
  { name: 'RP2040', create: () => new RP2040(), base: 0x40044000, irq: IRQ.I2C0 },
  {
    name: 'RP2350',
    create: () => new RP2350({ coreArch: 'riscv' }),
    base: 0x40090000,
    irq: IRQ2350.I2C0_IRQ,
  },
];

describe.each(chips)('$name I2C interrupts', ({ create, base, irq }) => {
  // With a device at address 0x42 that answers reads with 0xa0, 0xa1, ...
  function setup({ address = 0x42, txLevel = 0, rxLevel = 0, enable = 1 } = {}) {
    const chip = create();
    const i2c = chip.i2c[0];
    let next = 0xa0;
    i2c.onConnect = (address) => i2c.completeConnect(address === 0x42);
    i2c.onWriteByte = () => i2c.completeWrite(true);
    i2c.onReadByte = () => i2c.completeRead(next++);
    let line = false;
    const { setInterrupt } = chip;
    chip.setInterrupt = function (number: number, value: boolean) {
      if (number === irq) line = value;
      setInterrupt.call(chip, number, value);
    };
    const w = (offset: number, value: number) => chip.writeUint32(base + offset, value);
    const r = (offset: number) => chip.readUint32(base + offset);
    w(IC_CON, r(IC_CON) | TX_EMPTY_CTRL);
    w(IC_TAR, address);
    w(IC_TX_TL, txLevel);
    w(IC_RX_TL, rxLevel);
    w(IC_ENABLE, enable);
    return { chip, i2c, w, r, raw: () => r(IC_RAW_INTR_STAT), line: () => line };
  }

  it('has the reset values of the hardware', () => {
    const chip = create();
    const r = (offset: number) => chip.readUint32(base + offset);
    expect([r(IC_INTR_MASK), r(IC_RAW_INTR_STAT)]).toEqual([0x8ff, 0]);
    chip.writeUint32(base + IC_TX_TL, 200);
    chip.writeUint32(base + IC_RX_TL, 200);
    expect([r(IC_TX_TL), r(IC_RX_TL)]).toEqual([15, 15]);
  });

  it('raises the interrupt for unmasked flags only', () => {
    const { w, r, raw, line } = setup();
    w(IC_INTR_MASK, 0);
    expect([raw(), r(IC_INTR_STAT), line()]).toEqual([TX_EMPTY, 0, false]);
    w(IC_INTR_MASK, TX_EMPTY);
    expect([r(IC_INTR_MASK), r(IC_INTR_STAT), line()]).toEqual([TX_EMPTY, TX_EMPTY, true]);
    w(IC_INTR_MASK, STOP_DET);
    expect(line()).toBe(false);
    w(IC_DATA_CMD, 0x30 | STOP);
    expect([r(IC_INTR_STAT), line()]).toEqual([STOP_DET, true]);
    r(IC_CLR_STOP_DET);
    expect(line()).toBe(false);
    w(IC_INTR_MASK, ~0);
    expect(r(IC_INTR_MASK)).toBe(0x1fff);
  });

  it('keeps TX_EMPTY in step with the FIFO level and the threshold', () => {
    const { w, r, raw } = setup({ txLevel: 2, enable: 1 | TX_CMD_BLOCK });
    expect(raw()).toBe(TX_EMPTY);
    for (const expected of [TX_EMPTY, TX_EMPTY, 0, 0]) {
      w(IC_DATA_CMD, 0x30);
      expect(raw()).toBe(expected);
    }
    w(IC_TX_TL, 4);
    expect(raw()).toBe(TX_EMPTY);
    w(IC_TX_TL, 3);
    expect(raw()).toBe(0);
    for (let i = 5; i <= 17; i++) w(IC_DATA_CMD, 0x30);
    expect([raw(), r(IC_TXFLR)]).toEqual([TX_OVER, 16]);
    expect(r(IC_CLR_INTR)).toBe(1);
    expect(raw()).toBe(0);
  });

  it('holds TX_EMPTY back until the last command is complete, with TX_EMPTY_CTRL', () => {
    for (const control of [TX_EMPTY_CTRL, 0]) {
      const { i2c, w, r, raw } = setup();
      w(IC_CON, (r(IC_CON) & ~TX_EMPTY_CTRL) | control);
      i2c.onWriteByte = () => {}; // completes below
      w(IC_DATA_CMD, 0x30 | STOP);
      expect(raw() & TX_EMPTY).toBe(control ? 0 : TX_EMPTY);
      i2c.completeWrite(true);
      expect(raw()).toBe(START_DET | STOP_DET | ACTIVITY | TX_EMPTY);
    }
  });

  it('clears the event flags one by one', () => {
    const { w, r, raw } = setup();
    w(IC_DATA_CMD, 0x30);
    expect(raw()).toBe(START_DET | ACTIVITY | TX_EMPTY);
    w(IC_DATA_CMD, 0x31 | STOP);
    expect(raw()).toBe(START_DET | STOP_DET | ACTIVITY | TX_EMPTY);
    expect(r(IC_CLR_ACTIVITY)).toBe(1);
    expect(raw()).toBe(START_DET | STOP_DET | TX_EMPTY);
    expect(r(IC_CLR_START_DET)).toBe(1);
    expect(raw()).toBe(STOP_DET | TX_EMPTY);
    expect([r(IC_CLR_STOP_DET), r(IC_CLR_STOP_DET)]).toEqual([1, 0]);
    expect(raw()).toBe(TX_EMPTY);
  });

  it('keeps RX_FULL in step with the FIFO level and the threshold', () => {
    const { w, r, raw } = setup({ rxLevel: 1 });
    const events = START_DET | ACTIVITY | TX_EMPTY;
    w(IC_DATA_CMD, READ);
    expect(raw()).toBe(events);
    w(IC_DATA_CMD, READ);
    expect(raw()).toBe(events | RX_FULL);
    w(IC_DATA_CMD, READ | STOP);
    r(IC_CLR_INTR);
    expect(raw()).toBe(TX_EMPTY | RX_FULL);
    // Bit 11 marks the first byte after the address
    expect([r(IC_DATA_CMD), raw()]).toEqual([0x8a0, TX_EMPTY | RX_FULL]);
    expect([r(IC_DATA_CMD), raw()]).toEqual([0xa1, TX_EMPTY]);
    w(IC_RX_TL, 0);
    expect(raw()).toBe(TX_EMPTY | RX_FULL);
    expect([r(IC_DATA_CMD), raw()]).toEqual([0xa2, TX_EMPTY]);
    expect([r(IC_DATA_CMD), raw()]).toEqual([0, TX_EMPTY | RX_UNDER]);
    expect(r(IC_CLR_RX_UNDER)).toBe(1);
    expect(raw()).toBe(TX_EMPTY);
  });

  it('flags lost bytes', () => {
    const { w, r, raw } = setup();
    for (let i = 0; i < 18; i++) w(IC_DATA_CMD, READ | (i === 17 ? STOP : 0));
    expect(r(IC_RXFLR)).toBe(16);
    expect(raw()).toBe(START_DET | STOP_DET | ACTIVITY | TX_EMPTY | RX_FULL | RX_OVER);
  });

  it('takes no commands after an abort until the abort is cleared', () => {
    const { w, r, raw } = setup({ address: 0x13, enable: 1 | TX_CMD_BLOCK });
    const flags = START_DET | STOP_DET | ACTIVITY | TX_EMPTY;
    w(IC_DATA_CMD, 0x30);
    w(IC_DATA_CMD, 0x31);
    w(IC_DATA_CMD, 0x32 | STOP);
    w(IC_ENABLE, 1);
    expect(raw()).toBe(flags | TX_ABRT);
    // Two commands were left in the FIFO; reading the register does not clear it
    const source = ((2 << 23) | ABRT_7B_ADDR_NOACK) >>> 0;
    expect([r(IC_TX_ABRT_SOURCE), r(IC_TX_ABRT_SOURCE)]).toEqual([source, source]);
    r(IC_CLR_START_DET);
    w(IC_DATA_CMD, 0x33 | STOP);
    expect([raw() & START_DET, r(IC_TXFLR)]).toEqual([0, 0]);
    expect(r(IC_CLR_TX_ABRT)).toBe(1);
    expect(r(IC_TX_ABRT_SOURCE)).toBe(2 << 23);
    w(IC_DATA_CMD, 0x33 | STOP);
    expect(raw()).toBe(flags | TX_ABRT);
    expect(r(IC_TX_ABRT_SOURCE)).toBe(ABRT_7B_ADDR_NOACK);
    r(IC_CLR_INTR);
    expect([raw(), r(IC_TX_ABRT_SOURCE)]).toEqual([TX_EMPTY, 0]);
  });

  it('clears every flag when disabled, after the transfer in progress', () => {
    const { i2c, w, r, raw } = setup();
    r(IC_DATA_CMD);
    w(IC_DATA_CMD, 0x30 | STOP);
    w(IC_ENABLE, 0);
    expect(raw()).toBe(0);
    w(IC_ENABLE, 1);
    i2c.onWriteByte = () => {}; // completes below
    w(IC_DATA_CMD, 0x30 | STOP);
    w(IC_ENABLE, 0);
    expect(raw() & START_DET).toBe(START_DET);
    i2c.completeWrite(true);
    expect(raw()).toBe(0);
  });
});
