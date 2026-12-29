import { describe, expect, it } from 'vitest';
import { RP2350 } from '../rp2350';
import { ConsoleLogger, LogLevel } from '../utils/logging';

const SRAM = 0x20000000;
const FRCE_ON = 0x40018000;
const FRCE_OFF = 0x40018004;
const DONE = 0x4001800c;
const SET = 0x2000;
const CLR = 0x3000;
const PROC0 = 1 << 23;
const PROC1 = 1 << 24;
const ALL = 0x01ffffff;
const SIO = 0xd0000000;
const TIMER1_INTF = 0x400b8044;
const TIMER1_IRQ_3 = 7;

const BRANCH_TO_SELF = { arm: 0xe7fe, riscv: 0xa001 };

/** A chip whose bootrom has run until core 1 waits for its launch; core 0 then spins in SRAM. */
function bootedChip(coreArch: 'arm' | 'riscv') {
  const chip = new RP2350({ coreArch });
  chip.logger = new ConsoleLogger(LogLevel.Error);
  // Core 1 sends a 0 before it goes to sleep
  const ready = () => fifoValid(chip) && chip.core[1].waiting;
  for (let i = 0; i < 1000 && !ready(); i++) steps(chip, 100);
  expect(ready()).toBe(true);
  chip.writeUint16(SRAM, BRANCH_TO_SELF[coreArch]);
  chip.core[0].PC = SRAM;
  chip.currentCore = 0;
  while (chip.readUint32(SIO + 0x50) & 1) chip.readUint32(SIO + 0x58);
  return chip;
}

function steps(chip: RP2350, count: number) {
  for (let i = 0; i < count; i++) chip.step();
  chip.currentCore = 0;
}

const fifoValid = (chip: RP2350) => (chip.readUint32(SIO + 0x50) & 1) !== 0;

describe.each(['arm', 'riscv'] as const)('RP2350 PSM (%s)', (coreArch) => {
  it('has the bits of all blocks, the processors included', () => {
    const chip = new RP2350({ coreArch });
    expect(chip.readUint32(DONE)).toBe(ALL);
    chip.writeUint32(FRCE_OFF, PROC1);
    expect(chip.readUint32(FRCE_OFF)).toBe(PROC1);
    expect(chip.readUint32(DONE)).toBe(ALL & ~PROC1);
    chip.writeUint32(FRCE_ON, PROC1); // without effect
    expect(chip.readUint32(DONE)).toBe(ALL & ~PROC1);
    chip.writeUint32(FRCE_OFF + CLR, PROC1);
    expect(chip.readUint32(DONE)).toBe(ALL);
  });

  // What multicore_reset_core1() of the SDK does
  it('takes core 1 through the bootrom, which sends a 0 to core 0', () => {
    const chip = bootedChip(coreArch);
    chip.writeUint32(FRCE_OFF + SET, PROC1);
    steps(chip, 1000);
    expect(fifoValid(chip)).toBe(false);
    chip.writeUint32(FRCE_OFF + CLR, PROC1);
    steps(chip, 5000);
    expect(fifoValid(chip)).toBe(true);
    expect(chip.readUint32(SIO + 0x58)).toBe(0);
    expect(chip.core[1].waiting).toBe(true);
  });

  it('stops a running core 1 and keeps it stopped through events and interrupts', () => {
    const chip = bootedChip(coreArch);
    chip.core[1].waiting = false;
    chip.core[1].PC = SRAM;
    chip.writeUint32(FRCE_OFF + SET, PROC1);
    steps(chip, 1);
    const pc = chip.core[1].PC;
    expect(pc >>> 0).toBeLessThan(0x8000);
    chip.core[0].fireSEV();
    chip.setInterrupt(TIMER1_IRQ_3, true);
    steps(chip, 100);
    expect(chip.core[1].PC).toBe(pc);
    expect(chip.core[1].getCycles()).toBeGreaterThanOrEqual(chip.core[0].getCycles());
  });

  it('leaves the time of core 0 alone', () => {
    const chip = bootedChip(coreArch);
    const cycles = chip.core[0].getCycles();
    chip.writeUint32(FRCE_OFF + SET, PROC1);
    steps(chip, 1);
    chip.writeUint32(FRCE_OFF + CLR, PROC1);
    steps(chip, 1);
    expect(chip.core[0].getCycles()).toBeGreaterThan(cycles);
    expect(chip.core[1].getCycles()).toBeGreaterThanOrEqual(cycles);
    expect(chip.core[1].getCycles() - chip.core[0].getCycles()).toBeLessThan(100);
  });

  it('resets on a pulse that is over before the step ends', () => {
    const chip = bootedChip(coreArch);
    chip.core[1].waiting = false;
    chip.core[1].PC = SRAM;
    chip.writeUint32(FRCE_OFF + SET, PROC1);
    chip.writeUint32(FRCE_OFF + CLR, PROC1);
    steps(chip, 1);
    expect(chip.core[1].PC >>> 0).toBeLessThan(0x8000);
    expect(chip.core[1].waiting).toBe(false);
  });

  it('keeps the interrupt lines that are high during the reset', () => {
    const chip = bootedChip(coreArch);
    chip.writeUint32(TIMER1_INTF, 8);
    chip.writeUint32(FRCE_OFF + SET, PROC1);
    steps(chip, 1);
    chip.writeUint32(FRCE_OFF + CLR, PROC1);
    steps(chip, 1);
    const pending = () =>
      coreArch === 'arm'
        ? (chip.ppb!.coreState[1].nvicPending[0] >>> TIMER1_IRQ_3) & 1
        : chip.riscvCore1.meipa[TIMER1_IRQ_3];
    expect(pending()).toBe(1);
    chip.writeUint32(TIMER1_INTF, 0);
    expect(pending()).toBe(0);
  });

  it('can hold core 0 while core 1 and the clock go on', () => {
    const chip = bootedChip(coreArch);
    chip.core[1].waiting = false;
    chip.core[1].PC = SRAM;
    chip.writeUint32(FRCE_OFF + SET, PROC0);
    steps(chip, 1);
    const pc = chip.core[0].PC;
    const nanos = chip.clock.nanos;
    steps(chip, 100);
    expect(chip.core[0].PC).toBe(pc);
    expect(chip.core[1].PC).toBe(SRAM);
    expect(chip.clock.nanos).toBeGreaterThan(nanos);
  });

  it('releases a held core on a reset of the chip', () => {
    const chip = bootedChip(coreArch);
    chip.writeUint32(FRCE_OFF + SET, PROC1);
    steps(chip, 1);
    chip.reset();
    expect(chip.readUint32(FRCE_OFF)).toBe(0);
    expect(chip.core[1].waiting).toBe(false);
  });

  it('restores a held core from a save state', () => {
    const chip = bootedChip(coreArch);
    chip.writeUint32(FRCE_OFF + SET, PROC1);
    steps(chip, 1);
    const state = new Uint8Array(chip.serializeSize());
    expect(chip.serialize(state, state.length)).toBe(true);
    const other = new RP2350({ coreArch });
    other.logger = new ConsoleLogger(LogLevel.Error);
    expect(other.unserialize(state, state.length)).toBe(true);
    const pc = other.core[1].PC;
    other.core[0].fireSEV();
    steps(other, 100);
    expect(other.core[1].PC).toBe(pc);
    other.writeUint32(FRCE_OFF + CLR, PROC1);
    steps(other, 5000);
    expect(fifoValid(other)).toBe(true);
  });
});
