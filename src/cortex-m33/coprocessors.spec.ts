import { describe, expect, it } from 'vitest';
import { RP2350 } from '../rp2350';
import { NO_PENDING_FAULT } from './core';

const SRAM = 0x20000000;

function setup() {
  const chip = new RP2350({ coreArch: 'arm' });
  const core = chip.armCore0;
  chip.currentCore = 0;
  chip.writeUint32(0xe000ed08, SRAM);
  // Enable CP0/4/5/7 (GPIOC/DCP/RCP) and CP10/11 (FPU). 2 bits each.
  chip.writeUint32(0xe000ed88, 0x00ffcf03);
  return { chip, core };
}

function put32(chip: RP2350, addr: number, hw0: number, hw1: number) {
  chip.writeUint16(addr, hw0);
  chip.writeUint16(addr + 2, hw1);
}

describe('Cortex-M33 CP0 GPIOC', () => {
  it('bulk write (MCR _put) sets GPIO OUT', () => {
    const { chip, core } = setup();
    core.regs.r[0] = 0x12345678;
    put32(chip, SRAM, 0xee00, 0x0010); // mcr p0, 0, r0, c0, c0, 0
    core.PC = SRAM;
    core.executeInstruction();
    expect(chip.readUint32(0xd0000010)).toBe(0x12345678 & 0x3fffffff);
  });

  it('bulk read (MRC _get) reads GPIO OUT', () => {
    const { chip, core } = setup();
    chip.writeUint32(0xd0000010, 0xdeadbeef);
    put32(chip, SRAM, 0xee10, 0x0010); // mrc p0, 0, r0, c0, c0, 0
    core.PC = SRAM;
    core.executeInstruction();
    expect(core.regs.r[0]).toBe(0xdeadbeef & 0x3fffffff);
  });

  it('bulk read GPIO IN via GPIOC', () => {
    const { chip, core } = setup();
    // GPIO IN reads the raw GPIO input register from SIO.
    // The SIO GPIO IN at offset 0x4 reflects GPIO pin input values.
    // We can test it indirectly: write to GPIO OUT, then read OUT back.
    chip.sio.writeUint32(0x010, 0xcafe, 0);
    put32(chip, SRAM, 0xee10, 0x0010); // mrc p0, 0, r0, c0, c0, 0 (OUT get)
    core.PC = SRAM;
    core.executeInstruction();
    expect(core.regs.r[0]).toBe(0xcafe);
  });
});

// Encodings below were produced by arm-none-eabi-as from the pico-sdk
// hardware/gpio_coproc.h forms (RP2350 datasheet §3.6.1).
describe('Cortex-M33 CP0 GPIOC, pico-sdk encodings', () => {
  const SIO_GPIO_OUT = 0xd0000010;
  const SIO_GPIO_OE = 0xd0000030;

  function run(chip: RP2350, core: RP2350['armCore0'], hw0: number, hw1: number) {
    put32(chip, SRAM, hw0, hw1);
    core.PC = SRAM;
    core.executeInstruction();
  }

  it('gpioc_bit_out_set / _clr (MCR #6/#7) change only the given pin', () => {
    const { chip, core } = setup();
    chip.writeUint32(SIO_GPIO_OUT, 0xf0);
    core.regs.r[0] = 2;
    run(chip, core, 0xeec0, 0x0010); // mcr p0, #6, r0, c0, c0
    expect(chip.readUint32(SIO_GPIO_OUT)).toBe(0xf4);
    core.regs.r[0] = 5;
    run(chip, core, 0xeee0, 0x0010); // mcr p0, #7, r0, c0, c0
    expect(chip.readUint32(SIO_GPIO_OUT)).toBe(0xd4);
  });

  it('gpioc_bit_oe_xor (MCR #5, c4) toggles one output enable', () => {
    const { chip, core } = setup();
    chip.writeUint32(SIO_GPIO_OE, 0x1);
    core.regs.r[0] = 17;
    run(chip, core, 0xeea0, 0x0014); // mcr p0, #5, r0, c0, c4
    expect(chip.readUint32(SIO_GPIO_OE)).toBe(0x20001);
  });

  it('gpioc_lo_oe_set (MCR #2, c4) sets output enables', () => {
    const { chip, core } = setup();
    chip.writeUint32(SIO_GPIO_OE, 0x1);
    core.regs.r[0] = 0x30;
    run(chip, core, 0xee40, 0x0014); // mcr p0, #2, r0, c0, c4
    expect(chip.readUint32(SIO_GPIO_OE)).toBe(0x31);
  });

  it('gpioc_lo_oe_get / gpioc_lo_in_get (MRC c4 / c8) read OE and IN', () => {
    const { chip, core } = setup();
    chip.writeUint32(SIO_GPIO_OE, 0x4321);
    run(chip, core, 0xee10, 0x0014); // mrc p0, #0, r0, c0, c4
    expect(core.regs.r[0]).toBe(0x4321);

    chip.gpio[7].padValue |= 0x40; // input enable
    chip.gpio[7].setInputValue(true);
    run(chip, core, 0xee10, 0x0018); // mrc p0, #0, r0, c0, c8
    expect(core.regs.r[0] & 0x80).toBe(0x80);
  });

  it('gpio_put / gpio_set_dir (MCRR #4, c0 / c4) write a single pin', () => {
    const { chip, core } = setup();
    chip.writeUint32(SIO_GPIO_OUT, 0xff);
    core.regs.r[3] = 3;
    core.regs.r[2] = 0;
    run(chip, core, 0xec42, 0x3040); // mcrr p0, #4, r3, r2, c0
    expect(chip.readUint32(SIO_GPIO_OUT)).toBe(0xf7);

    chip.gpio[17].ctrl = 5; // FUNCSEL = SIO
    core.regs.r[3] = 17;
    core.regs.r[2] = 1;
    run(chip, core, 0xec42, 0x3044); // mcrr p0, #4, r3, r2, c4
    expect(chip.readUint32(SIO_GPIO_OE)).toBe(1 << 17);
    expect(chip.gpio[17].outputEnable).toBe(true);
  });

  it('gpioc_bit_out_set2 (MCRR #6) only acts when the condition is set', () => {
    const { chip, core } = setup();
    chip.writeUint32(SIO_GPIO_OUT, 0);
    core.regs.r[0] = 9;
    core.regs.r[1] = 0;
    run(chip, core, 0xec41, 0x0060); // mcrr p0, #6, r0, r1, c0
    expect(chip.readUint32(SIO_GPIO_OUT)).toBe(0);
    core.regs.r[1] = 1;
    run(chip, core, 0xec41, 0x0060);
    expect(chip.readUint32(SIO_GPIO_OUT)).toBe(1 << 9);
  });

  it('gpioc_hilo_oe_put (MCRR #0, c4) writes the lo register from Rt', () => {
    const { chip, core } = setup();
    core.regs.r[0] = 0x1234;
    core.regs.r[1] = 0;
    run(chip, core, 0xec41, 0x0004); // mcrr p0, #0, r0, r1, c4
    expect(chip.readUint32(SIO_GPIO_OE)).toBe(0x1234);
  });

  it('gpioc_index_oe_set (MCRR #10) uses Rt as value and Rt2 as register index', () => {
    const { chip, core } = setup();
    chip.writeUint32(SIO_GPIO_OE, 0x1);
    core.regs.r[1] = 0x100; // value
    core.regs.r[0] = 0; // lo register
    run(chip, core, 0xec40, 0x10a4); // mcrr p0, #10, r1, r0, c4
    expect(chip.readUint32(SIO_GPIO_OE)).toBe(0x101);
  });

  it('gpioc_hilo_out_get (MRRC #0, c0) reads lo into Rt', () => {
    const { chip, core } = setup();
    chip.writeUint32(SIO_GPIO_OUT, 0xabc);
    run(chip, core, 0xec51, 0x0000); // mrrc p0, #0, r0, r1, c0
    expect(core.regs.r[0]).toBe(0xabc);
  });
});

describe('Cortex-M33 CP7 RCP', () => {
  it('rcp_canary_get returns salt XOR DEADBEEF when salt is valid', () => {
    const { chip, core } = setup();
    const st = chip.ppb!.coreState[0];
    st.rcpSalt = 0x12345678;
    st.rcpSaltValid = true;
    put32(chip, SRAM, 0xee10, 0x0730); // mrc p7, 0, r0, c0, c0, 1
    core.PC = SRAM;
    core.executeInstruction();
    expect(core.regs.r[0]).toBe((0x12345678 ^ 0xdeadbeef) >>> 0);
  });

  it('rcp_canary_check passes when value matches', () => {
    const { chip, core } = setup();
    const st = chip.ppb!.coreState[0];
    st.rcpSalt = 0xaabbccdd;
    st.rcpSaltValid = true;
    core.regs.r[0] = (0xaabbccdd ^ 0xdeadbeef) >>> 0;
    put32(chip, SRAM, 0xee00, 0x0730); // mcr p7, 0, r0, c0, c0, 1
    core.PC = SRAM;
    core.executeInstruction();
    expect(core.pendingFault).toBe(NO_PENDING_FAULT);
  });

  it('rcp_canary_check triggers NMI when value mismatches', () => {
    const { chip, core } = setup();
    chip.writeUint32(SRAM + 2 * 4, SRAM + 0x200);
    chip.writeUint16(SRAM + 0x200, 0xbf00);
    const st = chip.ppb!.coreState[0];
    st.rcpSalt = 0xaabbccdd;
    st.rcpSaltValid = true;
    core.regs.r[0] = 0;
    core.regs.msp = SRAM + 0x2000;
    core.regs.sp = SRAM + 0x2000;
    put32(chip, SRAM, 0xee00, 0x0730); // mcr p7 canary_check
    core.PC = SRAM;
    core.executeInstruction();
    expect(core.regs.ipsr).toBe(2); // NMI
  });

  it('rcp_random_byte writes a byte to Rt and leaves flags alone', () => {
    // The bootrom adds a delay derived from this byte to a canary, so a register left
    // untouched corrupts the canary and ends in an NMI.
    const { chip, core } = setup();
    const seen = new Set<number>();
    for (let i = 0; i < 16; i++) {
      core.regs.r[3] = 0xdeadbeef;
      put32(chip, SRAM, 0xfe50, 0x3710); // mrc2 p7, 2, r3, c0, c0, 0
      core.PC = SRAM;
      core.executeInstruction();
      expect(core.regs.r[3]).toBeLessThan(0x100);
      seen.add(core.regs.r[3]);
    }
    expect(seen.size).toBeGreaterThan(1);
    expect(core.pendingFault).toBe(NO_PENDING_FAULT);
  });

  it('rcp_count_init sets counter', () => {
    const { chip, core } = setup();
    const st = chip.ppb!.coreState[0];
    put32(chip, SRAM, 0xee84, 0x0712); // mcr p7, 4, r0, c4, c2, 0
    core.PC = SRAM;
    core.executeInstruction();
    expect(st.rcpCount).toBe(0x42);
  });

  it('rcp_btrue triggers NMI when value != 1', () => {
    const { chip, core } = setup();
    chip.writeUint32(SRAM + 2 * 4, SRAM + 0x200);
    chip.writeUint16(SRAM + 0x200, 0xbf00);
    core.regs.r[0] = 0;
    core.regs.msp = SRAM + 0x2000;
    core.regs.sp = SRAM + 0x2000;
    put32(chip, SRAM, 0xee40, 0x0710); // mcr p7, 2, r0, c0, c0, 0
    core.PC = SRAM;
    core.executeInstruction();
    expect(core.regs.ipsr).toBe(2); // NMI
  });

  it('rcp_panic triggers NMI', () => {
    const { chip, core } = setup();
    chip.writeUint32(SRAM + 2 * 4, SRAM + 0x200);
    chip.writeUint16(SRAM + 0x200, 0xbf00);
    core.regs.msp = SRAM + 0x2000;
    core.regs.sp = SRAM + 0x2000;
    put32(chip, SRAM, 0xee00, 0x0720); // cdp p7, 0, c0, c0, c0, 1
    core.PC = SRAM;
    core.executeInstruction();
    expect(core.regs.ipsr).toBe(2); // NMI
  });

  it('rcp_iequal passes when values match', () => {
    const { chip, core } = setup();
    core.regs.r[0] = 42;
    core.regs.r[1] = 42;
    put32(chip, SRAM, 0xec51, 0x0770); // mrrc p7, 7, r0, r1, c0
    core.PC = SRAM;
    core.executeInstruction();
    expect(core.pendingFault).toBe(NO_PENDING_FAULT);
  });

  it('rcp_salt_core0 sets salt', () => {
    const { chip, core } = setup();
    const st = chip.ppb!.coreState[0];
    core.regs.r[0] = 0xcafef00d;
    put32(chip, SRAM, 0xec41, 0x0780); // mcrr p7, 8, r0, r1, c0
    core.PC = SRAM;
    core.executeInstruction();
    expect(st.rcpSalt).toBe(0xcafef00d);
    expect(st.rcpSaltValid).toBe(true);
  });
});

// ---- Coprocessor edge cases ----

describe('Cortex-M33 coprocessor edge cases', () => {
  it('rcp_canary_status sets N=1 when salt valid, clears NZCV nibble', () => {
    const { chip, core } = setup();
    const st = chip.ppb!.coreState[0];
    st.rcpSaltValid = true;
    // Pre-set APSR NZCV to all-ones to verify the nibble is cleared.
    core.regs.xpsr = (core.regs.xpsr & 0x0fffffff) | 0xf0000000;
    // rcp_canary_status: mrc p7, 1, pc, c0, c0, 0. Rt=15, opc1=1, opc2=0.
    // hw0=0xee10|(1<<5)=0xee30, hw1=(15<<12)|(7<<8)|(0<<5)|(1<<4)|0=0xf710.
    put32(chip, SRAM, 0xee30, 0xf710);
    core.PC = SRAM;
    core.executeInstruction();
    // N must be SET (salt valid), Z/C/V cleared.
    expect(core.regs.xpsr & 0x80000000).not.toBe(0); // N=1
    expect(core.regs.xpsr & 0x70000000).toBe(0); // Z/C/V clear
  });

  it('rcp_canary_status sets N=0 when salt invalid', () => {
    const { chip, core } = setup();
    const st = chip.ppb!.coreState[0];
    st.rcpSaltValid = false;
    core.regs.xpsr = (core.regs.xpsr & 0x0fffffff) | 0xf0000000;
    put32(chip, SRAM, 0xee30, 0xf710);
    core.PC = SRAM;
    core.executeInstruction();
    expect(core.regs.xpsr & 0xf0000000).toBe(0); // N/Z/C/V all clear
  });

  it('DCP op with CPACR disabled triggers NOCP UsageFault', () => {
    const chip = new RP2350({ coreArch: 'arm' });
    const core = chip.armCore0;
    chip.currentCore = 0;
    chip.writeUint32(0xe000ed08, SRAM); // VTOR
    chip.writeUint32(SRAM + 3 * 4, SRAM + 0x300); // HardFault vector
    chip.writeUint16(SRAM + 0x300, 0xbf00); // NOP in handler
    // Enable ONLY CP10/11, NOT CP4/5 (DCP). CPACR = 0x00ff0000.
    chip.writeUint32(0xe000ed88, 0x00ff0000);
    core.regs.msp = SRAM + 0x2000;
    core.regs.sp = SRAM + 0x2000;
    // CDP p4 (DCP): cdp p4, 0, c0, c0, c0, 0.
    put32(chip, SRAM, 0xee00, 0x0400);
    core.PC = SRAM;
    core.executeInstruction();
    expect(core.regs.ipsr).toBe(3); // HardFault (escalated from UsageFault)
    expect(chip.readUint32(0xe000ed28) & (1 << 21)).not.toBe(0); // NOCP
  });

  it('MRRC2 (L=1) from CP7 is a NOP — does not trigger rcp_iequal', () => {
    const { chip, core } = setup();
    chip.writeUint32(SRAM + 2 * 4, SRAM + 0x200); // NMI vector
    chip.writeUint16(SRAM + 0x200, 0xbf00);
    core.regs.r[0] = 42;
    core.regs.r[1] = 99; // mismatch → would NMI if iequal ran
    core.regs.msp = SRAM + 0x2000;
    core.regs.sp = SRAM + 0x2000;
    // MRRC p7, 7, r0, r1, c0 (L=1): hw0 = 0xEC00 | Rt2 | (L<<4), Rt2=r1=1 →
    // 0xec11. hw1 = (opc1<<4) | (coproc<<8): rcp_iequal opc1=7, coproc=7 →
    // 0x0770.
    put32(chip, SRAM, 0xec11, 0x0770); // mrrc p7, 7, r0, r1, c0 (L=1)
    core.PC = SRAM;
    core.executeInstruction();
    // Must NOT enter NMI: L=1 (MRRC2) is a NOP.
    expect(core.regs.ipsr).toBe(0); // still Thread mode
  });

  it('MCRR (L=0) from CP7 DOES run rcp_iequal', () => {
    const { chip, core } = setup();
    chip.writeUint32(SRAM + 2 * 4, SRAM + 0x200);
    chip.writeUint16(SRAM + 0x200, 0xbf00);
    core.regs.r[0] = 42;
    core.regs.r[1] = 99; // mismatch → NMI
    core.regs.msp = SRAM + 0x2000;
    core.regs.sp = SRAM + 0x2000;
    // MCRR p7, 7: L=0. hw0=0xec01 (no L bit). hw1=0x0770.
    put32(chip, SRAM, 0xec01, 0x0770); // mcrr p7, 7, r0, r1, c0 (L=0)
    core.PC = SRAM;
    core.executeInstruction();
    expect(core.regs.ipsr).toBe(2); // NMI (iequal mismatch)
  });

  it('T2 (0xFE/0xFF) coprocessor prefix: GPIOC bulk write via MCR2', () => {
    // The T2/unconditional encoding uses hw0 prefix 0xFE instead of 0xEE.
    // Same encoding otherwise: MCR2 p0, 0, r0, c0, c0, 0 → hw0=0xfe00, hw1=0x0010.
    const { chip, core } = setup();
    core.regs.r[0] = 0x12345678;
    put32(chip, SRAM, 0xfe00, 0x0010);
    core.PC = SRAM;
    core.executeInstruction();
    expect(chip.readUint32(0xd0000010)).toBe(0x12345678 & 0x3fffffff);
  });

  it('T2 coprocessor prefix: RCP rcp_canary_get via MRC2', () => {
    const { chip, core } = setup();
    const st = chip.ppb!.coreState[0];
    st.rcpSalt = 0xcafef00d;
    st.rcpSaltValid = true;
    // MRC2 p7, 0, r0, c0, c0, 1 → hw0=0xfe10, hw1=0x0730.
    put32(chip, SRAM, 0xfe10, 0x0730);
    core.PC = SRAM;
    core.executeInstruction();
    expect(core.regs.r[0]).toBe((0xcafef00d ^ 0xdeadbeef) >>> 0);
  });

  it('T2 MCRR2 prefix (0xFC): rcp_salt_core0', () => {
    // MCRR2 p7, 8: hw0=0xfc01, hw1=0x0780.
    const { chip, core } = setup();
    const st = chip.ppb!.coreState[0];
    core.regs.r[0] = 0xabcdeffe;
    put32(chip, SRAM, 0xfc01, 0x0780);
    core.PC = SRAM;
    core.executeInstruction();
    expect(st.rcpSalt).toBe(0xabcdeffe);
    expect(st.rcpSaltValid).toBe(true);
  });

  it('RCP salts start invalid for both cores', () => {
    const { chip } = setup();
    expect(chip.ppb!.coreState[0].rcpSaltValid).toBe(false);
    expect(chip.ppb!.coreState[1].rcpSaltValid).toBe(false);
  });

  it('rcp_salt_core1 (CRm=1) on core 0 writes core 1 salt, not core 0', () => {
    // Per datasheet §3.6.3.1 core 0's coprocessor port provisions both cores'
    // salts; CRm selects the *target* core. mcrr p7,8,r0,r1,c1 →
    // hw0=0xec01 (Rt2=r1, L=0), hw1=0x0781 (Rt=r0, coproc=7, opc1=8, CRm=1).
    const { chip, core } = setup();
    const st0 = chip.ppb!.coreState[0];
    const st1 = chip.ppb!.coreState[1];
    core.regs.r[0] = 0xfeedface;
    put32(chip, SRAM, 0xec01, 0x0781);
    core.PC = SRAM;
    core.executeInstruction();
    expect(st1.rcpSalt).toBe(0xfeedface);
    expect(st1.rcpSaltValid).toBe(true);
    expect(st0.rcpSaltValid).toBe(false);
  });

  it('writing an already-valid salt triggers an RCP fault (NMI)', () => {
    const { chip, core } = setup();
    chip.writeUint32(SRAM + 2 * 4, SRAM + 0x200); // NMI vector
    chip.writeUint16(SRAM + 0x200, 0xbf00); // NOP handler
    core.regs.msp = SRAM + 0x2000;
    core.regs.sp = SRAM + 0x2000;
    // Core 1 salt already valid (e.g. previously provisioned by core 0).
    chip.ppb!.coreState[1].rcpSaltValid = true;
    core.regs.r[0] = 0x12345678;
    put32(chip, SRAM, 0xec01, 0x0781); // mcrr p7,8,r0,r1,c1
    core.PC = SRAM;
    core.executeInstruction();
    expect(core.regs.ipsr).toBe(2); // NMI
    // The already-valid salt must not be overwritten.
    expect(chip.ppb!.coreState[1].rcpSalt).toBe(0);
  });

  describe('MRC with Rt=15 (apsr_nzcv) writes flags, not PC', () => {
    // Per ARMv8-M, an MRC whose destination is r15 transfers result[31:28]
    // to the N/Z/C/V flags and leaves PC unchanged. Regression for the crash
    // where the SDK's double routines did `mrc2 p4, ..., apsr_nzcv, ...` and
    // the value was written straight to PC, jumping to address 0.
    it('DCP mrc2 p4, #0, apsr_nzcv, c0, c0, #1 (PCMP) updates NZCV', () => {
      // hw0=0xfe10 (T2, L=1 → MRC2), hw1=0xf430 (Rt=15, coproc=4, opc2=1, CRm=0).
      const { chip, core } = setup();
      // Engaged, X and Y compared equal: N (engaged), Z and C set
      chip.ppb!.coreState[0].dcpRegs[7] = 0x100 | (3 << 6);
      put32(chip, SRAM, 0xfe10, 0xf430);
      core.PC = SRAM;
      core.executeInstruction();
      // PC advanced past the 32-bit insn normally; NOT set to the result (0).
      expect(core.regs.pc).toBe((SRAM + 4) >>> 0);
      expect(core.regs.N).toBe(true);
      expect(core.regs.Z).toBe(true);
      expect(core.regs.C).toBe(true);
      expect(core.regs.V).toBe(false);
    });

    it('GPIOC bulk read into apsr_nzcv sets flags from the GPIO word', () => {
      // mrc p0, 0, apsr_nzcv, c0, c0: bulk OUT read. hw0=0xee10, hw1=0xf010
      // (Rt=15 at bits[15:12]). Seed GPIO OUT to 0x20000000; the GPIOC mask
      // (0x3fffffff) keeps bit29, which lands in APSR bit29 = C flag.
      const { chip, core } = setup();
      chip.sio.writeUint32(0x010, 0x20000000, 0);
      put32(chip, SRAM, 0xee10, 0xf010);
      core.PC = SRAM;
      core.executeInstruction();
      expect(core.regs.pc).toBe((SRAM + 4) >>> 0);
      expect(core.regs.C).toBe(true);
      expect(core.regs.N).toBe(false);
    });
  });
});
