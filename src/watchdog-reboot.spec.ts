import { describe, expect, it } from 'vitest';
import { RP2350 } from './rp2350';

// A store of WATCHDOG_CTRL.TRIGGER resets the chip once the store has completed. Each
// program runs from SRAM on one core: it loads the CTRL address and the TRIGGER bit
// and stores one to the other.

const SRAM = 0x20000000;
const WATCHDOG_CTRL = 0x400d8000;
const WATCHDOG_REASON = 0x400d8008;
const REASON_FORCE = 1 << 1;
const RISCV_RESET_VECTOR = 0x7dfc;

// lui s0, 0x400d8; lui s1, 0x80000; then the store
const RISCV_SETUP = [0x8437, 0x400d, 0x04b7, 0x8000];
const RISCV_C_SW = [0xc004, 0x0001]; // c.sw s1, 0(s0); c.nop
const RISCV_SW = [0x2023, 0x0094]; // sw s1, 0(s0)
// ldr r0, [pc, #4]; ldr r1, [pc, #8]; the store (2 halfwords); literals CTRL, TRIGGER
const ARM_STR = [0x4801, 0x4902, 0x6001, 0xbf00, 0x8000, 0x400d, 0x0000, 0x8000];
const ARM_STR_W = [0x4801, 0x4902, 0xf8c0, 0x1000, 0x8000, 0x400d, 0x0000, 0x8000];

function runToReset(chip: RP2350, core: number, program: number[], resetPc: number) {
  chip.logger.warn = () => {};
  program.forEach((h, i) => chip.writeUint16(SRAM + 2 * i, h));
  chip.core[core].PC = SRAM;
  const pcs: number[] = [];
  for (let i = 0; i < 10 && pcs[pcs.length - 1] !== resetPc; i++) {
    chip.step();
    pcs.push(chip.core[core].PC);
  }
  return pcs;
}

describe('watchdog reboot through WATCHDOG_CTRL.TRIGGER', () => {
  it.each([
    ['c.sw', [...RISCV_SETUP, ...RISCV_C_SW]],
    ['sw', [...RISCV_SETUP, ...RISCV_SW]],
  ])('RISC-V %s continues at the reset vector', (_, program) => {
    const chip = new RP2350({ coreArch: 'riscv' });
    const pcs = runToReset(chip, 0, program, RISCV_RESET_VECTOR);
    // lui, lui, store: the step after the store is at the reset vector
    expect(pcs).toEqual([SRAM + 4, SRAM + 8, RISCV_RESET_VECTOR]);
  });

  it.each([
    ['str', ARM_STR],
    ['str.w', ARM_STR_W],
  ])('ARM %s continues at the bootrom reset handler', (_, program) => {
    const chip = new RP2350({ coreArch: 'arm' });
    const resetPc = chip.readUint32(0x4) & ~1;
    const pcs = runToReset(chip, 0, program, resetPc);
    expect(pcs).toEqual([SRAM + 2, SRAM + 4, resetPc]);
  });

  it('resets both cores when core 1 triggers it', () => {
    const chip = new RP2350({ coreArch: 'riscv' });
    const pcs = runToReset(chip, 1, [...RISCV_SETUP, ...RISCV_SW], RISCV_RESET_VECTOR);
    expect(pcs[pcs.length - 1]).toBe(RISCV_RESET_VECTOR);
    expect(chip.core[0].PC).toBe(RISCV_RESET_VECTOR);
  });

  it('keeps FORCE in REASON across the reboot', () => {
    const chip = new RP2350({ coreArch: 'riscv' });
    runToReset(chip, 0, [...RISCV_SETUP, ...RISCV_SW], RISCV_RESET_VECTOR);
    expect(chip.readUint32(WATCHDOG_REASON)).toBe(REASON_FORCE);
    expect(chip.readUint32(WATCHDOG_CTRL) & 0x80000000).toBe(0);
  });

  // Flash images, so the bootrom finds them again (an SRAM image's vectored boot is used up)
  it.each([
    ['riscv', './demo/riscv_flash/flash_test.hex'],
    ['arm', './demo/m33_blink/blink_simple.hex'],
  ] as const)('boots the firmware again (%s)', (coreArch, firmware) => {
    const chip = new RP2350({ coreArch, loadFirmware: firmware });
    chip.logger.warn = () => {};
    const inFirmware = () => chip.core[0].PC >>> 24 === 0x10; // running from flash
    let i = 0;
    for (; i < 5_000_000 && !inFirmware(); i++) chip.step();
    expect(inFirmware()).toBe(true);
    chip.writeUint32(WATCHDOG_CTRL, 0x80000000); // as a store from the firmware would
    chip.step();
    expect(chip.core[0].PC >>> 0).toBeLessThan(0x8000); // back in the bootrom
    for (i = 0; i < 5_000_000 && !inFirmware(); i++) chip.step();
    expect(inFirmware()).toBe(true);
  });

  it('puts the M33 PPB back to its reset state', () => {
    const chip = new RP2350({ coreArch: 'arm' });
    const st = chip.ppb!.coreState[0];
    st.vtor = 0x10000000;
    st.nvicEnabled[0] = 0xffffffff;
    st.nvicPending[1] = 1;
    st.mpuCtrl = 1;
    st.sauCtrl = 1;
    st.systickReload = 1234;
    st.systickTimer.enable = true;
    chip.writeUint32(WATCHDOG_CTRL, 0x80000000);
    chip.step();
    expect(st.vtor).toBe(0);
    expect(st.nvicEnabled[0]).toBe(0);
    expect(st.nvicPending[1]).toBe(0);
    expect(st.mpuCtrl).toBe(0);
    expect(st.sauCtrl).toBe(0);
    expect(st.systickReload).toBe(0);
    expect(st.systickTimer.enable).toBe(false);
    expect(chip.core[0].PC).toBe(chip.readUint32(0x4) & ~1);
  });
});
