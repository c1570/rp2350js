import { describe, expect, it } from 'vitest';
import { RP2350 } from './rp2350';
import { IRQ2350 } from './irq_rp2350';

const SECURE = 0xd0000000;
const NON_SECURE = 0xd0020000;
const OUT_SET = 0x180;
const OUT_CLR = 0x184;
const IN_SET = 0x188;
const IN_CLR = 0x18c;

// Behaviour measured on an RP2350A: the secure bank raises SIO_IRQ_BELL and the
// non-secure bank SIO_IRQ_BELL_NS, on the core that holds the flags.
function setup() {
  const chip = new RP2350({ coreArch: 'arm' });
  const pending = (core: number, irq: number) => {
    const st = (chip.core[core] as any).ppb();
    return (st.nvicPending[irq >> 5] & (1 << (irq & 31))) !== 0;
  };
  return { chip, pending };
}

describe('SIO doorbells', () => {
  it('posts to the other core and reads the posted flags back', () => {
    const { chip } = setup();
    chip.currentCore = 0;
    chip.writeUint32(SECURE + OUT_SET, 0x1ff);
    expect(chip.readUint32(SECURE + OUT_SET)).toBe(0xff);
    expect(chip.readUint32(SECURE + OUT_CLR)).toBe(0xff);
    expect(chip.readUint32(SECURE + IN_SET)).toBe(0);
    chip.currentCore = 1;
    expect(chip.readUint32(SECURE + IN_SET)).toBe(0xff);
    expect(chip.readUint32(SECURE + IN_CLR)).toBe(0xff);
    chip.writeUint32(SECURE + IN_CLR, 0x0f);
    chip.currentCore = 0;
    expect(chip.readUint32(SECURE + OUT_SET)).toBe(0xf0);
    chip.writeUint32(SECURE + OUT_CLR, 0x30);
    expect(chip.readUint32(SECURE + OUT_SET)).toBe(0xc0);
  });

  it('keeps the secure and non-secure banks apart', () => {
    const { chip } = setup();
    chip.currentCore = 0;
    chip.writeUint32(NON_SECURE + OUT_SET, 0x30);
    expect(chip.readUint32(SECURE + OUT_SET)).toBe(0);
    expect(chip.readUint32(NON_SECURE + OUT_SET)).toBe(0x30);
  });

  it('lets a core raise its own doorbell with IN_SET', () => {
    const { chip } = setup();
    chip.currentCore = 0;
    chip.writeUint32(SECURE + IN_SET, 0x44);
    expect(chip.readUint32(SECURE + IN_SET)).toBe(0x44);
    expect(chip.readUint32(SECURE + OUT_SET)).toBe(0);
    chip.writeUint32(SECURE + IN_CLR, 0x04);
    expect(chip.readUint32(SECURE + IN_SET)).toBe(0x40);
  });

  it('asserts the bank interrupt on the receiving core while a flag is set', () => {
    const { chip, pending } = setup();
    chip.currentCore = 0;
    chip.writeUint32(SECURE + OUT_SET, 1);
    expect(pending(1, IRQ2350.SIO_IRQ_BELL)).toBe(true);
    expect(pending(1, IRQ2350.SIO_IRQ_BELL_NS)).toBe(false);
    expect(pending(0, IRQ2350.SIO_IRQ_BELL)).toBe(false);
    chip.writeUint32(NON_SECURE + OUT_SET, 1);
    expect(pending(1, IRQ2350.SIO_IRQ_BELL_NS)).toBe(true);
    chip.currentCore = 1;
    chip.writeUint32(SECURE + IN_CLR, 1);
    expect(pending(1, IRQ2350.SIO_IRQ_BELL)).toBe(false);
    expect(pending(1, IRQ2350.SIO_IRQ_BELL_NS)).toBe(true);
  });
});
