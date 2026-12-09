/**
 * Cortex-M33 FPU (CP10/CP11, VFPv5-SP) instruction executor.
 *   Sd = (Vd << 1) | D  where Vd=hw1[15:12], D=hw0[6]
 *   Sn = (Vn << 1) | N  where Vn=hw0[3:0],   N=hw1[7]
 *   Sm = (Vm << 1) | M  where Vm=hw1[3:0],    M=hw1[5]
 */

import { CortexM33Core, NO_DCP_REG } from './core';
import { cyclesIO } from './execute-thumb16';
import * as fpu from './fpu-helpers';
import { FpResult } from './fpu-helpers';
import { Float32, Float64, Uint32 } from '../utils/types';

function getSd(hw0: number, hw1: number): number {
  return (((hw1 >>> 12) & 0xf) << 1) | ((hw0 >>> 6) & 1);
}
function getSn(hw0: number, hw1: number): number {
  return ((hw0 & 0xf) << 1) | ((hw1 >>> 7) & 1);
}
function getSm(hw0: number, hw1: number): number {
  return ((hw1 & 0xf) << 1) | ((hw1 >>> 5) & 1);
}

// regs.s holds raw register bits, as on hardware: moves, loads, stores and VCVT integer
// operands copy them untouched, and only floating-point arithmetic converts at the edge.
// floatToBits/bitsToFloat reinterpret through a shared backing buffer. Module-scope:
// cts2c replaces them with hand-written C bodies, so this only runs under Node and
// needs no per-instance state.
const f32BitsScratch = new Float32Array(1);
const u32BitsScratch = new Uint32Array(f32BitsScratch.buffer);
export function floatToBits(f: Float32): number {
  f32BitsScratch[0] = f;
  return u32BitsScratch[0];
}
export function bitsToFloat(bits: number): Float32 {
  u32BitsScratch[0] = bits;
  return f32BitsScratch[0];
}

/**
 * Bits of an arithmetic result. A NaN here comes from an invalid operation on
 * non-NaN operands, which gives the default NaN on the M33; JS and the host CPU
 * each have their own NaN conventions.
 */
function resultBits(f: Float32): number {
  return isNaN(f) ? fpu.DEFAULT_NAN_BITS : floatToBits(f);
}

/** VLDM/VSTM increment-after (P=0, U=1) and decrement-before (P=1, U=0, W=1) forms. */
function vldmForm(hw0: number): boolean {
  const p = (hw0 >>> 8) & 1;
  const u = (hw0 >>> 7) & 1;
  const w = (hw0 >>> 5) & 1;
  return (p === 0 && u === 1) || (p === 1 && u === 0 && w === 1);
}

/** A denormal register value reads as a signed zero under FZ. */
function flushedBits(bits: Uint32, fpscr: number): Uint32 {
  if ((fpscr & fpu.FPSCR_FZ) !== 0 && (bits & 0x7f800000) === 0) return (bits & 0x80000000) >>> 0;
  return bits;
}

function isNaNBits(bits: number): boolean {
  return (bits & 0x7fffffff) >>> 0 > 0x7f800000;
}

/** One binary op (0 add, 1 sub, 2 mul, 3 div) on register bits, NaN rules included. */
function binaryBits(
  out: FpResult,
  op: number,
  aBits: Uint32,
  bBits: Uint32,
  fpscr: number
): Uint32 {
  const nan = fpu.processNaNs(fpscr, aBits, bBits, 0);
  if (nan !== 0) {
    out.fpscr = fpu.signallingNaNFlags(fpscr, aBits, bBits, 0);
    return nan;
  }
  const a: Float32 = bitsToFloat(aBits);
  const b: Float32 = bitsToFloat(bBits);
  if (op === 0) fpu.f32add(fpscr, a, b, out);
  else if (op === 1) fpu.f32sub(fpscr, a, b, out);
  else if (op === 2) fpu.f32mul(fpscr, a, b, out);
  else fpu.f32div(fpscr, a, b, out);
  return resultBits(out.value);
}

/** Integer (or scaled integer) to binary32 bits under FPSCR.RMode. */
function intToFloatBits(value: Float64, fpscr: number, out: FpResult): Uint32 {
  if (value === 0) {
    out.fpscr = fpscr;
    return 0;
  }
  fpu.fpRound(value, 0, fpscr, out);
  return floatToBits(out.value);
}

/**
 * FPU timing measured on an RP2350A: arithmetic, conversions and rounding deliver their
 * result one cycle late to the next FP instruction; the multiply-accumulate family takes
 * four cycles (three for the accumulator operand); VDIV and VSQRT occupy the unit for 14.
 * Moves, VABS/VNEG, VSEL and loads have no latency.
 */
const FP_LATE = 2;
const FP_MAC_LATENCY = 4;
const FP_LONG_BUSY = 14;

/** Cycles instruction `now` has to wait for the registers (-1 for none) and the unit. */
function fpWait(core: CortexM33Core, arith: boolean, a: number, b: number, c: number): number {
  const now = core.cycles;
  let ready: number = arith ? core.fpBusyUntil : 0;
  if (a >= 0 && core.fpReady[a] > ready) ready = core.fpReady[a];
  if (b >= 0 && core.fpReady[b] > ready) ready = core.fpReady[b];
  if (c >= 0 && core.fpReady[c] - 1 > ready) ready = core.fpReady[c] - 1; // accumulator operand
  return ready > now ? ready - now : 0;
}

/** Wait and result bookkeeping for one decoded FP instruction; returns the cycles waited. */
function fpuTiming(core: CortexM33Core, hw0: number, hw1: number): number {
  const sd = getSd(hw0, hw1);
  const sn = getSn(hw0, hw1);
  const sm = getSm(hw0, hw1);
  const coproc = (hw1 >>> 8) & 0xf;
  const second = (hw1 & 0x40) !== 0;
  let wait = 0;
  let dest = -1;
  let latency = 1;
  let busy = 0;
  const opc1 = (hw0 >>> 4) & 0xb;
  if (
    (hw0 & 0xff00) === 0xee00 &&
    (hw1 & 0x10) === 0 &&
    (opc1 <= 0x3 || opc1 === 0x8 || opc1 === 0x9 || opc1 === 0xa)
  ) {
    if (opc1 === 0x0 || opc1 === 0x1 || opc1 === 0x9 || opc1 === 0xa) {
      wait = fpWait(core, true, sn, sm, sd);
      latency = FP_MAC_LATENCY;
    } else {
      wait = fpWait(core, true, sn, sm, -1);
      latency = FP_LATE;
      if (opc1 === 0x8) {
        busy = FP_LONG_BUSY;
        latency = FP_LONG_BUSY + 1;
      }
    }
    dest = sd;
  } else if ((hw0 & 0xffb0) === 0xeeb0 && (hw1 & 0x10) === 0) {
    const opc3 = hw0 & 0xf;
    if (!second) {
      dest = sd; // VMOV immediate
    } else if (opc3 < 2) {
      // VMOV/VABS/VNEG take no extra cycle; VSQRT (opc3=1, hw1[7]=1) occupies the unit.
      wait = fpWait(core, opc3 === 1 && (hw1 & 0x80) !== 0, -1, sm, -1);
      dest = sd;
      if (opc3 === 1 && (hw1 & 0x80) !== 0) {
        busy = FP_LONG_BUSY;
        latency = FP_LONG_BUSY + 1;
      }
    } else if (opc3 === 4 || opc3 === 5) {
      wait = fpWait(core, true, sd, opc3 === 4 ? sm : -1, -1); // VCMP has no register result
    } else {
      const fixed = opc3 === 0xa || opc3 === 0xb || opc3 === 0xe || opc3 === 0xf;
      wait = fpWait(core, true, fixed ? sd : sm, opc3 === 3 ? sd : -1, -1); // VCVTB.F16 keeps half of Sd
      dest = sd;
      latency = FP_LATE;
    }
  } else if ((hw0 & 0xffb8) === 0xfeb8 && (hw1 & 0x10) === 0) {
    wait = fpWait(core, true, sm, -1, -1);
    dest = sd;
    latency = FP_LATE;
  } else if ((hw0 & 0xffb0) === 0xfe80 && (hw1 & 0x10) === 0) {
    wait = fpWait(core, true, sn, sm, -1);
    dest = sd;
    latency = FP_LATE;
  } else if ((hw0 & 0xff80) === 0xfe00) {
    wait = fpWait(core, true, sn, sm, -1);
    dest = sd;
  } else if ((hw0 & 0x0f00) === 0x0e00 && (hw1 & 0x10) !== 0 && ((hw0 >>> 5) & 7) !== 7) {
    // VMOV Sn, Rt (to the FPU, no latency) / VMOV Rt, Sn (waits for the value)
    if ((hw0 & 0x10) === 0) dest = sn;
    else {
      wait = fpWait(core, false, sn, -1, -1);
      core.lateLo = (hw1 >>> 12) & 0xf; // the core register arrives a cycle late
      core.lateHi = NO_DCP_REG;
      core.lateSkipsDcp = false;
    }
  } else if ((hw0 & 0xff00) === 0xed00 && (hw0 & 0x20) === 0) {
    if ((hw0 & 0x10) === 0) wait = fpWait(core, false, sd, -1, -1); // VSTR
    else dest = sd;
  }
  if (dest >= 0) {
    const issue = core.cycles + wait;
    core.fpReady[dest] = issue + latency;
    if (busy > 0) core.fpBusyUntil = issue + busy;
  }
  void coproc;
  return wait;
}

export function fpuExecute(core: CortexM33Core, hw0: number, hw1: number): number {
  const cycles = fpuExecuteInner(core, hw0, hw1);
  if (cycles < 0 || ((hw1 >>> 8) & 0xf) !== 10) return cycles;
  return cycles + fpuTiming(core, hw0, hw1);
}

function fpuExecuteInner(core: CortexM33Core, hw0: number, hw1: number): number {
  const regs = core.regs;
  let fpscr = regs.fpscr;
  const coproc = (hw1 >>> 8) & 0xf;
  if (coproc !== 10 && coproc !== 11) return -1;

  // CPACR check.
  if ((core.ppb().cpacr & (0x3 << 20)) !== 0x3 << 20) {
    core.ppb().cfsr |= 1 << 21; // NOCP
    return -1; // caller dispatches UsageFault via pendingFault
  }

  // Data processing, three registers. opc1 = hw0[7:4] without the D bit: 0 VMLA/VMLS,
  // 1 VNMLA/VNMLS, 2 VMUL/VNMUL, 3 VADD/VSUB, 8 VDIV (hw1[6] selects the second form). hw1[4]
  // = 1 marks the register-transfer encodings that share these hw0 values.
  const opc1 = (hw0 >>> 4) & 0xb;
  const out = core.fpResultScratch;
  if (
    (hw0 & 0xff00) === 0xee00 &&
    (hw1 & 0x10) === 0 &&
    (opc1 === 0x0 || opc1 === 0x1 || opc1 === 0x2 || opc1 === 0x3 || opc1 === 0x8)
  ) {
    const sd = getSd(hw0, hw1);
    const sn = getSn(hw0, hw1);
    const sm = getSm(hw0, hw1);
    const second = (hw1 & 0x40) !== 0;
    let bits: Uint32 = 0;
    if (opc1 === 0x3) {
      bits = binaryBits(out, second ? 1 : 0, regs.s[sn], regs.s[sm], fpscr);
    } else if (opc1 === 0x2) {
      bits = binaryBits(out, 2, regs.s[sn], regs.s[sm], fpscr);
      // VNMUL negates its result, NaNs included
      if (second) bits = (bits ^ 0x80000000) >>> 0;
    } else if (opc1 === 0x8) {
      bits = binaryBits(out, 3, regs.s[sn], regs.s[sm], fpscr);
    } else {
      // VMLA/VMLS/VNMLA/VNMLS: a multiply rounded on its own, then an add.
      //   VMLA: Sd + P   VMLS: Sd - P   VNMLA: -Sd - P   VNMLS: -Sd + P
      let product: Uint32 = binaryBits(out, 2, regs.s[sn], regs.s[sm], fpscr);
      fpscr = out.fpscr;
      if (second) product = (product ^ 0x80000000) >>> 0;
      const addend: Uint32 = opc1 === 0x1 ? (regs.s[sd] ^ 0x80000000) >>> 0 : regs.s[sd];
      bits = binaryBits(out, 0, addend, product, fpscr);
    }
    regs.s[sd] = bits;
    regs.fpscr = out.fpscr;
    return 1;
  }

  // Fused multiply-add family: VFMA/VFMS (opc1=0xa) and VFNMA/VFNMS
  // (opc1=0x9), same D-bit-masked `opc1` as the three-register group above.
  // hw1[6] negates the product in both families; opc1=0x9 additionally
  // negates the addend:
  //   Sd = Sd + Sn*Sm       (VFMA,  opc1=0xa, hw1[6]=0)
  //   Sd = Sd + (-Sn)*Sm    (VFMS,  opc1=0xa, hw1[6]=1)
  //   Sd = -Sd + (-Sn)*Sm   (VFNMA, opc1=0x9, hw1[6]=1)
  //   Sd = -Sd + Sn*Sm      (VFNMS, opc1=0x9, hw1[6]=0)
  // opc1=0xa also matches VMSR (hw0=0xeee1's D-masked nibble is also 0xa),
  // so this additionally requires hw1[4]=0, the data-processing/
  // register-transfer discriminator.
  if ((hw0 & 0xff00) === 0xee00 && (opc1 === 0xa || opc1 === 0x9) && (hw1 & 0x10) === 0) {
    const sd = getSd(hw0, hw1);
    const sn = getSn(hw0, hw1);
    const sm = getSm(hw0, hw1);
    const negateAddend = opc1 === 0x9; // VFNMA/VFNMS
    const negateProduct = (hw1 & 0x40) !== 0; // VFMS/VFNMA (hw1[6]=1 in both families)
    // FPMulAdd(addend, op1, op2) sees the operands after these negations
    const addendBits = negateAddend ? (regs.s[sd] ^ 0x80000000) >>> 0 : regs.s[sd];
    const op1Bits = negateProduct ? (regs.s[sn] ^ 0x80000000) >>> 0 : regs.s[sn];
    const nan = fpu.processNaNs(fpscr, addendBits, op1Bits, regs.s[sm]);
    if (nan !== 0) {
      let flags = fpu.signallingNaNFlags(fpscr, addendBits, op1Bits, regs.s[sm]);
      // A quiet NaN addend still gives the default NaN for infinity times zero
      const product0 = (op1Bits & 0x7fffffff) === 0 || (regs.s[sm] & 0x7fffffff) === 0;
      const productInf =
        (op1Bits & 0x7fffffff) === 0x7f800000 || (regs.s[sm] & 0x7fffffff) === 0x7f800000;
      const invalidProduct = product0 && productInf;
      if (invalidProduct) flags |= fpu.FPSCR_IOC;
      regs.s[sd] = invalidProduct ? fpu.DEFAULT_NAN_BITS : nan;
      regs.fpscr = flags;
      return 1;
    }
    fpu.f32fma(
      fpscr,
      bitsToFloat(regs.s[sd]),
      bitsToFloat(regs.s[sn]),
      bitsToFloat(regs.s[sm]),
      negateAddend,
      negateProduct,
      out
    );
    regs.s[sd] = resultBits(out.value);
    regs.fpscr = out.fpscr;
    return 1;
  }

  // VMOV imm and the unary/conversion group: hw0 = 0xeeb0..0xeebf, hw1[4]=0.
  if ((hw0 & 0xffb0) === 0xeeb0 && (hw1 & 0x10) === 0) {
    const sd = getSd(hw0, hw1);
    const sm = getSm(hw0, hw1);
    const opc3 = hw0 & 0xf;
    const nBit = (hw1 >>> 7) & 1;
    const rmode = (fpscr >>> 22) & 3;

    if ((hw1 & 0x40) === 0) {
      // VMOV.F32 Sd, #imm. imm8 = (hw0[3:0] << 4) | hw1[3:0].
      const imm8 = ((hw0 & 0xf) << 4) | (hw1 & 0xf);
      const sign = (imm8 >>> 7) & 1;
      const b = (imm8 >>> 6) & 1;
      const notB = b ^ 1;
      const repB = b ? 0x1f : 0;
      const payload = imm8 & 0x3f;
      regs.s[sd] = ((sign << 31) | (notB << 30) | (repB << 25) | (payload << 19)) >>> 0;
      return 1;
    }
    if (opc3 === 0 && nBit === 0) {
      regs.s[sd] = regs.s[sm];
    } else if (opc3 === 0) {
      // VABS and VNEG only touch the sign bit, NaN payloads included.
      regs.s[sd] = regs.s[sm] & 0x7fffffff;
    } else if (opc3 === 1 && nBit === 0) {
      regs.s[sd] = (regs.s[sm] ^ 0x80000000) >>> 0;
    } else if (opc3 === 1) {
      const nan = fpu.processNaNs(fpscr, regs.s[sm], 0, 0);
      if (nan !== 0) {
        fpscr = fpu.signallingNaNFlags(fpscr, regs.s[sm], 0, 0);
        regs.s[sd] = nan;
      } else {
        fpu.f32sqrt(fpscr, bitsToFloat(regs.s[sm]), out);
        fpscr = out.fpscr;
        regs.s[sd] = resultBits(out.value);
      }
    } else if (opc3 === 2) {
      // VCVTB/VCVTT.F32.F16: the half in the bottom (B) or top (T) of Sm
      const half = nBit ? regs.s[sm] >>> 16 : regs.s[sm] & 0xffff;
      regs.s[sd] = fpu.f16toF32Bits(half, fpscr, out);
      fpscr = out.fpscr;
    } else if (opc3 === 3) {
      // VCVTB/VCVTT.F16.F32: the other half of Sd is kept
      const half = fpu.f32toF16Bits(regs.s[sm], fpscr, out);
      fpscr = out.fpscr;
      regs.s[sd] = nBit
        ? ((regs.s[sd] & 0xffff) | (half << 16)) >>> 0
        : ((regs.s[sd] & 0xffff0000) | half) >>> 0;
    } else if (opc3 === 4 || opc3 === 5) {
      // VCMP/VCMPE Sd, Sm (opc3=4) or Sd, #0.0 (opc3=5); hw1[7] is the E (signalling) bit.
      const bBits: Uint32 = opc3 === 5 ? 0 : regs.s[sm];
      fpu.f32cmp(
        fpscr,
        bitsToFloat(regs.s[sd]),
        bitsToFloat(bBits),
        regs.s[sd],
        bBits,
        nBit === 1,
        out
      );
      fpscr = out.fpscr;
    } else if (opc3 === 6 || opc3 === 7) {
      // VRINTR (hw1[7]=0) / VRINTZ (1) / VRINTX (opc3=7)
      const nan = fpu.processNaNs(fpscr, regs.s[sm], 0, 0);
      if (nan !== 0) {
        fpscr = fpu.signallingNaNFlags(fpscr, regs.s[sm], 0, 0);
        regs.s[sd] = nan;
      } else {
        const mode = opc3 === 6 && nBit === 1 ? 3 : rmode;
        fpu.f32roundInt(fpscr, bitsToFloat(regs.s[sm]), mode, opc3 === 7, out);
        fpscr = out.fpscr;
        regs.s[sd] = resultBits(out.value);
      }
    } else if (opc3 === 0x8) {
      // VCVT.F32.{U32,S32} Sd, Sm; hw1[7]: 1 = signed. Rounds under FPSCR.RMode.
      let value: Float64 = regs.s[sm] >>> 0;
      if (nBit === 1 && value >= 2147483648) value -= 4294967296;
      regs.s[sd] = intToFloatBits(value, fpscr, out);
      fpscr = out.fpscr;
    } else if (opc3 === 0xa || opc3 === 0xb) {
      // VCVT.F32.{S16,U16,S32,U32} Sdm, Sdm, #fbits (opc3=0xa signed, 0xb unsigned);
      // hw1[7] picks the 32-bit integer; imm4:i encodes the width minus fbits.
      const width = nBit ? 32 : 16;
      const fbits = width - (2 * (hw1 & 0xf) + ((hw1 >>> 5) & 1));
      if (fbits < 0) return -1;
      let value: Float64 = width === 32 ? regs.s[sd] >>> 0 : regs.s[sd] & 0xffff;
      if (opc3 === 0xa) {
        if (width === 32 && value >= 2147483648) value -= 4294967296;
        else if (width === 16 && value >= 32768) value -= 65536;
      }
      // Fixed-point conversions always round to nearest
      regs.s[sd] = intToFloatBits(value / Math.pow(2, fbits), fpscr & ~0x00c00000, out);
      fpscr = out.fpscr | (fpscr & 0x00c00000);
    } else if (opc3 === 0xc || opc3 === 0xd) {
      // VCVT/VCVTR.{U32,S32}.F32: hw1[7]=1 rounds toward zero, 0 uses FPSCR.RMode.
      regs.s[sd] = fpu.f32toFixed(
        fpscr,
        bitsToFloat(regs.s[sm]),
        32,
        opc3 === 0xd,
        0,
        nBit === 1 ? 3 : rmode,
        out
      );
      fpscr = out.fpscr;
    } else if (opc3 === 0xe || opc3 === 0xf) {
      // VCVT.{S16,U16,S32,U32}.F32 Sdm, Sdm, #fbits (opc3=0xe signed, 0xf unsigned)
      const width = nBit ? 32 : 16;
      const fbits = width - (2 * (hw1 & 0xf) + ((hw1 >>> 5) & 1));
      if (fbits < 0) return -1;
      regs.s[sd] = fpu.f32toFixed(
        fpscr,
        bitsToFloat(regs.s[sd]),
        width,
        opc3 === 0xe,
        fbits,
        3,
        out
      );
      fpscr = out.fpscr;
    } else {
      return -1;
    }
    regs.fpscr = fpscr;
    return 1;
  }

  // VRINTA/N/P/M and VCVTA/N/P/M (hw0 = 0xfeb8..0xfebf): rounding mode A, N, P, M by hw0[1:0].
  if ((hw0 & 0xffb8) === 0xfeb8 && (hw1 & 0x10) === 0) {
    const sd = getSd(hw0, hw1);
    const sm = getSm(hw0, hw1);
    const mode = (hw0 & 3) === 0 ? 4 : (hw0 & 3) === 1 ? 0 : (hw0 & 3) === 2 ? 1 : 2;
    if ((hw0 & 4) === 0) {
      const nan = fpu.processNaNs(fpscr, regs.s[sm], 0, 0);
      if (nan !== 0) {
        regs.fpscr = fpu.signallingNaNFlags(fpscr, regs.s[sm], 0, 0);
        regs.s[sd] = nan;
      } else {
        fpu.f32roundInt(fpscr, bitsToFloat(regs.s[sm]), mode, false, out);
        regs.fpscr = out.fpscr;
        regs.s[sd] = resultBits(out.value);
      }
    } else {
      regs.s[sd] = fpu.f32toFixed(
        fpscr,
        bitsToFloat(regs.s[sm]),
        32,
        (hw1 & 0x80) !== 0,
        0,
        mode,
        out
      );
      regs.fpscr = out.fpscr;
    }
    return 1;
  }

  // VMAXNM/VMINNM (hw0 = 0xfe80 | D<<6, hw1[6] selects min)
  if ((hw0 & 0xffb0) === 0xfe80 && (hw1 & 0x10) === 0) {
    const sd = getSd(hw0, hw1);
    const aRaw: Uint32 = regs.s[getSn(hw0, hw1)];
    const bRaw: Uint32 = regs.s[getSm(hw0, hw1)];
    const aBits: Uint32 = flushedBits(aRaw, fpscr);
    const bBits: Uint32 = flushedBits(bRaw, fpscr);
    const nan = fpu.processNaNs(fpscr, aBits, bBits, 0);
    if (nan !== 0 && isNaNBits(aBits) && isNaNBits(bBits)) {
      regs.fpscr = fpu.signallingNaNFlags(fpscr, aRaw, bRaw, 0);
      regs.s[sd] = nan;
    } else {
      // a quiet NaN against a number gives the number; a signalling NaN is quieted
      regs.fpscr = fpu.signallingNaNFlags(fpscr, aRaw, bRaw, 0);
      if (nan !== 0 && fpu.signallingNaN(aBits, bBits)) regs.s[sd] = nan;
      else
        regs.s[sd] = fpu.f32maxMinNum(
          bitsToFloat(aBits),
          bitsToFloat(bBits),
          aBits,
          bBits,
          (hw1 & 0x40) === 0
        );
    }
    return 1;
  }

  // MCRR/MRRC VMOV (two ARM regs ↔ two consecutive S regs). hw0[7:4]=0100 (MCRR,
  // ARM→FP) or 0101 (MRRC, FP→ARM). Sm = Vm:M = hw1[3:0]:hw1[5]; Sm+1 must exist,
  // so Sm=31 is undefined. Rt2=hw0[3:0], Rt=hw1[15:12], coproc=hw1[11:8]=10.
  if (((hw0 & 0xfff0) === 0xec40 || (hw0 & 0xfff0) === 0xec50) && coproc === 10) {
    if ((hw1 & 0xd0) !== 0x10) return -1;
    const isLoad = (hw0 >>> 4) & 1; // 0=MCRR(ARM→FP), 1=MRRC(FP→ARM)
    const rt = (hw1 >>> 12) & 0xf;
    const rt2 = hw0 & 0xf;
    const sn = ((hw1 & 0xf) << 1) | ((hw1 >>> 5) & 1);
    if (sn === 31) return -1;
    const sm = sn + 1;
    if (isLoad) {
      // MRRC: FP → ARM
      regs.r[rt] = regs.s[sn];
      regs.r[rt2] = regs.s[sm];
    } else {
      // MCRR: ARM → FP
      regs.s[sn] = regs.r[rt] >>> 0;
      regs.s[sm] = regs.r[rt2] >>> 0;
    }
    return 1;
  }

  // VMOV between two ARM registers and a doubleword: VMOV Dm, Rt, Rt2 (hw0[7:4]=0100)
  // or VMOV Rt, Rt2, Dm (0101), with coproc=11. Dm = M:Vm = hw1[5]:hw1[3:0]; its low
  // word (S2m) pairs with Rt, its high word (S2m+1) with Rt2. The M33 has D0..D15
  // only, so M=1 is undefined.
  if (((hw0 & 0xfff0) === 0xec40 || (hw0 & 0xfff0) === 0xec50) && coproc === 11) {
    if ((hw1 & 0xd0) !== 0x10) return -1;
    const toArm = (hw0 >>> 4) & 1;
    const rt = (hw1 >>> 12) & 0xf;
    const rt2 = hw0 & 0xf;
    const sLow = (hw1 & 0xf) << 1;
    if (toArm) {
      regs.r[rt] = regs.s[sLow];
      regs.r[rt2] = regs.s[sLow + 1];
    } else {
      regs.s[sLow] = regs.r[rt] >>> 0;
      regs.s[sLow + 1] = regs.r[rt2] >>> 0;
    }
    return 1;
  }

  // VMOV Dd[x], Rt (L=0) / VMOV Rt, Dd[x] (L=1): the 32-bit scalar form on coproc 11. Dd is D:Vd
  // and the lane x = hw0[5] picks one of its two words, so the S index is 2*Dd + x. The 8- and
  // 16-bit forms (hw0[6] or hw1[6:5] set) are not implemented and stay undefined.
  if ((hw0 & 0x0f00) === 0x0e00 && (hw1 & 0x10) !== 0 && coproc === 11) {
    const dd = (hw0 & 0xf) | (((hw1 >>> 7) & 1) << 4);
    if ((hw0 & 0x40) !== 0 || (hw1 & 0x60) !== 0 || dd >= 16) return -1;
    const sn = dd * 2 + ((hw0 >>> 5) & 1);
    const rt = (hw1 >>> 12) & 0xf;
    if (((hw0 >>> 4) & 1) === 0) regs.s[sn] = regs.r[rt];
    else regs.r[rt] = regs.s[sn];
    return 1;
  }

  // Register-transfer group: hw0[11:8]=0xE with hw1[4]=1 (the MCR/MRC form).
  // opc_hi = hw0[7:5]: 0b111 → VMRS/VMSR (FPSCR), else VMOV Sn<->Rt.
  // The L bit hw0[4] selects direction (0 = ARM→coproc, 1 = coproc→ARM).
  if ((hw0 & 0x0f00) === 0x0e00 && (hw1 & 0x10) !== 0) {
    const opcHi = (hw0 >>> 5) & 0x7;
    const l = (hw0 >>> 4) & 1;
    const rt = (hw1 >>> 12) & 0xf;
    if (opcHi === 0b111) {
      // VMRS (L=1) / VMSR (L=0).
      if (l === 1) {
        if (rt === 15) {
          // VMRS APSR_nzcv, FPSCR — copy FPSCR NZCV into APSR. Inlined rather than
          // calling getFpscrNzcv(), which would heap-allocate a struct (cts2c
          // interface promotion) on this hot dispatch path for just these 4 bits.
          regs.xpsr = (regs.xpsr & ~0xf0000000) | (fpscr & 0xf0000000);
        } else {
          regs.r[rt] = fpscr;
        }
      } else {
        regs.fpscr = regs.r[rt] & 0xf7c0009f; // writable bits: NZCV, AHP, DN, FZ, RMode, cumulative flags
      }
      return l === 1 && rt === 15 ? 2 : 1;
    }
    // VMOV Sn, Rt (L=0) / VMOV Rt, Sn (L=1). Sn is independent of Rt.
    const sn = getSn(hw0, hw1);
    if (l === 0) {
      regs.s[sn] = regs.r[rt];
    } else {
      regs.r[rt] = regs.s[sn];
    }
    return 1;
  }

  // VLDR/VSTR (single or double register). Encoding: hw0 = 1110_1101_P_U_D_W_L_Rn
  // with P=1, W=0 (bits[15:8]=0xED, bit5=0). U=hw0[7] selects add/subtract,
  // D=hw0[6] is part of Sd/Dd, L=hw0[4] is load/store. (VPUSH has W=1 so is
  // excluded here.) coproc (hw1[11:8]) 0xA = single (one word), 0xB = double
  // (two words; M-profile D16 fixes D=0 so getSd() already equals 2*Dd).
  if ((hw0 & 0xff00) === 0xed00 && (hw0 & 0x20) === 0) {
    const isLoad = (hw0 & 0x10) !== 0; // L bit
    const u = (hw0 & 0x80) !== 0; // U bit (add/subtract), NOT a low Rn bit
    const sd = getSd(hw0, hw1);
    const rn = hw0 & 0xf;
    const imm8 = hw1 & 0xff;
    const offset = imm8 << 2;
    // PC-relative uses Align(PC,4); regs.pc already reads as opcodePC+4.
    const base = rn === 15 ? (regs.pc & ~0x3) >>> 0 : regs.r[rn];
    const addr = (u ? base + offset : base - offset) >>> 0;
    if (isLoad) {
      regs.s[sd] = core.chip.readUint32(addr);
      if (coproc === 11) {
        regs.s[sd + 1] = core.chip.readUint32((addr + 4) >>> 0);
      }
    } else {
      core.chip.writeUint32(addr, regs.s[sd]);
      if (coproc === 11) {
        core.chip.writeUint32((addr + 4) >>> 0, regs.s[sd + 1]);
      }
    }
    return (coproc === 11 ? 2 : 1) + cyclesIO(core, addr, !isLoad);
  }

  // VSCCLRM is Armv8.1-M. The Cortex-M33 (Armv8-M Mainline) takes it as UNDEFINED: a hardware
  // probe on RP2350 raised UsageFault with CFSR.UNDEFINSTR for both the S and D forms. It must
  // be rejected here, before the VLDM branch below, whose form check also matches 0xec9f.
  if (hw0 === 0xec9f && (coproc === 10 || coproc === 11)) {
    core.ppb().cfsr |= 1 << 16; // UNDEFINSTR
    core.pendingFault = 0; // Fault.UsageFault
    return -1;
  }

  // VLDM/VSTM (load/store multiple single-precision registers). General form
  // that covers VPUSH/VPOP and arbitrary base registers. The 0xec/0xed prefix
  // plus coproc=10 identifies this class, EXCLUDING MCRR/MRRC (VMOV
  // two-register) which shares the prefix but has hw0[7:5]=0b010/0b11.
  // Fields: U=hw0[7], D=hw0[6], W=hw0[5], L=hw0[4], Rn=hw0[3:0];
  // hw1: Vd[15:12], coproc[11:8], imm8[7:0].
  // Verified against `arm-none-eabi-as`.
  if (
    ((hw0 & 0xff00) === 0xec00 || (hw0 & 0xff00) === 0xed00) &&
    (coproc === 10 || coproc === 11) &&
    vldmForm(hw0)
  ) {
    const u = (hw0 >>> 7) & 1;
    const w = (hw0 >>> 5) & 1;
    const isLoad = (hw0 >>> 4) & 1;
    const rn = hw0 & 0xf;
    const sd = getSd(hw0, hw1);
    const count = hw1 & 0xff;
    let addr = u ? regs.r[rn] >>> 0 : (regs.r[rn] - count * 4) >>> 0;
    let cycles = 0;
    for (let i = 0; i < count; i++) {
      if (isLoad) {
        regs.s[sd + i] = core.chip.readUint32(addr);
      } else {
        core.chip.writeUint32(addr, regs.s[sd + i]);
      }
      cycles += 1 + cyclesIO(core, addr, !isLoad);
      addr = (addr + 4) >>> 0;
    }
    if (w) {
      regs.r[rn] = u ? (regs.r[rn] + count * 4) >>> 0 : (regs.r[rn] - count * 4) >>> 0;
    }
    return count > 0 ? cycles : 1;
  }

  // VPUSH/VPOP: hw0 is always 0xed2d (VPUSH) or 0xecbd (VPOP).
  if (hw0 === 0xed2d) {
    const sd = getSd(hw0, hw1);
    const imm8 = hw1 & 0xff;
    let addr = (regs.sp - imm8 * 4) >>> 0;
    let cycles = 0;
    for (let i = 0; i < imm8; i++) {
      core.chip.writeUint32(addr, regs.s[sd + i]);
      cycles += 1 + cyclesIO(core, addr, true);
      addr = (addr + 4) >>> 0;
    }
    regs.sp = (regs.sp - imm8 * 4) >>> 0;
    return imm8 > 0 ? cycles : 1;
  }
  if (hw0 === 0xecbd) {
    const sd = getSd(hw0, hw1);
    const imm8 = hw1 & 0xff;
    let addr = regs.sp;
    let cycles = 0;
    for (let i = 0; i < imm8; i++) {
      regs.s[sd + i] = core.chip.readUint32(addr);
      cycles += 1 + cyclesIO(core, addr, false);
      addr = (addr + 4) >>> 0;
    }
    regs.sp = (regs.sp + imm8 * 4) >>> 0;
    return imm8 > 0 ? cycles : 1;
  }

  // VSEL{cc}.F32 Sd, Sn, Sm — ARMv8-M-specific conditional select: Sd = Sn if
  // cc holds, else Sm. Distinct top-level prefix (hw0[15:8]=0xfe, not the
  // 0xee data-processing prefix every other instruction in this file uses),
  // so it can't collide with any D-bit/opc1 ambiguity above. Only 4
  // conditions are encodable (hw0[5:4]): EQ, VS, GE, GT — evaluated against
  // the *APSR* condition flags (regs.N/Z/C/V, same ones a normal conditional
  // branch reads), not FPSCR's comparison flags.
  if ((hw0 & 0xff80) === 0xfe00) {
    const cc = (hw0 >>> 4) & 0x3;
    const sd = getSd(hw0, hw1);
    const sn = getSn(hw0, hw1);
    const sm = getSm(hw0, hw1);
    let condHolds: boolean;
    switch (cc) {
      case 0: // EQ
        condHolds = regs.Z;
        break;
      case 1: // VS
        condHolds = regs.V;
        break;
      case 2: // GE
        condHolds = regs.N === regs.V;
        break;
      default: // GT
        condHolds = !regs.Z && regs.N === regs.V;
        break;
    }
    regs.s[sd] = condHolds ? regs.s[sn] : regs.s[sm];
    return 1;
  }

  return -1;
}
