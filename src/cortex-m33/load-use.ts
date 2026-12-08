/**
 * Load-use interlock of the Cortex-M33 (measured on an RP2350A, test/m33_timing): an
 * instruction that reads the register the previous instruction loaded waits one cycle, a
 * multiply two. Address registers and operands count; the data register of a store does
 * not, and neither does a register the instruction only writes. After LDM, POP and LDRD
 * only the register loaded last is late.
 *
 * The decode below finds the registers an instruction reads by encoding group. Rare
 * forms (coprocessor transfers, bit-field inserts) are approximated.
 */

/** No load in flight: matches no register field. */
export const NO_LOAD_DEST = 16;

function low3(v: number, shift: number): number {
  return (v >>> shift) & 7;
}

function stall16(op: number, r: number): number {
  const top5 = op >>> 11;
  if (op >>> 13 === 0) {
    if (top5 === 0b00011) {
      // ADD/SUB register or 3-bit immediate
      if (low3(op, 3) === r) return 1;
      return (op & 0x400) === 0 && low3(op, 6) === r ? 1 : 0;
    }
    return low3(op, 3) === r ? 1 : 0; // shift by immediate
  }
  if (op >>> 13 === 0b001) {
    // MOV/CMP/ADD/SUB 8-bit immediate; MOV reads nothing
    return top5 !== 0b00100 && low3(op, 8) === r ? 1 : 0;
  }
  if (op >>> 10 === 0b010000) {
    // Data processing; MUL waits longer
    if (low3(op, 0) !== r && low3(op, 3) !== r) return 0;
    return ((op >>> 6) & 0xf) === 0b1101 ? 2 : 1;
  }
  if (op >>> 10 === 0b010001) {
    // ADD/CMP/MOV high registers, BX/BLX
    const rm = (op >>> 3) & 0xf;
    const rdn = ((op >>> 4) & 8) | (op & 7);
    const kind = (op >>> 8) & 3;
    if (rm === r) return 1;
    return (kind === 0 || kind === 1) && rdn === r ? 1 : 0;
  }
  if (top5 === 0b01001) return 0; // LDR literal
  if (op >>> 12 === 0b0101) {
    // Load/store with a register offset
    return low3(op, 3) === r || low3(op, 6) === r ? 1 : 0;
  }
  if (op >>> 13 === 0b011 || op >>> 12 === 0b1000) {
    return low3(op, 3) === r ? 1 : 0; // load/store with an immediate offset
  }
  if (op >>> 12 === 0b1001) return r === 13 ? 1 : 0; // SP-relative load/store
  if (top5 === 0b10101) return r === 13 ? 1 : 0; // ADD Rd, SP, #imm
  if (op >>> 12 === 0b1011) {
    // Miscellaneous
    if ((op & 0x0f00) === 0 || (op & 0x0e00) === 0x0400 || (op & 0x0e00) === 0x0c00) {
      return r === 13 ? 1 : 0; // ADD/SUB SP, PUSH, POP
    }
    if ((op & 0x0500) === 0x0100) return low3(op, 0) === r ? 1 : 0; // CBZ/CBNZ
    if ((op & 0x0f00) === 0x0200 || (op & 0x0f00) === 0x0a00) {
      return low3(op, 3) === r ? 1 : 0; // extend, reverse
    }
    return 0;
  }
  if (op >>> 12 === 0b1100) return low3(op, 8) === r ? 1 : 0; // LDM/STM
  return 0; // branches, SVC
}

function stall32(hw0: number, hw1: number, r: number): number {
  const rn = hw0 & 0xf;
  const rm = hw1 & 0xf;
  const top7 = hw0 >>> 9;
  if (top7 === 0b1110100) {
    // LDM/STM, LDRD/STRD, exclusives, TBB/TBH
    if (rn === r) return 1;
    return (hw0 & 0xfff0) === 0xe8d0 && (hw1 & 0xffe0) === 0xf000 && rm === r ? 1 : 0;
  }
  if (top7 === 0b1110101) return rn === r || rm === r ? 1 : 0; // shifted register
  if (hw0 >>> 10 === 0b111011) {
    // Coprocessor and FPU: the core registers they take
    if ((hw0 & 0xfff0) === 0xec40) return rn === r || hw1 >>> 12 === r ? 1 : 0; // MCRR
    if ((hw0 & 0xfe00) === 0xec00 || (hw0 & 0xfe00) === 0xed00) return rn === r ? 1 : 0;
    if ((hw0 & 0x0f10) === 0x0e00 && (hw1 & 0x10) !== 0) return hw1 >>> 12 === r ? 1 : 0; // MCR
    return 0;
  }
  if (hw0 >>> 11 === 0b11110) {
    if ((hw1 & 0x8000) !== 0) {
      return (hw0 & 0xffe0) === 0xf380 && rn === r ? 1 : 0; // MSR; branches read nothing
    }
    if ((hw0 & 0xfbf0) === 0xf240) return 0; // MOVW
    if ((hw0 & 0xfbf0) === 0xf2c0) return ((hw1 >>> 8) & 0xf) === r ? 1 : 0; // MOVT
    return rn === r ? 1 : 0; // data processing with an immediate
  }
  if (top7 === 0b1111100) {
    // Load/store single; register offset when bit 7 of hw0 and bits 11:6 of hw1 are clear
    if (rn === r) return 1;
    return (hw0 & 0x80) === 0 && (hw1 & 0xfc0) === 0 && rm === r ? 1 : 0;
  }
  if (hw0 >>> 8 === 0xfa) return rn === r || rm === r ? 1 : 0; // data processing, register
  if (hw0 >>> 8 === 0xfb) {
    // Multiplies (two cycles) and divides
    const ra = hw1 >>> 12;
    const reads = rn === r || rm === r || ((hw0 & 0x80) === 0 && ra !== 15 && ra === r);
    if (!reads) return 0;
    return (hw0 & 0xffd0) === 0xfb90 ? 1 : 2;
  }
  return 0;
}

/**
 * True for a coprocessor 4/5 (DCP) instruction. Its operand registers come back from the
 * coprocessor rather than through the register file, so it does not wait for a value the
 * coprocessor has just read the way a core instruction does (test/dcp_timing).
 */
export function isDcpInstruction(wide: boolean, hw0: number, hw1: number): boolean {
  if (!wide) return false;
  const coproc = (hw1 >>> 8) & 0xf;
  if (coproc !== 4 && coproc !== 5) return false;
  // CDP/MCR/MRC/VCMP/VCMA are 0b1110_111x, MCRR/MRRC/LDC/STC 0b1110_110x
  const major = hw0 & 0x0e00;
  return major === 0x0c00 || major === 0x0e00;
}

/** Extra cycles an instruction waits for the register `loadDest` the previous one loaded. */
export function loadUseStall(
  opcode: number,
  opcode2: number,
  wide: boolean,
  loadDest: number
): number {
  return wide ? stall32(opcode, opcode2, loadDest) : stall16(opcode, loadDest);
}
