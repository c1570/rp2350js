import { describe, expect, it } from 'vitest';
import { RP2040 } from '../rp2040';
import { RP2350 } from '../rp2350';

const TIMER0 = 0x400b0000;
const TIMER1 = 0x400b8000;
const TIMEHR = 0x08;
const TIMELR = 0x0c;
const ALARM0 = 0x10;
const ALARM1 = 0x14;
const ARMED = 0x20;
const TIMERAWH = 0x24;
const TIMERAWL = 0x28;
const SOURCE = 0x38;
const INTR = 0x3c;
const INTE = 0x40;
const ATOMIC_SET = 0x2000;
const ATOMIC_CLEAR = 0x3000;

const CLOCKS = 0x40010000;
const CLK_SYS_DIV = 0x40;

function setup() {
  const chip = new RP2350({ coreArch: 'arm' });
  const read = (reg: number, timer = TIMER0) => chip.readUint32(timer + reg) >>> 0;
  const write = (reg: number, value: number, timer = TIMER0) =>
    chip.writeUint32(timer + reg, value >>> 0);
  const tick = (micros: number) => chip.clock.tick(micros * 1000);
  return { chip, read, write, tick };
}

// clk_sys as the CLOCKS registers have it, at half that rate.
function halveClkSys(chip: RP2350) {
  chip.writeUint32(CLOCKS + CLK_SYS_DIV, 2 << 16);
}

describe('RP2350 TIMER SOURCE', () => {
  it('reads 0 after power-on and only bit 0 is writable', () => {
    const { read, write } = setup();
    expect(read(SOURCE)).toBe(0);
    write(SOURCE, 0xffffffff);
    expect(read(SOURCE)).toBe(1);
    write(ATOMIC_CLEAR + SOURCE, 1);
    expect(read(SOURCE)).toBe(0);
    write(ATOMIC_SET + SOURCE, 1);
    expect(read(SOURCE)).toBe(1);
  });

  it('counts clk_sys cycles, and carries on from its value in both directions', () => {
    const { chip, read, write, tick } = setup();
    expect(chip.clkSys).toBe(150e6);
    tick(1000);
    expect(read(TIMERAWL)).toBe(1000);
    write(SOURCE, 1);
    expect(read(TIMERAWL)).toBe(1000);
    tick(100_000);
    expect(read(TIMERAWL)).toBe(1000 + 15_000_000);
    write(SOURCE, 0);
    expect(read(TIMERAWL)).toBe(1000 + 15_000_000);
    tick(500);
    expect(read(TIMERAWL)).toBe(1500 + 15_000_000);
    write(SOURCE, 1);
    tick(1);
    expect(read(TIMERAWL)).toBe(1650 + 15_000_000);
  });

  it('keeps TIMER0 and TIMER1 independent', () => {
    const { read, write, tick } = setup();
    write(SOURCE, 1, TIMER1);
    tick(10);
    expect(read(SOURCE)).toBe(0);
    expect(read(TIMERAWL)).toBe(10);
    expect(read(TIMERAWL, TIMER1)).toBe(1500);
  });

  it('has a 64 bit count, read through TIMELR/TIMEHR and TIMERAWH/TIMERAWL', () => {
    const { read, write, tick } = setup();
    write(SOURCE, 1);
    tick(100e6); // 100 s: 15e9 cycles
    const expected = 15_000_000_000;
    expect(read(TIMERAWH)).toBe(3);
    expect(read(TIMERAWL)).toBe(expected % 2 ** 32);
    expect(read(TIMELR)).toBe(expected % 2 ** 32);
    expect(read(TIMEHR)).toBe(3);
    tick(1);
    expect(read(TIMERAWL)).toBe((expected + 150) % 2 ** 32);
  });

  it('carries on across a change of clk_sys', () => {
    const { chip, read, write, tick } = setup();
    chip.clocks.writeUint32(CLK_SYS_DIV, 1 << 16);
    write(SOURCE, 1);
    tick(1000);
    const before = read(TIMERAWL);
    const oldHz = chip.clkSys;
    halveClkSys(chip);
    expect(chip.clkSys).not.toBe(oldHz);
    expect(read(TIMERAWL)).toBe(before);
    tick(1000);
    expect(read(TIMERAWL) - before).toBe(Math.floor(chip.clkSys / 1000));
  });

  it('raises the alarm IRQ when the cycle count reaches the target', () => {
    const { chip, read, write, tick } = setup();
    write(SOURCE, 1);
    write(INTE, 1);
    write(ALARM0, 1500);
    tick(9);
    expect(read(ARMED)).toBe(1);
    expect(read(INTR)).toBe(0);
    tick(1);
    expect(read(ARMED)).toBe(0);
    expect(read(INTR)).toBe(1);
    expect(chip.core[0].pendingInterrupts !== 0 || chip.core[1].pendingInterrupts !== 0).toBe(true);
  });

  it('matches an alarm target across the 32 bit wrap', () => {
    const { read, write, tick } = setup();
    write(SOURCE, 1);
    tick(28e6); // 4.2e9 cycles
    const target = (read(TIMERAWL) + 200_000_000) % 2 ** 32;
    expect(target).toBeLessThan(200_000_000);
    write(ALARM0, target);
    tick(200_000_000 / 150 - 1);
    expect(read(ARMED)).toBe(1);
    tick(1);
    expect(read(ARMED)).toBe(0);
    expect(read(TIMERAWL) - target).toBeLessThanOrEqual(150);
  });

  it('reschedules armed alarms when the source changes', () => {
    const { read, write, tick } = setup();
    write(ALARM0, 20_000_000);
    write(ALARM1, 30_000_000);
    tick(1000);
    write(SOURCE, 1);
    // 19,999,000 counts at 150 per microsecond
    tick(133_326);
    expect(read(ARMED)).toBe(3);
    tick(1);
    expect(read(ARMED)).toBe(2);
    write(SOURCE, 0);
    const left = 30_000_000 - read(TIMERAWL);
    tick(left - 1);
    expect(read(ARMED)).toBe(2);
    tick(1);
    expect(read(ARMED)).toBe(0);
  });

  it('reschedules armed alarms when clk_sys changes', () => {
    const { chip, read, write, tick } = setup();
    chip.clocks.writeUint32(CLK_SYS_DIV, 1 << 16);
    write(SOURCE, 1);
    write(ALARM0, chip.clkSys); // one second ahead
    tick(500_000);
    halveClkSys(chip);
    tick(999_000);
    expect(read(ARMED)).toBe(1);
    tick(2000);
    expect(read(ARMED)).toBe(0);
  });

  it('returns to the tick on a chip reset, keeping the count', () => {
    const { chip, read, write, tick } = setup();
    write(SOURCE, 1);
    tick(10);
    chip.reset();
    expect(read(SOURCE)).toBe(0);
    expect(read(TIMERAWL)).toBe(1500);
    tick(5);
    expect(read(TIMERAWL)).toBe(1505);
  });

  it('survives a save and restore on clk_sys with an armed alarm', () => {
    const { chip, read, write, tick } = setup();
    write(SOURCE, 1);
    tick(100);
    write(ALARM0, 150_000);
    const state = new Uint8Array(chip.serializeSize());
    expect(chip.serialize(state, state.length)).toBe(true);
    const restored = setup();
    expect(restored.chip.unserialize(state, state.length)).toBe(true);
    expect(restored.read(SOURCE)).toBe(1);
    expect(restored.read(TIMERAWL)).toBe(15_000);
    restored.tick(899);
    expect(restored.read(ARMED)).toBe(1);
    restored.tick(1);
    expect(restored.read(ARMED)).toBe(0);
    expect(restored.read(INTR)).toBe(1);
  });

  it('does not exist on the RP2040, where 0x38 is INTE', () => {
    const chip = new RP2040();
    const TIMER = 0x40054000;
    chip.writeUint32(TIMER + SOURCE, 0xf);
    expect(chip.readUint32(TIMER + SOURCE)).toBe(0xf);
    chip.clock.tick(10_000);
    expect(chip.readUint32(TIMER + TIMERAWL)).toBe(10);
  });
});
