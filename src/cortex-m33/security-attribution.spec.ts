import { describe, expect, it } from 'vitest';
import type { M33CoreState } from '../peripherals/ppb_rp2350';
import { testTarget } from './security-attribution';

/** State with the SAU disabled and all regions cleared. */
function sauOff(): Pick<M33CoreState, 'sauCtrl' | 'sauRegions'> {
  return {
    sauCtrl: 0,
    sauRegions: Array.from({ length: 8 }, () => ({ rbar: 0, rlar: 0 })),
  };
}

function st(
  sauCtrl: number,
  regions: Array<{ rbar: number; rlar: number }>,
): M33CoreState {
  const all = Array.from({ length: 8 }, (_, i) => regions[i] ?? { rbar: 0, rlar: 0 });
  return { sauCtrl, sauRegions: all } as M33CoreState;
}

describe('TT security attribution (RP2350B board)', () => {
  it('reports the IDAU pattern with SAU disabled', () => {
    const s = sauOff() as M33CoreState;
    expect(testTarget(s, 0x00007fe1, true)).toBe(0x02cc0000);
    expect(testTarget(s, 0x00007fff, true)).toBe(0x02cc0000);
    expect(testTarget(s, 0x0007ffff, true)).toBe(0x02cc0000);
    expect(testTarget(s, 0x0000fe00, true)).toBe(0x02cc0000);
    expect(testTarget(s, 0x00017e00, true)).toBe(0x02cc0000);
  });

  it('reports the default Secure value outside the IDAU pattern', () => {
    const s = sauOff() as M33CoreState;
    expect(testTarget(s, 0x00000000, true)).toBe(0x004c0000);
    expect(testTarget(s, 0x00008000, true)).toBe(0x004c0000);
    expect(testTarget(s, 0x00010000, true)).toBe(0x004c0000);
    expect(testTarget(s, 0x10000000, true)).toBe(0x004c0000);
    expect(testTarget(s, 0x20000000, true)).toBe(0x004c0000);
    expect(testTarget(s, 0xe000edd0, true)).toBe(0x004c0000);
  });

  it('reports SAU region 7 as the bootrom self-test expects', () => {
    // The bootrom sets region 7 to 0x4780..0x7fff (RLAR 0x7fe1) and then tests 0x7fe1.
    const s = st(1, [{ rbar: 0, rlar: 0 }, {}, {}, {}, {}, {}, {}, { rbar: 0x4780, rlar: 0x7fe1 }]);
    expect(testTarget(s, 0x00007fe1, true)).toBe(0x02ce0700);
    expect(testTarget(s, 0x00007fff, true)).toBe(0x02ce0700);
    expect(testTarget(s, 0x00007e00, true)).toBe(0x02ce0700);
    expect(testTarget(s, 0x00007f00, true)).toBe(0x02ce0700);
  });

  it('keeps the IDAU bits outside SAU region 7', () => {
    const s = st(1, [{}, {}, {}, {}, {}, {}, {}, { rbar: 0x4780, rlar: 0x7fe1 }]);
    expect(testTarget(s, 0x0000fe00, true)).toBe(0x02cc0000);
    expect(testTarget(s, 0x00008000, true)).toBe(0x004c0000);
  });

  it('clears S for a Non-secure caller', () => {
    const s = sauOff() as M33CoreState;
    expect(testTarget(s, 0x00000000, false)).toBe(0x000c0000);
    expect(testTarget(s, 0x00007fe1, false)).toBe(0x028c0000);
  });

  it('ignores disabled SAU regions', () => {
    const s = st(1, [{ rbar: 0x4780, rlar: 0x7fe0 }]);
    expect(testTarget(s, 0x00007fe1, true)).toBe(0x02cc0000);
  });

  it('reports the lowest enabled region that covers the address', () => {
    const s = st(1, [
      { rbar: 0x4000, rlar: 0x7fe1 },
      { rbar: 0x4000, rlar: 0x7fe1 },
    ]);
    const r = testTarget(s, 0x00007fe1, true);
    expect(r & 0x20000).toBe(0x20000);
    expect((r >>> 8) & 0xff).toBe(0);
  });
});
