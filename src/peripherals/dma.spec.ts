import { describe, expect, it } from 'vitest';
import { RP2040 } from '..';
import { bit } from '../utils/bit';

const CH2_WRITE_ADDR = 0x50000084;
const CH2_TRANS_COUNT = 0x50000088;
const CH2_AL1_CTRL = 0x50000090;
const CH2_AL3_READ_ADDR_TRIG = 0x500000bc;
const CH6_READ_ADDR = 0x50000180;
const CH6_WRITE_ADDR = 0x50000184;
const CH6_TRANS_COUNT = 0x50000188;
const CH6_CTRL_TRIG = 0x5000018c;
const INTR = 0x50000400;

const EN = bit(0);
const DATA_SIZE_SHIFT = 2;
const INCR_WRITE = bit(5);
const INCR_READ = bit(4);
const CHAIN_TO_SHIFT = 11;
const TREQ_SEL_SHIFT = 15;
const BUSY = bit(24);

const TREQ_PERMANENT = 0x3f;

describe('DMA', () => {
  it('should support DMA channel chaining', () => {
    const cpu = new RP2040();

    // This test uses DMA to copy 4 chunks of 8-byte data, located in different memory areas, into a single memory area.
    // We use two DMA channels, 2 and 6 (numbers are arbitrary).
    // All the RAM addresses below are arbitrary:
    const CHUNKS_ADDR = [0x20001000, 0x20001100, 0x20002200, 0x20002300];
    const DEST_ADDR = 0x20008000;
    const DMA_CONTROL_BLOCK_ADDR = 0x2000a000;

    // Write the data to be copied, split into four chunks:
    cpu.writeUint32(CHUNKS_ADDR[0], 0x10);
    cpu.writeUint32(CHUNKS_ADDR[0] + 4, 0x20);
    cpu.writeUint32(CHUNKS_ADDR[1], 0x30);
    cpu.writeUint32(CHUNKS_ADDR[1] + 4, 0x40);
    cpu.writeUint32(CHUNKS_ADDR[2], 0x50);
    cpu.writeUint32(CHUNKS_ADDR[2] + 4, 0x60);
    cpu.writeUint32(CHUNKS_ADDR[3], 0x70);
    cpu.writeUint32(CHUNKS_ADDR[3] + 4, 0x80);

    // Write the source addresses into a DMA control block:
    cpu.writeUint32(DMA_CONTROL_BLOCK_ADDR, CHUNKS_ADDR[0]);
    cpu.writeUint32(DMA_CONTROL_BLOCK_ADDR + 4, CHUNKS_ADDR[1]);
    cpu.writeUint32(DMA_CONTROL_BLOCK_ADDR + 8, CHUNKS_ADDR[2]);
    cpu.writeUint32(DMA_CONTROL_BLOCK_ADDR + 12, CHUNKS_ADDR[3]);
    cpu.writeUint32(DMA_CONTROL_BLOCK_ADDR + 16, 0); // This marks the end of the chain

    // Channel 2 is used to copy the 8-byte chunks. Configure it:
    cpu.writeUint32(CH2_WRITE_ADDR, DEST_ADDR);
    cpu.writeUint32(CH2_TRANS_COUNT, 2); // 2 transfers of 4 bytes each = 8 bytes
    cpu.writeUint32(
      CH2_AL1_CTRL,
      EN |
        (6 << CHAIN_TO_SHIFT) |
        INCR_WRITE |
        INCR_READ |
        (TREQ_PERMANENT << TREQ_SEL_SHIFT) |
        (2 << DATA_SIZE_SHIFT)
    );

    // Channel 6 is used to control channel 2:
    cpu.writeUint32(CH6_WRITE_ADDR, CH2_AL3_READ_ADDR_TRIG);
    cpu.writeUint32(CH6_READ_ADDR, DMA_CONTROL_BLOCK_ADDR);
    cpu.writeUint32(CH6_TRANS_COUNT, 1); // we'll copy one word at a time
    cpu.writeUint32(
      CH6_CTRL_TRIG,
      EN | INCR_READ | (TREQ_PERMANENT << TREQ_SEL_SHIFT) | (2 << DATA_SIZE_SHIFT)
    );

    expect(cpu.readUint32(CH6_CTRL_TRIG) & BUSY).toEqual(BUSY);

    // Now the DMA transfer should be running. Skip some clock cycles, allowing it to finish:
    cpu.clock.tick(32 * 1000);

    // Check that the transfer has indeed completed
    expect(cpu.readUint32(CH2_AL3_READ_ADDR_TRIG)).toEqual(0);
    expect(cpu.readUint32(CH2_AL1_CTRL) & BUSY).toEqual(0);
    expect(cpu.readUint32(CH6_CTRL_TRIG) & BUSY).toEqual(0);
    expect(cpu.readUint32(INTR)).toEqual(bit(2) | bit(6));

    // Assert that the data was copied correctly:
    expect(cpu.readUint16(DEST_ADDR + 0)).toEqual(0x10);
    expect(cpu.readUint16(DEST_ADDR + 4)).toEqual(0x20);
    expect(cpu.readUint16(DEST_ADDR + 8)).toEqual(0x30);
    expect(cpu.readUint16(DEST_ADDR + 12)).toEqual(0x40);
    expect(cpu.readUint16(DEST_ADDR + 16)).toEqual(0x50);
    expect(cpu.readUint16(DEST_ADDR + 20)).toEqual(0x60);
    expect(cpu.readUint16(DEST_ADDR + 24)).toEqual(0x70);
    expect(cpu.readUint16(DEST_ADDR + 28)).toEqual(0x80);
    expect(cpu.readUint16(DEST_ADDR + 32)).toEqual(0x0);
  });
});

// The RP2040 counts requests like the RP2350 (datasheet 2.5.3.2); the tests follow what
// test/dma_probe measures on an RP2350A.
describe('DMA requests, empty transfers and reset', () => {
  const SRC = 0x20001000;
  const DST = 0x20002000;
  const CH0_READ_ADDR = 0x50000000;
  const CH0_CTRL_TRIG = 0x5000000c;
  const CH0_AL1_CTRL = 0x50000010;
  const MULTI_CHAN_TRIGGER = 0x50000430;
  const CH0_DBG_CTDREQ = 0x50000800;
  const PWM_CSR = 0x40050000;
  const PWM_DIV = 0x40050004;
  const PWM_TOP = 0x40050010;
  const RESETS_SET = 0x4000c000 + 0x2000;
  const TREQ_PWM_WRAP0 = 24;
  const PERIOD = 1250;

  function setup() {
    const chip = new RP2040();
    chip.writeUint32(SRC, 0x600d);
    const prepare = (ch: number, count: number, treq: number, chainTo = ch) => {
      const base = CH0_READ_ADDR + ch * 0x40;
      const ctrl = (treq << TREQ_SEL_SHIFT) | (chainTo << CHAIN_TO_SHIFT) | (2 << DATA_SIZE_SHIFT);
      chip.writeUint32(base + 0x10, ctrl | INCR_WRITE | EN);
      chip.writeUint32(base, SRC);
      chip.writeUint32(base + 4, DST + ch * 0x100);
      chip.writeUint32(base + 8, count);
    };
    const cycles = (n: number) => chip.clock.tick((n * 1e9) / chip.clkSys);
    const trigger = (channels: number) => {
      chip.writeUint32(MULTI_CHAN_TRIGGER, channels);
      cycles(10);
    };
    const startPwm = () => {
      chip.writeUint32(PWM_DIV, 1 << 4);
      chip.writeUint32(PWM_TOP, PERIOD - 1);
      chip.writeUint32(PWM_CSR, 1);
    };
    const written = (ch: number) => {
      let n = 0;
      while (n < 64 && chip.readUint32(DST + ch * 0x100 + n * 4)) n++;
      return n;
    };
    const busy = (ch: number) => (chip.readUint32(CH0_CTRL_TRIG + ch * 0x40) & BUSY) !== 0;
    return { chip, prepare, cycles, trigger, startPwm, written, busy };
  }

  it('transfers one word per PWM wrap on each channel', () => {
    const { prepare, startPwm, trigger, cycles, written } = setup();
    prepare(0, 8, TREQ_PWM_WRAP0);
    prepare(1, 8, TREQ_PWM_WRAP0);
    startPwm();
    trigger(3);
    for (let wraps = 0; wraps < 10; wraps++) {
      expect([written(0), written(1)]).toEqual([Math.min(wraps, 8), Math.min(wraps, 8)]);
      for (let i = 0; i < 10; i++) cycles(PERIOD / 10);
    }
  });

  it('counts wraps up to 63 while the channel is disabled; a trigger clears them', () => {
    const { chip, prepare, startPwm, trigger, cycles, written } = setup();
    prepare(0, 8, TREQ_PWM_WRAP0);
    const ctrl = chip.readUint32(CH0_AL1_CTRL);
    chip.writeUint32(CH0_AL1_CTRL, ctrl & ~EN);
    startPwm();
    for (let i = 0; i < 7; i++) cycles(PERIOD / 2);
    expect(chip.readUint32(CH0_DBG_CTDREQ)).toBe(3);
    for (let i = 0; i < 140; i++) cycles(PERIOD / 2);
    expect(chip.readUint32(CH0_DBG_CTDREQ)).toBe(63);
    chip.writeUint32(CH0_AL1_CTRL, ctrl);
    trigger(1);
    expect([written(0), chip.readUint32(CH0_DBG_CTDREQ)]).toEqual([0, 0]);
    cycles(PERIOD);
    expect(written(0)).toBe(1);
  });

  it('paces transfers at X/Y of the system clock', () => {
    const { chip, prepare, trigger, cycles, written } = setup();
    const TIMER0 = 0x50000420;
    const TREQ_TIMER0 = 0x3b;
    chip.writeUint32(TIMER0, (2 << 16) | 200); // a request every 100 cycles
    prepare(0, 8, TREQ_TIMER0);
    trigger(1);
    cycles(40);
    for (let requests = 0; requests < 10; requests++) {
      expect(written(0)).toBe(Math.min(requests, 8));
      cycles(100);
    }
  });

  it('makes no transfers with a timer of X = 0', () => {
    const { chip, prepare, trigger, cycles, written, busy } = setup();
    chip.writeUint32(0x50000420, 200);
    prepare(0, 8, 0x3b);
    trigger(1);
    cycles(10_000);
    expect([written(0), busy(0)]).toEqual([0, true]);
  });

  it('completes a transfer count of 0 with an interrupt and the chained channel', () => {
    const { chip, prepare, trigger, written, busy } = setup();
    prepare(0, 0, TREQ_PWM_WRAP0, 1);
    prepare(1, 2, TREQ_PERMANENT);
    trigger(1);
    expect([busy(0), busy(1), written(0), written(1)]).toEqual([false, false, 0, 2]);
    expect(chip.readUint32(INTR)).toBe(3);
  });

  it('clears the count on an abort, without an interrupt or the chained channel', () => {
    const { chip, prepare, trigger, written, busy } = setup();
    prepare(0, 8, TREQ_PWM_WRAP0, 1);
    prepare(1, 4, TREQ_PERMANENT);
    trigger(1);
    expect(busy(0)).toBe(true);
    chip.writeUint32(0x50000444, 1); // CHAN_ABORT
    expect([busy(0), chip.readUint32(CH0_READ_ADDR + 8)]).toEqual([false, 0]);
    expect([chip.readUint32(INTR), written(1)]).toEqual([0, 0]);
  });

  it('stops and clears the channels on a DMA reset and on a chip reset', () => {
    for (const reset of [
      (chip: RP2040) => chip.writeUint32(RESETS_SET, bit(2)),
      (chip: RP2040) => chip.reset(),
    ]) {
      const { chip, prepare, trigger, busy, written } = setup();
      prepare(0, 8, TREQ_PWM_WRAP0);
      prepare(1, 1, TREQ_PERMANENT);
      trigger(3);
      expect([busy(0), chip.readUint32(INTR)]).toEqual([true, 2]);
      reset(chip);
      expect([busy(0), chip.readUint32(INTR), chip.readUint32(CH0_READ_ADDR)]).toEqual([
        false,
        0,
        0,
      ]);
      prepare(0, 2, TREQ_PERMANENT);
      trigger(1);
      expect(written(0)).toBe(2);
    }
  });
});
