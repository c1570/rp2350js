/**
 * RP2350B (QFN-80) features: the GPIO bank above GPIO 29 (30-47 bonded only on the B package),
 * the SIO HI registers for GPIO 32-47, PIO outputs above pin 31 through GPIOBASE, and
 * SYSINFO's package select. PACKAGE_SEL = 0 is QFN-80 on the RP2350B board used for checks.
 */
import { describe, expect, it } from 'vitest';
import { RP2350 } from './rp2350';

const SYSINFO_PACKAGE_SEL = 0x40000004;
const IO_BANK0 = 0x40028000;
const PADS_BANK0 = 0x40038000;
const SIO = 0xd0000000;
const SIO_OUT = SIO + 0x010;
const SIO_OUT_SET = SIO + 0x018;
const SIO_OUT_XOR = SIO + 0x028;
const SIO_OE = SIO + 0x030;
const SIO_OE_SET = SIO + 0x038;
const SIO_HI_OUT = SIO + 0x014;
const SIO_HI_OUT_SET = SIO + 0x01c;
const SIO_HI_OUT_CLR = SIO + 0x024;
const SIO_HI_OE = SIO + 0x034;
const SIO_HI_OE_SET = SIO + 0x03c;
const SIO_HI_OE_CLR = SIO + 0x044;
const FUNC_SIO = 5;
const FUNC_PIO0 = 6;
const PAD_INPUT_ENABLE = 1 << 6;
const PIO0 = 0x50200000;
const SM0_EXECCTRL = 0x0cc;
const SM0_INSTR = 0x0d8;
const SM0_PINCTRL = 0x0dc;
const GPIOBASE = 0x168;
const SET_PINS_1 = 0xe001;
const SET_PINDIRS_1 = 0xe081;
const PULL_BLOCK = 0x80a0;
const PUSH_BLOCK = 0x8020;
const OUT_PINS_32 = 0x6000;
const OUT_PINDIRS_32 = 0x6080;
const IN_PINS_32 = 0x4000;
const SM0_SHIFTCTRL = 0x0d0;
const TXF0 = 0x010;
const RXF0 = 0x020;
const pioBase = (n: number) => 0x50200000 + 0x100000 * n;

const ctrl = (pin: number) => IO_BANK0 + 8 * pin + 4;
const pad = (pin: number) => PADS_BANK0 + 4 + 4 * pin;

describe('RP2350B package and GPIO bank', () => {
  it('reports the QFN-80 package in SYSINFO PACKAGE_SEL', () => {
    const chip = new RP2350();
    expect(chip.readUint32(SYSINFO_PACKAGE_SEL)).toBe(0);
  });

  it('accepts function select for GPIO 30-47 and reflects it on the pin', () => {
    const chip = new RP2350();
    for (let pin = 30; pin < 48; pin++) {
      chip.writeUint32(ctrl(pin), FUNC_SIO);
      expect(chip.readUint32(ctrl(pin)) & 0x1f).toBe(FUNC_SIO);
      expect(chip.gpio[pin].functionSelect).toBe(FUNC_SIO);
    }
  });

  it('drives GPIO 30 and 31 from the SIO', () => {
    const chip = new RP2350();
    for (const pin of [30, 31]) {
      const bit = (1 << pin) >>> 0;
      chip.writeUint32(ctrl(pin), FUNC_SIO);
      chip.writeUint32(SIO_OE_SET, bit);
      chip.writeUint32(SIO_OUT_SET, bit);
      expect(chip.gpio[pin].outputEnable).toBe(true);
      expect(chip.gpio[pin].outputValue).toBe(true);
      chip.writeUint32(SIO_OUT_XOR, bit);
      expect(chip.gpio[pin].outputValue).toBe(false);
    }
    expect(chip.readUint32(SIO_OE)).toBe(0xc0000000);
    chip.writeUint32(SIO_OUT, 0xc0000000);
    expect(chip.readUint32(SIO_OUT)).toBe(0xc0000000);
  });

  it('keeps pad settings separate for GPIO 30-47', () => {
    const chip = new RP2350();
    chip.writeUint32(pad(30), PAD_INPUT_ENABLE);
    chip.writeUint32(pad(47), 0);
    expect(chip.readUint32(pad(30)) & PAD_INPUT_ENABLE).toBe(PAD_INPUT_ENABLE);
    expect(chip.gpio[30].inputEnable).toBe(true);
    expect(chip.gpio[47].inputEnable).toBe(false);
  });

  it('exposes GPIO 32-47 through the SIO HI output-enable and output registers', () => {
    const chip = new RP2350();
    for (let pin = 32; pin < 48; pin++) chip.writeUint32(ctrl(pin), FUNC_SIO);
    chip.writeUint32(SIO_HI_OE_SET, 0xffff);
    expect(chip.readUint32(SIO_HI_OE) & 0xffff).toBe(0xffff);
    expect(chip.gpio[32].outputEnable).toBe(true);
    expect(chip.gpio[47].outputEnable).toBe(true);

    chip.writeUint32(SIO_HI_OE_CLR, 1 << 8); // GPIO 40
    expect(chip.gpio[40].outputEnable).toBe(false);
    expect(chip.gpio[41].outputEnable).toBe(true);

    chip.writeUint32(SIO_HI_OUT_SET, 1 << 15); // GPIO 47
    expect(chip.readUint32(SIO_HI_OUT) & (1 << 15)).toBeTruthy();
    expect(chip.gpio[47].outputValue).toBe(true);
    chip.writeUint32(SIO_HI_OUT_CLR, 1 << 15);
    expect(chip.gpio[47].outputValue).toBe(false);
  });

  it('drives GPIO 40 from PIO0 when GPIOBASE is 16', () => {
    const chip = new RP2350();
    chip.writeUint32(GPIOBASE + PIO0, 16);
    // SET pins base 24 with count 1: relative pin 24 is GPIO 40 under GPIOBASE 16.
    chip.writeUint32(PIO0 + SM0_PINCTRL, (1 << 26) | (24 << 5));
    chip.writeUint32(PIO0 + SM0_INSTR, SET_PINDIRS_1);
    chip.writeUint32(ctrl(40), FUNC_PIO0);
    chip.writeUint32(PIO0 + SM0_INSTR, SET_PINS_1);
    expect(chip.gpio[40].outputValue).toBe(true);
    expect(chip.gpio[41].outputValue).toBe(false);
  });
});

/** Makes SM0 of a PIO drive all 32 of its pins: `levels` on the pins, `dirs` as output enables. */
function pioDrive(chip: RP2350, pio: number, levels: number, dirs: number) {
  const base = pioBase(pio);
  chip.writeUint32(base + SM0_PINCTRL, 32 << 20);
  chip.writeUint32(base + TXF0, dirs);
  chip.writeUint32(base + SM0_INSTR, PULL_BLOCK);
  chip.writeUint32(base + SM0_INSTR, OUT_PINDIRS_32);
  chip.writeUint32(base + TXF0, levels);
  chip.writeUint32(base + SM0_INSTR, PULL_BLOCK);
  chip.writeUint32(base + SM0_INSTR, OUT_PINS_32);
}

/** Packs a per-pin predicate for GPIO 0-47 into low and high words. */
function pinMask(chip: RP2350, fn: (pin: number) => boolean) {
  let lo = 0;
  let hi = 0;
  for (let pin = 0; pin < 48; pin++) {
    if (!fn(pin)) continue;
    if (pin < 32) lo |= 1 << pin;
    else hi |= 1 << (pin - 32);
  }
  return [hi >>> 0, lo >>> 0];
}

describe('RP2350B PIO pin handover (measured on an RP2350B board)', () => {
  it("routes each GPIO to the PIO its FUNCSEL names, using that PIO's own GPIOBASE", () => {
    const chip = new RP2350();
    // GPIO n goes to PIO0, PIO1 or PIO2 by n % 3; GPIOBASE is 16, 0 and 16.
    for (let pin = 0; pin < 48; pin++) chip.writeUint32(ctrl(pin), FUNC_PIO0 + (pin % 3));
    chip.writeUint32(PIO0 + GPIOBASE, 16);
    chip.writeUint32(pioBase(1) + GPIOBASE, 0);
    chip.writeUint32(pioBase(2) + GPIOBASE, 16);
    pioDrive(chip, 0, 0xffffffff, 0xffffffff);
    pioDrive(chip, 1, 0x00000000, 0xffffffff);
    pioDrive(chip, 2, 0xaaaaaaaa, 0xffffffff);
    const [outHi, outLo] = pinMask(chip, (pin) => chip.gpio[pin].outputValue);
    const [oeHi, oeLo] = pinMask(chip, (pin) => chip.gpio[pin].outputEnable);
    expect([outHi, outLo]).toEqual([0xa69a, 0x69a60000]);
    expect([oeHi, oeLo]).toEqual([0xb6db, 0xffff2492]);
  });

  it('lets PIO outputs reach GPIO 16-47 only with GPIOBASE 16, and GPIO 0-31 only with 0', () => {
    for (const [gpiobase, expectedHi, expectedLo] of [
      [0, 0x0000, 0xa5a5c33c],
      [16, 0xa5a5, 0xc33c0000],
    ]) {
      const chip = new RP2350();
      for (let pin = 0; pin < 48; pin++) chip.writeUint32(ctrl(pin), FUNC_PIO0);
      chip.writeUint32(PIO0 + GPIOBASE, gpiobase);
      pioDrive(chip, 0, 0xa5a5c33c, 0xffffffff);
      const [hi, lo] = pinMask(chip, (pin) => chip.gpio[pin].outputValue);
      expect([hi, lo]).toEqual([expectedHi, expectedLo]);
    }
  });

  it('reads the pad for PIO inputs whatever the pin FUNCSEL, shifted by GPIOBASE', () => {
    const lo = 0x12b45679;
    const hi = 0xa5c3;
    for (const func of [31, FUNC_SIO, FUNC_PIO0, FUNC_PIO0 + 1, FUNC_PIO0 + 2]) {
      for (const [gpiobase, expected] of [
        [0, lo],
        [16, 0xa5c312b4],
      ]) {
        const chip = new RP2350();
        for (let pin = 0; pin < 48; pin++) {
          chip.writeUint32(pad(pin), PAD_INPUT_ENABLE);
          chip.writeUint32(ctrl(pin), func);
          const level = pin < 32 ? (lo >>> pin) & 1 : (hi >>> (pin - 32)) & 1;
          chip.gpio[pin].setInputValue(level === 1);
        }
        chip.writeUint32(PIO0 + GPIOBASE, gpiobase);
        chip.writeUint32(PIO0 + SM0_SHIFTCTRL, 0);
        chip.writeUint32(PIO0 + SM0_PINCTRL, 0);
        chip.writeUint32(PIO0 + SM0_INSTR, IN_PINS_32);
        chip.writeUint32(PIO0 + SM0_INSTR, PUSH_BLOCK);
        expect(chip.readUint32(PIO0 + RXF0) >>> 0).toBe(expected >>> 0);
      }
    }
  });

  it('keeps the reserved OUTFROMPERI and OEFROMPERI bits of GPIO status at 0', () => {
    const chip = new RP2350();
    const bits = (1 << 9) | (1 << 13);
    for (const [pin, set, oeSet] of [
      [20, SIO + 0x018, SIO + 0x038],
      [40, SIO_HI_OUT_SET, SIO_HI_OE_SET],
    ]) {
      chip.writeUint32(ctrl(pin), FUNC_SIO);
      chip.writeUint32(set, 1 << (pin & 31));
      chip.writeUint32(oeSet, 1 << (pin & 31));
      const status = chip.readUint32(IO_BANK0 + 8 * pin);
      expect(status & bits).toBe(bits);
      expect(status & ((1 << 8) | (1 << 12))).toBe(0);
    }
  });

  it('puts OUTOVER at bits 13:12 and OEOVER at bits 15:14 of GPIO CTRL, and masks reserved bits', () => {
    const chip = new RP2350();
    for (const pin of [20, 40]) {
      chip.writeUint32(ctrl(pin), 0xffffffff);
      expect(chip.readUint32(ctrl(pin)) >>> 0).toBe(0x3003f01f);
      // Enable the output with OEOVER and drive it high with OUTOVER, on a pin SIO leaves idle.
      chip.writeUint32(ctrl(pin), FUNC_SIO | (3 << 12) | (3 << 14));
      expect(chip.gpio[pin].outputValue).toBe(true);
      expect(chip.gpio[pin].outputEnable).toBe(true);
      // The RP2040 position of OUTOVER (bits 9:8) does nothing on the RP2350.
      chip.writeUint32(ctrl(pin), FUNC_SIO | (3 << 8));
      expect(chip.gpio[pin].outputValue).toBe(false);
      expect(chip.gpio[pin].outputEnable).toBe(false);
    }
  });
});
