import { describe, expect, it } from 'vitest';
import { IRQ2350 } from '../irq_rp2350';
import { RP2350 } from '../rp2350';

const IO_BANK0_BASE = 0x40028000;

const IRQSUMMARY_PROC0_SECURE0 = 0x200;
const IRQSUMMARY_PROC0_SECURE1 = 0x204;
const IRQSUMMARY_LAST = 0x22c;
const INTR0 = 0x230;
const PROC0_INTE0 = 0x248;
const PROC0_INTF0 = 0x260;
const PROC0_INTS0 = 0x278;
const PROC1_INTE0 = 0x290;
const PROC1_INTF0 = 0x2a8;
const PROC1_INTS0 = 0x2c0;
const DORMANT_WAKE_INTE0 = 0x2d8;
const DORMANT_WAKE_INTS0 = 0x308;
const IRQSUMMARY_PROC1_SECURE1 = 0x214;
const IRQSUMMARY_DORMANT_WAKE_SECURE0 = 0x220;

// Bit position of each interrupt condition inside a PROC*_INT/INTR entry.
const LEVEL_LOW = 0;
const LEVEL_HIGH = 1;
const EDGE_HIGH = 3;

/** Bit for `pin` / `event` in the INTR/PROC0_INTE/PROC0_INTF/PROC0_INTS registers. */
function irqBit(pin: number, event: number) {
  return (1 << ((pin & 7) * 4 + event)) >>> 0;
}

/** Address of the 8-pin register bank containing `pin`. */
function bank(base: number, pin: number) {
  return IO_BANK0_BASE + base + (pin >>> 3) * 4;
}

describe('RP2350 IO_BANK0 GPIO interrupts', () => {
  it('round-trips PROC0_INTE0 enable bits for pins 0-7', () => {
    const chip = new RP2350();
    const value = irqBit(5, EDGE_HIGH);
    chip.writeUint32(bank(PROC0_INTE0, 5), value);
    expect(chip.readUint32(bank(PROC0_INTE0, 5))).toBe(value >>> 0);
    expect(chip.gpio[5].irqEnableMask).toBe(1 << EDGE_HIGH);
  });

  it('maps pins 8-15 to PROC0_INTE1 rather than INTE0', () => {
    const chip = new RP2350();
    const value = irqBit(8, EDGE_HIGH);
    chip.writeUint32(bank(PROC0_INTE0, 8), value); // PROC0_INTE1
    expect(chip.readUint32(IO_BANK0_BASE + PROC0_INTE0 + 0x4)).toBe(value >>> 0);
    expect(chip.readUint32(IO_BANK0_BASE + PROC0_INTE0)).toBe(0);
  });

  it('maps pins 40-47 to PROC0_INTE5', () => {
    const chip = new RP2350();
    const value = irqBit(40, EDGE_HIGH);
    chip.writeUint32(bank(PROC0_INTE0, 40), value); // PROC0_INTE5 at 0x25c
    expect(chip.readUint32(IO_BANK0_BASE + PROC0_INTE0 + 5 * 4)).toBe(value >>> 0);
  });

  it('captures and acknowledges a high-bank edge through INTR5/PROC0_INTS5', () => {
    const chip = new RP2350();
    const pin = chip.gpio[40];
    pin.padValue |= 0x40; // IE: enable the input buffer

    // PROC0_INTE5 is at 0x25c, INTR5 at 0x240, PROC0_INTS5 at 0x28c.
    chip.writeUint32(bank(PROC0_INTE0, 40), irqBit(40, EDGE_HIGH));
    pin.setInputValue(true);

    // Exact values: a bad decoder that falls through to 0xffffffff must fail. GPIO 41-47
    // read low, which the interrupt logic reports as LEVEL_LOW.
    const othersLow = 0x11111110;
    expect(chip.readUint32(bank(INTR0, 40))).toBe(
      (othersLow | irqBit(40, EDGE_HIGH) | irqBit(40, LEVEL_HIGH)) >>> 0
    );
    expect(chip.readUint32(bank(PROC0_INTS0, 40))).toBe(irqBit(40, EDGE_HIGH) >>> 0);
    expect(chip.core0.meipa[IRQ2350.IO_IRQ_BANK0]).toBeTruthy();

    chip.writeUint32(bank(INTR0, 40), irqBit(40, EDGE_HIGH));

    expect(chip.readUint32(bank(INTR0, 40))).toBe((othersLow | irqBit(40, LEVEL_HIGH)) >>> 0);
    expect(chip.readUint32(bank(PROC0_INTS0, 40))).toBe(0);
    expect(chip.core0.meipa[IRQ2350.IO_IRQ_BANK0]).toBeFalsy();
  });

  it('captures an enabled rising edge in INTR and asserts IO_IRQ_BANK0', () => {
    const chip = new RP2350();
    const pin = chip.gpio[5];
    pin.padValue |= 0x40; // IE: enable the input buffer

    chip.writeUint32(bank(PROC0_INTE0, 5), irqBit(5, EDGE_HIGH));
    pin.setInputValue(true);

    expect(chip.readUint32(bank(INTR0, 5)) & irqBit(5, EDGE_HIGH)).toBeTruthy();
    expect(chip.readUint32(bank(PROC0_INTS0, 5)) & irqBit(5, EDGE_HIGH)).toBeTruthy();
    expect(chip.core0.meipa[IRQ2350.IO_IRQ_BANK0]).toBeTruthy();
    // PROC0 enables reach core 0 only.
    expect(chip.core1.meipa[IRQ2350.IO_IRQ_BANK0]).toBeFalsy();
  });

  it('routes PROC1_INTE to core 1 only, and reports it in PROC1_INTS and its summary', () => {
    const chip = new RP2350();
    const pin = chip.gpio[40];
    pin.padValue |= 0x40;
    chip.writeUint32(bank(PROC1_INTE0, 40), irqBit(40, LEVEL_HIGH));
    expect(chip.readUint32(bank(PROC1_INTE0, 40))).toBe(irqBit(40, LEVEL_HIGH) >>> 0);
    pin.setInputValue(true);
    expect(chip.readUint32(bank(PROC1_INTS0, 40))).toBe(irqBit(40, LEVEL_HIGH) >>> 0);
    expect(chip.readUint32(IO_BANK0_BASE + IRQSUMMARY_PROC1_SECURE1)).toBe(1 << 8);
    expect(chip.readUint32(IO_BANK0_BASE + IRQSUMMARY_PROC0_SECURE1)).toBe(0);
    expect(chip.core1.meipa[IRQ2350.IO_IRQ_BANK0]).toBeTruthy();
    expect(chip.core0.meipa[IRQ2350.IO_IRQ_BANK0]).toBeFalsy();
  });

  it('reports LEVEL_LOW for every pin from reset, as an RP2350B does', () => {
    const chip = new RP2350();
    for (let reg = 0; reg < 6; reg++) {
      expect(chip.readUint32(IO_BANK0_BASE + INTR0 + 4 * reg) >>> 0).toBe(0x11111111);
    }
  });

  it('samples interrupts after IRQOVER and ignores INOVER (measured on an RP2350B)', () => {
    const chip = new RP2350();
    const ctrl = IO_BANK0_BASE + 8 * 20 + 4;
    const status = IO_BANK0_BASE + 8 * 20;
    const intr = (): number => (chip.readUint32(bank(INTR0, 20)) >>> 16) & 0xf;
    chip.writeUint32(0x40038000 + 4 + 4 * 20, 0x48); // pad: IE, pull-up
    chip.gpio[20].setInputValue(true);
    expect(intr()).toBe(0b1010); // edge high, level high
    expect(chip.readUint32(status) >>> 0).toBe(0x04020000); // IRQTOPROC, INFROMPAD
    chip.writeUint32(bank(INTR0, 20), 0xffffffff);
    chip.writeUint32(ctrl, 5 | (2 << 28)); // IRQOVER low
    expect(intr()).toBe(0b0101); // edge low, level low
    expect(chip.readUint32(status) >>> 0).toBe(0x00020000);
    chip.writeUint32(bank(INTR0, 20), 0xffffffff);
    chip.writeUint32(ctrl, 5 | (2 << 16)); // INOVER low: the interrupt path still sees high
    expect(intr()).toBe(0b1010);
    expect(chip.readUint32(status) >>> 0).toBe(0x04020000);
    // Input disabled at the pad: INFROMPAD and the interrupt signal both read low.
    chip.writeUint32(ctrl, 5);
    chip.writeUint32(0x40038000 + 4 + 4 * 20, 0x08);
    expect(chip.readUint32(status) >>> 0).toBe(0);
    expect(intr() & 0b0011).toBe(0b0001);
  });

  it('keeps PROC1 and DORMANT_WAKE enables and forces, and reads their INTS', () => {
    const chip = new RP2350();
    chip.writeUint32(bank(PROC1_INTF0, 5), irqBit(5, LEVEL_HIGH));
    chip.writeUint32(bank(DORMANT_WAKE_INTE0, 5), irqBit(5, LEVEL_LOW));
    expect(chip.readUint32(bank(PROC1_INTF0, 5))).toBe(irqBit(5, LEVEL_HIGH) >>> 0);
    expect(chip.readUint32(bank(PROC1_INTS0, 5))).toBe(irqBit(5, LEVEL_HIGH) >>> 0);
    expect(chip.readUint32(bank(DORMANT_WAKE_INTE0, 5))).toBe(irqBit(5, LEVEL_LOW) >>> 0);
    expect(chip.readUint32(bank(DORMANT_WAKE_INTS0, 5))).toBe(irqBit(5, LEVEL_LOW) >>> 0);
    expect(chip.readUint32(IO_BANK0_BASE + IRQSUMMARY_DORMANT_WAKE_SECURE0)).toBe(1 << 5);
    expect(chip.core1.meipa[IRQ2350.IO_IRQ_BANK0]).toBeTruthy();
  });

  it('does not assert IO_IRQ_BANK0 for an edge that is not enabled', () => {
    const chip = new RP2350();
    const pin = chip.gpio[5];
    pin.padValue |= 0x40;

    pin.setInputValue(true);

    expect(chip.core0.meipa[IRQ2350.IO_IRQ_BANK0]).toBeFalsy();
  });

  it('clears the raw edge bit and deasserts IO_IRQ_BANK0 when INTR is written 1', () => {
    const chip = new RP2350();
    const pin = chip.gpio[5];
    pin.padValue |= 0x40;

    chip.writeUint32(bank(PROC0_INTE0, 5), irqBit(5, EDGE_HIGH));
    pin.setInputValue(true);
    expect(chip.core0.meipa[IRQ2350.IO_IRQ_BANK0]).toBeTruthy();

    chip.writeUint32(bank(INTR0, 5), irqBit(5, EDGE_HIGH));

    expect(chip.readUint32(bank(INTR0, 5)) & irqBit(5, EDGE_HIGH)).toBe(0);
    expect(chip.core0.meipa[IRQ2350.IO_IRQ_BANK0]).toBeFalsy();
  });

  it('reports status-after-mask in PROC0_INTS1 for pins 8-15', () => {
    const chip = new RP2350();
    const pin = chip.gpio[8];
    pin.padValue |= 0x40;

    chip.writeUint32(bank(PROC0_INTE0, 8), irqBit(8, EDGE_HIGH));
    pin.setInputValue(true);

    expect(chip.readUint32(bank(PROC0_INTS0, 8)) & irqBit(8, EDGE_HIGH)).toBeTruthy();
    expect(chip.core0.meipa[IRQ2350.IO_IRQ_BANK0]).toBeTruthy();
  });

  it('forces an interrupt through PROC0_INTF without any pin activity', () => {
    const chip = new RP2350();
    const forced = irqBit(0, LEVEL_LOW);

    chip.writeUint32(bank(PROC0_INTF0, 0), forced);

    expect(chip.readUint32(bank(PROC0_INTF0, 0))).toBe(forced >>> 0);
    expect(chip.readUint32(bank(PROC0_INTS0, 0)) & forced).toBeTruthy();
    expect(chip.core0.meipa[IRQ2350.IO_IRQ_BANK0]).toBeTruthy();

    chip.writeUint32(bank(PROC0_INTF0, 0), 0);
    expect(chip.readUint32(bank(PROC0_INTS0, 0)) & forced).toBe(0);
    expect(chip.core0.meipa[IRQ2350.IO_IRQ_BANK0]).toBeFalsy();
  });

  it('tracks level-low in PROC0_INTS and clears it when the pin goes high', () => {
    const chip = new RP2350();
    const pin = chip.gpio[4];
    pin.padValue |= 0x40; // IE: enable the input buffer

    chip.writeUint32(bank(PROC0_INTE0, 4), irqBit(4, LEVEL_LOW));
    pin.setInputValue(false);
    expect(chip.readUint32(bank(PROC0_INTS0, 4)) & irqBit(4, LEVEL_LOW)).toBeTruthy();
    expect(chip.core0.meipa[IRQ2350.IO_IRQ_BANK0]).toBeTruthy();

    pin.setInputValue(true);
    expect(chip.readUint32(bank(PROC0_INTS0, 4)) & irqBit(4, LEVEL_LOW)).toBe(0);
    expect(chip.core0.meipa[IRQ2350.IO_IRQ_BANK0]).toBeFalsy();
  });
});

// Pins with an enabled or forced interrupt, one bit per pin (an RP2350A reports these in the
// PROC0 SECURE registers; the NONSECURE, PROC1 and DORMANT_WAKE ones read 0 here).
describe('RP2350 IO_BANK0 IRQSUMMARY', () => {
  const summary = (chip: RP2350, offset: number) => chip.readUint32(IO_BANK0_BASE + offset);

  it('is 0 without interrupts', () => {
    const chip = new RP2350();
    for (let offset = IRQSUMMARY_PROC0_SECURE0; offset <= IRQSUMMARY_LAST; offset += 4) {
      expect(summary(chip, offset)).toBe(0);
    }
  });

  it('sets the bit of a pin with an active enabled interrupt', () => {
    const chip = new RP2350();
    chip.gpio[15].padValue |= 0x40; // IE
    chip.gpio[29].padValue |= 0x40;
    chip.gpio[15].setInputValue(true);
    chip.gpio[29].setInputValue(true);
    chip.writeUint32(bank(PROC0_INTE0, 15), irqBit(15, LEVEL_HIGH));
    expect(summary(chip, IRQSUMMARY_PROC0_SECURE0)).toBe(1 << 15);
    chip.writeUint32(bank(PROC0_INTE0, 29), irqBit(29, LEVEL_HIGH));
    expect(summary(chip, IRQSUMMARY_PROC0_SECURE0)).toBe(((1 << 15) | (1 << 29)) >>> 0);
    expect(summary(chip, IRQSUMMARY_PROC0_SECURE1)).toBe(0);
    chip.gpio[15].setInputValue(false);
    expect(summary(chip, IRQSUMMARY_PROC0_SECURE0)).toBe(1 << 29);
  });

  it('ignores a condition that is not enabled and includes a forced interrupt', () => {
    const chip = new RP2350();
    chip.gpio[15].padValue |= 0x40;
    chip.gpio[15].setInputValue(true);
    chip.writeUint32(bank(PROC0_INTE0, 15), irqBit(15, LEVEL_LOW));
    expect(summary(chip, IRQSUMMARY_PROC0_SECURE0)).toBe(0);
    chip.writeUint32(bank(PROC0_INTF0, 3), irqBit(3, EDGE_HIGH));
    expect(summary(chip, IRQSUMMARY_PROC0_SECURE0)).toBe(1 << 3);
  });

  it('covers pins 32-47 in SECURE1 and reads 0 for the other targets', () => {
    const chip = new RP2350();
    chip.writeUint32(bank(PROC0_INTF0, 40), irqBit(40, EDGE_HIGH));
    expect(summary(chip, IRQSUMMARY_PROC0_SECURE1)).toBe(1 << 8);
    expect(summary(chip, IRQSUMMARY_PROC0_SECURE0)).toBe(0);
    for (let offset = 0x208; offset <= IRQSUMMARY_LAST; offset += 4) {
      expect(summary(chip, offset)).toBe(0);
    }
  });

  it('is read-only', () => {
    const chip = new RP2350();
    chip.writeUint32(IO_BANK0_BASE + IRQSUMMARY_PROC0_SECURE0, 0xffffffff);
    expect(summary(chip, IRQSUMMARY_PROC0_SECURE0)).toBe(0);
  });
});
