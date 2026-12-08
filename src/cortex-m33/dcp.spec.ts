import { describe, expect, it } from 'vitest';
import { RP2350 } from '../rp2350';

// Drives the DCP one instruction at a time, using the encodings from pico-sdk's
// hardware_dcp/dcp_instr.inc.S, and does the CPU side of the canned sequences
// (dcp_canned.inc.S) in BigInt arithmetic. Division and square root are covered by the
// test/m33_dcp check firmware, which runs the real sequences.

const SRAM = 0x20000000;

function setup() {
  const chip = new RP2350({ coreArch: 'arm' });
  const core = chip.armCore0;
  chip.currentCore = 0;
  chip.writeUint32(0xe000ed08, SRAM);
  chip.writeUint32(0xe000ed88, 0x00ffcf03); // CPACR: CP0/4/5/7 and CP10/11
  const exec = (hw0: number, hw1: number) => {
    chip.writeUint16(SRAM, hw0);
    chip.writeUint16(SRAM + 2, hw1);
    core.PC = SRAM;
    core.executeInstruction();
  };
  const r = core.regs.r;
  const mcrr = (opc1: number, CRm: number, lo: number, hi: number, coproc = 4) => {
    r[0] = lo;
    r[1] = hi;
    exec(0xec41, (coproc << 8) | (opc1 << 4) | CRm);
  };
  const mrrc = (opc1: number, CRm: number, peek = false): [number, number] => {
    exec(peek ? 0xfc51 : 0xec51, 0x0400 | (opc1 << 4) | CRm);
    return [r[0] >>> 0, r[1] >>> 0];
  };
  const mrc = (CRm: number, opc2: number, peek = false, coproc = 4): number => {
    exec(peek ? 0xfe10 : 0xee10, (coproc << 8) | 0x10 | (opc2 << 5) | CRm);
    return r[0] >>> 0;
  };
  const cdp = (opc1: number, CRm: number, opc2: number) => {
    exec(0xee00 | (opc1 << 4), 0x0400 | (opc2 << 5) | CRm);
  };
  const ops = {
    INIT: () => cdp(0, 0, 0),
    ADD0: () => cdp(0, 1, 0),
    ADD1: () => cdp(1, 1, 0),
    SUB1: () => cdp(1, 1, 1),
    SQR0: () => cdp(2, 1, 0),
    NRDF: () => cdp(8, 2, 1),
    NRDD: () => cdp(8, 0, 1),
    NTDC: () => cdp(8, 0, 2),
    NRDC: () => cdp(8, 0, 3),
    WXMD: (lo: number, hi: number) => mcrr(0, 0, lo, hi),
    WYMD: (lo: number, hi: number) => mcrr(0, 1, lo, hi),
    WEFD: (lo: number, hi: number) => mcrr(0, 2, lo, hi),
    WXUP: (lo: number, hi: number) => mcrr(1, 0, lo, hi),
    WYUP: (lo: number, hi: number) => mcrr(1, 1, lo, hi),
    WXYU: (x: number, y: number) => mcrr(1, 2, x, y),
    WXMS: (lo: number, hi: number) => mcrr(2, 0, lo, hi),
    WXMO: (lo: number, hi: number) => mcrr(3, 0, lo, hi),
    WXUC: (n: number) => mcrr(6, 0, n, n),
    WXIC: (n: number) => mcrr(7, 0, n, n),
    WXDC: (lo: number, hi: number) => mcrr(8, 0, lo, hi),
    WXFC: (x: number) => mcrr(9, 2, x, x),
    WXFM: (lo: number, hi: number) => mcrr(10, 0, lo, hi),
    RXVD: () => mrc(0, 0),
    RCMP: () => mrc(0, 1),
    PCMP: () => mrc(0, 1, true),
    RDFA: () => mrc(2, 0),
    RDFS: () => mrc(2, 1),
    RDFM: () => mrc(2, 2),
    RDFG: () => mrc(2, 5),
    RDIC: () => mrc(3, 0),
    RDUC: () => mrc(3, 1),
    PXMD: () => mrrc(0, 8, true),
    PYMD: () => mrrc(0, 9, true),
    PEFD: () => mrrc(0, 10, true),
    RXMS: (s: number) => mrrc(s, 4),
    RYMS: (s: number) => mrrc(s, 5),
    RXYH: () => mrrc(1, 1),
    RYMR: () => mrrc(2, 1),
    RXMQ: () => mrrc(3, 1),
    RDDA: () => mrrc(1, 0),
    RDDS: () => mrrc(3, 0),
    RDDM: () => mrrc(5, 0),
    RDDG: () => mrrc(11, 0),
  };
  return { chip, core, ops, mcrr, mrc };
}

type Ops = ReturnType<typeof setup>['ops'];

const f64 = new Float64Array(1);
const f64w = new Uint32Array(f64.buffer);
const f32 = new Float32Array(1);
const f32w = new Uint32Array(f32.buffer);

function dWords(d: number): [number, number] {
  f64[0] = d;
  return [f64w[0], f64w[1]];
}
function dValue([lo, hi]: [number, number]): number {
  f64w[0] = lo;
  f64w[1] = hi;
  return f64[0];
}
function fWord(x: number): number {
  f32[0] = x;
  return f32w[0];
}
function fValue(w: number): number {
  f32w[0] = w;
  return f32[0];
}

const u64 = ([lo, hi]: [number, number]) => (BigInt(hi >>> 0) << 32n) | BigInt(lo >>> 0);
const lo32 = (v: bigint) => Number(v & 0xffffffffn);
const hi32 = (v: bigint) => Number((v >> 32n) & 0xffffffffn);

function dadd(ops: Ops, a: number, b: number) {
  ops.WXUP(...dWords(a));
  ops.WYUP(...dWords(b));
  ops.ADD0();
  ops.ADD1();
  ops.NRDD();
  return dValue(ops.RDDA());
}

function dsub(ops: Ops, a: number, b: number) {
  ops.WXUP(...dWords(a));
  ops.WYUP(...dWords(b));
  ops.ADD0();
  ops.SUB1();
  ops.NRDD();
  return dValue(ops.RDDS());
}

function dmul(ops: Ops, a: number, b: number) {
  ops.WXUP(...dWords(a));
  ops.WYUP(...dWords(b));
  const product = u64(ops.RXMS(0)) * u64(ops.RYMS(0));
  ops.WXMS(lo32(product), hi32(product));
  ops.WXMO(lo32(product >> 64n), hi32(product >> 64n));
  ops.NRDD();
  return dValue(ops.RDDM());
}

function fadd(ops: Ops, a: number, b: number) {
  ops.WXYU(fWord(a), fWord(b));
  ops.ADD0();
  ops.ADD1();
  ops.NRDF();
  return fValue(ops.RDFA());
}

function fmul(ops: Ops, a: number, b: number) {
  ops.WXYU(fWord(a), fWord(b));
  const [x, y] = ops.RXYH();
  const product = BigInt(x) * BigInt(y);
  ops.WXFM(lo32(product), hi32(product));
  ops.NRDF();
  return fValue(ops.RDFM());
}

/** A random finite double with a moderate exponent, so neither results nor operands are denormal. */
function randomDouble(rand: () => number, expRange = 200): number {
  const hi =
    ((rand() * 0x100000) >>> 0) | ((((rand() * expRange) | 0) + 1023 - expRange / 2) << 20);
  const sign = rand() < 0.5 ? 0x80000000 : 0;
  return dValue([(rand() * 0x100000000) >>> 0, (hi | sign) >>> 0]);
}

function lcg(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

describe('DCP (CP4/CP5)', () => {
  it('adds, subtracts and multiplies doubles with correct rounding', () => {
    const { ops } = setup();
    const rand = lcg(1);
    for (let i = 0; i < 2000; i++) {
      const a = randomDouble(rand);
      // Mix in operands of nearby magnitude so cancellation paths are exercised
      const b = i % 3 === 0 ? a * (1 + (rand() - 0.5) * 1e-12) : randomDouble(rand);
      expect(dadd(ops, a, b)).toBe(a + b);
      expect(dsub(ops, a, b)).toBe(a - b);
      expect(dmul(ops, a, b)).toBe(a * b);
    }
  });

  it('adds and multiplies singles with correct rounding', () => {
    const { ops } = setup();
    const rand = lcg(2);
    for (let i = 0; i < 2000; i++) {
      const a = Math.fround((rand() - 0.5) * 2 ** ((rand() * 40 - 20) | 0));
      const b = Math.fround((rand() - 0.5) * 2 ** ((rand() * 40 - 20) | 0));
      expect(fadd(ops, a, b)).toBe(Math.fround(a + b));
      expect(fmul(ops, a, b)).toBe(Math.fround(a * b));
    }
  });

  it('handles zeros, infinities and NaNs in addition and multiplication', () => {
    const { ops } = setup();
    expect(Object.is(dadd(ops, -0, -0), -0)).toBe(true);
    expect(Object.is(dadd(ops, -0, 0), 0)).toBe(true);
    expect(Object.is(dsub(ops, 1.5, 1.5), 0)).toBe(true);
    expect(dadd(ops, 0, -2.5)).toBe(-2.5);
    expect(dadd(ops, 3, 0)).toBe(3);
    expect(dadd(ops, Infinity, 1)).toBe(Infinity);
    expect(dadd(ops, Infinity, -Infinity)).toBeNaN();
    expect(dsub(ops, -Infinity, -Infinity)).toBeNaN();
    expect(dadd(ops, NaN, 1)).toBeNaN();
    expect(dmul(ops, Infinity, 0)).toBeNaN();
    expect(dmul(ops, -Infinity, 2)).toBe(-Infinity);
    expect(Object.is(dmul(ops, -0, 2), -0)).toBe(true);
    expect(dmul(ops, 1e300, 1e300)).toBe(Infinity);
    // Results below the normal range flush to zero
    expect(Object.is(dmul(ops, -1e-300, 1e-300), -0)).toBe(true);
    // Denormal operands are treated as zero
    expect(dadd(ops, 5e-324, 1e-320)).toBe(0);
    expect(dValue(dWords(NaN))).toBeNaN();
  });

  it('returns the default NaN', () => {
    const { ops } = setup();
    ops.WXUP(...dWords(Infinity));
    ops.WYUP(...dWords(-Infinity));
    ops.ADD0();
    ops.ADD1();
    ops.NRDD();
    expect(ops.RDDA()).toEqual([0, 0xfff80000]);
  });

  it('converts between integers, singles and doubles', () => {
    const { ops } = setup();
    const i2d = (n: number) => {
      ops.WXIC(n);
      ops.ADD0();
      ops.SUB1();
      ops.NRDD();
      return dValue(ops.RDDS());
    };
    const ui2d = (n: number) => {
      ops.WXUC(n);
      ops.ADD0();
      ops.SUB1();
      ops.NRDD();
      return dValue(ops.RDDS());
    };
    const i2f = (n: number) => {
      ops.WXIC(n);
      ops.ADD0();
      ops.SUB1();
      ops.NRDF();
      return fValue(ops.RDFS());
    };
    for (const n of [0, 1, -1, 42, -42, 0x7fffffff, -0x80000000, 123456789, -987654321]) {
      expect(Object.is(i2d(n), n === 0 ? 0 : n)).toBe(true);
      expect(i2f(n)).toBe(Math.fround(n));
    }
    for (const n of [0, 1, 0x80000000, 0xffffffff, 0xdeadbeef]) {
      expect(ui2d(n)).toBe(n);
    }
    // 2^24 + 1 is a halfway case for single precision and rounds to even
    expect(i2f(16777217)).toBe(16777216);
    expect(i2f(16777219)).toBe(16777220);

    const d2i = (d: number, round = false) => {
      ops.WXDC(...dWords(d));
      ops.ADD0();
      ops.ADD1();
      if (round) ops.NRDC();
      else ops.NTDC();
      return ops.RDIC() | 0;
    };
    const d2ui = (d: number) => {
      ops.WXDC(...dWords(d));
      ops.ADD0();
      ops.ADD1();
      ops.NTDC();
      return ops.RDUC();
    };
    expect(d2i(2.9)).toBe(2);
    expect(d2i(-2.9)).toBe(-2);
    expect(d2i(-0.5)).toBe(0);
    expect(d2i(3e9)).toBe(0x7fffffff);
    expect(d2i(-3e9)).toBe(-0x80000000);
    expect(d2i(-2147483648)).toBe(-0x80000000);
    expect(d2i(-2147483648.5)).toBe(-0x80000000);
    expect(d2i(Infinity)).toBe(0x7fffffff);
    expect(d2i(-Infinity)).toBe(-0x80000000);
    expect(d2i(NaN)).toBe(0x7fffffff);
    expect(d2i(1e-310)).toBe(0);
    expect(d2i(2.5, true)).toBe(2);
    expect(d2i(3.5, true)).toBe(4);
    expect(d2i(-2.5, true)).toBe(-2);
    expect(d2i(2.5000001, true)).toBe(3);
    expect(d2ui(5e9)).toBe(0xffffffff);
    expect(d2ui(4294967295.9)).toBe(0xffffffff);
    expect(d2ui(-1)).toBe(0);
    expect(d2ui(NaN)).toBe(0xffffffff);
    expect(d2ui(123.75)).toBe(123);

    ops.WXFC(fWord(-7.75));
    ops.ADD0();
    ops.ADD1();
    ops.NTDC();
    expect(ops.RDIC() | 0).toBe(-7);

    ops.WXYU(fWord(0.1), fWord(0.1));
    ops.NRDD();
    expect(dValue(ops.RDDG())).toBe(Math.fround(0.1));

    ops.WXUP(...dWords(0.1));
    ops.NRDF();
    expect(fValue(ops.RDFG())).toBe(Math.fround(0.1));
    ops.WXUP(...dWords(1e300));
    ops.NRDF();
    expect(fValue(ops.RDFG())).toBe(Infinity);
  });

  it('compares like __aeabi_cdcmple', () => {
    const { ops } = setup();
    const cmp = (a: number, b: number) => {
      ops.WXUP(...dWords(a));
      ops.WYUP(...dWords(b));
      ops.ADD0();
      return ops.RCMP() >>> 28;
    };
    const N = 8;
    const Z = 4;
    const C = 2;
    const V = 1;
    expect(cmp(1, 2)).toBe(N);
    expect(cmp(2, 1)).toBe(N | C);
    expect(cmp(2, 2)).toBe(N | Z | C);
    expect(cmp(-0, 0)).toBe(N | Z | C);
    expect(cmp(-1, -2)).toBe(N | C);
    expect(cmp(-3, 2)).toBe(N);
    expect(cmp(Infinity, 1e308)).toBe(N | C);
    expect(cmp(-Infinity, -Infinity)).toBe(N | Z | C);
    expect(cmp(NaN, 1)).toBe(N | V);
  });

  it('classifies operands through RXVD and REFD', () => {
    const { ops } = setup();
    const classify = (d: number) => {
      ops.WXUP(...dWords(d));
      return ops.RXVD() >>> 28;
    };
    expect(classify(1)).toBe(0);
    expect(classify(-1)).toBe(8);
    expect(classify(-0)).toBe(8 | 4);
    expect(classify(Infinity)).toBe(2);
    expect(classify(NaN)).toBe(1);

    // fma reads the flags of both operands with PEFD and tests 0x70000000
    ops.WXUP(...dWords(2));
    ops.WYUP(...dWords(0));
    const [xf, yf] = ops.PEFD();
    expect(xf & 0x70000000).toBe(0);
    expect(yf & 0x70000000).not.toBe(0);
  });

  it('tracks the engaged flag and saves and restores mid-sequence state', () => {
    const { ops } = setup();
    expect(ops.PCMP() >>> 31).toBe(0);
    const [aLo, aHi] = dWords(1.25);
    const [bLo, bHi] = dWords(-3.5e-3);
    ops.WXUP(aLo, aHi);
    ops.WYUP(bLo, bHi);
    ops.ADD0();
    expect(ops.PCMP() >>> 31).toBe(1);

    // An interrupt handler saves the state, runs its own operation and restores it
    const saved = [...ops.PXMD(), ...ops.PYMD(), ...ops.PEFD()];
    expect(dmul(ops, 3, 7)).toBe(21);
    expect(ops.PCMP() >>> 31).toBe(0);
    ops.WXMD(saved[0], saved[1]);
    ops.WYMD(saved[2], saved[3]);
    ops.WEFD(saved[4], saved[5]);
    expect(ops.PCMP() >>> 31).toBe(1);

    ops.ADD1();
    ops.NRDD();
    expect(dValue(ops.RDDA())).toBe(1.25 + -3.5e-3);
    expect(ops.PCMP() >>> 31).toBe(0);
  });

  it('propagates NaN payloads and returns the default NaN for invalid operations', () => {
    const { ops } = setup();
    const words = (bits: bigint): [number, number] => [
      Number(bits & 0xffffffffn),
      Number(bits >> 32n),
    ];
    const add = (x: bigint, y: bigint, subtract = false) => {
      ops.WXUP(...words(x));
      ops.WYUP(...words(y));
      ops.ADD0();
      if (subtract) ops.SUB1();
      else ops.ADD1();
      ops.NRDD();
      return u64(subtract ? ops.RDDS() : ops.RDDA());
    };
    const mul = (x: bigint, y: bigint) => {
      ops.WXUP(...words(x));
      ops.WYUP(...words(y));
      const product = u64(ops.RXMS(0)) * u64(ops.RYMS(0));
      ops.WXMS(lo32(product), hi32(product));
      ops.WXMO(lo32(product >> 64n), hi32(product >> 64n));
      ops.NRDD();
      return u64(ops.RDDM());
    };
    const signalling = 0x7ff0000000000001n;
    const negativeQuiet = 0xfff8000000000001n;
    const one = 0x3ff0000000000000n;
    // The payload is kept and an X NaN wins over a Y NaN; subtraction and multiplication
    // leave the sign alone
    expect(add(signalling, negativeQuiet)).toBe(0x7ff8000000000001n);
    expect(add(one, negativeQuiet, true)).toBe(negativeQuiet);
    expect(mul(negativeQuiet, 0xc008000000000000n)).toBe(negativeQuiet);
    // Invalid operations give the NaN with the sign bit set
    expect(mul(0x7ff0000000000000n, 0n)).toBe(0xfff8000000000000n);
    expect(add(0x7ff0000000000000n, 0xfff0000000000000n)).toBe(0xfff8000000000000n);
  });

  it('reproduces the register formats measured on an RP2350A', () => {
    const { ops } = setup();
    const peek = () => [ops.PXMD(), ops.PYMD(), ops.PEFD()];

    // RXVD: flags in bits 31:28, version in the low bits
    ops.WXUP(...dWords(1));
    expect(ops.RXVD()).toBe(0x00000004);
    ops.WXUP(...dWords(-0));
    expect(ops.RXVD()).toBe(0xc0000004);

    // Unpacked exponents carry a bias of 0x3c00; zero and infinity have their own encodings
    ops.WXUP(...dWords(1));
    ops.WYUP(...dWords(0));
    const [xm, ym, efd] = peek();
    expect(xm).toEqual([0, 0x40000000]);
    expect(ym).toEqual([0, 0]);
    expect(efd).toEqual([0x00403fff, 0x40003800]);
    ops.WYUP(...dWords(-Infinity));
    expect(peek()[2][1]).toBe(0xa0000800);

    // ADD0 records the magnitude comparison as less 0, greater 1, equal 3
    const compare = (x: number, y: number) => {
      ops.WXUP(...dWords(x));
      ops.WYUP(...dWords(y));
      ops.ADD0();
      return (peek()[2][0] >>> 20) & 3;
    };
    expect(compare(1, 1.5)).toBe(0);
    expect(compare(1.5, 1)).toBe(1);
    expect(compare(-1, 1)).toBe(3);

    // The reciprocal and reciprocal square root seeds come from lookup tables
    const rymr = (d: number) => {
      ops.WYUP(...dWords(d));
      return ops.RYMR();
    };
    const rxmq = (d: number) => {
      ops.WXUP(...dWords(d));
      ops.SQR0();
      return ops.RXMQ();
    };
    expect(rymr(1)).toEqual([0x7f800000, 0x80000000]);
    expect(rymr(1.25)).toEqual([0x66000000, 0xa0000000]);
    expect(rymr(1.5)).toEqual([0x55000000, 0xc0000000]);
    expect(rxmq(1)).toEqual([0x7f800000, 0x40000000]);
    expect(rxmq(1.5)).toEqual([0x68400000, 0x60000000]);
    expect(rxmq(2)).toEqual([0x5a400000, 0x80000000]);
    expect(rxmq(3)).toEqual([0x49c00000, 0xc0000000]);
  });

  it('keeps separate state for the Secure and Non-secure instances', () => {
    const { ops, mcrr, mrc } = setup();
    const [lo, hi] = dWords(-1);
    ops.WXUP(...dWords(1));
    mcrr(1, 0, lo, hi, 5);
    expect(ops.RXVD() >>> 28).toBe(0);
    expect(mrc(0, 0, false, 5) >>> 28).toBe(8);
  });
});
