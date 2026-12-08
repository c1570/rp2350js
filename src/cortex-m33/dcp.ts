/**
 * RP2350 double-precision coprocessor (DCP), coprocessors 4 and 5. See RP2350 datasheet
 * §3.6.2 and the canned sequences in pico-sdk's hardware_dcp/dcp_canned.inc.S.
 *
 * The model keeps the datasheet's register set: 64-bit mantissas xm/ym, 14-bit exponents
 * xe/ye, 4-bit flags xf/yf, and the status register (alignment shift, magnitude compare,
 * engaged flag). The datasheet only outlines what each instruction does, so the fixed-point
 * formats are inferred from the canned sequences, which constrain them tightly:
 *  - an unpacked mantissa is Q62 (bits 63:62 = 01, then the fraction), and a register pair
 *    represents xm * 2^(xe - 1023 - 62); single-precision exponents are rebiased to 1023
 *  - RXMS/RYMS s read the mantissa shifted right by s (Q62-s)
 *  - RXYH reads both mantissas as Q30; RYMR reads 1/y and y as Q31; RXMQ reads 1/sqrt(x) as
 *    Q31 and x as Q30 (after SQR0 has made the exponent even); both seeds are below 2^31
 *  - WXMO/WXFM take a Q60 product, WXDD a Q57 quotient, WXFD a Q61 quotient, WXDQ a Q60 root
 *    and WXFQ a Q61 root
 * Special operands are resolved when a result is formed (ADD1/SUB1, WXMO, WXDD, WXDQ, ...)
 * and recorded in xf, so every final read only has to pack X. Denormal operands and results
 * are flushed to zero and NaN results are the default NaN (sign bit set, as on the hardware); other NaNs pass through with their payload.
 * The reciprocal and reciprocal square root seeds come from the hardware's lookup tables.
 * The exponent registers hold the hardware's field, which carries a bias of 0x3c00 on top
 * of the exponent used here, and zero and infinity have their own encodings (EXP_ZERO,
 * EXP_INFINITY).
 *
 * The state of one instance occupies eight words of M33CoreState.dcpRegs; the Secure
 * instance is at offset 0 and the Non-secure one at offset 8.
 */
import { NO_DCP_REG, CortexM33Core } from './core';
import { Mul64Result } from './execute-thumb32';

const XM_LO = 0;
const XM_HI = 1;
const YM_LO = 2;
const YM_HI = 3;
const XE = 4;
const YE = 5;
/** xf in bits 3:0, yf in bits 7:4. */
const FLAGS = 6;
const STATUS = 7;

// Flag bits, in the order they appear in bits 31:28 of RXVD and REFD.
const F_SIGN = 8;
const F_ZERO = 4;
const F_INF = 2;
const F_NAN = 1;
const F_SPECIAL = F_ZERO | F_INF | F_NAN;

// Status bits 5:0 hold the alignment shift and bits 7:6 the magnitude comparison of X with Y.
const ST_SHIFT_CMP = 0xff;
const CMP_LESS = 0;
const CMP_GREATER = 1;
const CMP_EQUAL = 3;
const ST_ENGAGED = 0x100;
/** X holds an operand that NTDC/NRDC will convert to an integer; ADD1 leaves it alone. */
const ST_CONVERT = 0x200;
/** Status bits that travel through REFD/WEFD. */
const ST_SAVED = 0x3ff;

const EXP_BIAS = 1023;
const SINGLE_TO_DOUBLE_BIAS = 896;
/** Exponents the hardware gives zero and infinity when unpacking them. */
const EXP_ZERO = -1024;
const EXP_INFINITY = 3072;
/** Offset between the exponents used here and those in the hardware's registers. */
const EXP_HARDWARE_OFFSET = 0x3c00;
/** Exponent of a Q62 mantissa whose value is an integer in units of 2^0. */
const EXP_INTEGER = EXP_BIAS + 62;

/** Value of RXVD's low bits. */
const DCP_VERSION = 4;

function sext14(v: number): number {
  return (v << 18) >> 18;
}

/** The exponent registers hold the hardware's field (see EXP_HARDWARE_OFFSET); these give the exponent used here. */
function getXe(r: Uint32Array, b: number): number {
  return sext14(r[b + XE] - EXP_HARDWARE_OFFSET);
}

function getYe(r: Uint32Array, b: number): number {
  return sext14(r[b + YE] - EXP_HARDWARE_OFFSET);
}

function exponentField(e: number): number {
  return (e + EXP_HARDWARE_OFFSET) & 0x3fff;
}

function clz64(lo: number, hi: number): number {
  return hi !== 0 ? Math.clz32(hi) : 32 + Math.clz32(lo);
}

/** -1, 0 or 1 as the unsigned 64-bit a compares with b. */
function cmp64(aLo: number, aHi: number, bLo: number, bHi: number): number {
  if (aHi >>> 0 !== bHi >>> 0) return aHi >>> 0 > bHi >>> 0 ? 1 : -1;
  if (aLo >>> 0 !== bLo >>> 0) return aLo >>> 0 > bLo >>> 0 ? 1 : -1;
  return 0;
}

/** T = a + b mod 2^64, in 16-bit pieces so no intermediate leaves int32 range; returns the carry. */
function add64(t: Mul64Result, aLo: number, aHi: number, bLo: number, bHi: number): number {
  const l0 = (aLo & 0xffff) + (bLo & 0xffff);
  const l1 = (aLo >>> 16) + (bLo >>> 16) + (l0 >>> 16);
  const h0 = (aHi & 0xffff) + (bHi & 0xffff) + (l1 >>> 16);
  const h1 = (aHi >>> 16) + (bHi >>> 16) + (h0 >>> 16);
  t.lo = ((l1 << 16) | (l0 & 0xffff)) >>> 0;
  t.hi = ((h1 << 16) | (h0 & 0xffff)) >>> 0;
  return h1 >>> 16;
}

/** T = a - b mod 2^64; returns the borrow. */
function sub64(t: Mul64Result, aLo: number, aHi: number, bLo: number, bHi: number): number {
  const l0 = (aLo & 0xffff) - (bLo & 0xffff);
  const l1 = (aLo >>> 16) - (bLo >>> 16) + (l0 >> 16);
  const h0 = (aHi & 0xffff) - (bHi & 0xffff) + (l1 >> 16);
  const h1 = (aHi >>> 16) - (bHi >>> 16) + (h0 >> 16);
  t.lo = ((l1 << 16) | (l0 & 0xffff)) >>> 0;
  t.hi = ((h1 << 16) | (h0 & 0xffff)) >>> 0;
  return (h1 >> 16) & 1;
}

/** T = a >> s; returns 1 if any bit shifted out was set. */
function shr64(t: Mul64Result, lo: number, hi: number, s: number): number {
  if (s <= 0) {
    t.lo = lo >>> 0;
    t.hi = hi >>> 0;
    return 0;
  }
  if (s >= 64) {
    t.lo = 0;
    t.hi = 0;
    return lo !== 0 || hi !== 0 ? 1 : 0;
  }
  if (s >= 32) {
    const k = s - 32;
    const lostHi = k === 0 ? 0 : hi << (32 - k);
    t.lo = k === 0 ? hi >>> 0 : hi >>> k;
    t.hi = 0;
    return lo !== 0 || lostHi !== 0 ? 1 : 0;
  }
  const lost = lo << (32 - s);
  t.lo = ((lo >>> s) | (hi << (32 - s))) >>> 0;
  t.hi = hi >>> s;
  return lost !== 0 ? 1 : 0;
}

/** T = a << s mod 2^64. */
function shl64(t: Mul64Result, lo: number, hi: number, s: number) {
  if (s <= 0) {
    t.lo = lo >>> 0;
    t.hi = hi >>> 0;
  } else if (s >= 64) {
    t.lo = 0;
    t.hi = 0;
  } else if (s >= 32) {
    t.hi = (lo << (s - 32)) >>> 0;
    t.lo = 0;
  } else {
    t.hi = ((hi << s) | (lo >>> (32 - s))) >>> 0;
    t.lo = (lo << s) >>> 0;
  }
}

/**
 * Round the 64-bit value a to a multiple of 2^g (1 <= g <= 63), to nearest with ties to
 * even; T receives the rounded value shifted right by g.
 */
function roundShift(t: Mul64Result, lo: number, hi: number, g: number) {
  shr64(t, lo, hi, g);
  const keepLo = t.lo;
  const keepHi = t.hi;
  shl64(t, keepLo, keepHi, g);
  sub64(t, lo, hi, t.lo, t.hi);
  const remLo = t.lo;
  const remHi = t.hi;
  shl64(t, 1, 0, g - 1);
  const c = cmp64(remLo, remHi, t.lo, t.hi);
  if (c > 0 || (c === 0 && (keepLo & 1) !== 0)) {
    add64(t, keepLo, keepHi, 1, 0);
  } else {
    t.lo = keepLo;
    t.hi = keepHi;
  }
}

function xFlags(r: Uint32Array, b: number): number {
  return r[b + FLAGS] & 0xf;
}

function yFlags(r: Uint32Array, b: number): number {
  return (r[b + FLAGS] >>> 4) & 0xf;
}

function setXFlags(r: Uint32Array, b: number, f: number) {
  r[b + FLAGS] = ((r[b + FLAGS] & 0xf0) | (f & 0xf)) >>> 0;
}

function setXm(r: Uint32Array, b: number, lo: number, hi: number) {
  r[b + XM_LO] = lo >>> 0;
  r[b + XM_HI] = hi >>> 0;
}

function setXe(r: Uint32Array, b: number, e: number) {
  r[b + XE] = exponentField(e);
}

/** Write an unpacked value into X (which = 0) or Y (which = 1). */
function writeUnpacked(
  r: Uint32Array,
  b: number,
  which: number,
  mLo: number,
  mHi: number,
  e: number,
  f: number
) {
  r[b + which * 2] = mLo >>> 0;
  r[b + which * 2 + 1] = mHi >>> 0;
  r[b + XE + which] = exponentField(e);
  const sh = which * 4;
  r[b + FLAGS] = ((r[b + FLAGS] & ~(0xf << sh)) | (f << sh)) >>> 0;
}

function unpackDouble(r: Uint32Array, b: number, which: number, lo: number, hi: number) {
  const sign = hi >>> 31 !== 0 ? F_SIGN : 0;
  const e = (hi >>> 20) & 0x7ff;
  if (e === 0) {
    writeUnpacked(r, b, which, 0, 0, EXP_ZERO, sign | F_ZERO);
    return;
  }
  const mHi = 0x40000000 | ((hi & 0xfffff) << 10) | (lo >>> 22);
  if (e === 0x7ff) {
    const nan = (hi & 0xfffff) !== 0 || lo !== 0;
    writeUnpacked(r, b, which, lo << 10, mHi, nan ? e : EXP_INFINITY, sign | (nan ? F_NAN : F_INF));
    return;
  }
  writeUnpacked(r, b, which, lo << 10, mHi, e, sign);
}

function unpackSingle(r: Uint32Array, b: number, which: number, w: number) {
  const sign = w >>> 31 !== 0 ? F_SIGN : 0;
  const e = (w >>> 23) & 0xff;
  if (e === 0) {
    writeUnpacked(r, b, which, 0, 0, EXP_ZERO, sign | F_ZERO);
    return;
  }
  const mHi = 0x40000000 | ((w & 0x7fffff) << 7);
  if (e === 0xff) {
    const nan = (w & 0x7fffff) !== 0;
    writeUnpacked(r, b, which, 0, mHi, nan ? 0x7ff : EXP_INFINITY, sign | (nan ? F_NAN : F_INF));
    return;
  }
  writeUnpacked(r, b, which, 0, mHi, e + SINGLE_TO_DOUBLE_BIAS, sign);
}

/**
 * The integer conversions offset their operand by C = 2^52 + 2^32: WXUC/WXIC write X = C + n
 * and Y = C, so SUB1 recovers n exactly, and WXDC/WXFC set Y = C.
 */
function writeConversionConstant(r: Uint32Array, b: number) {
  writeUnpacked(r, b, 1, 0, 0x40000400, EXP_BIAS + 52, 0);
}

/** ADD0: compare the magnitudes of X and Y and record the alignment shift. */
function add0(r: Uint32Array, b: number) {
  const xe = getXe(r, b);
  const ye = getYe(r, b);
  let cmp: number;
  if (xe !== ye) {
    cmp = xe > ye ? CMP_GREATER : CMP_LESS;
  } else {
    const c = cmp64(r[b + XM_LO], r[b + XM_HI], r[b + YM_LO], r[b + YM_HI]);
    cmp = c === 0 ? CMP_EQUAL : c > 0 ? CMP_GREATER : CMP_LESS;
  }
  let shift = xe - ye;
  if (shift < 0) shift = -shift;
  if (shift > 63) shift = 63;
  r[b + STATUS] = ((r[b + STATUS] & ~ST_SHIFT_CMP) | shift | (cmp << 6)) >>> 0;
}

/** ADD1/SUB1: X = X ± Y, unnormalised, with the shifted-out bits of the smaller operand ORed into bit 0. */
function addSub(t: Mul64Result, r: Uint32Array, b: number, subtract: boolean) {
  if ((r[b + STATUS] & ST_CONVERT) !== 0) return;
  const xf = xFlags(r, b);
  const yf = yFlags(r, b) ^ (subtract ? F_SIGN : 0);
  const xs = xf & F_SIGN;
  const ys = yf & F_SIGN;
  if (propagateNaN(r, b)) return;
  if (((xf | yf) & F_INF) !== 0) {
    if ((xf & yf & F_INF) !== 0 && xs !== ys) {
      setDefaultNaN(r, b);
    } else {
      setXFlags(r, b, (xf & F_INF) !== 0 ? xs | F_INF : ys | F_INF);
    }
    return;
  }
  if ((yf & F_ZERO) !== 0) {
    // x + 0 = x; for two zeros the sum is -0 only when both are -0
    if ((xf & F_ZERO) !== 0) setXFlags(r, b, (xs & ys) | F_ZERO);
    return;
  }
  if ((xf & F_ZERO) !== 0) {
    setXm(r, b, r[b + YM_LO], r[b + YM_HI]);
    r[b + XE] = r[b + YE];
    setXFlags(r, b, ys);
    return;
  }

  const xe = getXe(r, b);
  const ye = getYe(r, b);
  const xBigger =
    xe > ye || (xe === ye && cmp64(r[b + XM_LO], r[b + XM_HI], r[b + YM_LO], r[b + YM_HI]) >= 0);
  const bigLo = xBigger ? r[b + XM_LO] : r[b + YM_LO];
  const bigHi = xBigger ? r[b + XM_HI] : r[b + YM_HI];
  const smallLo = xBigger ? r[b + YM_LO] : r[b + XM_LO];
  const smallHi = xBigger ? r[b + YM_HI] : r[b + XM_HI];
  let e = xBigger ? xe : ye;
  const sticky = shr64(t, smallLo, smallHi, xBigger ? xe - ye : ye - xe);
  const alignedLo = t.lo | sticky;
  const alignedHi = t.hi;
  const sign = xBigger ? xs : ys;
  if (xs === ys) {
    const carry = add64(t, bigLo, bigHi, alignedLo, alignedHi);
    if (carry !== 0) {
      const lostBit = t.lo & 1;
      const lo = ((t.lo >>> 1) | (t.hi << 31) | lostBit) >>> 0;
      const hi = ((t.hi >>> 1) | 0x80000000) >>> 0;
      t.lo = lo;
      t.hi = hi;
      e += 1;
    }
  } else {
    sub64(t, bigLo, bigHi, alignedLo, alignedHi);
  }
  setXm(r, b, t.lo, t.hi);
  setXe(r, b, e);
  if (t.lo === 0 && t.hi === 0) {
    // An exact cancellation gives +0 when rounding to nearest
    setXFlags(r, b, F_ZERO);
    return;
  }
  setXFlags(r, b, sign);
}

/** SQR0: halve the exponent, doubling the mantissa when the exponent is odd. */
function sqr0(t: Mul64Result, r: Uint32Array, b: number) {
  const e = getXe(r, b) - EXP_BIAS;
  if ((e & 1) !== 0) {
    shl64(t, r[b + XM_LO], r[b + XM_HI], 1);
    setXm(r, b, t.lo, t.hi);
  }
  setXe(r, b, EXP_BIAS + (e >> 1));
}

/** Normalise X so its leading one is bit 62; returns false when X holds no finite non-zero value. */
function normalise(t: Mul64Result, r: Uint32Array, b: number): boolean {
  const f = xFlags(r, b);
  if ((f & F_SPECIAL) !== 0) return false;
  let lo = r[b + XM_LO];
  let hi = r[b + XM_HI];
  if (lo === 0 && hi === 0) {
    setXFlags(r, b, (f & F_SIGN) | F_ZERO);
    return false;
  }
  let e = getXe(r, b);
  const lz = clz64(lo, hi);
  if (lz === 0) {
    const sticky = shr64(t, lo, hi, 1);
    lo = t.lo | sticky;
    hi = t.hi;
    e += 1;
  } else if (lz > 1) {
    shl64(t, lo, hi, lz - 1);
    lo = t.lo;
    hi = t.hi;
    e -= lz - 1;
  }
  setXm(r, b, lo, hi);
  setXe(r, b, e);
  return true;
}

/** NRDD/NRDF: normalise, then round to nearest even, keeping bits 62..guardBits. */
function normaliseRound(t: Mul64Result, r: Uint32Array, b: number, guardBits: number) {
  if (!normalise(t, r, b)) return;
  roundShift(t, r[b + XM_LO], r[b + XM_HI], guardBits);
  shl64(t, t.lo, t.hi, guardBits);
  let e = getXe(r, b);
  if ((t.hi & 0x80000000) !== 0) {
    // Rounding carried into bit 63; the low bits are all zero
    shr64(t, t.lo, t.hi, 1);
    e += 1;
  }
  setXm(r, b, t.lo, t.hi);
  setXe(r, b, e);
}

/**
 * NTDC/NRDC: replace the mantissa of X with the magnitude of X as an integer, truncated or
 * rounded to nearest even. Magnitudes of 2^62 and above saturate to all ones.
 */
function toInteger(t: Mul64Result, r: Uint32Array, b: number, round: boolean) {
  r[b + STATUS] = (r[b + STATUS] & ~ST_CONVERT) >>> 0;
  if ((xFlags(r, b) & F_SPECIAL) !== 0) {
    setXm(r, b, 0, 0);
    return;
  }
  const lo = r[b + XM_LO];
  const hi = r[b + XM_HI];
  const k = EXP_INTEGER - getXe(r, b);
  if (k <= 0) {
    setXm(r, b, 0xffffffff, 0xffffffff);
  } else if (k >= 64) {
    // Below 2^-1 since xm < 2^63, so both modes give zero
    setXm(r, b, 0, 0);
  } else if (round) {
    roundShift(t, lo, hi, k);
    setXm(r, b, t.lo, t.hi);
  } else {
    shr64(t, lo, hi, k);
    setXm(r, b, t.lo, t.hi);
  }
}

/**
 * When X or Y is a NaN, makes X that NaN (X's own if both are, with its sign and payload
 * untouched by the operation) and returns true.
 */
function propagateNaN(r: Uint32Array, b: number): boolean {
  const xf = xFlags(r, b);
  const yf = yFlags(r, b);
  if ((xf & F_NAN) !== 0) {
    setXFlags(r, b, xf & (F_SIGN | F_NAN));
    return true;
  }
  if ((yf & F_NAN) !== 0) {
    setXm(r, b, r[b + YM_LO], r[b + YM_HI]);
    r[b + XE] = r[b + YE];
    setXFlags(r, b, yf & (F_SIGN | F_NAN));
    return true;
  }
  return false;
}

/** The result of an invalid operation: the NaN with the sign bit set and an empty payload. */
function setDefaultNaN(r: Uint32Array, b: number) {
  setXm(r, b, 0, 0x40000000);
  setXFlags(r, b, F_SIGN | F_NAN);
}

/** Set the X flags for a product of X and Y. */
function productFlags(xf: number, yf: number): number {
  const sign = (xf ^ yf) & F_SIGN;
  const any = xf | yf;
  if (((xf & F_INF) !== 0 && (yf & F_ZERO) !== 0) || ((xf & F_ZERO) !== 0 && (yf & F_INF) !== 0)) {
    return F_NAN;
  }
  if ((any & F_INF) !== 0) return sign | F_INF;
  if ((any & F_ZERO) !== 0) return sign | F_ZERO;
  return sign;
}

function quotientFlags(xf: number, yf: number): number {
  const sign = (xf ^ yf) & F_SIGN;
  if ((xf & yf & F_ZERO) !== 0 || (xf & yf & F_INF) !== 0) return F_NAN;
  if ((xf & F_INF) !== 0 || (yf & F_ZERO) !== 0) return sign | F_INF;
  if ((xf & F_ZERO) !== 0 || (yf & F_INF) !== 0) return sign | F_ZERO;
  return sign;
}

function rootFlags(xf: number): number {
  if ((xf & F_ZERO) !== 0) return xf;
  if ((xf & F_SIGN) !== 0) return F_NAN;
  return xf;
}

/** WXMO/WXFM: write a Q60 product mantissa; X takes the product's exponent and sign. */
function writeProduct(r: Uint32Array, b: number, lo: number, hi: number) {
  const xe = getXe(r, b);
  const ye = getYe(r, b);
  if (propagateNaN(r, b)) return;
  const f = productFlags(xFlags(r, b), yFlags(r, b));
  if (f === F_NAN) {
    setDefaultNaN(r, b);
    return;
  }
  setXm(r, b, lo, hi);
  setXe(r, b, xe + ye - EXP_BIAS + 2);
  setXFlags(r, b, f);
}

/** WXDD/WXFD: write a quotient mantissa of the given fraction bits; X takes the quotient's exponent and sign. */
function writeQuotient(r: Uint32Array, b: number, lo: number, hi: number, fractionBits: number) {
  const xe = getXe(r, b);
  const ye = getYe(r, b);
  if (propagateNaN(r, b)) return;
  const f = quotientFlags(xFlags(r, b), yFlags(r, b));
  if (f === F_NAN) {
    setDefaultNaN(r, b);
    return;
  }
  setXm(r, b, lo, hi);
  setXe(r, b, xe - ye + EXP_BIAS + 62 - fractionBits);
  setXFlags(r, b, f);
}

/** WXDQ/WXFQ: write a root mantissa of the given fraction bits after SQR0. */
function writeRoot(r: Uint32Array, b: number, lo: number, hi: number, fractionBits: number) {
  if (propagateNaN(r, b)) return;
  const f = rootFlags(xFlags(r, b));
  if (f === F_NAN) {
    setDefaultNaN(r, b);
    return;
  }
  setXm(r, b, lo, hi);
  setXe(r, b, getXe(r, b) + 62 - fractionBits);
  setXFlags(r, b, f);
}

/** Pack X as a double into T. */
function packDouble(t: Mul64Result, r: Uint32Array, b: number) {
  const f = xFlags(r, b);
  const sign = (f & F_SIGN) !== 0 ? 0x80000000 : 0;
  const e = getXe(r, b);
  t.lo = 0;
  if ((f & F_NAN) !== 0) {
    const hi = r[b + XM_HI];
    t.lo = ((hi << 22) | (r[b + XM_LO] >>> 10)) >>> 0;
    t.hi = (sign | 0x7ff80000 | ((hi >>> 10) & 0xfffff)) >>> 0;
  } else if ((f & F_INF) !== 0 || ((f & F_ZERO) === 0 && e >= 0x7ff)) {
    t.hi = (sign | 0x7ff00000) >>> 0;
  } else if ((f & F_ZERO) !== 0 || e <= 0) {
    t.hi = sign >>> 0;
  } else {
    const lo = r[b + XM_LO];
    const hi = r[b + XM_HI];
    t.lo = ((hi << 22) | (lo >>> 10)) >>> 0;
    t.hi = (sign | (e << 20) | ((hi >>> 10) & 0xfffff)) >>> 0;
  }
}

function packSingle(r: Uint32Array, b: number): number {
  const f = xFlags(r, b);
  const sign = (f & F_SIGN) !== 0 ? 0x80000000 : 0;
  const e = getXe(r, b) - SINGLE_TO_DOUBLE_BIAS;
  if ((f & F_NAN) !== 0) return (sign | 0x7fc00000 | ((r[b + XM_HI] >>> 7) & 0x7fffff)) >>> 0;
  if ((f & F_INF) !== 0 || ((f & F_ZERO) === 0 && e >= 0xff)) return (sign | 0x7f800000) >>> 0;
  if ((f & F_ZERO) !== 0 || e <= 0) return sign >>> 0;
  return (sign | (e << 23) | ((r[b + XM_HI] >>> 7) & 0x7fffff)) >>> 0;
}

/** RDIC: X after NTDC/NRDC as a saturated int32. */
function readSignedInteger(r: Uint32Array, b: number): number {
  const f = xFlags(r, b);
  if ((f & F_NAN) !== 0) return 0x7fffffff;
  const negative = (f & F_SIGN) !== 0;
  if ((f & F_INF) !== 0) return negative ? 0x80000000 : 0x7fffffff;
  const lo = r[b + XM_LO];
  const hi = r[b + XM_HI];
  if (negative) {
    if (hi !== 0 || lo >>> 0 >= 0x80000000) return 0x80000000;
    return (0 - lo) >>> 0;
  }
  if (hi !== 0 || lo >>> 0 > 0x7fffffff) return 0x7fffffff;
  return lo >>> 0;
}

/** RDUC: X after NTDC/NRDC as a saturated uint32; negative values give zero. */
function readUnsignedInteger(r: Uint32Array, b: number): number {
  const f = xFlags(r, b);
  if ((f & F_NAN) !== 0) return 0xffffffff;
  if ((f & F_SIGN) !== 0) return 0;
  if ((f & F_INF) !== 0 || r[b + XM_HI] !== 0) return 0xffffffff;
  return r[b + XM_LO] >>> 0;
}

/** RCMP: N = engaged, Z = (x == y), C = (x >= y), V = unordered. */
function readCompare(r: Uint32Array, b: number): number {
  const xf = xFlags(r, b);
  const yf = yFlags(r, b);
  const status = r[b + STATUS];
  let nzcv = (status & ST_ENGAGED) !== 0 ? 8 : 0;
  if (((xf | yf) & F_NAN) !== 0) return ((nzcv | 1) << 28) >>> 0;
  let c: number;
  if ((xf & yf & F_ZERO) !== 0) {
    c = 0;
  } else if ((xf & F_SIGN) !== (yf & F_SIGN)) {
    c = (xf & F_SIGN) !== 0 ? -1 : 1;
  } else {
    const cmp = (status >>> 6) & 3;
    const magnitude = cmp === CMP_EQUAL ? 0 : cmp === CMP_GREATER ? 1 : -1;
    c = (xf & F_SIGN) !== 0 ? -magnitude : magnitude;
  }
  if (c === 0) nzcv |= 4;
  if (c >= 0) nzcv |= 2;
  return (nzcv << 28) >>> 0;
}

// The seeds come from lookup tables measured on an RP2350A (test/m33_dcp_probe). They have 9
// to 10 significant bits and stay below 2^31, which the canned sequences need for their
// signed multiplies (SMMLAR/SMMLSR).

/** Seed of 1/y for y in [1, 2), indexed by the top 7 mantissa bits; entries are the top 12 bits of a Q31 value. */
const RECIPROCAL_SEEDS = [
  0x7f8, 0x7e8, 0x7d8, 0x7c8, 0x7b8, 0x7a8, 0x7a0, 0x790, 0x780, 0x770, 0x768, 0x758, 0x748, 0x740,
  0x730, 0x720, 0x718, 0x708, 0x700, 0x6f0, 0x6e8, 0x6d8, 0x6d0, 0x6c0, 0x6b8, 0x6a8, 0x6a0, 0x698,
  0x688, 0x680, 0x678, 0x668, 0x660, 0x658, 0x650, 0x640, 0x638, 0x630, 0x628, 0x620, 0x610, 0x608,
  0x600, 0x5f8, 0x5f0, 0x5e8, 0x5e0, 0x5d8, 0x5d0, 0x5c8, 0x5c0, 0x5b8, 0x5b0, 0x5a8, 0x5a0, 0x598,
  0x590, 0x588, 0x580, 0x578, 0x570, 0x568, 0x560, 0x558, 0x550, 0x548, 0x540, 0x540, 0x538, 0x530,
  0x528, 0x520, 0x518, 0x518, 0x510, 0x508, 0x500, 0x4f8, 0x4f8, 0x4f0, 0x4e8, 0x4e0, 0x4e0, 0x4d8,
  0x4d0, 0x4c8, 0x4c8, 0x4c0, 0x4b8, 0x4b8, 0x4b0, 0x4a8, 0x4a8, 0x4a0, 0x498, 0x498, 0x490, 0x488,
  0x488, 0x480, 0x478, 0x478, 0x470, 0x470, 0x468, 0x460, 0x460, 0x458, 0x458, 0x450, 0x448, 0x448,
  0x440, 0x440, 0x438, 0x438, 0x430, 0x428, 0x428, 0x420, 0x420, 0x418, 0x418, 0x410, 0x410, 0x408,
  0x408, 0x400,
];

/** Seed of 1/sqrt(x) for x in [1, 2) (even exponent), indexed by the top 6 mantissa bits; same format. */
const RSQRT_SEEDS_EVEN = [
  0x7f8, 0x7e8, 0x7d8, 0x7cc, 0x7bc, 0x7ac, 0x7a0, 0x790, 0x784, 0x778, 0x76c, 0x75c, 0x750, 0x744,
  0x738, 0x72c, 0x724, 0x718, 0x70c, 0x700, 0x6f8, 0x6ec, 0x6e0, 0x6d8, 0x6cc, 0x6c4, 0x6bc, 0x6b0,
  0x6a8, 0x6a0, 0x694, 0x68c, 0x684, 0x67c, 0x674, 0x66c, 0x664, 0x65c, 0x654, 0x64c, 0x644, 0x63c,
  0x634, 0x62c, 0x624, 0x61c, 0x618, 0x610, 0x608, 0x600, 0x5fc, 0x5f4, 0x5ec, 0x5e8, 0x5e0, 0x5dc,
  0x5d4, 0x5d0, 0x5c8, 0x5c4, 0x5bc, 0x5b8, 0x5b0, 0x5ac,
];

/** Seed of 1/sqrt(x) for x in [2, 4) (odd exponent), indexed by the top 7 mantissa bits; same format. */
const RSQRT_SEEDS_ODD = [
  0x5a4, 0x5a0, 0x59c, 0x594, 0x590, 0x58c, 0x584, 0x580, 0x57c, 0x574, 0x570, 0x56c, 0x568, 0x560,
  0x55c, 0x558, 0x554, 0x550, 0x548, 0x544, 0x540, 0x53c, 0x538, 0x534, 0x530, 0x52c, 0x528, 0x520,
  0x51c, 0x518, 0x514, 0x510, 0x50c, 0x508, 0x504, 0x500, 0x4fc, 0x4f8, 0x4f4, 0x4f0, 0x4f0, 0x4ec,
  0x4e8, 0x4e4, 0x4e0, 0x4dc, 0x4d8, 0x4d4, 0x4d0, 0x4cc, 0x4cc, 0x4c8, 0x4c4, 0x4c0, 0x4bc, 0x4b8,
  0x4b8, 0x4b4, 0x4b0, 0x4ac, 0x4a8, 0x4a8, 0x4a4, 0x4a0, 0x49c, 0x498, 0x498, 0x494, 0x490, 0x48c,
  0x48c, 0x488, 0x484, 0x484, 0x480, 0x47c, 0x478, 0x478, 0x474, 0x470, 0x470, 0x46c, 0x468, 0x468,
  0x464, 0x460, 0x460, 0x45c, 0x458, 0x458, 0x454, 0x450, 0x450, 0x44c, 0x44c, 0x448, 0x444, 0x444,
  0x440, 0x440, 0x43c, 0x438, 0x438, 0x434, 0x434, 0x430, 0x42c, 0x42c, 0x428, 0x428, 0x424, 0x424,
  0x420, 0x420, 0x41c, 0x418, 0x418, 0x414, 0x414, 0x410, 0x410, 0x40c, 0x40c, 0x408, 0x408, 0x404,
  0x404, 0x400,
];

/** Reciprocal of Y as Q31, from Y as Q31 (in [2^31, 2^32)). */
function reciprocalSeed(y31: number): number {
  return (RECIPROCAL_SEEDS[(y31 >>> 24) & 127] << 20) >>> 0;
}

/** Reciprocal square root of X as Q31, from X as Q30 (in [2^30, 2^32); the top bit is set for an odd exponent). */
function rsqrtSeed(x30: number): number {
  const odd = x30 >>> 31 !== 0;
  const entry = odd ? RSQRT_SEEDS_ODD[(x30 >>> 24) & 127] : RSQRT_SEEDS_EVEN[(x30 >>> 24) & 63];
  return (entry << 20) >>> 0;
}

/** MCRR: write two words. */
function writePair(r: Uint32Array, b: number, opc1: number, CRm: number, lo: number, hi: number) {
  switch (opc1) {
    case 0:
      if (CRm === 0) {
        setXm(r, b, lo, hi);
      } else if (CRm === 1) {
        r[b + YM_LO] = lo >>> 0;
        r[b + YM_HI] = hi >>> 0;
      } else if (CRm === 2) {
        // WEFD restores the engaged flag along with the rest of the status
        r[b + XE] = lo & 0x3fff;
        r[b + YE] = hi & 0x3fff;
        r[b + FLAGS] = ((lo >>> 28) | ((hi >>> 28) << 4)) >>> 0;
        r[b + STATUS] = (lo >>> 14) & ST_SAVED;
        return;
      }
      break;
    case 1:
      r[b + STATUS] = (r[b + STATUS] & ~ST_CONVERT) >>> 0;
      if (CRm === 0) {
        unpackDouble(r, b, 0, lo, hi);
      } else if (CRm === 1) {
        unpackDouble(r, b, 1, lo, hi);
      } else if (CRm === 2) {
        unpackSingle(r, b, 0, lo);
        unpackSingle(r, b, 1, hi);
      }
      break;
    case 2: // WXMS: sticky bit for the following WXMO
      // A NaN in X keeps its payload through the multiplication
      if ((xFlags(r, b) & F_NAN) === 0) setXm(r, b, lo !== 0 || hi !== 0 ? 1 : 0, 0);
      break;
    case 3: // WXMO
      writeProduct(r, b, lo | (r[b + XM_LO] & 1), hi);
      break;
    case 4: // WXDD
      writeQuotient(r, b, lo, hi, 57);
      break;
    case 5: // WXDQ
      writeRoot(r, b, lo, hi, 60);
      break;
    case 6: // WXUC: X = C + unsigned lo
      r[b + STATUS] = (r[b + STATUS] & ~ST_CONVERT) >>> 0;
      writeUnpacked(r, b, 0, lo << 10, 0x40000400 | (lo >>> 22), EXP_BIAS + 52, 0);
      writeConversionConstant(r, b);
      break;
    case 7: // WXIC: X = C + signed lo
      r[b + STATUS] = (r[b + STATUS] & ~ST_CONVERT) >>> 0;
      writeUnpacked(
        r,
        b,
        0,
        lo << 10,
        ((lo | 0) < 0 ? 0x40000000 : 0x40000400) | (lo >>> 22),
        EXP_BIAS + 52,
        0
      );
      writeConversionConstant(r, b);
      break;
    case 8: // WXDC
      unpackDouble(r, b, 0, lo, hi);
      writeConversionConstant(r, b);
      r[b + STATUS] = (r[b + STATUS] | ST_CONVERT) >>> 0;
      break;
    case 9: // WXFC
      unpackSingle(r, b, 0, lo);
      writeConversionConstant(r, b);
      r[b + STATUS] = (r[b + STATUS] | ST_CONVERT) >>> 0;
      break;
    case 10: // WXFM
      writeProduct(r, b, lo, hi);
      break;
    case 11: // WXFD
      writeQuotient(r, b, lo, hi, 61);
      break;
    case 12: // WXFQ
      writeRoot(r, b, lo, hi, 61);
      break;
    default:
      break;
  }
  r[b + STATUS] = (r[b + STATUS] | ST_ENGAGED) >>> 0;
}

/** CDP: an internal operation. */
function operate(
  t: Mul64Result,
  r: Uint32Array,
  b: number,
  opc1: number,
  CRm: number,
  opc2: number
) {
  if (opc1 === 0) {
    if (CRm === 0) {
      for (let i = 0; i < 8; i++) r[b + i] = 0;
    } else {
      add0(r, b);
    }
  } else if (opc1 === 1) {
    addSub(t, r, b, opc2 === 1);
  } else if (opc1 === 2) {
    sqr0(t, r, b);
  } else if (opc1 === 8) {
    if (CRm === 2) {
      if (opc2 === 1) {
        normaliseRound(t, r, b, 39);
      } else {
        normalise(t, r, b);
      }
    } else if (opc2 === 1) {
      normaliseRound(t, r, b, 10);
    } else if (opc2 === 2 || opc2 === 3) {
      toInteger(t, r, b, opc2 === 3);
    }
  }
  r[b + STATUS] = (r[b + STATUS] | ST_ENGAGED) >>> 0;
}

/** MRC: read one word. Every MRC ends a canned sequence. */
function readSingle(r: Uint32Array, b: number, CRm: number, opc2: number): number {
  if (CRm === 0) {
    if (opc2 === 0) return ((xFlags(r, b) << 28) | DCP_VERSION) >>> 0;
    if (opc2 === 1) return readCompare(r, b);
  } else if (CRm === 2) {
    return packSingle(r, b);
  } else if (CRm === 3) {
    return opc2 === 1 ? readUnsignedInteger(r, b) : readSignedInteger(r, b);
  }
  return 0;
}

/**
 * MRRC: read two words into T. Returns 1 if the read ends a canned sequence (clears the
 * engaged flag), -1 if it is part of one (sets it), and 0 if it leaves the flag alone.
 */
function readPair(t: Mul64Result, r: Uint32Array, b: number, opc1: number, CRm: number): number {
  switch (CRm) {
    case 0:
      packDouble(t, r, b);
      return 1;
    case 1:
      if (opc1 === 1) {
        t.lo = r[b + XM_HI];
        t.hi = r[b + YM_HI];
      } else if (opc1 === 2) {
        const y31 = ((r[b + YM_HI] << 1) | (r[b + YM_LO] >>> 31)) >>> 0;
        t.lo = reciprocalSeed(y31);
        t.hi = y31;
      } else {
        const x30 = r[b + XM_HI];
        t.lo = rsqrtSeed(x30);
        t.hi = x30;
      }
      return -1;
    case 4:
      shr64(t, r[b + XM_LO], r[b + XM_HI], opc1);
      return -1;
    case 5:
      shr64(t, r[b + YM_LO], r[b + YM_HI], opc1);
      return -1;
    case 8:
      t.lo = r[b + XM_LO];
      t.hi = r[b + XM_HI];
      return 0;
    case 9:
      t.lo = r[b + YM_LO];
      t.hi = r[b + YM_HI];
      return 1;
    case 10: {
      const status = r[b + STATUS] & ST_SAVED;
      t.lo = ((xFlags(r, b) << 28) | (status << 14) | r[b + XE]) >>> 0;
      t.hi = ((yFlags(r, b) << 28) | r[b + YE]) >>> 0;
      return 0;
    }
    default:
      t.lo = 0;
      t.hi = 0;
      return 0;
  }
}

function setEngaged(r: Uint32Array, b: number, engaged: boolean) {
  r[b + STATUS] = engaged
    ? (r[b + STATUS] | ST_ENGAGED) >>> 0
    : (r[b + STATUS] & ~ST_ENGAGED) >>> 0;
}

/**
 * Execute a coprocessor 4/5 instruction. Coprocessor 4 is the instance for the current
 * security state and coprocessor 5 the Non-secure one. The T2 encodings (MRC2/MRRC2) are
 * the 'peek' reads, which leave the engaged flag alone.
 *
 * Timing (test/dcp_timing, measured on an RP2350A): an instruction goes in in one cycle
 * whatever the operation, so the coprocessor itself never holds the core up - a double add
 * and a double divide cost the same as their instructions. What does cost is a read that
 * follows a write to the coprocessor, which takes a second cycle (the write is forwarded),
 * and the difference between issuing a read and being able to use the register it loaded,
 * which is the same one-cycle interlock as after a load (load-use.ts). The rest of the cost
 * of the canned sequences is their core instructions and those instructions' latencies.
 */
export function cp45Dcp(core: CortexM33Core, hw0: number, hw1: number): number {
  const r = core.ppb().dcpRegs;
  // Receives the 64-bit results of the helpers below
  const t = core.mul64Scratch;
  const coproc = (hw1 >>> 8) & 0xf;
  const b = coproc === 5 || !core.secure ? 8 : 0;
  const peek = (hw0 & 0x1000) !== 0;
  const Rt = (hw1 >>> 12) & 0xf;
  const CRm = hw1 & 0xf;
  const regs = core.regs;
  // A read after a write to the coprocessor takes a second cycle. The flag stays set until a
  // read takes it: an operation in between does not clear it (test/dcp_timing, `wxup+add0+rdda`
  // costs the same as `wxup+rdda`).
  const readCycles = core.dcpWritten ? 2 : 1;

  if ((hw0 & 0xefe0) === 0xec40) {
    // MCRR / MRRC
    const Rt2 = hw0 & 0xf;
    const opc1 = (hw1 >>> 4) & 0xf;
    if ((hw0 & 0x10) === 0) {
      writePair(r, b, opc1, CRm, regs.r[Rt], regs.r[Rt2]);
      core.dcpWritten = true;
      return 1;
    }
    core.dcpWritten = false;
    const engaged = readPair(t, r, b, opc1, CRm);
    regs.r[Rt] = t.lo;
    regs.r[Rt2] = t.hi;
    if (!peek && engaged !== 0) setEngaged(r, b, engaged < 0);
    // Both words are late, not just the last one as after LDRD
    core.lateLo = Rt;
    core.lateHi = Rt2;
    core.lateSkipsDcp = true;
    return readCycles;
  }
  if ((hw0 & 0xef00) !== 0xee00) return 1; // LDC/STC: the DCP has no memory transfers

  const opc2 = (hw1 >>> 5) & 0x7;
  if ((hw1 & 0x10) === 0) {
    operate(t, r, b, (hw0 >>> 4) & 0xf, CRm, opc2);
    return 1;
  }
  if ((hw0 & 0x10) === 0) return 1; // MCR: no single-word writes

  core.dcpWritten = false;
  const value = readSingle(r, b, CRm, opc2);
  if (Rt === 15) {
    regs.xpsr = (regs.xpsr & 0x0fffffff) | (value & 0xf0000000);
  } else {
    regs.r[Rt] = value;
    core.lateLo = Rt;
    core.lateHi = NO_DCP_REG;
    core.lateSkipsDcp = true;
  }
  if (!peek) setEngaged(r, b, false);
  return readCycles;
}
