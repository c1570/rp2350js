import { describe, expect, it } from 'vitest';
import { RP2350 } from '../rp2350';

const XIP_CTRL = 0x400c8000;
const XIP_CTR_HIT = XIP_CTRL + 0x0c;
const XIP_CTR_ACC = XIP_CTRL + 0x10;
const QMI = 0x400d0000;
const QMI_TX = QMI + 0x04;
const QMI_RX = QMI + 0x08;
const QMI_M0_TIMING = QMI + 0x0c;
const QMI_M0_RFMT = QMI + 0x10;
const QMI_M0_RCMD = QMI + 0x14;
const QMI_ATRANS1 = QMI + 0x38;
const SS_CTRL = 0x40030000 + 0x1c; // GPIO_QSPI_SS_CTRL
const NOPUSH = 0x100000;

const CACHED = 0x10000000;
const UNCACHED = 0x14000000;
const MAINTENANCE = 0x18000000;

// QMI reset timing: serial 03h read, 8-bit prefix + 24-bit address, CLKDIV 4, plus the
// model's fixed 10-cycle start-up overhead and 2 cycles on every data transfer. A line
// is 8 bytes, an uncached access 4.
const RESET_HEADER = (8 + 24) * 4 + 10;
const RESET_PER_BYTE = 8 * 4;
const DATA_TRANSFER = 2;
const RESET_LINE_MISS = RESET_HEADER + 8 * RESET_PER_BYTE + DATA_TRANSFER;
const RESET_UNCACHED = RESET_HEADER + 4 * RESET_PER_BYTE + DATA_TRANSFER;

function setup() {
  const chip = new RP2350({ xipTiming: true });
  chip.currentCore = 0;
  const core = chip.core[0];
  // Sys cycles core 0 is charged for one read
  const cost = (address: number) => {
    const before = core.getCycles();
    chip.readUint32(address);
    return core.getCycles() - before;
  };
  return { chip, cost };
}

describe('RP2350 XIP cache timing model', () => {
  it('charges a line fill on a miss and nothing on a hit', () => {
    const { cost } = setup();
    expect(cost(CACHED + 0x1000)).toBe(RESET_LINE_MISS);
    expect(cost(CACHED + 0x1004)).toBe(0);
    expect(cost(CACHED + 0x1000)).toBe(0);
  });

  it('chains a sequential miss within COOLDOWN: data clocks only', () => {
    const { chip, cost } = setup();
    expect(cost(CACHED + 0x2000)).toBe(RESET_LINE_MISS);
    expect(cost(CACHED + 0x2008)).toBe(8 * RESET_PER_BYTE + DATA_TRANSFER);
    // Past the cooldown window (COOLDOWN 1 = 64 cycles) the next transfer reselects
    chip.core[0].addCycles(65);
    expect(cost(CACHED + 0x2010)).toBe(RESET_LINE_MISS);
  });

  it('starts over at a chip reset, like the cycle counts of the cores', () => {
    const { chip, cost } = setup();
    chip.core[0].addCycles(1e6);
    expect(cost(CACHED + 0x1000)).toBe(RESET_LINE_MISS);
    chip.reset();
    expect(cost(CACHED + 0x2000)).toBe(RESET_LINE_MISS);
  });

  it('uncached reads transfer 4 bytes every time and never allocate', () => {
    const { cost } = setup();
    expect(cost(UNCACHED + 0x3000)).toBe(RESET_UNCACHED);
    expect(cost(UNCACHED + 0x3000 + 0x100)).toBe(RESET_UNCACHED);
    expect(cost(CACHED + 0x3000)).toBe(RESET_LINE_MISS);
  });

  it('CTRL.EN_SECURE clear makes cached reads uncached', () => {
    const { chip, cost } = setup();
    expect(chip.readUint32(XIP_CTRL)).toBe(0x83);
    chip.writeUint32(XIP_CTRL, 0x82);
    expect(cost(CACHED + 0x4000)).toBe(RESET_UNCACHED);
    expect(cost(CACHED + 0x4000 + 0x100)).toBe(RESET_UNCACHED);
  });

  it('derives miss latency from M0_TIMING / M0_RFMT', () => {
    const { chip, cost } = setup();
    // boot2-style quad I/O read: no prefix, quad address, 8-bit quad suffix (mode
    // bits), 16 dummy bits at quad width, quad data, CLKDIV 2
    const rfmt = (4 << 16) | (2 << 14) | (2 << 8) | (2 << 6) | (2 << 4) | (2 << 2);
    chip.writeUint32(QMI_M0_RFMT, rfmt);
    chip.writeUint32(QMI_M0_TIMING, 0x40000002);
    expect(chip.readUint32(QMI_M0_RFMT)).toBe(rfmt);
    expect(chip.readUint32(QMI_M0_TIMING)).toBe(0x40000002);
    const header = (6 + 2 + 4) * 2 + 10;
    expect(cost(CACHED + 0x5000)).toBe(header + 8 * 2 * 2 + DATA_TRANSFER);
  });

  it('QMI XIP registers read back their reset values', () => {
    const chip = new RP2350();
    expect(chip.readUint32(QMI_M0_TIMING)).toBe(0x40000004);
    expect(chip.readUint32(QMI_M0_RFMT)).toBe(0x1000);
    expect(chip.readUint32(QMI_M0_RCMD)).toBe(0xa003);
    expect(chip.readUint32(QMI_ATRANS1)).toBe(0x04000400);
  });

  it('counts hits and accesses; writing a counter clears it', () => {
    const { chip } = setup();
    chip.readUint32(CACHED + 0x6000);
    chip.readUint32(CACHED + 0x6004);
    chip.readUint32(UNCACHED + 0x6000); // uncached accesses are not counted
    expect(chip.readUint32(XIP_CTR_HIT)).toBe(1);
    expect(chip.readUint32(XIP_CTR_ACC)).toBe(2);
    chip.writeUint32(XIP_CTR_HIT, 0);
    chip.writeUint32(XIP_CTR_ACC, 0);
    expect(chip.readUint32(XIP_CTR_HIT)).toBe(0);
    expect(chip.readUint32(XIP_CTR_ACC)).toBe(0);
  });

  it('counts an instruction fetch once per 32-bit word and charges it no data-path cycles', () => {
    const { chip } = setup();
    const core = chip.core[0];
    const fetch = (address: number) => {
      const before = core.getCycles();
      chip.fetchUint16(address);
      return core.getCycles() - before;
    };
    // The first halfword fills the line (no data-path cycles); the second is in the same word
    expect(fetch(CACHED + 0x8000)).toBe(RESET_LINE_MISS - DATA_TRANSFER);
    expect(fetch(CACHED + 0x8002)).toBe(0);
    expect(chip.readUint32(XIP_CTR_ACC)).toBe(1);
    expect(fetch(CACHED + 0x8004)).toBe(0);
    expect(chip.readUint32(XIP_CTR_ACC)).toBe(2);
    expect(chip.readUint32(XIP_CTR_HIT)).toBe(1);
  });

  it('invalidate by address and by set/way drop a line', () => {
    const { chip, cost } = setup();
    cost(CACHED + 0x7000);
    chip.writeUint8(MAINTENANCE + 0x7000 + 2, 0); // invalidate by address
    expect(cost(CACHED + 0x7000)).toBe(RESET_LINE_MISS);
    // The line went into an invalid way 0 (set 0x7000 >> 3 & 1023 = 0x200)
    chip.writeUint8(MAINTENANCE + (0x200 << 3) + 0, 0); // invalidate set 0x200, way 0
    expect(cost(CACHED + 0x7000)).toBe(RESET_LINE_MISS);
  });

  it('a pinned line hits without a fill, and a pinned set demotes misses to uncached', () => {
    const { cost, chip } = setup();
    const set = 0x123 << 3;
    chip.writeUint8(MAINTENANCE + 0x00000 + set + 7, 0); // pin way 0
    chip.writeUint8(MAINTENANCE + 0x02000 + set + 7, 0); // pin way 1, address 0x2000 + set
    expect(cost(CACHED + set)).toBe(0);
    expect(cost(CACHED + 0x2000 + set)).toBe(0);
    // A third address in the same set can evict neither way
    const other = CACHED + 0x10000 + set;
    expect(cost(other)).toBe(RESET_UNCACHED);
    chip.core[0].addCycles(100);
    expect(cost(other)).toBe(RESET_UNCACHED);
  });

  it('charges direct-mode TX records for their serial clocks', () => {
    const { chip } = setup();
    const before = chip.core[0].getCycles();
    chip.writeUint32(QMI, (6 << 22) | 0x01); // CLKDIV 6, EN
    chip.writeUint32(QMI_TX, 0x9f | NOPUSH);
    expect(chip.core[0].getCycles() - before).toBe(8 * 6);
  });

  it('leaves cores alone when the model is off', () => {
    const chip = new RP2350();
    chip.currentCore = 0;
    const before = chip.core[0].getCycles();
    chip.readUint32(CACHED + 0x1000);
    chip.readUint32(UNCACHED + 0x1000);
    expect(chip.core[0].getCycles()).toBe(before);
  });
});

describe('RP2350 flash busy timing', () => {
  function statusAfterErase(flashBusyTiming: boolean, waitNanos: number, cmd = 0x20) {
    const chip = new RP2350({ flashBusyTiming });
    const cs = (on: boolean) => {
      chip.writeUint32(SS_CTRL, 0x1f | ((on ? 2 : 3) << 12));
      chip.writeUint32(QMI, 0x01);
    };
    const tx = (b: number) => chip.writeUint32(QMI_TX, b);
    cs(true);
    tx(0x06 | NOPUSH); // WREN
    cs(false);
    cs(true);
    tx(cmd | NOPUSH); // erase at 0x040000 (chip erase takes no address)
    if (cmd !== 0xc7) {
      tx(0x04 | NOPUSH);
      tx(0x00 | NOPUSH);
      tx(0x00 | NOPUSH);
    }
    cs(false);
    chip.clock.tick(waitNanos);
    cs(true);
    tx(0x05 | NOPUSH); // RDSR
    tx(0x00);
    cs(false);
    return chip.readUint32(QMI_RX);
  }

  it('holds WIP for the sector erase time', () => {
    expect(statusAfterErase(true, 1_000_000) & 1).toBe(1);
    expect(statusAfterErase(true, 46_000_000) & 1).toBe(0);
  });

  it.each([
    [0x52, 58_000_000],
    [0xd8, 87_000_000],
    [0xc7, 16_200_000_000],
  ])('holds WIP for the erase time of %s', (cmd, nanos) => {
    expect(statusAfterErase(true, nanos - 1_000_000, cmd) & 1).toBe(1);
    expect(statusAfterErase(true, nanos + 1_000_000, cmd) & 1).toBe(0);
  });

  it('completes at once when off', () => {
    expect(statusAfterErase(false, 0) & 1).toBe(0);
  });
});
