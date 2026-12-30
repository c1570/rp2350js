import { describe, expect, it } from 'vitest';
import { RP2350 } from '../rp2350';

const PLL_SYS = 0x40050000;
const CLK_SYS_CTRL = 0x40010000 + 0x3c;
const QMI_M0_TIMING = 0x400d0000 + 0x0c;
const QMI_M0_RFMT = 0x400d0000 + 0x10;
const QMI_M0_RCMD = 0x400d0000 + 0x14;
const FLASH = 0x10000000;
const PSRAM = 0x11000000;

const timing = (clkdiv: number, rxDelay: number) => 0x60007000 | (rxDelay << 8) | clkdiv;

function setup() {
  const chip = new RP2350();
  const warnings: string[] = [];
  chip.logger.warn = (_name: string, message: string) => {
    if (message.startsWith('Flash read timing')) warnings.push(message);
  };
  /** Runs clk_sys from the PLL, with a 1200 MHz VCO. */
  const setClock = (mhz: number) => {
    const postdiv = 1200 / mhz;
    const postdiv2 = postdiv > 7 ? 2 : 1;
    chip.writeUint32(CLK_SYS_CTRL, 0);
    chip.writeUint32(PLL_SYS + 0x8, 100);
    chip.writeUint32(PLL_SYS + 0xc, ((postdiv / postdiv2) << 16) | (postdiv2 << 12));
    chip.writeUint32(PLL_SYS + 0x4, 0);
    chip.writeUint32(CLK_SYS_CTRL, 1);
    expect(chip.clkSys).toBe(mhz * 1e6);
  };
  // Quad I/O fast read
  chip.writeUint32(QMI_M0_RFMT, 0x000492a8);
  chip.writeUint32(QMI_M0_RCMD, 0xeb);
  return { chip, warnings, setClock };
}

describe('RP2350 flash read timing warning', () => {
  it.each([
    [150, 2, 2, false], // SDK
    [150, 3, 2, false], // boot ROM
    [400, 3, 2, true], // boot ROM timing kept at 400 MHz: wrong data on a Pico 2
    [400, 6, 4, false],
    [400, 4, 3, false],
    [300, 2, 4, true], // SCK 150 MHz
  ])('clk_sys %i MHz, CLKDIV %i, RXDELAY %i: %s', (mhz, clkdiv, rxDelay, warns) => {
    const { chip, warnings, setClock } = setup();
    setClock(mhz);
    chip.writeUint32(QMI_M0_TIMING, timing(clkdiv, rxDelay));
    chip.readUint32(FLASH);
    expect(warnings.length).toBe(warns ? 1 : 0);
  });

  it('warns about a 03h read above 50 MHz', () => {
    const { chip, warnings, setClock } = setup();
    setClock(150);
    chip.writeUint32(QMI_M0_RFMT, 0x1000);
    chip.writeUint32(QMI_M0_RCMD, 0x03);
    chip.writeUint32(QMI_M0_TIMING, timing(3, 2));
    chip.readUint32(FLASH);
    expect(warnings).toEqual([]);
    chip.writeUint32(QMI_M0_TIMING, timing(2, 2));
    chip.readUint32(FLASH);
    expect(warnings.length).toBe(1);
    expect(warnings[0]).toContain('03h');
  });

  it('checks when the clock changes after the QMI setup', () => {
    const { chip, warnings, setClock } = setup();
    chip.writeUint32(QMI_M0_TIMING, timing(3, 2));
    chip.readUint8(FLASH);
    expect(warnings).toEqual([]);
    setClock(400);
    chip.readUint8(FLASH);
    expect(warnings.length).toBe(1);
  });

  it('only looks at the setup the flash is read with', () => {
    const { chip, warnings, setClock } = setup();
    chip.writeUint32(QMI_M0_TIMING, timing(3, 2));
    setClock(400);
    chip.readUint32(PSRAM);
    chip.writeUint32(QMI_M0_TIMING, timing(6, 4));
    chip.readUint32(FLASH);
    expect(warnings).toEqual([]);
  });

  it('warns once per setup, also when firmware changes it back and forth', () => {
    const { chip, warnings, setClock } = setup();
    setClock(400);
    for (let i = 0; i < 3; i++) {
      chip.writeUint32(QMI_M0_TIMING, timing(3, 2));
      chip.readUint16(FLASH);
      chip.readUint16(FLASH + 2);
      chip.writeUint32(QMI_M0_TIMING, timing(12, 2));
      chip.readUint16(FLASH);
    }
    expect(warnings.length).toBe(1);
  });

  it('checks instruction fetches', () => {
    const { chip, warnings, setClock } = setup();
    chip.flash32[0] = 0x00100093; // addi x1, x0, 1
    chip.writeUint32(QMI_M0_TIMING, timing(3, 2));
    setClock(400);
    chip.core0.pc = FLASH;
    chip.core0.executeInstruction();
    expect(warnings.length).toBe(1);
  });
});
