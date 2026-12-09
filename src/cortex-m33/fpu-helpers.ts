/**
 * IEEE 754 single-precision flag computation for VFPv5-SP.
 *
 * JS `number` is binary64; we use Math.fround for binary32 rounding but must
 * detect exceptional cases explicitly since JS loses sign-of-zero and NaN
 * payload semantics.
 */

import { Float32, Float64, Uint32 } from '../utils/types';
import { bitsToFloat, floatToBits } from './execute-fpu';

const MIN_NORMAL: Float64 = 1.1754943508222875e-38; // 2^-126

/** FPSCR exception flag bits. */
export const FPSCR_IOC = 1 << 0; // invalid operation
export const FPSCR_DZC = 1 << 1; // divide by zero
export const FPSCR_OFC = 1 << 2; // overflow
export const FPSCR_UFC = 1 << 3; // underflow
export const FPSCR_IXC = 1 << 4; // inexact
export const FPSCR_IDC = 1 << 7; // input denormal
/** FPSCR.FZ: flush denormal inputs and tiny results to zero. */
export const FPSCR_FZ = 1 << 24;
/** FPSCR.AHP: alternative half-precision format for the f16 conversions. */
export const FPSCR_AHP = 1 << 26;
/** FPSCR.DN: NaN results are the default NaN. */
export const FPSCR_DN = 1 << 25;
export const DEFAULT_NAN_BITS = 0x7fc00000;

function isNaNBits(bits: number): boolean {
  return (bits & 0x7fffffff) >>> 0 > 0x7f800000;
}

function isSignallingNaNBits(bits: number): boolean {
  return isNaNBits(bits) && (bits & 0x00400000) === 0;
}

/**
 * ARM FPProcessNaNs for up to three operands given as bit patterns, in the
 * architecture's operand order (pass 0 for an unused operand). Returns 0 when no
 * operand is a NaN; otherwise the result bits: the first signalling NaN quieted,
 * else the first quiet NaN, or the default NaN when FPSCR.DN is set.
 */
export function processNaNs(fpscr: number, op1: number, op2: number, op3: number): number {
  let nan = 0;
  if (isSignallingNaNBits(op1)) nan = op1;
  else if (isSignallingNaNBits(op2)) nan = op2;
  else if (isSignallingNaNBits(op3)) nan = op3;
  else if (isNaNBits(op1)) nan = op1;
  else if (isNaNBits(op2)) nan = op2;
  else if (isNaNBits(op3)) nan = op3;
  if (nan === 0) return 0;
  if ((fpscr & FPSCR_DN) !== 0) return DEFAULT_NAN_BITS;
  return (nan | 0x00400000) >>> 0;
}

function isDenormalBits(bits: number): boolean {
  return (bits & 0x7f800000) === 0 && (bits & 0x007fffff) !== 0;
}

/**
 * FPSCR flags for a NaN result: IOC if any operand is a signalling NaN, and IDC for each
 * denormal operand flushed under FZ (the operands are unpacked before the NaN is picked).
 */
export function signallingNaNFlags(fpscr: number, op1: number, op2: number, op3: number): number {
  if (isSignallingNaNBits(op1) || isSignallingNaNBits(op2) || isSignallingNaNBits(op3)) {
    fpscr |= FPSCR_IOC;
  }
  if (
    (fpscr & FPSCR_FZ) !== 0 &&
    (isDenormalBits(op1) || isDenormalBits(op2) || isDenormalBits(op3))
  ) {
    fpscr |= FPSCR_IDC;
  }
  return fpscr;
}

/**
 * Out-parameter for the f32add/f32sub/f32mul/f32div/f32fma/f32sqrt/checkInput/
 * postProcess family below. cts2c has no support for array-destructuring assignment:
 * it evaluates the call for side effects and silently leaves the target vars
 * untouched, so a `[result, fpscr] = f32add(...)` would lose both. Caller-owned and
 * reused across calls (no allocation in C). Reusing the same struct as internal
 * scratch is safe — every function reads `out.value`/`out.fpscr` back into locals
 * immediately after writing them, so nothing is read after a later call overwrites it.
 */
export interface FpResult {
  value: Float32;
  fpscr: number;
}

/** Pack N/Z/C/V into FPSCR bits [31:28]. */
export function setFpscrNzcv(
  fpscr: number,
  n: boolean,
  z: boolean,
  c: boolean,
  v: boolean
): number {
  return (
    (fpscr & ~0xf0000000) |
    (n ? 0x80000000 : 0) |
    (z ? 0x40000000 : 0) |
    (c ? 0x20000000 : 0) |
    (v ? 0x10000000 : 0)
  );
}

/** Check if a float32 value is denormal (subnormal). */
function isDenormal(f: Float32): boolean {
  return f !== 0 && Math.abs(f) < MIN_NORMAL;
}

/**
 * +0 or -0. The negative zero is built by negating a variable: C reads a literal `-0` as the
 * integer 0, which has no sign.
 */
function signedZero(negative: boolean): Float64 {
  const zero: Float64 = 0;
  return negative ? -zero : zero;
}

function isInf(f: Float64): boolean {
  return f === Infinity || f === -Infinity;
}

function isNegative(f: Float64): boolean {
  return f < 0 || (f === 0 && 1 / f < 0);
}

/** FPUnpack: with FZ set a denormal input is flushed to a signed zero and IDC is raised. */
export function checkInput(f: Float32, fpscr: number, out: FpResult): void {
  if ((fpscr & FPSCR_FZ) !== 0 && isDenormal(f)) {
    out.value = signedZero(f < 0);
    out.fpscr = fpscr | FPSCR_IDC;
    return;
  }
  out.value = f;
  out.fpscr = fpscr;
}

/**
 * VFP compare (VCMP/VCMPE). Sets FPSCR NZCV; unordered gives N=0 Z=0 C=1 V=1. IOC is raised for a
 * signalling NaN, or for any NaN when `signalling` (the E form) is set.
 */
export function f32cmp(
  fpscr: number,
  a: Float32,
  b: Float32,
  aBits: number,
  bBits: number,
  signalling: boolean,
  out: FpResult
): void {
  checkInput(a, fpscr, out);
  a = out.value;
  fpscr = out.fpscr;
  checkInput(b, fpscr, out);
  b = out.value;
  fpscr = out.fpscr;
  if (isNaN(a) || isNaN(b)) {
    fpscr = setFpscrNzcv(fpscr, false, false, true, true);
    if (signalling || isSignallingNaNBits(aBits) || isSignallingNaNBits(bBits)) fpscr |= FPSCR_IOC;
    out.fpscr = fpscr;
    return;
  }
  if (a < b) out.fpscr = setFpscrNzcv(fpscr, true, false, false, false);
  else if (a > b) out.fpscr = setFpscrNzcv(fpscr, false, false, true, false);
  else out.fpscr = setFpscrNzcv(fpscr, false, true, true, false);
}

/**
 * Round the exact value hi + lo (|lo| below half an ulp of hi, hi != 0) to binary32 under
 * FPSCR.RMode, with FPRound's flag rules: IXC when inexact, OFC with IXC on overflow, UFC when
 * the exact value is tiny and the result inexact, and with FZ set a tiny value flushes to zero
 * (UFC). NaN and infinite operands never reach this function.
 */
export function fpRound(hi: Float64, lo: Float64, fpscr: number, out: FpResult): void {
  const neg = hi < 0 || (hi === 0 && lo < 0);
  const ah: Float64 = neg ? -hi : hi;
  const al: Float64 = neg ? -lo : lo;
  const rmode = (fpscr >>> 22) & 3;
  // 2^128, the first value past the largest finite binary32 (a local: an integer-valued module
  // constant this large would be emitted as an integer in C)
  const TWO128: Float64 = 3.4028236692093846e38;
  const tiny = ah < MIN_NORMAL || (ah === MIN_NORMAL && al < 0);
  if (tiny && (fpscr & FPSCR_FZ) !== 0) {
    out.value = signedZero(neg);
    out.fpscr = fpscr | FPSCR_UFC;
    return;
  }
  const fl: Float32 = Math.fround(ah);
  let cmp = 0;
  if (ah > fl) cmp = 1;
  else if (ah < fl) cmp = -1;
  else if (al > 0) cmp = 1;
  else if (al < 0) cmp = -1;
  if (cmp === 0) {
    out.value = neg ? -fl : fl;
    out.fpscr = fpscr;
    return;
  }
  let down: Float32 = fl;
  let up: Float32 = fl;
  if (cmp > 0) up = bitsToFloat((floatToBits(fl) + 1) >>> 0);
  else down = bitsToFloat((floatToBits(fl) - 1) >>> 0);
  const upValue: Float64 = up === Infinity ? TWO128 : up;
  const overflowRange = ah >= TWO128;
  let useUp = false;
  if (rmode === 0) {
    if (overflowRange) {
      useUp = true;
    } else {
      const mid: Float64 = (down + upValue) / 2;
      let c = 0;
      if (ah > mid) c = 1;
      else if (ah < mid) c = -1;
      else if (al > 0) c = 1;
      else if (al < 0) c = -1;
      useUp = c > 0 || (c === 0 && (floatToBits(up) & 1) === 0);
    }
  } else if (rmode === 1) {
    useUp = !neg;
  } else if (rmode === 2) {
    useUp = neg;
  }
  const magnitude: Float32 = useUp ? up : down;
  fpscr |= FPSCR_IXC;
  if (overflowRange || magnitude === Infinity) fpscr |= FPSCR_OFC;
  else if (tiny) fpscr |= FPSCR_UFC;
  out.value = neg ? -magnitude : magnitude;
  out.fpscr = fpscr;
}

/** An infinite or NaN result for an invalid operation. */
function invalid(fpscr: number, out: FpResult): void {
  out.value = NaN;
  out.fpscr = fpscr | FPSCR_IOC;
}

/** Sign of an exactly-zero sum or difference of x and y (x + y == 0 exactly). */
function zeroSumSign(x: Float64, y: Float64, rmode: number): boolean {
  if (x === 0 && y === 0) {
    return rmode === 2 ? isNegative(x) || isNegative(y) : isNegative(x) && isNegative(y);
  }
  return rmode === 2;
}

/** hi + lo == x + y exactly (Knuth's two-sum). */
function sumToRound(x: Float64, y: Float64, fpscr: number, out: FpResult): void {
  const hi: Float64 = x + y;
  const bb: Float64 = hi - x;
  const lo: Float64 = x - (hi - bb) + (y - bb);
  if (hi === 0) {
    out.value = signedZero(zeroSumSign(x, y, (fpscr >>> 22) & 3));
    out.fpscr = fpscr;
    return;
  }
  fpRound(hi, lo, fpscr, out);
}

/** F32 add/sub/mul/div/fma/sqrt: IEEE results for non-NaN operands (the caller handles NaNs). */
export function f32add(fpscr: number, a: Float32, b: Float32, out: FpResult): void {
  checkInput(a, fpscr, out);
  a = out.value;
  fpscr = out.fpscr;
  checkInput(b, fpscr, out);
  b = out.value;
  fpscr = out.fpscr;
  if (isInf(a) || isInf(b)) {
    if (isInf(a) && isInf(b) && a !== b) {
      invalid(fpscr, out);
      return;
    }
    out.value = isInf(a) ? a : b;
    out.fpscr = fpscr;
    return;
  }
  sumToRound(a, b, fpscr, out);
}

export function f32sub(fpscr: number, a: Float32, b: Float32, out: FpResult): void {
  f32add(fpscr, a, -b, out);
}

export function f32mul(fpscr: number, a: Float32, b: Float32, out: FpResult): void {
  checkInput(a, fpscr, out);
  a = out.value;
  fpscr = out.fpscr;
  checkInput(b, fpscr, out);
  b = out.value;
  fpscr = out.fpscr;
  const negative = isNegative(a) !== isNegative(b);
  if (isInf(a) || isInf(b)) {
    if (a === 0 || b === 0) {
      invalid(fpscr, out);
      return;
    }
    out.value = negative ? -Infinity : Infinity;
    out.fpscr = fpscr;
    return;
  }
  if (a === 0 || b === 0) {
    out.value = signedZero(negative);
    out.fpscr = fpscr;
    return;
  }
  // A product of two binary32 values is exact in binary64; the multiply has to run in double
  // (in C a float times a float would round to float first).
  let product: Float64 = a;
  product *= b;
  fpRound(product, 0, fpscr, out);
}

/** Dekker/Veltkamp split of x into two halves of at most 26 significant bits. */
function splitHigh(x: Float64): Float64 {
  const c: Float64 = 134217729 * x;
  return c - (c - x);
}

export function f32div(fpscr: number, a: Float32, b: Float32, out: FpResult): void {
  checkInput(a, fpscr, out);
  a = out.value;
  fpscr = out.fpscr;
  checkInput(b, fpscr, out);
  b = out.value;
  fpscr = out.fpscr;
  const negative = isNegative(a) !== isNegative(b);
  if ((a === 0 && b === 0) || (isInf(a) && isInf(b))) {
    invalid(fpscr, out);
    return;
  }
  if (isInf(a)) {
    out.value = negative ? -Infinity : Infinity;
    out.fpscr = fpscr;
    return;
  }
  if (b === 0) {
    out.value = negative ? -Infinity : Infinity;
    out.fpscr = fpscr | FPSCR_DZC;
    return;
  }
  if (a === 0 || isInf(b)) {
    out.value = signedZero(negative);
    out.fpscr = fpscr;
    return;
  }
  let q: Float64 = a;
  q /= b;
  // Remainder a - q*b, exactly: q*b = qh*b + ql*b with both products exact.
  const qh: Float64 = splitHigh(q);
  const ql: Float64 = q - qh;
  const remainder: Float64 = a - qh * b - ql * b;
  fpRound(q, remainder / b, fpscr, out);
}

/**
 * Fused multiply-add family (VFMA/VFMS/VFNMA/VFNMS): `signedAddend +/- (a*b)` with a single
 * rounding. The product of two binary32 values is exact in binary64, and the sum is carried
 * on as an exact (hi, lo) pair.
 */
export function f32fma(
  fpscr: number,
  addend: Float32,
  a: Float32,
  b: Float32,
  negateAddend: boolean,
  negateProduct: boolean,
  out: FpResult
): void {
  checkInput(addend, fpscr, out);
  addend = out.value;
  fpscr = out.fpscr;
  checkInput(a, fpscr, out);
  a = out.value;
  fpscr = out.fpscr;
  checkInput(b, fpscr, out);
  b = out.value;
  fpscr = out.fpscr;
  const signedAddend: Float32 = negateAddend ? -addend : addend;
  const signedA: Float32 = negateProduct ? -a : a;
  if ((a === 0 && isInf(b)) || (isInf(a) && b === 0)) {
    invalid(fpscr, out);
    return;
  }
  const productNegative = isNegative(signedA) !== isNegative(b);
  if (isInf(a) || isInf(b)) {
    if (isInf(signedAddend) && signedAddend < 0 !== productNegative) {
      invalid(fpscr, out);
      return;
    }
    out.value = productNegative ? -Infinity : Infinity;
    out.fpscr = fpscr;
    return;
  }
  if (isInf(signedAddend)) {
    out.value = signedAddend;
    out.fpscr = fpscr;
    return;
  }
  let product: Float64 = signedA;
  product *= b;
  if (product === 0) {
    // A zero product keeps its sign for the exact-zero rules
    const productZero: Float64 = signedZero(productNegative);
    sumToRound(productZero, signedAddend, fpscr, out);
    return;
  }
  sumToRound(product, signedAddend, fpscr, out);
}

export function f32sqrt(fpscr: number, a: Float32, out: FpResult): void {
  checkInput(a, fpscr, out);
  a = out.value;
  fpscr = out.fpscr;
  if (a === 0) {
    out.value = a;
    out.fpscr = fpscr;
    return;
  }
  if (a < 0) {
    invalid(fpscr, out);
    return;
  }
  if (a === Infinity) {
    out.value = a;
    out.fpscr = fpscr;
    return;
  }
  const s: Float64 = Math.sqrt(a);
  // s*s exactly, as p + e
  const sh: Float64 = splitHigh(s);
  const sl: Float64 = s - sh;
  const p: Float64 = s * s;
  const e: Float64 = sh * sh - p + 2 * sh * sl + sl * sl;
  const remainder: Float64 = a - p - e;
  fpRound(s, remainder / (2 * s), fpscr, out);
}

/** Round x to an integer value under rounding mode `mode` (0 N, 1 P, 2 M, 3 Z, 4 A). */
export function roundToInteger(x: Float64, mode: number): Float64 {
  const lower: Float64 = Math.floor(x);
  const diff: Float64 = x - lower;
  if (diff === 0) return x;
  if (mode === 1) return lower + 1;
  if (mode === 2) return lower;
  if (mode === 3) return x < 0 ? lower + 1 : lower;
  if (diff > 0.5) return lower + 1;
  if (diff < 0.5) return lower;
  if (mode === 4) return x < 0 ? lower : lower + 1;
  // tie to even
  return Math.floor(lower / 2) * 2 === lower ? lower : lower + 1;
}

/**
 * VRINT*: round to an integral binary32 value. `signalInexact` is VRINTX. Zero results keep
 * the operand's sign.
 */
export function f32roundInt(
  fpscr: number,
  a: Float32,
  mode: number,
  signalInexact: boolean,
  out: FpResult
): void {
  checkInput(a, fpscr, out);
  a = out.value;
  fpscr = out.fpscr;
  if (a === 0 || isInf(a)) {
    out.value = a;
    out.fpscr = fpscr;
    return;
  }
  const rounded: Float64 = roundToInteger(a, mode);
  out.value = rounded === 0 && a < 0 ? signedZero(true) : rounded;
  out.fpscr = signalInexact && rounded !== a ? fpscr | FPSCR_IXC : fpscr;
}

/**
 * VCVT float to integer/fixed-point. Returns the register value; the result saturates (IOC) and
 * a NaN gives 0 (IOC). `width` is 16 or 32, `fbits` the number of fraction bits.
 */
export function f32toFixed(
  fpscr: number,
  a: Float32,
  width: number,
  isSigned: boolean,
  fbits: number,
  mode: number,
  out: FpResult
): Uint32 {
  checkInput(a, fpscr, out);
  a = out.value;
  fpscr = out.fpscr;
  if (isNaN(a)) {
    out.fpscr = fpscr | FPSCR_IOC;
    return 0;
  }
  const scaled: Float64 = a * Math.pow(2, fbits);
  const rounded: Float64 = isInf(scaled) ? scaled : roundToInteger(scaled, mode);
  let min: Float64 = 0;
  let max: Float64 = width === 32 ? 4294967295 : 65535;
  if (isSigned) {
    min = width === 32 ? -2147483648 : -32768;
    max = width === 32 ? 2147483647 : 32767;
  }
  let result: Float64 = rounded;
  if (rounded < min) {
    result = min;
    fpscr |= FPSCR_IOC;
  } else if (rounded > max) {
    result = max;
    fpscr |= FPSCR_IOC;
  } else if (rounded !== scaled) {
    fpscr |= FPSCR_IXC;
  }
  out.fpscr = fpscr;
  if (result < 0) result += 4294967296;
  return result >>> 0;
}

/** True when either operand is a signalling NaN. */
export function signallingNaN(aBits: number, bBits: number): boolean {
  return isSignallingNaNBits(aBits) || isSignallingNaNBits(bBits);
}

/** VMAXNM/VMINNM on non-NaN or quiet-NaN operands: a quiet NaN loses against a number. */
export function f32maxMinNum(
  a: Float32,
  b: Float32,
  aBits: number,
  bBits: number,
  isMax: boolean
): number {
  if (isNaNBits(aBits) && !isNaNBits(bBits)) return bBits;
  if (isNaNBits(bBits) && !isNaNBits(aBits)) return aBits;
  if (a === b) {
    // +0 beats -0 for max, the reverse for min
    const aNeg = isNegative(a);
    if (isMax) return aNeg ? bBits : aBits;
    return aNeg ? aBits : bBits;
  }
  if (isMax) return a > b ? aBits : bBits;
  return a < b ? aBits : bBits;
}

/** IEEE half to single (VCVTB/VCVTT). AHP selects the alternative format (no inf/NaN). */
export function f16toF32Bits(half: number, fpscr: number, out: FpResult): Uint32 {
  const sign: Uint32 = (half & 0x8000) << 16;
  const exp = (half >>> 10) & 0x1f;
  const frac = half & 0x3ff;
  const ahp = (fpscr & FPSCR_AHP) !== 0;
  out.fpscr = fpscr;
  if (exp === 31 && !ahp) {
    if (frac === 0) return (sign | 0x7f800000) >>> 0;
    if ((frac & 0x200) === 0) out.fpscr = fpscr | FPSCR_IOC;
    if ((fpscr & FPSCR_DN) !== 0) return DEFAULT_NAN_BITS;
    return (sign | 0x7fc00000 | (frac << 13)) >>> 0;
  }
  if (exp === 0) {
    if (frac === 0) return sign;
    // subnormal half: frac * 2^-24
    const value: Float64 = frac * 5.960464477539063e-8;
    return (sign | floatToBits(value)) >>> 0;
  }
  return (sign | ((exp - 15 + 127) << 23) | (frac << 13)) >>> 0;
}

/** Single to IEEE half (VCVTB/VCVTT) under FPSCR.RMode; returns the 16 result bits. */
export function f32toF16Bits(bits: number, fpscr: number, out: FpResult): Uint32 {
  const sign: Uint32 = (bits >>> 16) & 0x8000;
  const ahp = (fpscr & FPSCR_AHP) !== 0;
  const a: Float32 = bitsToFloat(bits);
  out.fpscr = fpscr;
  if ((fpscr & FPSCR_FZ) !== 0 && isDenormalBits(bits)) {
    // FPUnpack flushes a denormal input to zero under FZ
    out.fpscr = fpscr | FPSCR_IDC;
    return sign;
  }
  if (isNaN(a)) {
    if (ahp) {
      out.fpscr = fpscr | FPSCR_IOC;
      return 0;
    }
    if (isSignallingNaNBits(bits)) out.fpscr = fpscr | FPSCR_IOC;
    if ((fpscr & FPSCR_DN) !== 0) return 0x7e00;
    return (sign | 0x7e00 | ((bits >>> 13) & 0x1ff)) >>> 0;
  }
  if (isInf(a)) {
    if (ahp) {
      out.fpscr = fpscr | FPSCR_IOC;
      return sign | 0x7fff;
    }
    return sign | 0x7c00;
  }
  if (a === 0) return sign;
  const rmode = (fpscr >>> 22) & 3;
  const neg = a < 0;
  const mag: Float64 = neg ? -a : a;
  // Work in units of the target's ulp: normal halves have 10 fraction bits, subnormal ones
  // use the fixed 2^-24 step.
  let exponent = ((bits >>> 23) & 0xff) - 127;
  if (exponent < -14) exponent = -14;
  const unit: Float64 = Math.pow(2, exponent - 10);
  const scaled: Float64 = mag / unit;
  let mode = rmode;
  if (neg && rmode === 1) mode = 2;
  else if (neg && rmode === 2) mode = 1;
  const rounded: Float64 = roundToInteger(scaled, mode);
  let fpscrOut = fpscr;
  if (rounded !== scaled) fpscrOut |= FPSCR_IXC;
  const resultValue: Float64 = rounded * unit;
  const maxHalf: Float64 = ahp ? 131008 : 65504;
  let halfBits = 0;
  if (resultValue > maxHalf) {
    if (ahp) {
      fpscrOut |= FPSCR_IOC;
      fpscrOut &= ~FPSCR_IXC;
      out.fpscr = fpscrOut;
      return sign | 0x7fff;
    }
    // overflow: infinity or the largest finite value depending on the rounding direction
    fpscrOut |= FPSCR_OFC | FPSCR_IXC;
    out.fpscr = fpscrOut;
    const toInf = rmode === 0 || (rmode === 1 && !neg) || (rmode === 2 && neg);
    return sign | (toInf ? 0x7c00 : 0x7bff);
  }
  const tiny = mag < 6.103515625e-5;
  if (tiny && rounded !== scaled) fpscrOut |= FPSCR_UFC;
  if (resultValue === 0) {
    halfBits = 0;
  } else if (resultValue < 6.103515625e-5) {
    halfBits = Math.floor(resultValue / 5.960464477539063e-8);
  } else {
    const e2 = ((floatToBits(resultValue) >>> 23) & 0xff) - 127;
    const frac = Math.floor((resultValue / Math.pow(2, e2) - 1) * 1024);
    halfBits = ((e2 + 15) << 10) | frac;
  }
  out.fpscr = fpscrOut;
  return sign | halfBits;
}
