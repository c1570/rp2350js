import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RP2350 } from '../rp2350';
import { RP2040 } from '../rp2040';

// EXECCTRL.OUT_STICKY, INLINE_OUT_EN and OUT_EN_SEL. The expected pin timelines come
// from an RP2350A: two state machines (A = SM0, B = SM1) start in the same cycle and the
// two pins they write are recorded every cycle.
const PIO0 = 0x50200000;
const SM0_EXECCTRL = 0x0cc;
const SM0_SHIFTCTRL = 0x0d0;
const SM0_PINCTRL = 0x0dc;
const SM_STRIDE = 0x18;

const NOPD = (delay: number) => 0xa042 | (delay << 8);
const SET = (value: number) => 0xe000 | value;
const SETX = (value: number) => 0xe020 | value;
const SETPINDIRS = (value: number) => 0xe080 | value;
const OUTN = (bits: number) => 0x6000 | bits;
const OUTPINDIRS = (bits: number) => 0x6080 | bits;
const SIDE = (value: number) => 0xa042 | 0x1000 | (value << 11); // optional side-set
const MOV_OSR_ONES = 0xa0eb;
const MOV_OSR_NULL = 0xa0e3;
const MOV_OSR_X = 0xa0e1;
const MOV_PINS_NOT_NULL = 0xa00b;
const JMP = (address: number) => address;

const STICKY = 1 << 17;
const INLINE_EN = 1 << 18;
const EN_SEL = (bit: number) => bit << 19;

describe.each([
  ['RP2350', () => new RP2350()],
  ['RP2040', () => new RP2040()],
] as const)('OUT_STICKY on the %s', (_name, create) => {
  let chip: RP2350 | RP2040;
  const pio = () => chip.pio[0];

  beforeEach(() => {
    chip = create();
  });

  afterEach(() => {
    for (const p of chip.pio) p.stop();
  });

  // Program A is loaded at address 0 and B at 8. Both write pins 0 and 1.
  function setup(a: number[], aExec: number, b: number[], bExec: number) {
    const block = pio();
    a.forEach((v, i) => (block.instructions[i] = v));
    b.forEach((v, i) => (block.instructions[8 + i] = v));
    const exec = [aExec, bExec];
    const start = [0, 8];
    const end = [a.length - 1, 8 + b.length - 1];
    for (let sm = 0; sm < 2; sm++) {
      const base = sm * SM_STRIDE;
      chip.writeUint32(
        PIO0 + SM0_EXECCTRL + base,
        (end[sm] << 12) | (start[sm] << 7) | (1 << 30) | exec[sm]
      );
      // side-set: 2 bits (enable and value), SET and OUT count 2, all from pin 0
      chip.writeUint32(PIO0 + SM0_PINCTRL + base, (2 << 29) | (2 << 26) | (2 << 20));
      chip.writeUint32(PIO0 + SM0_SHIFTCTRL + base, 0x3 << 18);
      block.machines[sm].pc = start[sm];
      block.machines[sm].nextPC = start[sm];
    }
    chip.writeUint32(PIO0, 0xf0); // restart both machines (this ends any sticky write)
    block.pinValuesChanged(0, 0, 2);
    block.pinDirectionsChanged(3, 0, 2);
  }

  function timeline(a: number[], aExec: number, b: number[], bExec: number, cycles = 40) {
    setup(a, aExec, b, bExec);
    chip.writeUint32(PIO0, 0x3); // both machines start in the same cycle
    let result = '';
    for (let i = 0; i < cycles; i++) {
      pio().step();
      result += String(pio().pinValues & 3);
    }
    return result;
  }

  const same = (value: number) => [NOPD(0), value, JMP(2)];

  describe('write priority', () => {
    it('lets the higher-numbered machine win a same-cycle conflict, whatever the write type', () => {
      const writes: Array<[number[], number[]]> = [
        [
          [NOPD(0), SET(1), JMP(2)],
          [NOPD(0), SET(0), JMP(10)],
        ],
        [
          [NOPD(0), SET(1), JMP(2)],
          [MOV_OSR_NULL, OUTN(1), JMP(10)],
        ],
        [
          [MOV_OSR_ONES, OUTN(1), JMP(2)],
          [NOPD(0), SET(0), JMP(10)],
        ],
        [
          [NOPD(0), SET(1), JMP(2)],
          [NOPD(0), SIDE(0), JMP(10)],
        ],
        [
          [NOPD(0), SIDE(1), JMP(2)],
          [NOPD(0), SET(0), JMP(10)],
        ],
        [
          [MOV_OSR_ONES, OUTN(1), JMP(2)],
          [NOPD(0), SIDE(0), JMP(10)],
        ],
        [
          [NOPD(0), SIDE(1), JMP(2)],
          [MOV_OSR_NULL, OUTN(1), JMP(10)],
        ],
        [
          [MOV_OSR_ONES, OUTN(1), JMP(2)],
          [MOV_OSR_NULL, OUTN(1), JMP(10)],
        ],
        [
          [NOPD(0), SIDE(1), JMP(2)],
          [NOPD(0), SIDE(0), JMP(10)],
        ],
      ];
      for (const [a, b] of writes) {
        expect(timeline(a, 0, b, 0, 12)).toMatch(/^0*$/);
        chip = create();
      }
    });
  });

  describe('without OUT_STICKY', () => {
    it('keeps the last write', () => {
      expect(timeline([MOV_OSR_ONES, OUTN(1), JMP(2)], 0, [NOPD(7), SET(0), JMP(10)], 0)).toMatch(
        /^0*1+0+$/
      );
    });

    it('keeps a side-set after the instruction', () => {
      expect(timeline([NOPD(0), SET(1), NOPD(3), SIDE(0), JMP(4)], 0, [JMP(8)], 0)).toMatch(
        /^0*1+0+$/
      );
    });
  });

  describe('with OUT_STICKY', () => {
    const bSet0 = [NOPD(7), SET(0), JMP(10)];

    it('restores the write after another machine overrides it for a cycle', () => {
      const dip = /^0*1+01+$/;
      expect(timeline([MOV_OSR_ONES, OUTN(1), JMP(2)], STICKY, bSet0, 0)).toMatch(dip);
      expect(timeline(same(SET(1)), STICKY, bSet0, 0)).toMatch(dip);
      expect(
        timeline(
          [MOV_OSR_ONES, OUTN(1), JMP(2)],
          STICKY,
          [MOV_OSR_NULL, NOPD(6), OUTN(1), JMP(11)],
          0
        )
      ).toMatch(dip);
      expect(
        timeline([MOV_OSR_ONES, OUTN(1), JMP(2)], STICKY, [NOPD(7), SIDE(0), JMP(10)], 0)
      ).toMatch(dip);
    });

    it('restores the write after its own side-set', () => {
      expect(
        timeline([MOV_OSR_ONES, OUTN(1), NOPD(3), SIDE(0), JMP(4)], STICKY, [JMP(8)], 0)
      ).toMatch(/^0*1+01+$/);
      expect(timeline([NOPD(0), SET(1), NOPD(3), SIDE(0), JMP(4)], STICKY, [JMP(8)], 0)).toMatch(
        /^0*1+01+$/
      );
    });

    it('is replaced by the most recent OUT or SET', () => {
      expect(
        timeline([MOV_OSR_ONES, OUTN(1), SET(0), JMP(3)], STICKY, [NOPD(7), SET(1), JMP(10)], 0)
      ).toMatch(/^0*10+10+$/);
    });

    it('does not make a side-set sticky', () => {
      expect(
        timeline([MOV_OSR_ONES, OUTN(1), SIDE(0), JMP(3)], STICKY, [NOPD(7), SET(1), JMP(10)], 0)
      ).toMatch(/^0*101+$/);
    });

    it('does not override a higher-numbered machine in the same cycle', () => {
      // B (SM1) is sticky and A (SM0) writes once: A's write never shows
      expect(
        timeline([NOPD(7), SET(0), JMP(2)], 0, [MOV_OSR_ONES, OUTN(1), JMP(10)], STICKY)
      ).toMatch(/^0*1+$/);
      // Both sticky: the higher-numbered machine wins
      expect(
        timeline([MOV_OSR_ONES, OUTN(1), JMP(2)], STICKY, [MOV_OSR_NULL, OUTN(1), JMP(10)], STICKY)
      ).toMatch(/^0*$/);
    });

    it('covers MOV to PINS', () => {
      expect(timeline([MOV_PINS_NOT_NULL, JMP(1)], STICKY, bSet0, 0)).toMatch(/^0*3+03+$/);
      expect(timeline([MOV_PINS_NOT_NULL, JMP(1)], 0, bSet0, 0)).toMatch(/^0*3+0+$/);
    });

    it('covers the pin directions', () => {
      const run = (a: number[], aExec: number) => {
        chip = create();
        timeline(a, aExec, [NOPD(7), SETPINDIRS(0), JMP(10)], 0, 30);
        return pio().pinDirections & 3;
      };
      expect(run([SETPINDIRS(3), JMP(1)], 0)).toBe(0);
      expect(run([SETPINDIRS(3), JMP(1)], STICKY)).toBe(3);
      expect(run([MOV_OSR_ONES, OUTPINDIRS(2), JMP(2)], STICKY)).toBe(3);
      // The latest write is a SET to the pins, so the directions are no longer sticky
      expect(run([SETPINDIRS(3), SET(1), JMP(2)], STICKY)).toBe(0);
    });
  });

  // Both measured on an RP2350A: B's one-cycle write shows for exactly one cycle
  describe('reasserting every cycle', () => {
    it('reasserts on the cycles a clock divider skips', () => {
      for (const bDelay of [0, 1, 2]) {
        chip = create();
        setup([MOV_OSR_ONES, OUTN(1), JMP(2)], STICKY, [NOPD(7), NOPD(bDelay), SET(0), JMP(11)], 0);
        chip.writeUint32(PIO0 + 0x0c8, 4 << 16); // SM0_CLKDIV: 4
        chip.writeUint32(PIO0, 0x3);
        let result = '';
        for (let i = 0; i < 40; i++) {
          chip.stepPios(1);
          result += String(pio().pinValues & 3);
        }
        expect(result).toMatch(/^0*1+01+$/);
      }
    });

    it('lets a higher-numbered machine win the cycle over a disabled sticky machine', () => {
      setup([JMP(0)], STICKY, [NOPD(7), SET(0), JMP(10)], 0);
      chip.writeUint32(PIO0 + 0x0d8, SET(1)); // SM0_INSTR: forced, A stays disabled
      chip.writeUint32(PIO0, 0x2);
      let result = '';
      for (let i = 0; i < 30; i++) {
        chip.stepPios(1);
        result += String(pio().pinValues & 3);
      }
      expect(result).toMatch(/^1+01+$/);
    });
  });

  describe('state machine control', () => {
    function stickyHigh() {
      setup([MOV_OSR_ONES, OUTN(1), JMP(2)], STICKY, [JMP(8)], 0);
      chip.writeUint32(PIO0, 0x1);
      for (let i = 0; i < 6; i++) pio().step();
      expect(pio().pinValues & 3).toBe(1);
    }
    const bWritesZero = () => {
      chip.writeUint32(PIO0 + 0x0d8 + SM_STRIDE, SET(0)); // SM1_INSTR
      pio().step();
      pio().step();
      return pio().pinValues & 3;
    };

    it('keeps asserting while the machine is disabled', () => {
      stickyHigh();
      chip.writeUint32(PIO0, 0x0);
      expect(bWritesZero()).toBe(1);
      chip.writeUint32(PIO0, 0x1);
      expect(bWritesZero()).toBe(1);
    });

    it('ends with SM_RESTART', () => {
      stickyHigh();
      chip.writeUint32(PIO0, 0x1 | 0x10); // restart while enabled
      expect(bWritesZero()).toBe(0);
    });

    it('ends with SM_RESTART of a disabled machine', () => {
      stickyHigh();
      chip.writeUint32(PIO0, 0x0);
      chip.writeUint32(PIO0, 0x10);
      expect(bWritesZero()).toBe(0);
    });

    it('is set by forced execution, also when disabled', () => {
      stickyHigh();
      chip.writeUint32(PIO0 + 0x0d8, SET(0)); // SM0_INSTR
      chip.writeUint32(PIO0 + 0x0d8 + SM_STRIDE, SET(1));
      pio().step();
      pio().step();
      expect(pio().pinValues & 3).toBe(0);
      chip.writeUint32(PIO0, 0x0);
      chip.writeUint32(PIO0 + 0x0d8, SET(1));
      chip.writeUint32(PIO0 + 0x0d8 + SM_STRIDE, SET(0));
      pio().step();
      pio().step();
      expect(pio().pinValues & 3).toBe(1);
    });

    it('keeps the chip stepping a disabled sticky machine', () => {
      stickyHigh();
      chip.writeUint32(PIO0, 0x0);
      expect(pio().machinesActive).toBe(1);
      expect(pio().stopped).toBe(false);
      chip.writeUint32(PIO0, 0x10);
      expect(pio().machinesActive).toBe(0);
      expect(pio().stopped).toBe(true);
    });

    it('keeps a disabled sticky machine from executing when the chip steps it', () => {
      setup([MOV_OSR_ONES, OUTN(1), NOPD(0), NOPD(0), NOPD(0), JMP(2)], STICKY, [JMP(8)], 0);
      chip.writeUint32(PIO0, 0x1);
      for (let i = 0; i < 3; i++) pio().step();
      chip.writeUint32(PIO0, 0x0);
      const pc = pio().machines[0].pc;
      chip.stepPios(3);
      expect(pio().machines[0].pc).toBe(pc);
      expect(pio().pinValues & 1).toBe(1);
    });
  });

  describe('INLINE_OUT_EN', () => {
    it('writes nothing when the selected data bit is 0', () => {
      // OUT_EN_SEL = 1: data bit 1 is the enable; data 01 leaves the pins at 3
      const prog = [SET(3), SETX(1), MOV_OSR_X, OUTN(2), JMP(4)];
      expect(timeline(prog, INLINE_EN | EN_SEL(1), [JMP(8)], 0)).toMatch(/^0*3+$/);
    });

    it('writes all the data bits (the enable bit too) when it is 1', () => {
      expect(
        timeline([SET(3), SETX(2), MOV_OSR_X, OUTN(2), JMP(4)], INLINE_EN | EN_SEL(1), [JMP(8)], 0)
      ).toMatch(/^0*3+2+$/);
      expect(
        timeline([SET(0), MOV_OSR_ONES, OUTN(2), JMP(3)], INLINE_EN | EN_SEL(1), [JMP(8)], 0)
      ).toMatch(/^0*3+$/);
    });

    it('selects the enable bit with OUT_EN_SEL', () => {
      expect(
        timeline([SET(3), SETX(2), MOV_OSR_X, OUTN(2), JMP(4)], INLINE_EN | EN_SEL(0), [JMP(8)], 0)
      ).toMatch(/^0*3+$/);
      expect(
        timeline([SET(3), SETX(1), MOV_OSR_X, OUTN(2), JMP(4)], INLINE_EN | EN_SEL(0), [JMP(8)], 0)
      ).toMatch(/^0*3+1+$/);
    });

    it('with OUT_STICKY ends the sticky write when the enable bit is 0', () => {
      const flags = INLINE_EN | EN_SEL(1) | STICKY;
      expect(
        timeline([MOV_OSR_ONES, OUTN(2), JMP(2)], flags, [NOPD(7), SET(0), JMP(10)], 0)
      ).toMatch(/^0*3+03+$/);
      const release = [MOV_OSR_ONES, OUTN(2), NOPD(5), SETX(1), MOV_OSR_X, OUTN(2), JMP(6)];
      // the pins keep 3 and nobody restores them: B's later write stays
      expect(timeline(release, flags, [NOPD(7), NOPD(7), NOPD(3), SET(0), JMP(11)], 0, 60)).toMatch(
        /^0*3+0+$/
      );
    });
  });
});
