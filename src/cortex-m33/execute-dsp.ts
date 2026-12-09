/**
 * Cortex-M33 DSP extension: packed (SIMD-in-register) arithmetic, dual 16-bit multiplies,
 * byte/halfword extends and saturating adds. The Thumb-32 dispatcher routes the matching
 * encodings here.
 */
import { CortexM33Core } from './core';
import { mul64 } from './execute-thumb32';
import { Float64, Int53, Uint32 } from '../utils/types';

function laneValue(x: number, lane: number, width: number, isUnsigned: boolean): number {
  if (width === 8) {
    const shift = lane * 8;
    return isUnsigned ? (x >>> shift) & 0xff : (x << (24 - shift)) >> 24;
  }
  const shift16 = lane * 16;
  return isUnsigned ? (x >>> shift16) & 0xffff : (x << (16 - shift16)) >> 16;
}

/**
 * Parallel add/subtract (SADD16 ... UHSAX). hw0[6:4] selects the operation
 * (000 ADD8, 001 ADD16, 010 ASX, 100 SUB8, 101 SUB16, 110 SAX); hw1[6:4] the family
 * (000 S, 001 Q, 010 SH, 100 U, 101 UQ, 110 UH). Only the plain S/U families set GE.
 */
export function executeParallelAddSub(core: CortexM33Core, hw0: number, hw1: number): number {
  const regs = core.regs;
  const op1 = (hw0 >>> 4) & 0x7;
  const family = (hw1 >>> 4) & 0x7;
  const isUnsigned = (family & 4) !== 0;
  const kind = family & 3; // 0 plain, 1 saturating, 2 halving
  const x = regs.r[hw0 & 0xf];
  const y = regs.r[hw1 & 0xf];
  const width = op1 === 0 || op1 === 4 ? 8 : 16;
  const lanes = width === 8 ? 4 : 2;
  const mask = width === 8 ? 0xff : 0xffff;
  let result: Uint32 = 0;
  let ge = 0;
  for (let i = 0; i < lanes; i++) {
    let j = i;
    let sub = op1 === 4 || op1 === 5;
    if (op1 === 2) {
      j = 1 - i;
      sub = i === 0;
    } else if (op1 === 6) {
      j = 1 - i;
      sub = i === 1;
    }
    const a = laneValue(x, i, width, isUnsigned);
    const b = laneValue(y, j, width, isUnsigned);
    const r = sub ? a - b : a + b;
    let out = r;
    if (kind === 0) {
      const geBit = isUnsigned && !sub ? r > mask : r >= 0;
      if (geBit) ge |= width === 8 ? 1 << i : 3 << (2 * i);
    } else if (kind === 1) {
      const hi = isUnsigned ? mask : mask >>> 1;
      const lo = isUnsigned ? 0 : -(mask >>> 1) - 1;
      out = r > hi ? hi : r < lo ? lo : r;
    } else {
      out = r >> 1;
    }
    result |= (out & mask) << (i * width);
  }
  if (kind === 0) regs.GE = ge;
  regs.r[(hw1 >>> 8) & 0xf] = result >>> 0;
  return 1;
}

/** SEL: each result byte comes from Rn when its GE bit is set, otherwise from Rm. */
export function executeSel(core: CortexM33Core, hw0: number, hw1: number): number {
  const regs = core.regs;
  const x = regs.r[hw0 & 0xf];
  const y = regs.r[hw1 & 0xf];
  const ge = regs.GE;
  let result: Uint32 = 0;
  for (let i = 0; i < 4; i++) {
    const byteMask = 0xff << (i * 8);
    result |= ((ge >>> i) & 1) !== 0 ? x & byteMask : y & byteMask;
  }
  regs.r[(hw1 >>> 8) & 0xf] = result >>> 0;
  return 1;
}

/** SXTB16/UXTB16/SXTAB16/UXTAB16 (hw0 = 0xfa2n signed, 0xfa3n unsigned; Rn = 15 for no add). */
export function executeExtend16(core: CortexM33Core, hw0: number, hw1: number): number {
  const regs = core.regs;
  const rn = hw0 & 0xf;
  const isUnsigned = ((hw0 >>> 4) & 1) !== 0;
  const rotate = ((hw1 >>> 4) & 3) * 8;
  const value = regs.r[hw1 & 0xf] >>> 0;
  const rotated = rotate === 0 ? value : ((value >>> rotate) | (value << (32 - rotate))) >>> 0;
  const b0 = isUnsigned ? rotated & 0xff : (rotated << 24) >> 24;
  const b2 = isUnsigned ? (rotated >>> 16) & 0xff : (rotated << 8) >> 24;
  let lo = b0 & 0xffff;
  let hi = b2 & 0xffff;
  if (rn !== 15) {
    lo = (lo + (regs.r[rn] & 0xffff)) & 0xffff;
    hi = (hi + (regs.r[rn] >>> 16)) & 0xffff;
  }
  regs.r[(hw1 >>> 8) & 0xf] = ((hi << 16) | lo) >>> 0;
  return 1;
}

/** USAD8 / USADA8 (Ra = 15 for USAD8). */
export function executeUsad8(core: CortexM33Core, hw0: number, hw1: number): number {
  const regs = core.regs;
  const x = regs.r[hw0 & 0xf];
  const y = regs.r[hw1 & 0xf];
  const ra = (hw1 >>> 12) & 0xf;
  let sum: Int53 = ra === 15 ? 0 : regs.r[ra];
  for (let i = 0; i < 4; i++) {
    const d = ((x >>> (i * 8)) & 0xff) - ((y >>> (i * 8)) & 0xff);
    sum += d < 0 ? -d : d;
  }
  regs.r[(hw1 >>> 8) & 0xf] = sum >>> 0;
  return 1;
}

/** SMLAD/SMLADX/SMUAD(X) (op 0b0010) and SMLSD/SMLSDX/SMUSD(X) (op 0b0100). */
export function executeDualMultiply(core: CortexM33Core, hw0: number, hw1: number): number {
  const regs = core.regs;
  const isSub = ((hw0 >>> 4) & 0xf) === 4;
  const swap = (hw1 & 0x10) !== 0;
  const ra = (hw1 >>> 12) & 0xf;
  const x = regs.r[hw0 & 0xf];
  const y = regs.r[hw1 & 0xf];
  const yLo = swap ? y >> 16 : (y << 16) >> 16;
  const yHi = swap ? (y << 16) >> 16 : y >> 16;
  const p1 = ((x << 16) >> 16) * yLo;
  const p2 = (x >> 16) * yHi;
  // 64-bit accumulation: p1 +/- p2 can pass the int32 range, which a 32-bit C int would wrap
  let sum: Int53 = p1;
  sum += isSub ? -p2 : p2;
  if (ra !== 15) sum += regs.r[ra] | 0;
  regs.r[(hw1 >>> 8) & 0xf] = sum >>> 0;
  // SMUSD never sets Q; the others flag a result outside the signed 32-bit range.
  if ((ra !== 15 || !isSub) && (sum > 0x7fffffff || sum < -0x80000000)) regs.setQ();
  return 1;
}

/** RdHi:RdLo += signed 33-bit value (|value| < 2^32). */
export function addSigned64(core: CortexM33Core, rdLo: number, rdHi: number, value: Int53): void {
  const regs = core.regs;
  const accLo: Uint32 = regs.r[rdLo] >>> 0;
  const lo: Uint32 = (accLo + (value >>> 0)) >>> 0;
  const carry = lo < accLo ? 1 : 0;
  const signExt: Uint32 = value < 0 ? 0xffffffff : 0;
  regs.r[rdLo] = lo;
  regs.r[rdHi] = ((regs.r[rdHi] >>> 0) + signExt + carry) >>> 0;
}

/** SMLALD/SMLALDX (op 0b1100) and SMLSLD/SMLSLDX (op 0b1101). */
export function executeDualMultiplyLong(core: CortexM33Core, hw0: number, hw1: number): number {
  const regs = core.regs;
  const isSub = ((hw0 >>> 4) & 0xf) === 13;
  const swap = (hw1 & 0x10) !== 0;
  const x = regs.r[hw0 & 0xf];
  const y = regs.r[hw1 & 0xf];
  const yLo = swap ? y >> 16 : (y << 16) >> 16;
  const yHi = swap ? (y << 16) >> 16 : y >> 16;
  const p1 = ((x << 16) >> 16) * yLo;
  const p2 = (x >> 16) * yHi;
  let sum: Int53 = p1;
  sum += isSub ? -p2 : p2;
  addSigned64(core, (hw1 >>> 12) & 0xf, (hw1 >>> 8) & 0xf, sum);
  return 1;
}

/** SMLALBB/BT/TB/TT: 16x16 product accumulated into RdHi:RdLo. */
export function executeSmlalxy(core: CortexM33Core, hw0: number, hw1: number): number {
  const regs = core.regs;
  const op2 = (hw1 >>> 4) & 0xf;
  const x = regs.r[hw0 & 0xf];
  const y = regs.r[hw1 & 0xf];
  const xHalf = (op2 & 2) !== 0 ? x >> 16 : (x << 16) >> 16;
  const yHalf = (op2 & 1) !== 0 ? y >> 16 : (y << 16) >> 16;
  addSigned64(core, (hw1 >>> 12) & 0xf, (hw1 >>> 8) & 0xf, xHalf * yHalf);
  return 1;
}

/** UMAAL: RdHi:RdLo = Rn*Rm + RdLo + RdHi. */
export function executeUmaal(core: CortexM33Core, hw0: number, hw1: number): number {
  const regs = core.regs;
  const rdLo = (hw1 >>> 12) & 0xf;
  const rdHi = (hw1 >>> 8) & 0xf;
  mul64(regs.r[hw0 & 0xf] >>> 0, regs.r[hw1 & 0xf] >>> 0, core.mul64Scratch);
  const addLo: Uint32 = regs.r[rdLo] >>> 0;
  const addHi: Uint32 = regs.r[rdHi] >>> 0;
  const lo1: Uint32 = ((core.mul64Scratch.lo >>> 0) + addLo) >>> 0;
  const carry1 = lo1 < addLo ? 1 : 0;
  const lo2: Uint32 = (lo1 + addHi) >>> 0;
  const carry2 = lo2 < addHi ? 1 : 0;
  regs.r[rdLo] = lo2;
  regs.r[rdHi] = ((core.mul64Scratch.hi >>> 0) + carry1 + carry2) >>> 0;
  return 1;
}

/** SMLAWB/SMLAWT/SMULWB/SMULWT (op 0b0011): the top 32 bits of Rn times a halfword of Rm. */
export function executeWordHalfMultiply(core: CortexM33Core, hw0: number, hw1: number): number {
  const regs = core.regs;
  const ra = (hw1 >>> 12) & 0xf;
  const y = regs.r[hw1 & 0xf];
  const half = (hw1 & 0x10) !== 0 ? y >> 16 : (y << 16) >> 16;
  // The product needs up to 47 bits: multiply in double, divide as a floor
  let product: Float64 = regs.r[hw0 & 0xf] | 0;
  product *= half;
  let result: Int53 = Math.floor(product / 65536);
  if (ra !== 15) {
    result += regs.r[ra] | 0;
    if (result > 0x7fffffff || result < -0x80000000) regs.setQ();
  }
  regs.r[(hw1 >>> 8) & 0xf] = result >>> 0;
  return 1;
}

/** PKHBT/PKHTB: combine halfwords of Rn and the shifted Rm. */
export function executePkh(core: CortexM33Core, hw0: number, hw1: number): number {
  const regs = core.regs;
  const isTb = (hw1 & 0x20) !== 0;
  const imm = (((hw1 >>> 12) & 7) << 2) | ((hw1 >>> 6) & 3);
  const x: Uint32 = regs.r[hw0 & 0xf] >>> 0;
  const y = regs.r[hw1 & 0xf] | 0;
  let result: Uint32 = 0;
  if (isTb) {
    const shifted = (imm === 0 ? y >> 31 : y >> imm) >>> 0;
    result = ((x & 0xffff0000) | (shifted & 0xffff)) >>> 0;
  } else {
    const shifted = (y << imm) >>> 0;
    result = ((shifted & 0xffff0000) | (x & 0xffff)) >>> 0;
  }
  regs.r[(hw1 >>> 8) & 0xf] = result;
  return 1;
}

/** SSAT16/USAT16: saturate both halfwords independently. */
export function executeSat16(core: CortexM33Core, hw0: number, hw1: number): number {
  const regs = core.regs;
  const isUnsigned = (hw0 & 0x80) !== 0;
  // SSAT16 #n encodes n-1, USAT16 #n encodes n: both give the same upper bound 2^field - 1.
  const satImm = hw1 & 0xf;
  const value = regs.r[hw0 & 0xf];
  const hi = (1 << satImm) - 1;
  const lo = isUnsigned ? 0 : -(1 << satImm);
  let result: Uint32 = 0;
  for (let i = 0; i < 2; i++) {
    const v = (value << (16 - i * 16)) >> 16;
    let out = v;
    if (v > hi) {
      out = hi;
      regs.setQ();
    } else if (v < lo) {
      out = lo;
      regs.setQ();
    }
    result |= (out & 0xffff) << (i * 16);
  }
  regs.r[(hw1 >>> 8) & 0xf] = result >>> 0;
  return 1;
}

/** QADD/QSUB/QDADD/QDSUB (hw1[5:4] picks the form): saturating signed 32-bit arithmetic. */
export function executeSaturatingArith(core: CortexM33Core, hw0: number, hw1: number): number {
  const regs = core.regs;
  const form = (hw1 >>> 4) & 3; // 0 QADD, 1 QDADD, 2 QSUB, 3 QDSUB
  const a: Int53 = regs.r[hw1 & 0xf] | 0; // Rm
  const b: Int53 = regs.r[hw0 & 0xf] | 0; // Rn
  let operand: Int53 = b;
  if ((form & 1) !== 0) {
    operand = b * 2;
    if (operand > 0x7fffffff) {
      operand = 0x7fffffff;
      regs.setQ();
    } else if (operand < -0x80000000) {
      operand = -0x80000000;
      regs.setQ();
    }
  }
  let r: Int53 = (form & 2) !== 0 ? a - operand : a + operand;
  if (r > 0x7fffffff) {
    r = 0x7fffffff;
    regs.setQ();
  } else if (r < -0x80000000) {
    r = -0x80000000;
    regs.setQ();
  }
  regs.r[(hw1 >>> 8) & 0xf] = r >>> 0;
  return 1;
}
