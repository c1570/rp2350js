import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestDriver } from '../../test-utils/create-test-driver';
import { ICortexTestDriver } from '../../test-utils/test-driver';
import { RP2040TestDriver } from '../../test-utils/test-driver-rp2040';
import { RP2350 } from '../rp2350';
import {
  PIO_COND_ALWAYS,
  PIO_COND_NOTEMPTYOSR,
  PIO_COND_NOTX,
  PIO_COND_NOTY,
  PIO_COND_XDEC,
  PIO_COND_XNEY,
  PIO_COND_YDEC,
  PIO_DEST_EXEC,
  PIO_DEST_NULL,
  PIO_DEST_PC,
  PIO_DEST_PINS,
  PIO_DEST_X,
  PIO_DEST_Y,
  PIO_MOV_DEST_ISR,
  PIO_MOV_DEST_OSR,
  PIO_MOV_DEST_PC,
  PIO_MOV_DEST_X,
  PIO_MOV_DEST_Y,
  PIO_OP_BITREV,
  PIO_OP_INVERT,
  PIO_OP_NONE,
  PIO_SRC_NULL,
  PIO_SRC_PINS,
  PIO_SRC_STATUS,
  PIO_SRC_X,
  PIO_SRC_Y,
  PIO_WAIT_SRC_IRQ,
  pioIN,
  pioIRQ,
  pioJMP,
  pioMOV,
  pioOUT,
  pioPULL,
  pioPUSH,
  pioSET,
  pioWAIT,
} from '../utils/pio-assembler';

const CTRL = 0x50200000;
const FLEVEL = 0x5020000c;
const TXF0 = 0x50200010;
const RXF0 = 0x50200020;
const IRQ = 0x50200030;
const INSTR_MEM0 = 0x50200048;
const INSTR_MEM1 = 0x5020004c;
const INSTR_MEM2 = 0x50200050;
const INSTR_MEM3 = 0x50200054;
const SM0_SHIFTCTRL = 0x502000d0;
const SM0_EXECCTRL = 0x502000cc;
const SM0_ADDR = 0x502000d4;
const SM0_INSTR = 0x502000d8;
const SM0_PINCTRL = 0x502000dc;
const SM2_INSTR = 0x50200108;
const INTR = 0x50200128;
const IRQ0_INTE = 0x5020012c;

const NVIC_ISPR = 0xe000e200;
const NVIC_ICPR = 0xe000e280;

// Interrupt flags
const PIO_IRQ0 = 1 << 7;
const INTR_SM0_RXNEMPTY = 1 << 0;
const INTR_SM0_TXNFULL = 1 << 4;

// SHIFTs for FLEVEL
const TX0_SHIFT = 0;
const RX0_SHIFT = 4;

// SM0_SHIFTCTRL bits:
const FJOIN_RX = 1 << 30;
const IN_SHIFTDIR = 1 << 18;
const OUT_SHIFTDIR = 1 << 19;
const SHIFTCTRL_AUTOPULL = 1 << 17;
const SHIFTCTRL_AUTOPUSH = 1 << 16;
const SHIFTCTRL_PULL_THRESH_SHIFT = 25;
const SHIFTCTRL_PUSH_THRESH_SHIFT = 20;

// EXECCTRL bits:
const EXECCTRL_EXEC_STALLED = 1 << 31;
const EXECCTRL_STATUS_SEL = 1 << 4;
const EXECCTRL_WRAP_BOTTOM_SHIFT = 7;
const EXECCTRL_WRAP_TOP_SHIFT = 12;
const EXECCTRL_STATUS_N_SHIFT = 0;

const DBG_PADOUT = 0x5020003c;

const SET_COUNT_SHIFT = 26;
const SET_COUNT_BASE = 5;
const OUT_COUNT_SHIFT = 20;

const VALID_PINS_MASK = 0x3fffffff;

describe('PIO', () => {
  let cpu: ICortexTestDriver;

  beforeEach(async () => {
    cpu = await createTestDriver();
  });

  afterEach(async () => {
    await cpu.tearDown();
  });

  async function resetStateMachines() {
    await cpu.writeUint32(CTRL, 0xf0);
    await cpu.writeUint32(SM0_INSTR, pioJMP(PIO_COND_ALWAYS, 0)); // Jump machine 0 to address 0
    // Clear FIFOs
    await cpu.writeUint32(SM0_SHIFTCTRL, FJOIN_RX);
    // Values at reset
    await cpu.writeUint32(SM0_SHIFTCTRL, IN_SHIFTDIR | OUT_SHIFTDIR);
    await cpu.writeUint32(SM0_PINCTRL, 5 << SET_COUNT_SHIFT);
  }

  function nextPioPC() {
    return (cpu as RP2040TestDriver).rp2040.pio[0].machines[0].nextPC;
  }

  function executePioSteps(count: number) {
    for (let i = 0; i < count; i++) {
      (cpu as RP2040TestDriver).rp2040.pio[0].machines[0].step();
    }
  }

  it('should execute a `SET PINS` instruction correctly', async () => {
    // SET PINS, 13
    // then check the debug register and verify that that output from the pins matches the PINS value
    const shiftAmount = 0;
    const pinsQty = 5;
    const pinsValue = 13;
    await resetStateMachines();
    await cpu.writeUint32(
      SM0_PINCTRL,
      (pinsQty << SET_COUNT_SHIFT) | (shiftAmount << SET_COUNT_BASE)
    );
    await cpu.writeUint32(SM0_INSTR, pioSET(PIO_DEST_PINS, pinsValue));
    expect((await cpu.readUint32(DBG_PADOUT)) & (((1 << pinsQty) - 1) << shiftAmount)).toBe(
      pinsValue << shiftAmount
    );
  });

  it('should execute a `MOV PINS, X` instruction correctly', async () => {
    await resetStateMachines();
    await cpu.writeUint32(SM0_PINCTRL, 32 << OUT_COUNT_SHIFT);
    await cpu.writeUint32(SM0_INSTR, pioSET(PIO_DEST_X, 8));
    await cpu.writeUint32(SM0_INSTR, pioMOV(PIO_DEST_PINS, PIO_OP_NONE, PIO_SRC_X));
    expect(await cpu.readUint32(DBG_PADOUT)).toBe(8);
  });

  it('should execute a `MOV PINS, ~X` instruction', async () => {
    await resetStateMachines();
    await cpu.writeUint32(SM0_PINCTRL, 32 << OUT_COUNT_SHIFT);
    await cpu.writeUint32(SM0_INSTR, pioSET(PIO_DEST_X, 29));
    await cpu.writeUint32(SM0_INSTR, pioMOV(PIO_DEST_PINS, PIO_OP_INVERT, PIO_SRC_X));
    expect(await cpu.readUint32(DBG_PADOUT)).toBe(~29 & VALID_PINS_MASK);
  });

  it('should correctly `MOV PINS, ::X` instruction', async () => {
    await resetStateMachines();
    await cpu.writeUint32(SM0_PINCTRL, 32 << OUT_COUNT_SHIFT);
    await cpu.writeUint32(SM0_INSTR, pioSET(PIO_DEST_X, 0b11001));
    await cpu.writeUint32(SM0_INSTR, pioMOV(PIO_DEST_PINS, PIO_OP_BITREV, PIO_SRC_X));
    expect(await cpu.readUint32(DBG_PADOUT)).toBe(0x98000000 & VALID_PINS_MASK);
  });

  it('should correctly a `MOV Y, X` instruction', async () => {
    await resetStateMachines();
    await cpu.writeUint32(SM0_PINCTRL, 32 << OUT_COUNT_SHIFT);
    await cpu.writeUint32(SM0_INSTR, pioSET(PIO_DEST_X, 11));
    await cpu.writeUint32(SM0_INSTR, pioMOV(PIO_MOV_DEST_Y, PIO_OP_NONE, PIO_SRC_X));
    await cpu.writeUint32(SM0_INSTR, pioMOV(PIO_DEST_PINS, PIO_OP_NONE, PIO_SRC_Y));
    expect(await cpu.readUint32(DBG_PADOUT)).toBe(11);
  });

  it('should correctly a `MOV PC, Y` instruction', async () => {
    await resetStateMachines();
    expect(await cpu.readUint32(SM0_ADDR)).toBe(0);
    await cpu.writeUint32(SM0_INSTR, pioSET(PIO_DEST_Y, 23));
    await cpu.writeUint32(SM0_INSTR, pioMOV(PIO_MOV_DEST_PC, PIO_OP_NONE, PIO_SRC_Y));
    expect(nextPioPC()).toBe(23);
  });

  it('should correctly a `MOV ISR, STATUS` instruction when the STATUS_SEL is 0 (TX FIFO)', async () => {
    await resetStateMachines();
    await cpu.writeUint32(SM0_EXECCTRL, 2 << EXECCTRL_STATUS_N_SHIFT);
    await cpu.writeUint32(SM0_INSTR, pioMOV(PIO_MOV_DEST_ISR, PIO_OP_NONE, PIO_SRC_STATUS));
    await cpu.writeUint32(SM0_INSTR, pioPUSH(false, false));
    expect(await cpu.readUint32(RXF0)).toBe(0xffffffff);

    await cpu.writeUint32(TXF0, 1);
    await cpu.writeUint32(TXF0, 2);
    await cpu.writeUint32(SM0_INSTR, pioMOV(PIO_MOV_DEST_ISR, PIO_OP_NONE, PIO_SRC_STATUS));
    await cpu.writeUint32(SM0_INSTR, pioPUSH(false, false));
    expect(await cpu.readUint32(RXF0)).toBe(0);
  });

  it('should correctly a `MOV ISR, STATUS` instruction when the STATUS_SEL is 1 (RX FIFO)', async () => {
    await resetStateMachines();
    await cpu.writeUint32(SM0_EXECCTRL, (1 << EXECCTRL_STATUS_N_SHIFT) | EXECCTRL_STATUS_SEL);

    await cpu.writeUint32(SM0_INSTR, pioMOV(PIO_MOV_DEST_ISR, PIO_OP_NONE, PIO_SRC_STATUS));
    await cpu.writeUint32(SM0_INSTR, pioPUSH(false, false));
    await cpu.writeUint32(SM0_INSTR, pioMOV(PIO_MOV_DEST_ISR, PIO_OP_NONE, PIO_SRC_STATUS));
    await cpu.writeUint32(SM0_INSTR, pioPUSH(false, false));
    expect(await cpu.readUint32(RXF0)).toBe(0xffffffff);
    expect(await cpu.readUint32(RXF0)).toBe(0);
  });

  it('should correctly execute a `JMP` (always) instruction', async () => {
    await resetStateMachines();
    await cpu.writeUint32(SM0_INSTR, pioJMP(PIO_COND_ALWAYS, 10));
    expect(nextPioPC()).toBe(10);
  });

  it('should correctly execute a `JMP !X` instruction', async () => {
    await resetStateMachines();
    expect(await cpu.readUint32(SM0_ADDR)).toBe(0);
    await cpu.writeUint32(SM0_INSTR, pioSET(PIO_DEST_X, 5));
    await cpu.writeUint32(SM0_INSTR, pioJMP(PIO_COND_NOTX, 8));
    expect(nextPioPC()).toBe(0);
    await cpu.writeUint32(SM0_INSTR, pioSET(PIO_DEST_X, 0));
    await cpu.writeUint32(SM0_INSTR, pioJMP(PIO_COND_NOTX, 8));
    expect(nextPioPC()).toBe(8);
  });

  it('should correctly execute a `JMP X--` instruction', async () => {
    await resetStateMachines();
    await cpu.writeUint32(SM0_PINCTRL, 32 << OUT_COUNT_SHIFT);
    expect(await cpu.readUint32(SM0_ADDR)).toBe(0);
    await cpu.writeUint32(SM0_INSTR, pioSET(PIO_DEST_X, 5));
    await cpu.writeUint32(SM0_INSTR, pioJMP(PIO_COND_XDEC, 12));
    expect(nextPioPC()).toBe(12);
    // X should be 4:
    await cpu.writeUint32(SM0_INSTR, pioMOV(PIO_DEST_PINS, PIO_OP_NONE, PIO_SRC_X));
    expect(await cpu.readUint32(DBG_PADOUT)).toBe(4);
    // now set X to zero and ensure that we don't jump again
    await cpu.writeUint32(SM0_INSTR, pioSET(PIO_DEST_X, 0));
    await cpu.writeUint32(SM0_INSTR, pioJMP(PIO_COND_XDEC, 6));
    expect(nextPioPC()).toBe(12);
  });

  it('should correctly execute a `JMP !Y` instruction', async () => {
    await resetStateMachines();
    expect(await cpu.readUint32(SM0_ADDR)).toBe(0);
    await cpu.writeUint32(SM0_INSTR, pioSET(PIO_DEST_Y, 6));
    await cpu.writeUint32(SM0_INSTR, pioJMP(PIO_COND_NOTY, 8));
    expect(nextPioPC()).toBe(0);
    await cpu.writeUint32(SM0_INSTR, pioSET(PIO_DEST_Y, 0));
    await cpu.writeUint32(SM0_INSTR, pioJMP(PIO_COND_NOTY, 8));
    expect(nextPioPC()).toBe(8);
  });

  it('should correctly execute a `JMP Y--` instruction', async () => {
    await resetStateMachines();
    await cpu.writeUint32(SM0_PINCTRL, 32 << OUT_COUNT_SHIFT);
    expect(await cpu.readUint32(SM0_ADDR)).toBe(0);
    await cpu.writeUint32(SM0_INSTR, pioSET(PIO_DEST_Y, 15));
    await cpu.writeUint32(SM0_INSTR, pioJMP(PIO_COND_YDEC, 12));
    expect(nextPioPC()).toBe(12);
    // Y should be 14:
    await cpu.writeUint32(SM0_INSTR, pioMOV(PIO_DEST_PINS, PIO_OP_NONE, PIO_SRC_Y));
    expect(await cpu.readUint32(DBG_PADOUT)).toBe(14);
    // now set X to zero and ensure that we don't jump again
    await cpu.writeUint32(SM0_INSTR, pioSET(PIO_DEST_Y, 0));
    await cpu.writeUint32(SM0_INSTR, pioJMP(PIO_COND_YDEC, 6));
    expect(nextPioPC()).toBe(12);
  });

  it('should correctly execute a `JMP X!=Y` instruction', async () => {
    await resetStateMachines();
    await cpu.writeUint32(SM0_PINCTRL, 32 << OUT_COUNT_SHIFT);
    expect(await cpu.readUint32(SM0_ADDR)).toBe(0);
    await cpu.writeUint32(SM0_INSTR, pioSET(PIO_DEST_X, 23));
    await cpu.writeUint32(SM0_INSTR, pioSET(PIO_DEST_Y, 23));
    await cpu.writeUint32(SM0_INSTR, pioJMP(PIO_COND_XNEY, 26));
    expect(await cpu.readUint32(SM0_ADDR)).toBe(0);
    // Set X to a value different from Y:
    await cpu.writeUint32(SM0_INSTR, pioSET(PIO_DEST_X, 3));
    await cpu.writeUint32(SM0_INSTR, pioJMP(PIO_COND_XNEY, 26));
    expect(nextPioPC()).toBe(26);
  });

  it('should correctly execute a `JMP OSRE` instruction', async () => {
    await resetStateMachines();
    await cpu.writeUint32(SM0_PINCTRL, 32 << OUT_COUNT_SHIFT);
    expect(await cpu.readUint32(SM0_ADDR)).toBe(0);
    // The following command fills the OSR (Output Shift Register)
    await cpu.writeUint32(SM0_INSTR, pioMOV(PIO_MOV_DEST_OSR, PIO_OP_NONE, PIO_SRC_NULL));
    await cpu.writeUint32(SM0_INSTR, pioJMP(PIO_COND_NOTEMPTYOSR, 11));
    expect(nextPioPC()).toBe(11);
    // Now empty the OSR by shifting bits out of it, and observe that the JMP isn't taken
    await cpu.writeUint32(SM0_INSTR, pioOUT(PIO_DEST_NULL, 32));
    await cpu.writeUint32(SM0_INSTR, pioJMP(PIO_COND_NOTEMPTYOSR, 22));
    expect(nextPioPC()).toBe(11);
  });

  it('should correctly execute a program with `PULL` instruction', async () => {
    await resetStateMachines();
    await cpu.writeUint32(SM0_PINCTRL, 32 << OUT_COUNT_SHIFT);
    await cpu.writeUint32(TXF0, 0x42f00d43);
    expect(await cpu.readUint32(FLEVEL)).toEqual(1 << TX0_SHIFT); // TX0 should have 1 item
    await cpu.writeUint32(SM0_INSTR, pioPULL(false, false));
    expect(await cpu.readUint32(FLEVEL)).toEqual(0 << TX0_SHIFT); // TX0 should now have 0 items
    await cpu.writeUint32(SM0_INSTR, pioOUT(PIO_DEST_PINS, 32));
    expect(await cpu.readUint32(DBG_PADOUT)).toBe(0x42f00d43 & VALID_PINS_MASK);
  });

  it('should correctly execute the `OUT EXEC` instructions', async () => {
    await resetStateMachines();
    await cpu.writeUint32(SM0_PINCTRL, 32 << OUT_COUNT_SHIFT);
    await cpu.writeUint32(TXF0, pioJMP(PIO_COND_ALWAYS, 16));
    await cpu.writeUint32(SM0_INSTR, pioPULL(false, false));
    expect(await cpu.readUint32(SM0_ADDR)).toBe(0);
    await cpu.writeUint32(SM0_INSTR, pioOUT(PIO_DEST_EXEC, 32));
    expect(nextPioPC()).toBe(16);
  });

  it('should correctly execute the `OUT PC` instruction', async () => {
    await resetStateMachines();
    await cpu.writeUint32(SM0_PINCTRL, 32 << OUT_COUNT_SHIFT);
    await cpu.writeUint32(TXF0, 29);
    await cpu.writeUint32(SM0_INSTR, pioPULL(false, false));
    expect(await cpu.readUint32(SM0_ADDR)).toBe(0);
    await cpu.writeUint32(SM0_INSTR, pioOUT(PIO_DEST_PC, 32));
    expect(nextPioPC()).toBe(29);
  });

  it('should correctly execute a program with a `PUSH` instruction', async () => {
    await resetStateMachines();
    expect(await cpu.readUint32(FLEVEL)).toEqual(0 << RX0_SHIFT); // RX0 should have 0 items
    await cpu.writeUint32(SM0_INSTR, pioSET(PIO_DEST_X, 9));
    await cpu.writeUint32(SM0_INSTR, pioIN(PIO_SRC_X, 32));
    await cpu.writeUint32(SM0_INSTR, pioPUSH(false, false));
    expect(await cpu.readUint32(FLEVEL)).toEqual(1 << RX0_SHIFT); // RX0 should now have 1 item
    await cpu.writeUint32(SM0_INSTR, pioPUSH(false, false));
    expect(await cpu.readUint32(FLEVEL)).toEqual(2 << RX0_SHIFT); // RX0 should now have 2 item
    expect(await cpu.readUint32(RXF0)).toBe(9); // What we had in X
    expect(await cpu.readUint32(FLEVEL)).toEqual(1 << RX0_SHIFT); // RX0 should now have 1 item
    expect(await cpu.readUint32(RXF0)).toBe(0); // ISR should be zeroed after the first push
    expect(await cpu.readUint32(FLEVEL)).toEqual(0 << RX0_SHIFT); // RX0 should have 0 items
  });

  it('should correctly execute a program with an `IRQ 2` instruction', async () => {
    await resetStateMachines();
    await cpu.writeUint32(IRQ, 0xff);
    await cpu.writeUint32(SM0_INSTR, pioIRQ(false, false, 2));
    expect(await cpu.readUint32(IRQ)).toEqual(1 << 2);
    await cpu.writeUint32(SM0_INSTR, pioIRQ(true, false, 2));
    expect(await cpu.readUint32(IRQ)).toEqual(0);
  });

  it('should correctly execute a program with an `IRQ 3 rel` instruction', async () => {
    await resetStateMachines();
    await cpu.writeUint32(IRQ, 0xff);
    await cpu.writeUint32(SM2_INSTR, pioIRQ(false, false, 0x13));
    expect(await cpu.readUint32(IRQ)).toEqual(1 << 1);
    await cpu.writeUint32(SM2_INSTR, pioIRQ(true, false, 0x13));
    expect(await cpu.readUint32(IRQ)).toEqual(0);
    await cpu.writeUint32(SM0_INSTR, pioIRQ(false, false, 0x13));
    expect(await cpu.readUint32(IRQ)).toEqual(1 << 3);
  });

  it('should correctly execute a program with an `WAIT IRQ 7` instruction', async () => {
    await resetStateMachines();
    await cpu.writeUint32(IRQ, 0xff);
    await cpu.writeUint32(INSTR_MEM0, pioMOV(PIO_MOV_DEST_X, PIO_OP_NONE, PIO_SRC_X));
    await cpu.writeUint32(INSTR_MEM1, pioWAIT(true, PIO_WAIT_SRC_IRQ, 7));
    await cpu.writeUint32(INSTR_MEM2, pioJMP(PIO_COND_ALWAYS, 2));
    await cpu.writeUint32(CTRL, 1); // Starts State Machine #0
    executePioSteps(3);
    expect(await cpu.readUint32(SM0_ADDR)).toEqual(1);
    await cpu.writeUint32(SM2_INSTR, pioIRQ(false, false, 5)); // Set IRQ 5
    executePioSteps(1);
    expect(await cpu.readUint32(SM0_ADDR)).toEqual(1);
    await cpu.writeUint32(SM2_INSTR, pioIRQ(false, false, 7)); // Set IRQ 7
    executePioSteps(1);
    expect(await cpu.readUint32(SM0_ADDR)).toEqual(2);
    expect(await cpu.readUint32(IRQ)).toEqual(1 << 5); // Wait should have cleared IRQ 7
  });

  it('should correctly execute a program with an `WAIT 0 IRQ 7` instruction', async () => {
    await resetStateMachines();
    await cpu.writeUint32(IRQ, 0xff);
    await cpu.writeUint32(SM0_INSTR, pioIRQ(false, false, 7)); // Set IRQ 7
    await cpu.writeUint32(INSTR_MEM0, pioMOV(PIO_MOV_DEST_X, PIO_OP_NONE, PIO_SRC_X));
    await cpu.writeUint32(INSTR_MEM1, pioWAIT(false, PIO_WAIT_SRC_IRQ, 7));
    await cpu.writeUint32(INSTR_MEM2, pioJMP(PIO_COND_ALWAYS, 2));
    await cpu.writeUint32(CTRL, 1); // Starts State Machine #0
    executePioSteps(3);
    expect(await cpu.readUint32(SM0_ADDR)).toEqual(1);
    await cpu.writeUint32(IRQ, 1 << 7); // Clear IRQ 7
    executePioSteps(1);
    expect(await cpu.readUint32(SM0_ADDR)).toEqual(2);
  });

  it('should update INTR after executing an `IRQ 2` instruction', async () => {
    await resetStateMachines();
    await cpu.writeUint32(IRQ, 0xff); // Clear all IRQs
    await cpu.writeUint32(SM2_INSTR, pioIRQ(false, false, 0x2));
    expect((await cpu.readUint32(INTR)) & 0xf00).toEqual(1 << 10);
  });

  it('should correctly compare X to 0xffffffff after executing a `mov x, ~null` instruction', async () => {
    await resetStateMachines();
    await cpu.writeUint32(TXF0, 0xffffffff);
    await cpu.writeUint32(SM0_INSTR, pioPULL(false, false));
    await cpu.writeUint32(SM0_INSTR, pioMOV(PIO_DEST_X, PIO_OP_INVERT, PIO_SRC_NULL)); // X <- ~0 = 0xffffffff
    await cpu.writeUint32(SM0_INSTR, pioOUT(PIO_DEST_Y, 32)); // Y <- 0xffffffff
    await cpu.writeUint32(SM0_INSTR, pioJMP(PIO_COND_ALWAYS, 8));
    await cpu.writeUint32(SM0_INSTR, pioJMP(PIO_COND_XNEY, 16)); // Shouldn't take the jump
    expect(nextPioPC()).toEqual(8); // Assert that the 2nd jump wasn't taken
  });

  it('should wrap the program when it gets to EXECCTRL_WRAP_TOP', async () => {
    await resetStateMachines();
    await cpu.writeUint32(
      SM0_EXECCTRL,
      (1 << EXECCTRL_WRAP_BOTTOM_SHIFT) | (2 << EXECCTRL_WRAP_TOP_SHIFT)
    );

    // State machine Pseudo code:
    //   jmp .label2
    // .wrap_target
    // label1:
    //   jmp label1
    // label2:
    //   mov x, null
    // .wrap
    // label3:
    //   jmp label3

    await cpu.writeUint32(INSTR_MEM0, pioJMP(PIO_COND_ALWAYS, 2));
    await cpu.writeUint32(INSTR_MEM1, pioJMP(PIO_COND_ALWAYS, 1)); // infinite loop
    await cpu.writeUint32(INSTR_MEM2, pioMOV(PIO_DEST_X, PIO_OP_NONE, PIO_SRC_X));
    await cpu.writeUint32(INSTR_MEM3, pioJMP(PIO_COND_ALWAYS, 3)); // infinite loop

    await cpu.writeUint32(CTRL, 1); // Starts State Machine #0
    executePioSteps(10);
    expect(await cpu.readUint32(SM0_ADDR)).toEqual(1);
  });

  it('should automatically pull when Autopull is enabled', async () => {
    await resetStateMachines();
    await cpu.writeUint32(
      SM0_SHIFTCTRL,
      SHIFTCTRL_AUTOPULL | (4 << SHIFTCTRL_PULL_THRESH_SHIFT) | OUT_SHIFTDIR
    );
    await cpu.writeUint32(TXF0, 0x5);
    await cpu.writeUint32(TXF0, 0x6);
    await cpu.writeUint32(TXF0, 0x7);

    await cpu.writeUint32(SM0_INSTR, pioOUT(PIO_DEST_X, 4)); // 5
    await cpu.writeUint32(SM0_INSTR, pioIN(PIO_SRC_X, 4));
    await cpu.writeUint32(SM0_INSTR, pioOUT(PIO_DEST_X, 4)); // 6
    await cpu.writeUint32(SM0_INSTR, pioIN(PIO_SRC_X, 4));
    await cpu.writeUint32(SM0_INSTR, pioOUT(PIO_DEST_X, 4)); // 7
    await cpu.writeUint32(SM0_INSTR, pioIN(PIO_SRC_X, 4));
    await cpu.writeUint32(SM0_INSTR, pioPUSH(false, false));

    expect(await cpu.readUint32(RXF0)).toEqual(0x567);
  });

  it('should not Autopull in the middle of OUT instruction', async () => {
    await resetStateMachines();
    await cpu.writeUint32(
      SM0_SHIFTCTRL,
      SHIFTCTRL_AUTOPULL | (4 << SHIFTCTRL_PULL_THRESH_SHIFT) | OUT_SHIFTDIR
    );
    await cpu.writeUint32(TXF0, 0x25);
    await cpu.writeUint32(TXF0, 0x36);

    await cpu.writeUint32(SM0_INSTR, pioOUT(PIO_DEST_X, 8));
    await cpu.writeUint32(SM0_INSTR, pioIN(PIO_SRC_X, 8));
    await cpu.writeUint32(SM0_INSTR, pioPUSH(false, false));

    expect(await cpu.readUint32(RXF0)).toEqual(0x25);
  });

  it('should stall until the TX FIFO fills when executing an OUT instruction with Autopull', async () => {
    await resetStateMachines();
    await cpu.writeUint32(
      SM0_SHIFTCTRL,
      SHIFTCTRL_AUTOPULL | (4 << SHIFTCTRL_PULL_THRESH_SHIFT) | OUT_SHIFTDIR
    );

    await cpu.writeUint32(SM0_INSTR, pioOUT(PIO_DEST_X, 4));

    expect((await cpu.readUint32(SM0_EXECCTRL)) & EXECCTRL_EXEC_STALLED).toEqual(
      EXECCTRL_EXEC_STALLED
    );

    console.log('now writing to TXF0');
    await cpu.writeUint32(TXF0, 0x36); // Unstalls the machine
    expect((await cpu.readUint32(SM0_EXECCTRL)) & EXECCTRL_EXEC_STALLED).toEqual(0);
  });

  it('should automatically push when Autopush is enabled', async () => {
    await resetStateMachines();
    await cpu.writeUint32(
      SM0_SHIFTCTRL,
      SHIFTCTRL_AUTOPUSH | (8 << SHIFTCTRL_PUSH_THRESH_SHIFT) | OUT_SHIFTDIR
    );

    await cpu.writeUint32(SM0_INSTR, pioSET(PIO_DEST_X, 0x13));
    await cpu.writeUint32(SM0_INSTR, pioIN(PIO_SRC_X, 8));

    expect(await cpu.readUint32(RXF0)).toEqual(0x13);
  });

  it('should only Autopush at the end the the IN instruction', async () => {
    await resetStateMachines();
    await cpu.writeUint32(
      SM0_SHIFTCTRL,
      SHIFTCTRL_AUTOPUSH | (8 << SHIFTCTRL_PUSH_THRESH_SHIFT) | OUT_SHIFTDIR
    );

    await cpu.writeUint32(SM0_INSTR, pioMOV(PIO_DEST_X, PIO_OP_INVERT, PIO_SRC_NULL));
    await cpu.writeUint32(SM0_INSTR, pioIN(PIO_SRC_X, 16));

    expect(await cpu.readUint32(RXF0)).toEqual(0xffff);
  });

  it('should stall until the RX FIFO has capacity when executing an IN instruction with Autopush', async () => {
    await resetStateMachines();
    await cpu.writeUint32(
      SM0_SHIFTCTRL,
      SHIFTCTRL_AUTOPUSH | (8 << SHIFTCTRL_PUSH_THRESH_SHIFT) | OUT_SHIFTDIR
    );

    await cpu.writeUint32(SM0_INSTR, pioSET(PIO_DEST_X, 15));
    await cpu.writeUint32(SM0_INSTR, pioIN(PIO_SRC_X, 8));
    await cpu.writeUint32(SM0_INSTR, pioSET(PIO_DEST_X, 16));
    await cpu.writeUint32(SM0_INSTR, pioIN(PIO_SRC_X, 8));
    await cpu.writeUint32(SM0_INSTR, pioSET(PIO_DEST_X, 17));
    await cpu.writeUint32(SM0_INSTR, pioIN(PIO_SRC_X, 8));
    await cpu.writeUint32(SM0_INSTR, pioSET(PIO_DEST_X, 18));
    await cpu.writeUint32(SM0_INSTR, pioIN(PIO_SRC_X, 8));
    await cpu.writeUint32(SM0_INSTR, pioSET(PIO_DEST_X, 19));
    await cpu.writeUint32(SM0_INSTR, pioIN(PIO_SRC_X, 8)); // Should fill the RX FIFO and stall!

    expect((await cpu.readUint32(SM0_EXECCTRL)) & EXECCTRL_EXEC_STALLED).toEqual(
      EXECCTRL_EXEC_STALLED
    );

    expect(await cpu.readUint16(RXF0)).toEqual(15); // Unstalls the machine
    expect((await cpu.readUint32(SM0_EXECCTRL)) & EXECCTRL_EXEC_STALLED).toEqual(0);
    expect(await cpu.readUint16(RXF0)).toEqual(16);
    expect(await cpu.readUint16(RXF0)).toEqual(17);
    expect(await cpu.readUint16(RXF0)).toEqual(18);
    expect(await cpu.readUint16(RXF0)).toEqual(19);
  });

  it('should update TXNFULL flag in INTR according to the level of the TX FIFO (issue #73)', async () => {
    await resetStateMachines();
    await cpu.writeUint32(IRQ0_INTE, INTR_SM0_TXNFULL);
    expect((await cpu.readUint32(INTR)) & INTR_SM0_TXNFULL).toEqual(INTR_SM0_TXNFULL);
    expect((await cpu.readUint32(NVIC_ISPR)) & PIO_IRQ0).toEqual(PIO_IRQ0);
    await cpu.writeUint32(TXF0, 1);
    await cpu.writeUint32(TXF0, 2);
    await cpu.writeUint32(TXF0, 3);
    await cpu.writeUint32(NVIC_ICPR, PIO_IRQ0);
    expect((await cpu.readUint32(INTR)) & INTR_SM0_TXNFULL).toEqual(INTR_SM0_TXNFULL);
    await cpu.writeUint32(TXF0, 3);
    await cpu.writeUint32(NVIC_ICPR, PIO_IRQ0);

    // At this point, TX FIFO should be full and the flag/interrupt will be cleared
    expect((await cpu.readUint32(INTR)) & INTR_SM0_TXNFULL).toEqual(0);
    expect((await cpu.readUint32(NVIC_ISPR)) & PIO_IRQ0).toEqual(0);

    // Pull an item, so TX FIFO should be "not empty" again
    await cpu.writeUint32(SM0_INSTR, pioPULL(false, false));
    expect((await cpu.readUint32(INTR)) & INTR_SM0_TXNFULL).toEqual(INTR_SM0_TXNFULL);
    expect((await cpu.readUint32(NVIC_ISPR)) & PIO_IRQ0).toEqual(PIO_IRQ0);
  });

  it('should update RXFNEMPTY flag in INTR according to the level of the RX FIFO (issue #73)', async () => {
    await resetStateMachines();
    await cpu.writeUint32(IRQ0_INTE, INTR_SM0_RXNEMPTY);
    await cpu.writeUint32(NVIC_ICPR, PIO_IRQ0);

    // RX FIFO starts empty
    expect((await cpu.readUint32(INTR)) & INTR_SM0_RXNEMPTY).toEqual(0);
    expect((await cpu.readUint32(NVIC_ISPR)) & PIO_IRQ0).toEqual(0);

    // Push an item so it's no longer empty...
    await cpu.writeUint32(SM0_INSTR, pioPUSH(false, false));
    expect((await cpu.readUint32(INTR)) & INTR_SM0_RXNEMPTY).toEqual(INTR_SM0_RXNEMPTY);
    expect((await cpu.readUint32(NVIC_ISPR)) & PIO_IRQ0).toEqual(PIO_IRQ0);

    // Read the item and it should be empty again
    await cpu.readUint32(RXF0);
    await cpu.writeUint32(NVIC_ICPR, PIO_IRQ0);
    expect((await cpu.readUint32(INTR)) & INTR_SM0_RXNEMPTY).toEqual(0);
    expect((await cpu.readUint32(NVIC_ISPR)) & PIO_IRQ0).toEqual(0);
  });
});

function rp2350IrqField(idxMode: number, irqNum: number) {
  return ((idxMode & 3) << 3) | (irqNum & 7);
}

describe('RP2350 PIO cross-PIO IRQ', () => {
  let rp2350: RP2350;

  beforeEach(() => {
    rp2350 = new RP2350();
  });

  afterEach(() => {
    for (const pio of rp2350.pio) {
      pio.stop();
    }
  });

  function executePio0Steps(count: number) {
    for (let i = 0; i < count; i++) {
      rp2350.pio[0].machines[0].step();
    }
  }

  it('should set IRQ on previous PIO with idxMode=1', () => {
    const sm = rp2350.pio[1].machines[0];
    sm.enabled = true;
    const irqField = rp2350IrqField(1, 3);
    sm.executeInstruction(pioIRQ(false, false, irqField));
    expect(rp2350.pio[0].irq & (1 << 3)).toBeTruthy();
    expect(rp2350.pio[1].irq).toBe(0);
  });

  it('should set IRQ on next PIO with idxMode=3', () => {
    const sm = rp2350.pio[0].machines[0];
    sm.enabled = true;
    const irqField = rp2350IrqField(3, 2);
    sm.executeInstruction(pioIRQ(false, false, irqField));
    expect(rp2350.pio[1].irq & (1 << 2)).toBeTruthy();
    expect(rp2350.pio[0].irq).toBe(0);
  });

  it('should clear IRQ on previous PIO with idxMode=1', () => {
    rp2350.pio[0].irq = 0xff;
    const sm = rp2350.pio[1].machines[0];
    sm.enabled = true;
    const irqField = rp2350IrqField(1, 5);
    sm.executeInstruction(pioIRQ(true, false, irqField));
    expect(rp2350.pio[0].irq & (1 << 5)).toBeFalsy();
    expect(rp2350.pio[0].irq & (1 << 4)).toBeTruthy();
  });

  it('should use idxMode=2 for SM-relative IRQ on RP2350', () => {
    const sm = rp2350.pio[0].machines[2];
    sm.enabled = true;
    const irqField = rp2350IrqField(2, 1);
    sm.executeInstruction(pioIRQ(false, false, irqField));
    expect(rp2350.pio[0].irq).toBe(1 << 3);
  });

  it('should use idxMode=0 for direct IRQ on RP2350', () => {
    const sm = rp2350.pio[0].machines[2];
    sm.enabled = true;
    const irqField = rp2350IrqField(0, 5);
    sm.executeInstruction(pioIRQ(false, false, irqField));
    expect(rp2350.pio[0].irq).toBe(1 << 5);
  });

  it('should wrap around PIO indices (PIO2 prev -> PIO1)', () => {
    const sm = rp2350.pio[2].machines[0];
    sm.enabled = true;
    const irqField = rp2350IrqField(1, 4);
    sm.executeInstruction(pioIRQ(false, false, irqField));
    expect(rp2350.pio[1].irq & (1 << 4)).toBeTruthy();
    expect(rp2350.pio[0].irq).toBe(0);
    expect(rp2350.pio[2].irq).toBe(0);
  });

  it('should wrap around PIO indices (PIO0 next -> PIO1)', () => {
    const sm = rp2350.pio[0].machines[0];
    sm.enabled = true;
    const irqField = rp2350IrqField(3, 6);
    sm.executeInstruction(pioIRQ(false, false, irqField));
    expect(rp2350.pio[1].irq & (1 << 6)).toBeTruthy();
    expect(rp2350.pio[0].irq).toBe(0);
  });

  it('should WAIT on next PIO IRQ and resume when set', () => {
    const sm0 = rp2350.pio[0].machines[0];
    const pio0 = rp2350.pio[0];
    const pio1 = rp2350.pio[1];

    sm0.enabled = true;
    pio0.instructions[0] = pioMOV(PIO_MOV_DEST_X, PIO_OP_NONE, PIO_SRC_X);
    pio0.instructions[1] = pioWAIT(true, PIO_WAIT_SRC_IRQ, rp2350IrqField(3, 4));
    pio0.instructions[2] = pioJMP(PIO_COND_ALWAYS, 2);

    executePio0Steps(3);
    expect(sm0.pc).toEqual(1);

    executePio0Steps(5);
    expect(sm0.pc).toEqual(1);

    pio1.machines[0].enabled = true;
    pio1.machines[0].executeInstruction(pioIRQ(false, false, rp2350IrqField(0, 4)));

    executePio0Steps(1);
    expect(sm0.pc).toEqual(2);
    expect(pio1.irq & (1 << 4)).toBeFalsy();
  });

  it('should IRQ wait on next PIO and resume when cleared', () => {
    const sm0 = rp2350.pio[0].machines[0];
    const pio0 = rp2350.pio[0];
    const pio1 = rp2350.pio[1];

    sm0.enabled = true;
    pio0.instructions[0] = pioIRQ(false, true, rp2350IrqField(3, 5));
    pio0.instructions[1] = pioMOV(PIO_MOV_DEST_X, PIO_OP_NONE, PIO_SRC_X);

    executePio0Steps(1);
    expect(sm0.waiting).toBe(true);
    expect(pio1.irq & (1 << 5)).toBeTruthy();

    executePio0Steps(3);
    expect(sm0.waiting).toBe(true);

    pio1.irq &= ~(1 << 5);

    executePio0Steps(1);
    expect(sm0.waiting).toBe(false);
    expect(sm0.pc).toEqual(1);
  });
});

describe('RP2350 PIO1 with gpio_base=16 reads high GPIOs correctly', () => {
  let rp2350: RP2350;

  beforeEach(() => {
    rp2350 = new RP2350();
  });

  afterEach(() => {
    for (const pio of rp2350.pio) {
      pio.stop();
    }
  });

  const PAD_INPUT_ENABLE = 0x40;

  function enableGpioInputs(...pins: number[]) {
    for (const pin of pins) {
      rp2350.gpio[pin].padValue = rp2350.gpio[pin].padValue | PAD_INPUT_ENABLE;
    }
  }

  it('should capture GPIO32+ correctly via PIO1 in pins, 32', () => {
    const pio1 = rp2350.pio[1];
    pio1.gpiobase = 16;

    const sm = pio1.machines[0];

    pio1.instructions[0] = pioIN(PIO_SRC_PINS, 32);
    pio1.instructions[1] = pioPUSH(false, false);
    sm.enabled = true;

    enableGpioInputs(32, 33, 34);

    for (let i = 32; i < 48; i++) {
      rp2350.gpio[i].setInputValue(false);
    }
    rp2350.gpio[33].setInputValue(true);
    rp2350.gpio[34].setInputValue(true);

    // Execute: in pins, 32
    sm.step();
    // Execute: push
    sm.step();

    // Read from RX FIFO
    const result = sm.rxFIFO.pull();

    // GPIO33 (pin 17 within PIO1) should be bit 17
    // GPIO34 (pin 18 within PIO1) should be bit 18
    expect(result & (1 << 17)).toBeTruthy(); // GPIO33 at bit 17
    expect(result & (1 << 18)).toBeTruthy(); // GPIO34 at bit 18
    expect(result & (1 << 1)).toBeFalsy(); // GPIO33 should NOT appear at bit 1
    expect(result & (1 << 2)).toBeFalsy(); // GPIO34 should NOT appear at bit 2
  });

  it('should not alias GPIO32 onto bit 0 when reading via PIO1', () => {
    const pio1 = rp2350.pio[1];
    pio1.gpiobase = 16;

    const sm = pio1.machines[0];

    pio1.instructions[0] = pioIN(PIO_SRC_PINS, 32);
    pio1.instructions[1] = pioPUSH(false, false);
    sm.enabled = true;

    enableGpioInputs(32);

    for (let i = 16; i < 48; i++) {
      rp2350.gpio[i].setInputValue(false);
    }
    rp2350.gpio[32].setInputValue(true);

    sm.step();
    sm.step();

    const result = sm.rxFIFO.pull();

    // GPIO32 is pin 16 within PIO1 → bit 16
    expect(result & (1 << 16)).toBeTruthy();
    expect(result & (1 << 0)).toBeFalsy();
  });
});

describe('PIO clock divider', () => {
  let rp2350: RP2350;

  beforeEach(() => {
    rp2350 = new RP2350();
  });

  afterEach(() => {
    for (const pio of rp2350.pio) {
      pio.stop();
    }
  });

  it('integer divider slows instruction execution', () => {
    const sm = rp2350.pio[0].machines[0];
    // A simple loop: jmp 0 (1 cycle per instruction, no delay)
    rp2350.pio[0].instructions[0] = pioJMP(PIO_COND_ALWAYS, 0);
    sm.clockDiv = 4 * 256;
    sm.enabled = true;

    // 4 sys_clk cycles per instruction step → 1 instruction per 4 steps
    for (let i = 0; i < 3; i++) sm.step();
    expect(sm.pc).toBe(0); // not enough cycles yet
    sm.step();
    expect(sm.cycles).toBe(1); // 4th cycle executes
  });

  it('fractional divider produces correct average rate', () => {
    const sm = rp2350.pio[0].machines[0];
    rp2350.pio[0].instructions[0] = pioJMP(PIO_COND_ALWAYS, 0);
    // div = 2.5 (INT=2, FRAC=128): 5 sys_clk cycles per 2 instructions
    sm.clockDiv = 2 * 256 + 128;
    sm.enabled = true;

    // Step 100 cycles and count how many instructions executed
    for (let i = 0; i < 100; i++) sm.step();
    // 100 / 2.5 = 40 instructions expected
    expect(sm.cycles).toBe(40);
  });
});

// Measured on an RP2350B: flag changes by state machines take effect at the end of the cycle
// for every machine in every PIO, a set wins over a clear in the same cycle, and a stalled
// WAIT that passes takes its cycle.
describe('RP2350 PIO IRQ flag timing', () => {
  let rp2350: RP2350;

  beforeEach(() => {
    rp2350 = new RP2350();
  });

  afterEach(() => {
    for (const pio of rp2350.pio) {
      pio.stop();
    }
  });

  const NOP = pioMOV(PIO_MOV_DEST_Y, PIO_OP_NONE, PIO_SRC_Y);
  const LOCAL = 0;
  const PREV = 1;
  const NEXT = 3;

  // Loads `program` at `offset` of PIO `pio` and starts machine `sm` there
  function run(pio: number, sm: number, offset: number, program: number[]) {
    program.forEach((instruction, i) => (rp2350.pio[pio].instructions[offset + i] = instruction));
    const machine = rp2350.pio[pio].machines[sm];
    machine.nextPC = offset;
    machine.enabled = true;
    return machine;
  }

  // A machine that raises (or clears) flag `flag` of the PIO `mode` points at in cycle 4
  function raiseAt4(
    pio: number,
    sm: number,
    offset: number,
    mode: number,
    flag: number,
    clear = false
  ) {
    return run(pio, sm, offset, [
      pioMOV(PIO_MOV_DEST_Y, PIO_OP_NONE, PIO_SRC_Y, 3),
      pioIRQ(clear, false, rp2350IrqField(mode, flag)),
      pioJMP(PIO_COND_ALWAYS, offset + 2),
    ]);
  }

  // The first cycle (counted from 0) after which `seen()` holds
  function firstCycle(seen: () => boolean, cycles = 16) {
    rp2350.updatePioActiveLists();
    for (let cycle = 0; cycle < cycles; cycle++) {
      rp2350.stepPios(1);
      if (seen()) return cycle;
    }
    return -1;
  }

  // A machine that reads flag 3 of its own PIO (block 0) or a neighbour's (1 prev, 2 next)
  // through STATUS into X every cycle: one instruction wrapping onto itself
  function statusReader(pio: number, sm: number, offset: number, block: number) {
    const machine = run(pio, sm, offset, [pioMOV(PIO_MOV_DEST_X, PIO_OP_NONE, PIO_SRC_STATUS)]);
    machine.execCtrl =
      (machine.execCtrl & ~0x1fff7f) | (offset << 12) | (offset << 7) | (2 << 5) | (block << 3) | 3;
    return machine;
  }

  it('shows a flag raised in cycle 4 from cycle 5 to every machine, whatever their order', () => {
    for (const [setter, reader] of [
      [1, 2],
      [2, 1],
    ]) {
      rp2350 = new RP2350();
      raiseAt4(1, setter, 16, LOCAL, 3);
      const machine = statusReader(1, reader, 0, 0);
      // The read in cycle c lands in X when cycle c ends
      expect(firstCycle(() => machine.x === -1 || machine.x === 0xffffffff)).toBe(5);
    }
  });

  it('shows a flag raised in another PIO in the same cycle as a local one', () => {
    raiseAt4(0, 1, 16, NEXT, 3); // pio0 raises in pio1
    const own = statusReader(1, 0, 0, 0);
    const lower = statusReader(2, 0, 0, 1); // pio2 reads pio1 (its prev)
    const ownAt = firstCycle(() => own.x !== 0 && lower.x !== 0);
    expect(ownAt).toBe(5);
    expect(own.x >>> 0).toBe(0xffffffff);
    expect(lower.x >>> 0).toBe(0xffffffff);
  });

  it('runs the instruction after a stalled WAIT 2 cycles after the flag is raised', () => {
    for (const [setPio, setSm, mode, waitSm] of [
      [1, 1, LOCAL, 0],
      [1, 0, LOCAL, 1],
      [0, 1, NEXT, 0],
      [2, 1, PREV, 0],
    ]) {
      rp2350 = new RP2350();
      raiseAt4(setPio, setSm, 16, mode, 3);
      const waiter = run(1, waitSm, 0, [
        pioWAIT(true, PIO_WAIT_SRC_IRQ, rp2350IrqField(LOCAL, 3)),
        pioJMP(PIO_COND_ALWAYS, 1),
      ]);
      expect(firstCycle(() => waiter.pc === 1)).toBe(6);
    }
  });

  it('lets two waiters on one flag both go on in the same cycle', () => {
    raiseAt4(1, 1, 16, LOCAL, 3);
    const program = [
      pioWAIT(true, PIO_WAIT_SRC_IRQ, rp2350IrqField(LOCAL, 3)),
      pioJMP(PIO_COND_ALWAYS, 1),
    ];
    const a = run(1, 0, 0, program);
    const b = run(1, 2, 0, program);
    const c = run(0, 0, 0, [
      pioWAIT(true, PIO_WAIT_SRC_IRQ, rp2350IrqField(NEXT, 3)),
      pioJMP(PIO_COND_ALWAYS, 1),
    ]);
    expect(firstCycle(() => a.pc === 1 && b.pc === 1 && c.pc === 1)).toBe(6);
    expect(rp2350.pio[1].irq).toBe(0);
  });

  it('lets a set win over a clear in the same cycle', () => {
    for (const [setPio, setMode, clearPio, clearMode] of [
      [1, LOCAL, 1, LOCAL],
      [0, NEXT, 1, LOCAL],
      [1, LOCAL, 0, NEXT],
      [2, PREV, 0, NEXT],
    ]) {
      rp2350 = new RP2350();
      // Each PIO runs at most one of them, in SM1 or SM2, at different offsets
      raiseAt4(setPio, 1, 16, setMode, 3);
      raiseAt4(clearPio, 2, 20, clearMode, 3, true);
      firstCycle(() => false, 8);
      expect(rp2350.pio[1].irq).toBe(1 << 3);
    }
    // With the machines swapped in the same PIO
    rp2350 = new RP2350();
    raiseAt4(1, 2, 16, LOCAL, 3);
    raiseAt4(1, 1, 20, LOCAL, 3, true);
    firstCycle(() => false, 8);
    expect(rp2350.pio[1].irq).toBe(1 << 3);
  });

  it('keeps a flag set that a WAIT consumes in the cycle another machine sets it', () => {
    rp2350.pio[1].irq = 1 << 3;
    const waiter = run(1, 0, 0, [
      pioMOV(PIO_MOV_DEST_Y, PIO_OP_NONE, PIO_SRC_Y, 3),
      pioWAIT(true, PIO_WAIT_SRC_IRQ, rp2350IrqField(LOCAL, 3)),
      pioJMP(PIO_COND_ALWAYS, 2),
    ]);
    raiseAt4(0, 1, 16, NEXT, 3);
    firstCycle(() => false, 8);
    expect(waiter.pc).toBe(2);
    expect(rp2350.pio[1].irq).toBe(1 << 3);
  });

  it('hands an IRQ WAIT across PIOs: the waiter goes on 2 cycles later, the raiser 3', () => {
    for (const [pio, mode] of [
      [1, LOCAL],
      [0, NEXT],
    ]) {
      rp2350 = new RP2350();
      const raiser = run(pio, 1, 16, [
        pioMOV(PIO_MOV_DEST_Y, PIO_OP_NONE, PIO_SRC_Y, 3),
        pioIRQ(false, true, rp2350IrqField(mode, 3)),
        pioJMP(PIO_COND_ALWAYS, 18),
      ]);
      const waiter = run(1, 0, 0, [
        pioWAIT(true, PIO_WAIT_SRC_IRQ, rp2350IrqField(LOCAL, 3)),
        pioJMP(PIO_COND_ALWAYS, 1),
      ]);
      rp2350.updatePioActiveLists();
      let waiterAt = -1;
      let raiserAt = -1;
      for (let cycle = 0; cycle < 16; cycle++) {
        rp2350.stepPios(1);
        if (waiterAt < 0 && waiter.pc === 1) waiterAt = cycle;
        if (raiserAt < 0 && raiser.pc === 18) raiserAt = cycle;
      }
      expect([waiterAt, raiserAt]).toEqual([6, 7]);
      expect(rp2350.pio[1].irq).toBe(0);
    }
  });

  it('runs irq set; wait 1 irq; jmp x-- in 3 cycles per iteration', () => {
    const machine = run(0, 0, 0, [
      pioIRQ(false, false, rp2350IrqField(LOCAL, 1)),
      pioWAIT(true, PIO_WAIT_SRC_IRQ, rp2350IrqField(LOCAL, 1)),
      pioJMP(PIO_COND_XDEC, 0),
      pioJMP(PIO_COND_ALWAYS, 3),
    ]);
    machine.x = 9;
    expect(firstCycle(() => machine.pc === 3, 64)).toBe(30);
  });

  it('leaves nothing pending between calls', () => {
    raiseAt4(1, 1, 16, LOCAL, 3);
    raiseAt4(0, 1, 16, NEXT, 5);
    rp2350.updatePioActiveLists();
    rp2350.stepPios(5);
    for (const pio of rp2350.pio) {
      expect(pio.irqNext).toBe(0);
      expect(pio.irqDeferred).toBe(false);
    }
    expect(rp2350.pio[1].irq).toBe((1 << 3) | (1 << 5));
  });
});
