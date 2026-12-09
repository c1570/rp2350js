/**
 * RP2350 Cortex-M33 coprocessors: CP0 GPIOC, CP4/5 DCP, CP7 RCP.
 * See RP2350 datasheet §3.6.
 */
import { CortexM33Core, Fault } from './core';
import { M33CoreState } from '../peripherals/ppb_rp2350';
import { cp45Dcp } from './dcp';

/** Coprocessor dispatch entry point. */
export function coprocessorExecute(core: CortexM33Core, hw0: number, hw1: number): number {
  const coproc = (hw1 >>> 8) & 0xf;
  // CPACR enable check: 2 bits per coprocessor; access=0 → NOCP UsageFault.
  // (The FPU/CP10-11 path has its own check inside fpuExecute.)
  const access = (core.ppb().cpacr >>> (coproc * 2)) & 0x3;
  if (access === 0) {
    core.ppb().cfsr |= 1 << 21; // NOCP
    core.pendingFault = 0; // Fault.UsageFault
    return -1;
  }
  switch (coproc) {
    case 0:
      return cp0Gpioc(core, hw0, hw1);
    case 4:
    case 5:
      return cp45Dcp(core, hw0, hw1);
    case 7:
      return cp7Rcp(core, hw0, hw1);
    default:
      return -1;
  }
}

/** Check if the instruction is MCR/MRC (vs CDP). The T1 encoding has
 * hw0[15:12]=0xE; the T2 (unconditional) encoding has hw0[15:12]=0xF. */
function isMrcMcr(hw0: number, hw1: number): boolean {
  const top = (hw0 >>> 12) & 0xf;
  return (top === 0xe || top === 0xf) && (hw1 & 0x10) !== 0;
}

/**
 * Write an MRC (coprocessor → ARM register) result. Per ARMv8-M, when Rt=15
 * (PC / APSR_nzcv) the transfer targets the condition flags: only
 * result[31:28] are written to N/Z/C/V and the PC is left unchanged. This is
 * the encoding capstone prints as `mrc pN, ..., apsr_nzcv, ...` and is used
 * by the SDK's double-precision routines (e.g. `mrc2 p4` to read DCP status
 * into the flags). Writing the value straight to r[15] instead corrupts the
 * PC and jumps to address 0.
 */
function writeMrcResult(core: CortexM33Core, Rt: number, value: number) {
  const v = value >>> 0;
  if (Rt === 15) {
    core.regs.xpsr = (core.regs.xpsr & 0x0fffffff) | (v & 0xf0000000);
  } else {
    core.regs.r[Rt] = v;
  }
}

// ============================================================================
// CP0 — GPIO Coprocessor (GPIOC)
// ============================================================================

// Encoding (RP2350 datasheet §3.6.1, pico-sdk hardware/gpio_coproc.h):
//   CRm selects the SIO register: c0/c1 OUT lo/hi, c4/c5 OE lo/hi, c8/c9 IN lo/hi.
//   MCR  p0, #op, Rt, c0, CRm       op 0-3: put/xor/set/clr Rt into the register,
//                                   op 5-7: xor/set/clr the single pin Rt.
//   MRC  p0, #0, Rt, c0, CRm        read the register.
//   MCRR p0, #op, Rt, Rt2, CRm      op 0-3: put/xor/set/clr, Rt=lo, Rt2=hi,
//                                   op 4: write Rt2[0] to pin Rt,
//                                   op 5-7: xor/set/clr pin Rt if Rt2[0] is set,
//                                   op 8-11: put/xor/set/clr Rt into register Rt2 (0=lo, 1=hi).
//   MRRC p0, #0, Rt, Rt2, CRm       read lo into Rt and hi into Rt2.
// The SIO keeps each hi register 4 bytes above its lo register.

const GPIOC_SIO_IN = 0x004;
const GPIOC_SIO_OUT = 0x010;
const GPIOC_SIO_OE = 0x030;
// Offsets of the SET/CLR/XOR aliases relative to the plain register
const GPIOC_SIO_SET = 0x008;
const GPIOC_SIO_CLR = 0x010;
const GPIOC_SIO_XOR = 0x018;

// Operation codes shared by the MCR/MCRR forms
const GPIOC_OP_PUT = 0;
const GPIOC_OP_XOR = 1;
const GPIOC_OP_SET = 2;
const GPIOC_OP_CLR = 3;

/** SIO offset of the lo register selected by CRm, or -1 if CRm is not a GPIOC register. */
function gpiocBaseOffset(CRm: number): number {
  switch (CRm & 0xe) {
    case 0:
      return GPIOC_SIO_OUT;
    case 4:
      return GPIOC_SIO_OE;
    case 8:
      return GPIOC_SIO_IN;
    default:
      return -1;
  }
}

function gpiocRead(core: CortexM33Core, base: number, hi: boolean): number {
  if (base < 0) return 0;
  return core.chip.sio.readUint32(base + (hi ? 4 : 0), core.coreIndex) >>> 0;
}

/** Apply @op with @value to the OUT or OE register at @base (inputs are read-only). */
function gpiocWrite(core: CortexM33Core, base: number, hi: boolean, op: number, value: number) {
  if (base !== GPIOC_SIO_OUT && base !== GPIOC_SIO_OE) return;
  let offset = base + (hi ? 4 : 0);
  switch (op) {
    case GPIOC_OP_XOR:
      offset += GPIOC_SIO_XOR;
      break;
    case GPIOC_OP_SET:
      offset += GPIOC_SIO_SET;
      break;
    case GPIOC_OP_CLR:
      offset += GPIOC_SIO_CLR;
      break;
    default:
      break;
  }
  core.chip.sio.writeUint32(offset, value >>> 0, core.coreIndex);
}

/** Apply @op to a single pin (0..63) of the OUT or OE register at @base. */
function gpiocWriteBit(core: CortexM33Core, base: number, pin: number, op: number) {
  const index = pin & 0x3f;
  const hi = index >= 32;
  gpiocWrite(core, base, hi, op, (1 << (index & 31)) >>> 0);
}

function cp0Gpioc(core: CortexM33Core, hw0: number, hw1: number): number {
  const regs = core.regs;
  const hw0Hi = (hw0 >>> 8) & 0xff;
  const CRm = hw1 & 0xf;
  const Rt = (hw1 >>> 12) & 0xf;
  const base = gpiocBaseOffset(CRm);
  const isRead = ((hw0 >>> 4) & 1) !== 0; // L bit

  if (hw0Hi === 0xec || hw0Hi === 0xfc) {
    // MCRR / MRRC
    const opc1 = (hw1 >>> 4) & 0xf;
    const Rt2 = hw0 & 0xf;
    if (isRead) {
      regs.r[Rt] = gpiocRead(core, base, false);
      regs.r[Rt2] = gpiocRead(core, base, true);
      return 1;
    }
    const lo = regs.r[Rt] >>> 0;
    const hi = regs.r[Rt2] >>> 0;
    if (opc1 <= 3) {
      gpiocWrite(core, base, false, opc1, lo);
      gpiocWrite(core, base, true, opc1, hi);
    } else if (opc1 === 4) {
      gpiocWriteBit(core, base, lo, hi & 1 ? GPIOC_OP_SET : GPIOC_OP_CLR);
    } else if (opc1 <= 7) {
      if (hi & 1) gpiocWriteBit(core, base, lo, opc1 - 4);
    } else if (opc1 <= 11) {
      // Rt2 selects the register; other indices are undefined
      if (hi <= 1) gpiocWrite(core, base, hi === 1, opc1 - 8, lo);
    }
    return 1;
  }

  if (!isMrcMcr(hw0, hw1)) return 1; // CDP → NOP

  const opc1 = (hw0 >>> 5) & 0x7;
  const hiBank = (CRm & 1) !== 0;
  if (isRead) {
    writeMrcResult(core, Rt, gpiocRead(core, base, hiBank));
    return 1;
  }
  const value = regs.r[Rt] >>> 0;
  if (opc1 <= 3) {
    gpiocWrite(core, base, hiBank, opc1, value);
  } else if (opc1 >= 5) {
    gpiocWriteBit(core, base, value, opc1 - 4);
  }
  return 1;
}

// ============================================================================
// CP7 — Redundancy Coprocessor (RCP)
// ============================================================================

function cp7Rcp(core: CortexM33Core, hw0: number, hw1: number): number {
  const st = core.ppb();
  const hw0Hi = (hw0 >>> 8) & 0xff;
  const isMcrrMrrc = hw0Hi === 0xec || hw0Hi === 0xfc;

  if (isMcrrMrrc) {
    return cp7McrrMrrc(core, hw0, hw1);
  }
  // MCR/MRC/CDP family (0xEE or 0xFE prefix).
  if (!isMrcMcr(hw0, hw1)) {
    // CDP.
    const opc1 = (hw0 >>> 4) & 0xf;
    const opc2 = (hw1 >>> 5) & 0x7;
    if (opc1 === 0 && opc2 === 1) {
      // rcp_panic → NMI.
      core.pendingFault = 3; // Fault.Nmi
    }
    return 1;
  }

  const opc1 = (hw0 >>> 5) & 0x7;
  const opc2 = (hw1 >>> 5) & 0x7;
  const CRn = hw0 & 0xf;
  const CRm = hw1 & 0xf;
  const Rt = (hw1 >>> 12) & 0xf;
  const isRead = ((hw0 >>> 4) & 1) !== 0;
  const imm = (CRn << 4) | CRm;
  const regs = core.regs;

  switch (opc1) {
    case 0:
      if (opc2 === 1) {
        if (isRead) {
          // rcp_canary_get: R[t] = salt ^ 0xDEADBEEF (or 0 ^ 0xDEADBEEF if invalid).
          const salt = st.rcpSaltValid ? st.rcpSalt : 0;
          writeMrcResult(core, Rt, (salt ^ 0xdeadbeef) >>> 0);
        } else {
          // rcp_canary_check: assert R[t] == expected.
          const salt = st.rcpSaltValid ? st.rcpSalt : 0;
          if (regs.r[Rt] !== (salt ^ 0xdeadbeef) >>> 0) {
            core.pendingFault = 3; // Fault.Nmi
          }
        }
      }
      return 1;
    case 1:
      if (isRead && Rt === 15 && opc2 === 0 && CRn === 0 && CRm === 0) {
        // rcp_canary_status: N = salt_valid (1=valid), Z/C/V cleared.
        // Reference: xpsr = (xpsr & 0x0FFFFFFF) | (salt_valid ? N : 0).
        const n = st.rcpSaltValid ? 0x80000000 : 0;
        regs.xpsr = (regs.xpsr & 0x0fffffff) | n;
      } else if (!isRead && opc2 === 0 && CRn === 0 && CRm === 0) {
        // rcp_bvalid: assert R[t] is a valid boolean (0xa500a500 or 0x00c300c3).
        const v = regs.r[Rt] >>> 0;
        if (v !== 0xa500a500 && v !== 0x00c300c3) core.pendingFault = 3;
      }
      return 1;
    case 2:
      if (isRead && opc2 === 0 && CRn === 0 && CRm === 0) {
        // rcp_random_byte: the next byte of the per-core PRNG.
        writeMrcResult(core, Rt, rcpRandomByte(st));
      } else if (!isRead && opc2 === 0 && CRn === 0 && CRm === 0) {
        // rcp_btrue: assert R[t] == 0xa500a500.
        if (regs.r[Rt] >>> 0 !== 0xa500a500) core.pendingFault = 3;
      }
      return 1;
    case 3:
      if (!isRead && opc2 === 1 && CRn === 0 && CRm === 0) {
        // rcp_bfalse: assert R[t] == 0x00c300c3.
        if (regs.r[Rt] >>> 0 !== 0x00c300c3) core.pendingFault = 3;
      }
      return 1;
    case 4:
      if (!isRead && opc2 === 0) {
        // rcp_count_init.
        st.rcpCount = imm;
      }
      return 1;
    case 5:
      if (!isRead && opc2 === 1) {
        // rcp_count_check: assert counter == imm, then increment.
        if (st.rcpCount !== imm) {
          core.pendingFault = 3;
        } else {
          st.rcpCount = (st.rcpCount + 1) & 0xff;
        }
      }
      return 1;
    default:
      return 1; // NOP for unimplemented ops.
  }
}

// The hardware draws these bytes from a PRNG over the salt's upper bits; the exact
// sequence is not observable beyond "some byte", so a xorshift32 stands in for it.
function rcpRandomByte(st: M33CoreState): number {
  let x = st.rcpRandom >>> 0;
  x = (x ^ (x << 13)) >>> 0;
  x = (x ^ (x >>> 17)) >>> 0;
  x = (x ^ (x << 5)) >>> 0;
  st.rcpRandom = x;
  return x & 0xff;
}

function cp7McrrMrrc(core: CortexM33Core, hw0: number, hw1: number): number {
  // L bit (hw0[4]): 0=MCRR (write), 1=MRRC (read). MRRC2 from CP7 is a NOP
  // per the reference (coprocessor.rs:676-679) — must not trigger rcp ops.
  if ((hw0 & 0x10) !== 0) return 1;
  // opc1 is hw1[7:4], CRm is hw1[3:0], Rt is hw1[15:12], Rt2 is hw0[3:0].
  const opc1 = (hw1 >>> 4) & 0xf;
  const CRm = hw1 & 0xf;
  const Rt = (hw1 >>> 12) & 0xf;
  const Rt2 = hw0 & 0xf;
  const regs = core.regs;

  switch (opc1) {
    case 7:
      if (CRm === 0) {
        // rcp_iequal: assert R[Rt] == R[Rt2].
        if (regs.r[Rt] !== regs.r[Rt2]) {
          core.pendingFault = Fault.Nmi;
        }
      }
      return 1;
    case 8: {
      // rcp_salt_core0 (CRm=0) / rcp_salt_core1 (CRm=1). Per datasheet
      // §3.6.3.1, core 0's coprocessor port writes BOTH cores' salts during
      // early boot, so CRm selects the *target* core's salt register — not
      // the executing core. Initially the salt is invalid; rcp_salt_coreN
      // writes a 64-bit value (Rt:Rt2) and marks it valid. Writing an
      // already-valid salt is an anomaly that triggers an RCP fault (NMI).
      const states: [M33CoreState, M33CoreState] = core.chip.ppb!.coreState;
      const target = states[CRm & 1];
      if (target.rcpSaltValid) {
        core.pendingFault = Fault.Nmi;
      } else {
        // 64-bit salt; the low word (Rt) seeds the stack-canary value
        // returned by rcp_canary_get, which is all the model needs.
        target.rcpSalt = regs.r[Rt];
        target.rcpSaltValid = true;
        // xorshift32 needs a nonzero state.
        target.rcpRandom = regs.r[Rt2] >>> 0 || 1;
      }
      return 1;
    }
    default:
      return 1; // NOP for unimplemented.
  }
}
