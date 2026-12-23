import { describe, expect, it } from 'vitest';
import { RP2040 } from '../rp2040';
import { RP2350 } from '../rp2350';

// The expected values come from an RP2350A.
const CS = 0x00;
const FCS = 0x08;
const FIFO_REG = 0x0c;
const ATOMIC_SET = 0x2000;

const CS_EN = 1 << 0;
const CS_START_ONE = 1 << 2;
const CS_START_MANY = 1 << 3;
const CS_ERR = 1 << 9;
const CS_ERR_STICKY = 1 << 10;
const FCS_EN = 1 << 0;
const FCS_UNDER = 1 << 10;

const chips = [
  { name: 'RP2040', create: () => new RP2040(), base: 0x4004c000 },
  { name: 'RP2350', create: () => new RP2350({ coreArch: 'riscv' }), base: 0x400a0000 },
];

describe.each(chips)('$name ADC', ({ create, base }) => {
  function setup() {
    const chip = create();
    const w = (offset: number, value: number) => chip.writeUint32(base + offset, value);
    const r = (offset: number) => chip.readUint32(base + offset);
    const micros = (n: number) => chip.clock.tick(n * 1000);
    return { chip, w, r, micros };
  }

  it('goes through the round-robin channels, starting at AINSEL', () => {
    for (const [mask, ...expected] of [
      [0x00, 3, 3, 3],
      [0x01, 2, 0, 0, 0],
      [0x02, 4, 1, 1, 1],
      [0x06, 0, 1, 2, 1, 2],
      [0x06, 3, 1, 2, 1, 2],
      [0x09, 4, 0, 3, 0, 3],
      [0x11, 1, 4, 0, 4, 0],
      [0x15, 3, 4, 0, 2, 4, 0],
      [0x1f, 2, 3, 4, 0, 1, 2],
    ]) {
      const { w, r, micros } = setup();
      const channel = () => (r(CS) >> 12) & 7;
      w(CS, CS_EN | (mask << 16) | (expected[0] << 12));
      const got = [channel()];
      while (got.length < expected.length) {
        w(CS + ATOMIC_SET, CS_START_ONE);
        micros(3);
        got.push(channel());
      }
      expect([mask, ...got]).toEqual([mask, ...expected]);
    }
  });

  it('stores the samples of the round-robin channels when it runs freely', () => {
    const { chip, w, r, micros } = setup();
    for (let i = 0; i < 5; i++) chip.adc.channelValues[i] = 0x100 + i;
    w(FCS, FCS_EN);
    w(CS, CS_EN | CS_START_MANY | (0x0e << 16) | (1 << 12));
    micros(9);
    const samples = [0, 1, 2, 3].map(() => r(FIFO_REG));
    expect(samples).toEqual([0x101, 0x102, 0x103, 0x101]);
  });

  it('clears ERR_STICKY and leaves the FIFO flags alone', () => {
    const { chip, w, r } = setup();
    r(FIFO_REG); // sets UNDER
    w(CS, CS_EN);
    chip.adc.completeADCRead(0, true);
    expect(r(CS) & (CS_ERR | CS_ERR_STICKY)).toBe(CS_ERR | CS_ERR_STICKY);
    w(CS + ATOMIC_SET, CS_EN);
    expect(r(CS) & CS_ERR_STICKY).toBe(CS_ERR_STICKY);
    w(CS + ATOMIC_SET, CS_ERR_STICKY);
    expect(r(CS) & (CS_ERR | CS_ERR_STICKY)).toBe(CS_ERR);
    expect(r(FCS) & FCS_UNDER).toBe(FCS_UNDER);
  });
});
