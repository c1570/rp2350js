/**
 * Cortex-M33 FPU (CP10/CP11, VFPv5-SP) instruction executor.
 *   Sd = (Vd << 1) | D  where Vd=hw1[15:12], D=hw0[6]
 *   Sn = (Vn << 1) | N  where Vn=hw0[3:0],   N=hw1[7]
 *   Sm = (Vm << 1) | M  where Vm=hw1[3:0],    M=hw1[5]
 */

import { CortexM33Core } from './core';
import * as fpu from './fpu-helpers';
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

export function fpuExecute(core: CortexM33Core, hw0: number, hw1: number): number {
  const regs = core.regs;
  let fpscr = regs.fpscr;
  const coproc = (hw1 >>> 8) & 0xf;
  if (coproc !== 10 && coproc !== 11) return -1;

  // CPACR check.
  if ((core.ppb().cpacr & (0x3 << 20)) !== 0x3 << 20) {
    core.ppb().cfsr |= 1 << 21; // NOCP
    return -1; // caller dispatches UsageFault via pendingFault
  }

  // Three-register data processing: hw0[7:4] = opc1 (VADD/VSUB opc1=0x3 with
  // hw1[6] distinguishing add/sub, VMUL opc1=0x2, VDIV opc1=0x8). Bit1 of
  // this nibble is hw0 bit6, the D bit from Sd's encoding (see getSd), not
  // part of the opcode — mask it out, or an odd Sd flips VDIV's opc1
  // (0b1000) to 0b1100 and the dispatch below is missed entirely.
  const opc1 = (hw0 >>> 4) & 0xb;

  // Three-register arithmetic: only for data-processing prefix (hw0[15:8]=0xee).
  if ((hw0 & 0xff00) === 0xee00 && (opc1 === 0x3 || opc1 === 0x2 || opc1 === 0x8)) {
    const sd = getSd(hw0, hw1);
    const sn = getSn(hw0, hw1);
    const sm = getSm(hw0, hw1);
    const nan = fpu.processNaNs(fpscr, regs.s[sn], regs.s[sm], 0);
    if (nan !== 0) {
      // VNMUL negates its result, NaNs included
      const negate = opc1 === 0x2 && (hw1 & 0x40) !== 0;
      regs.s[sd] = negate ? (nan ^ 0x80000000) >>> 0 : nan;
      regs.fpscr = fpu.signallingNaNFlags(fpscr, regs.s[sn], regs.s[sm], 0);
      return 1;
    }
    const a = bitsToFloat(regs.s[sn]);
    const b = bitsToFloat(regs.s[sm]);
    let result: Float32;
    if (opc1 === 0x3) {
      // VADD (hw1[6]=0) or VSUB (hw1[6]=1).
      const sub = (hw1 & 0x40) !== 0;
      if (sub) fpu.f32sub(fpscr, a, b, core.fpResultScratch);
      else fpu.f32add(fpscr, a, b, core.fpResultScratch);
      result = core.fpResultScratch.value;
      fpscr = core.fpResultScratch.fpscr;
    } else if (opc1 === 0x2) {
      // VMUL (hw1[6]=0) or VNMUL (hw1[6]=1). The negate is a pure sign flip
      // applied after the multiply (no exception-flag change), per FPNeg §A2.2.6.
      const negate = (hw1 & 0x40) !== 0;
      fpu.f32mul(fpscr, a, b, core.fpResultScratch);
      result = core.fpResultScratch.value;
      fpscr = core.fpResultScratch.fpscr;
      if (negate) result = -result;
    } else {
      // VDIV.
      fpu.f32div(fpscr, a, b, core.fpResultScratch);
      result = core.fpResultScratch.value;
      fpscr = core.fpResultScratch.fpscr;
    }
    regs.s[sd] = resultBits(result);
    regs.fpscr = fpscr;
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
      core.fpResultScratch
    );
    regs.s[sd] = resultBits(core.fpResultScratch.value);
    regs.fpscr = core.fpResultScratch.fpscr;
    return 1;
  }

  // hw0[7:4] = 0xb: VMOV imm (hw1[6]=0) or unary/misc (hw1[6]=1), only for
  // the data-processing prefix (hw0[15:8]=0xee). The group check masks OUT
  // bit6 (the D bit from Sd's encoding, see getSd) rather than comparing the
  // whole nibble — comparing the raw nibble only matches 0xb when Sd is even
  // (D=0) and misses every odd-Sd unary op (VABS/VNEG/VSQRT/VMOV/VCMP). The
  // broadened bit7/5/4 mask is also satisfied by VMRS/VMOV-Rt<->Sn
  // (register-transfer, e.g. VMRS hw0=0xeef1), so this additionally requires
  // hw1[4]=0, the data-processing/register-transfer discriminator.
  if ((hw0 & 0xff00) === 0xee00 && (hw0 & 0xb0) === 0xb0 && (hw1 & 0x10) === 0) {
    const op2Lo = (hw1 >>> 6) & 1;
    const sd = getSd(hw0, hw1);
    const sm = getSm(hw0, hw1);

    if (op2Lo === 0) {
      // VMOV.F32 Sd, #imm. imm8 = (hw0[3:0] << 4) | hw1[3:0].
      const imm8 = ((hw0 & 0xf) << 4) | (hw1 & 0xf);
      const sign = (imm8 >>> 7) & 1;
      const b = (imm8 >>> 6) & 1;
      const notB = b ^ 1;
      const repB = b ? 0x1f : 0;
      const payload = imm8 & 0x3f;
      const bits = ((sign << 31) | (notB << 30) | (repB << 25) | (payload << 19)) >>> 0;
      regs.s[sd] = bits;
      return 1;
    }

    // Unary/misc: opcode = (hw0[3:0], hw1[7]).
    const opc3 = hw0 & 0xf;
    const nBit = (hw1 >>> 7) & 1;
    if (opc3 === 0 && nBit === 1) {
      // VABS and VNEG only touch the sign bit, NaN payloads included.
      regs.s[sd] = regs.s[sm] & 0x7fffffff;
    } else if (opc3 === 1 && nBit === 1) {
      const nan = fpu.processNaNs(fpscr, regs.s[sm], 0, 0);
      if (nan !== 0) {
        fpscr = fpu.signallingNaNFlags(fpscr, regs.s[sm], 0, 0);
        regs.s[sd] = nan;
      } else {
        fpu.f32sqrt(fpscr, bitsToFloat(regs.s[sm]), core.fpResultScratch);
        fpscr = core.fpResultScratch.fpscr;
        regs.s[sd] = resultBits(core.fpResultScratch.value);
      }
    } else if (opc3 === 1 && nBit === 0) {
      regs.s[sd] = (regs.s[sm] ^ 0x80000000) >>> 0;
    } else if (opc3 === 4 || opc3 === 5) {
      // VCMP.F32 Sd, Sm (opc3=4) or VCMP.F32 Sd, #0.0 (opc3=5, Sm field
      // unused/must be 0). hw1[7] additionally distinguishes VCMP from the
      // signaling-NaN VCMPE form in both cases; not modeled — same
      // simplification the existing register-register VCMP already made
      // (f32cmp treats every NaN as invalid regardless of E).
      const operand2: Float32 = opc3 === 5 ? 0 : bitsToFloat(regs.s[sm]);
      fpscr = fpu.f32cmp(fpscr, bitsToFloat(regs.s[sd]), operand2);
    } else if (opc3 === 0 && nBit === 0) {
      regs.s[sd] = regs.s[sm];
    } else if (opc3 === 0x8) {
      // VCVT.F32.{U32,S32} Sd, Sm — int-to-float; Sm holds the integer's bits.
      // hw1[7]: 1 = signed (S32), 0 = unsigned (U32).
      // Rounds to nearest like every other FPU op here; FPSCR.RMode isn't modelled.
      const signed = (hw1 >>> 7) & 1;
      const bits: Uint32 = regs.s[sm];
      // A binary64 intermediate holds any 32-bit integer exactly, in C as well.
      let exact: Float64 = bits;
      if (signed && exact >= 0x80000000) exact -= 0x100000000;
      const rounded: Float32 = Math.fround(exact);
      regs.s[sd] = floatToBits(rounded);
      if (rounded !== exact) fpscr |= fpu.FPSCR_IXC;
    } else if ((opc3 === 0xa || opc3 === 0xb) && coproc === 10) {
      // VCVT.F32.{S16,U16,S32,U32} Sdm, Sdm, #fbits (Armv8-M C2.4.324).
      // hw0[0] is U (0 signed, 1 unsigned); hw1[7] is sx (0 16-bit,
      // 1 32-bit). The source and destination share Sdm; imm4:i encodes
      // the integer width minus fbits, not a second source register.
      const unsigned = opc3 === 0xb;
      const width = nBit ? 32 : 16;
      const esc = 2 * (hw1 & 0xf) + ((hw1 >>> 5) & 1);
      const fbits = width - esc;
      if (fbits < 0) return -1;
      const bits: Uint32 = regs.s[sd];
      // Use explicit binary64 intermediates so the TypeScript-to-C build
      // preserves unsigned 32-bit values and fractional scaling as well.
      let intVal: Float64 = width === 32 ? bits : bits & 0xffff;
      if (!unsigned) {
        if (width === 32 && intVal >= 0x80000000) intVal -= 0x100000000;
        else if (width === 16 && intVal >= 0x8000) intVal -= 0x10000;
      }
      // The conversion always rounds to nearest, independently of FPSCR.RMode.
      const exact: Float64 = intVal / Math.pow(2, fbits);
      const rounded: Float32 = Math.fround(exact);
      regs.s[sd] = floatToBits(rounded);
      if (rounded !== exact) fpscr |= fpu.FPSCR_IXC;
    } else if (opc3 === 0xc || opc3 === 0xd) {
      // VCVT.{U32,S32}.F32 Sd, Sm — float-to-int, round-toward-zero form
      // (hw1[7]=1; the FPSCR-rounding-mode "VCVTR" form is hw1[7]=0 and isn't
      // implemented — real toolchains emit round-toward-zero for C-style
      // int-truncation semantics, which is what MicroPython/CPython need).
      // opc3 bit0: 0=unsigned dest (U32, 0xc), 1=signed dest (S32, 0xd).
      // Per ARM FPToFixed: NaN converts to 0 (+IOC); out-of-range saturates
      // to the destination type's min/max (+IOC).
      const signed = opc3 === 0xd;
      const src: Float64 = bitsToFloat(regs.s[sm]);
      let result: Uint32 = 0;
      if (Number.isNaN(src)) {
        fpscr |= fpu.FPSCR_IOC;
      } else {
        // Saturate in binary64 so the C build compares against the real limits:
        // an int32 temporary turns the unsigned maximum into -1 and makes the
        // cast of an out-of-range float undefined.
        const truncated: Float64 = Math.trunc(src);
        const min: Float64 = signed ? -0x80000000 : 0;
        const max: Float64 = signed ? 0x7fffffff : 0xffffffff;
        let clamped: Float64 = truncated;
        if (truncated < min) {
          clamped = min;
          fpscr |= fpu.FPSCR_IOC;
        } else if (truncated > max) {
          clamped = max;
          fpscr |= fpu.FPSCR_IOC;
        }
        // Map negative results to their two's-complement value in [0, 2^32), so the
        // final cast to uint32 is defined in C as well.
        if (clamped < 0) clamped += 0x100000000;
        result = clamped >>> 0;
      }
      regs.s[sd] = result;
    } else {
      return -1;
    }
    regs.fpscr = fpscr;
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
        regs.fpscr = regs.r[rt];
      }
      return 2;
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
    return 2;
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
    coproc === 10 &&
    ((hw0 >>> 5) & 0x7) >= 0b100
  ) {
    const u = (hw0 >>> 7) & 1;
    const w = (hw0 >>> 5) & 1;
    const isLoad = (hw0 >>> 4) & 1;
    const rn = hw0 & 0xf;
    const sd = getSd(hw0, hw1);
    const count = hw1 & 0xff;
    let addr = u ? regs.r[rn] >>> 0 : (regs.r[rn] - count * 4) >>> 0;
    for (let i = 0; i < count; i++) {
      if (isLoad) {
        regs.s[sd + i] = core.chip.readUint32(addr);
      } else {
        core.chip.writeUint32(addr, regs.s[sd + i]);
      }
      addr = (addr + 4) >>> 0;
    }
    if (w) {
      regs.r[rn] = u ? (regs.r[rn] + count * 4) >>> 0 : (regs.r[rn] - count * 4) >>> 0;
    }
    return 2;
  }

  // VPUSH/VPOP: hw0 is always 0xed2d (VPUSH) or 0xecbd (VPOP).
  if (hw0 === 0xed2d) {
    const sd = getSd(hw0, hw1);
    const imm8 = hw1 & 0xff;
    let addr = (regs.sp - imm8 * 4) >>> 0;
    for (let i = 0; i < imm8; i++) {
      core.chip.writeUint32(addr, regs.s[sd + i]);
      addr = (addr + 4) >>> 0;
    }
    regs.sp = (regs.sp - imm8 * 4) >>> 0;
    return 2;
  }
  if (hw0 === 0xecbd) {
    const sd = getSd(hw0, hw1);
    const imm8 = hw1 & 0xff;
    let addr = regs.sp;
    for (let i = 0; i < imm8; i++) {
      regs.s[sd + i] = core.chip.readUint32(addr);
      addr = (addr + 4) >>> 0;
    }
    regs.sp = (regs.sp + imm8 * 4) >>> 0;
    return 2;
  }

  // VSEL{cc}.F32 Sd, Sn, Sm — ARMv8-M-specific conditional select: Sd = Sn if
  // cc holds, else Sm. Distinct top-level prefix (hw0[15:8]=0xfe, not the
  // 0xee data-processing prefix every other instruction in this file uses),
  // so it can't collide with any D-bit/opc1 ambiguity above. Only 4
  // conditions are encodable (hw0[5:4]): EQ, VS, GE, GT — evaluated against
  // the *APSR* condition flags (regs.N/Z/C/V, same ones a normal conditional
  // branch reads), not FPSCR's comparison flags.
  if ((hw0 & 0xff00) === 0xfe00) {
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
