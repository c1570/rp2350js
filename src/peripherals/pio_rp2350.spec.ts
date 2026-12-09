import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RP2350 } from '../rp2350';

// RP2350 PIO additions. The expected values come from an RP2350A.
const PAD_INPUT_ENABLE = 1 << 6;
const PIO0 = 0x50200000;
const PIO1 = 0x50300000;
const PIO2 = 0x50400000;
const FSTAT = 0x004;
const FLEVEL = 0x00c;
const RXF0 = 0x020;
const IRQ = 0x030;
const IRQ_FORCE = 0x034;
const FDEBUG = 0x008;
const DBG_PADOUT = 0x03c;
const DBG_PADOE = 0x040;
const DBG_CFGINFO = 0x044;
const SM0_EXECCTRL = 0x0cc;
const SM0_SHIFTCTRL = 0x0d0;
const SM0_INSTR = 0x0d8;
const SM0_PINCTRL = 0x0dc;
const RXF0_PUTGET0 = 0x128;
const GPIOBASE = 0x168;
const INTR = 0x16c;
const IRQ0_INTE = 0x170;
const IRQ0_INTF = 0x174;
const IRQ0_INTS = 0x178;
const IRQ1_INTE = 0x17c;

const FJOIN_RX = 1 << 31;
const FJOIN_TX = 1 << 30;
const FJOIN_PUT = 1 << 15;
const FJOIN_GET = 1 << 14;
const BASE_SHIFTCTRL = 0x3 << 18;

const SET_X = (v: number) => 0xe020 | v;
const SET_Y = (v: number) => 0xe040 | v;
const MOV_ISR_X = 0xa0c1;
const MOV_X_ISR = 0xa026;
const MOV_ISR_OSR = 0xa0c7;
const MOV_ISR_STATUS = 0xa0c5;
const MOV_PINDIRS_X = 0xa061;
const PUSH_NOBLOCK = 0x8000;
const PUT = (index: number) => 0x8018 | index; // mov rxfifo[index], isr
const PUT_Y = 0x8010; // mov rxfifo[y], isr
const GET = (index: number) => 0x8098 | index; // mov osr, rxfifo[index]
const GET_Y = 0x8090; // mov osr, rxfifo[y]
const OUT_X = (bits: number) => 0x6020 | bits;
const WAIT_JMPPIN = (polarity: number, offset: number) => 0x2060 | (polarity << 7) | offset;

describe('RP2350 PIO registers', () => {
  let chip: RP2350;
  const read = (offset: number, pio = PIO0) => chip.readUint32(pio + offset) >>> 0;
  const write = (offset: number, value: number, pio = PIO0) =>
    chip.writeUint32(pio + offset, value);
  const exec = (opcode: number) => write(SM0_INSTR, opcode);
  const putget = (index: number) => read(RXF0_PUTGET0 + index * 4);

  beforeEach(() => {
    chip = new RP2350();
    for (const gpio of chip.gpio) gpio.padValue = gpio.padValue | PAD_INPUT_ENABLE;
  });

  afterEach(() => {
    for (const pio of chip.pio) pio.stop();
  });

  it('reports the RP2350 PIO version in DBG_CFGINFO', () => {
    expect(read(DBG_CFGINFO)).toBe(0x10200404);
  });

  it('has interrupt bits for the eight IRQ flags', () => {
    write(IRQ0_INTE, 0xffffffff);
    expect(read(IRQ0_INTE)).toBe(0xffff);
    write(IRQ1_INTE, 0xffffffff);
    expect(read(IRQ1_INTE)).toBe(0xffff);
    write(IRQ0_INTE, 0);
    write(IRQ0_INTF, 0xffffffff);
    expect(read(IRQ0_INTF)).toBe(0xffff);
    write(IRQ0_INTF, 0);

    write(IRQ0_INTE, 0xff00);
    write(IRQ_FORCE, 0xf0);
    expect(read(IRQ)).toBe(0xf0);
    // TX FIFOs are not full (bits 7:4); the flags 4-7 are INTR bits 15:12
    expect(read(INTR)).toBe(0xf0f0);
    expect(read(IRQ0_INTS)).toBe(0xf000);
  });

  it('raises the PIO interrupt line for a flag above 3', () => {
    write(IRQ0_INTE, 1 << 14);
    write(IRQ_FORCE, 1 << 6);
    expect(chip.pio[0].irq0IntStatus).toBe(1 << 14);
  });

  it('puts GPIOBASE at 0x168', () => {
    write(GPIOBASE, 16);
    expect(read(GPIOBASE)).toBe(16);
    expect(chip.pio[0].gpiobase).toBe(16);
  });

  describe('FIFO joins', () => {
    const depth = (shiftCtrl: number) => {
      write(SM0_SHIFTCTRL, BASE_SHIFTCTRL | shiftCtrl);
      for (let i = 0; i < 9; i++) write(0x010, i);
      return (read(FLEVEL) & 0xf) >>> 0;
    };

    it('sizes the TX FIFO', () => {
      expect(depth(0)).toBe(4);
      expect(depth(FJOIN_TX)).toBe(8);
      expect(depth(FJOIN_RX)).toBe(0);
      expect(depth(FJOIN_RX | FJOIN_TX)).toBe(0);
      expect(depth(FJOIN_PUT)).toBe(4);
      expect(depth(FJOIN_GET)).toBe(4);
      expect(depth(FJOIN_PUT | FJOIN_GET)).toBe(4);
    });

    it('clears FJOIN_RX and FJOIN_TX when PUT or GET is set', () => {
      write(SM0_SHIFTCTRL, BASE_SHIFTCTRL | FJOIN_RX | FJOIN_PUT);
      expect(read(SM0_SHIFTCTRL)).toBe(BASE_SHIFTCTRL | FJOIN_PUT);
      write(SM0_SHIFTCTRL, BASE_SHIFTCTRL | FJOIN_TX | FJOIN_GET);
      expect(read(SM0_SHIFTCTRL)).toBe(BASE_SHIFTCTRL | FJOIN_GET);
    });

    it('keeps the RX FIFO empty in PUT and GET modes', () => {
      write(SM0_SHIFTCTRL, BASE_SHIFTCTRL | FJOIN_PUT);
      expect(read(FSTAT) & 0x101).toBe(0x100);
      expect(read(FLEVEL) & 0xf0).toBe(0);
    });
  });

  describe('RX FIFO storage', () => {
    it('lets the state machine write entries the processor reads (PUT)', () => {
      write(SM0_SHIFTCTRL, BASE_SHIFTCTRL | FJOIN_PUT);
      exec(SET_X(21));
      exec(MOV_ISR_X);
      exec(PUT(0));
      exec(SET_X(7));
      exec(MOV_ISR_X);
      exec(PUT(3));
      expect(putget(0)).toBe(21);
      expect(putget(3)).toBe(7);
      // PUT leaves the ISR alone
      exec(MOV_X_ISR);
      exec(MOV_ISR_X);
      exec(PUT(1));
      expect(putget(1)).toBe(7);
    });

    it('indexes with Y modulo 4', () => {
      write(SM0_SHIFTCTRL, BASE_SHIFTCTRL | FJOIN_PUT);
      exec(SET_X(12));
      exec(MOV_ISR_X);
      exec(SET_Y(6));
      exec(PUT_Y);
      expect(putget(2)).toBe(12);
    });

    it('ignores processor writes in PUT mode and reads in non-readable modes', () => {
      write(SM0_SHIFTCTRL, BASE_SHIFTCTRL | FJOIN_PUT);
      write(RXF0_PUTGET0, 99);
      expect(putget(0)).toBe(0);
      write(SM0_SHIFTCTRL, BASE_SHIFTCTRL | FJOIN_GET);
      write(RXF0_PUTGET0, 99);
      expect(putget(0)).toBe(0);
    });

    it('lets the state machine read entries the processor writes (GET)', () => {
      write(SM0_SHIFTCTRL, BASE_SHIFTCTRL | FJOIN_GET);
      for (let i = 0; i < 4; i++) write(RXF0_PUTGET0 + i * 4, 0xa0 + i);
      // Both bits: the state machine can read and write
      write(SM0_SHIFTCTRL, BASE_SHIFTCTRL | FJOIN_PUT | FJOIN_GET);
      exec(GET(2));
      exec(MOV_ISR_OSR);
      exec(PUT(0));
      exec(SET_Y(3));
      exec(GET_Y);
      exec(MOV_ISR_OSR);
      exec(PUT(1));
      write(SM0_SHIFTCTRL, BASE_SHIFTCTRL | FJOIN_PUT);
      expect(putget(0)).toBe(0xa2);
      expect(putget(1)).toBe(0xa3);
      // The storage survives a change between the modes
      expect(putget(2)).toBe(0xa2);
    });

    it('resets the output shift counter on a get', () => {
      write(SM0_SHIFTCTRL, BASE_SHIFTCTRL | FJOIN_GET | FJOIN_PUT);
      write(SM0_SHIFTCTRL, BASE_SHIFTCTRL | FJOIN_GET);
      write(RXF0_PUTGET0, 0xa2);
      write(SM0_SHIFTCTRL, BASE_SHIFTCTRL | FJOIN_GET | FJOIN_PUT);
      exec(GET(0));
      exec(OUT_X(4));
      exec(MOV_ISR_X);
      exec(PUT(2));
      write(SM0_SHIFTCTRL, BASE_SHIFTCTRL | FJOIN_PUT);
      expect(putget(2)).toBe(2);
    });

    it('drops pushes in PUT mode', () => {
      write(SM0_SHIFTCTRL, BASE_SHIFTCTRL | FJOIN_PUT);
      exec(SET_X(5));
      exec(MOV_ISR_X);
      exec(PUSH_NOBLOCK);
      expect(read(FSTAT) & 0x101).toBe(0x100);
      expect(read(FLEVEL) & 0xf0).toBe(0);
    });

    it('pushes the ISR without clearing it when no PUT mode is set', () => {
      exec(SET_X(17));
      exec(MOV_ISR_X);
      exec(PUT(0));
      expect((read(FLEVEL) >>> 4) & 0xf).toBe(1);
      exec(PUSH_NOBLOCK);
      expect((read(FLEVEL) >>> 4) & 0xf).toBe(2);
      expect(read(RXF0)).toBe(17);
      expect(read(RXF0)).toBe(17);
    });

    it('reads the RX FIFO storage by index without a mode', () => {
      exec(SET_X(5));
      exec(MOV_ISR_X);
      exec(PUSH_NOBLOCK);
      exec(SET_X(6));
      exec(MOV_ISR_X);
      exec(PUSH_NOBLOCK);
      exec(GET(0));
      exec(MOV_ISR_OSR);
      exec(PUSH_NOBLOCK);
      expect((read(FLEVEL) >>> 4) & 0xf).toBe(3);
      expect([read(RXF0), read(RXF0), read(RXF0)]).toEqual([5, 6, 5]);
    });

    it('does nothing when the RX FIFO has no storage (TX FIFO joined)', () => {
      write(SM0_SHIFTCTRL, BASE_SHIFTCTRL | FJOIN_TX);
      exec(PUT(0));
      exec(GET(0));
      expect((read(FLEVEL) >>> 4) & 0xf).toBe(0);
    });

    it('derives the storage mode from SHIFTCTRL', () => {
      write(SM0_SHIFTCTRL, BASE_SHIFTCTRL | FJOIN_PUT);
      exec(SET_X(5));
      exec(MOV_ISR_X);
      exec(PUSH_NOBLOCK);
      expect(chip.pio[0].machines[0].rxRandomAccess).toBe(true);
    });
  });

  it('moves to PINDIRS with MOV', () => {
    write(SM0_PINCTRL, (2 << 20) | 4); // two pins from 4
    exec(SET_X(3));
    exec(MOV_PINDIRS_X);
    expect(read(DBG_PADOE)).toBe(0x30);
    exec(SET_X(0));
    exec(MOV_PINDIRS_X);
    expect(read(DBG_PADOE)).toBe(0);
  });

  describe('pin groups that run past pin 31', () => {
    it('wraps SET, MOV and OUT pins and the side-set to pin 0', () => {
      write(SM0_PINCTRL, (4 << 26) | (30 << 5)); // four SET pins from 30
      exec(0xe000 | 0xf); // set pins, 15
      expect(read(DBG_PADOUT)).toBe(0xc0000003);
      write(SM0_PINCTRL, (8 << 20) | 28); // eight OUT pins from 28
      exec(0xa02b); // mov x, ~null
      exec(0xa001); // mov pins, x
      expect(read(DBG_PADOUT)).toBe(0xf000000f);
      exec(0xa061); // mov pindirs, x
      expect(read(DBG_PADOE)).toBe(0xf000000f);
      write(SM0_PINCTRL, (4 << 29) | (29 << 10)); // four side-set pins from 29
      exec(0xa003); // mov pins, null (OUT_COUNT 0 leaves the pins)
      exec(0xa042 | (0xf << 9)); // nop side 0xf
      expect((read(DBG_PADOUT) & 0xe0000001) >>> 0).toBe(0xe0000001);
    });
  });

  describe('clock divider', () => {
    const SM0_CLKDIV = 0x0c8;
    const CTRL = 0x000;
    // Instruction ticks (in cycles since the enable) of a machine looping a NOP
    const ticks = (intDiv: number, frac: number, count: number) => {
      const sm = chip.pio[0].machines[0];
      chip.pio[0].instructions[0] = 0xa042;
      write(SM0_EXECCTRL, 0);
      write(SM0_CLKDIV, (intDiv << 16) | (frac << 8));
      write(CTRL, 0xff0);
      exec(0x0000);
      sm.enabled = true;
      const result: number[] = [];
      for (let c = 1; result.length < count && c < 700000; c++) {
        const before = sm.cycles;
        sm.step();
        if (sm.cycles !== before) result.push(c);
      }
      return result;
    };

    it('ticks every 65536 cycles with INT 0, except for FRAC/256 of the intervals that last 1', () => {
      expect(ticks(0, 0, 3)).toEqual([65536, 131072, 196608]);
      expect(ticks(0, 64, 9)).toEqual([
        65536, 131072, 196608, 262144, 262145, 327681, 393217, 458753, 458754,
      ]);
      expect(ticks(0, 128, 6)).toEqual([65536, 131072, 131073, 196609, 196610, 262146]);
    });

    it('keeps the divider phase on SM_RESTART and clears it on CLKDIV_RESTART', () => {
      const sm = chip.pio[0].machines[0];
      write(SM0_CLKDIV, (2 << 16) | (64 << 8));
      write(CTRL, 0xff0);
      sm.enabled = true;
      for (let i = 0; i < 5; i++) sm.step();
      const phase = sm.curClockPhase;
      write(CTRL, 1 << 4); // SM_RESTART of machine 0 (and disables the others)
      expect(sm.curClockPhase).toBe(phase);
      write(CTRL, 1 << 8); // CLKDIV_RESTART
      expect(sm.curClockPhase).toBe(0);
    });
  });

  describe('autopull and forced instructions', () => {
    const TXF0 = 0x010;
    const AUTOPULL = 1 << 17;
    const txLevel = () => read(FLEVEL) & 0xf;
    const OUT_X_32 = 0x6020;

    it('refills the OSR as soon as an OUT empties it', () => {
      write(0x000, 1 << 4); // SM_RESTART leaves the OSR empty
      write(SM0_SHIFTCTRL, BASE_SHIFTCTRL | AUTOPULL);
      for (let i = 1; i <= 4; i++) write(TXF0, i);
      exec(OUT_X_32);
      expect(txLevel()).toBe(2); // the OUT pulled one word, the refill another
      exec(OUT_X_32);
      expect(txLevel()).toBe(1);
      exec(OUT_X_32);
      exec(OUT_X_32);
      expect(txLevel()).toBe(0);
      expect(read(FDEBUG)).toBe(0);
      exec(OUT_X_32); // nothing to pull
      expect(read(FDEBUG)).toBe(1 << 24);
    });

    it('stalls a forced instruction until the next one replaces it, setting the flag each read', () => {
      write(SM0_SHIFTCTRL, BASE_SHIFTCTRL | (1 << 16)); // autopush
      for (let i = 0; i < 5; i++) exec(0x4020); // in x, 32 into a 4-deep FIFO
      expect(read(SM0_EXECCTRL) >>> 31).toBe(1);
      expect(read(FDEBUG)).toBe(1);
      write(FDEBUG, 0xffffffff);
      expect(read(FDEBUG)).toBe(1); // still stalled
      exec(0x0000);
      expect(read(SM0_EXECCTRL) >>> 31).toBe(0);
    });
  });

  describe('threshold and wait details', () => {
    it('lets PUSH IfFull and PULL IfEmpty honour the thresholds without autopush or autopull', () => {
      write(SM0_SHIFTCTRL, BASE_SHIFTCTRL);
      exec(0x4020 | 8); // in x, 8
      exec(0x8040); // push iffull noblock: 8 of 32 bits
      expect(read(FSTAT) & 0x100).toBe(0x100); // RX FIFO 0 still empty
      exec(0x4000); // in pins, 32 fills the ISR
      exec(0x8040);
      expect(read(FSTAT) & 0x100).toBe(0);
    });

    it('leaves EXEC_STALLED clear for a forced IRQ WAIT and reports the next address', () => {
      const sm = chip.pio[0].machines[0];
      write(0x000, 1 << 4);
      exec(0xc020 | 3); // irq wait 3
      expect(read(SM0_EXECCTRL) >>> 31).toBe(0);
      expect(sm.waiting).toBe(true);
      exec(0x0009 | 0); // jmp 9 replaces nothing but moves the stopped machine
      expect(read(0x0d4)).toBe(9);
    });

    it('counts the delay of MOV EXEC as well as the delay of the executed instruction', () => {
      const pio = chip.pio[0];
      const sm = pio.machines[0];
      pio.instructions[0] = 0xa081 | (5 << 8); // mov exec, x [5]
      pio.instructions[1] = 0x0000; // jmp 0
      write(SM0_EXECCTRL, 1 << 12);
      write(SM0_SHIFTCTRL, BASE_SHIFTCTRL);
      exec(SET_X(0));
      sm.x = 0xa042 | (3 << 8); // mov y, y [3]
      exec(0x0000);
      sm.enabled = true;
      // Per round trip: mov (1) + 5 + the executed instruction (1 + 3) + jmp (1) = 11 cycles
      let jumps = 0;
      for (let steps = 0; steps < 111; steps++) {
        sm.step();
        if (sm.pc === 1) jumps++;
      }
      expect(jumps).toBe(10);
    });
  });

  describe('FDEBUG stall flags', () => {
    it('set TXSTALL again every cycle while the state machine waits for the TX FIFO', () => {
      const pio = chip.pio[0];
      const sm = pio.machines[0];
      pio.instructions[0] = 0x80a0; // pull block
      pio.instructions[1] = 0x0000;
      write(SM0_EXECCTRL, 1 << 12);
      exec(0x0000);
      sm.enabled = true;
      for (let i = 0; i < 3; i++) sm.step();
      expect(read(FDEBUG)).toBe(1 << 24);
      write(FDEBUG, 0xffffffff);
      expect(read(FDEBUG)).toBe(0);
      sm.step();
      expect(read(FDEBUG)).toBe(1 << 24);
    });

    it('set RXSTALL again every cycle while the state machine waits for room in the RX FIFO', () => {
      const pio = chip.pio[0];
      const sm = pio.machines[0];
      pio.instructions[0] = 0x8020; // push block
      pio.instructions[1] = 0x0000;
      write(SM0_EXECCTRL, 1 << 12);
      exec(0x0000);
      sm.enabled = true;
      for (let i = 0; i < 12; i++) sm.step();
      expect(read(FDEBUG)).toBe(1);
      write(FDEBUG, 0xffffffff);
      sm.step();
      expect(read(FDEBUG)).toBe(1);
    });
  });

  describe('MOV x, STATUS with the IRQ source', () => {
    const status = (statusN: number) => {
      write(SM0_EXECCTRL, (0x1f << 12) | (2 << 5) | statusN);
      write(SM0_SHIFTCTRL, BASE_SHIFTCTRL | FJOIN_PUT);
      exec(MOV_ISR_STATUS);
      exec(PUT(0));
      return putget(0);
    };

    it('reads a flag of this PIO', () => {
      write(IRQ_FORCE, 1 << 3);
      expect(status(3)).toBe(0xffffffff);
      expect(status(4)).toBe(0);
    });

    it('reads a flag of the previous or the next PIO', () => {
      // The previous block of PIO0 is PIO2 and the next is PIO1
      write(IRQ_FORCE, 1 << 3, PIO2);
      expect(status(0x08 | 3)).toBe(0xffffffff);
      expect(status(0x10 | 3)).toBe(0);
      write(IRQ, 0xff, PIO2);
      write(IRQ_FORCE, 1 << 5, PIO1);
      expect(status(0x10 | 5)).toBe(0xffffffff);
      expect(status(0x08 | 5)).toBe(0);
    });

    it('reads zero for the reserved block selection', () => {
      write(IRQ_FORCE, 0xff);
      expect(status(0x18 | 3)).toBe(0);
    });

    it('still reads FIFO levels for the other selections', () => {
      write(SM0_EXECCTRL, (0x1f << 12) | (0 << 5) | 1); // TX level < 1
      write(SM0_SHIFTCTRL, BASE_SHIFTCTRL | FJOIN_PUT);
      exec(MOV_ISR_STATUS);
      exec(PUT(0));
      expect(putget(0)).toBe(0xffffffff);
      write(0x010, 1);
      exec(MOV_ISR_STATUS);
      exec(PUT(0));
      expect(putget(0)).toBe(0);
    });
  });

  describe('WAIT JMPPIN', () => {
    it('waits on the JMP pin plus an offset of 0-3', () => {
      for (let offset = 0; offset < 4; offset++) {
        const pio = chip.pio[0];
        const sm = pio.machines[0];
        for (let i = 0; i < 12; i++) chip.gpio[i].setInputValue(false);
        write(IRQ, 0xff);
        pio.instructions[0] = WAIT_JMPPIN(1, offset);
        pio.instructions[1] = 0xc000; // irq set 0
        pio.instructions[2] = 0x0002; // jmp 2
        write(SM0_EXECCTRL, (2 << 12) | (6 << 24));
        write(SM0_INSTR, 0x0000); // jmp 0
        sm.enabled = true;
        for (let i = 0; i < 5; i++) sm.step();
        expect(read(IRQ)).toBe(0);
        chip.gpio[6 + ((offset + 1) % 4)].setInputValue(true);
        for (let i = 0; i < 5; i++) sm.step();
        expect(read(IRQ)).toBe(0);
        chip.gpio[6 + offset].setInputValue(true);
        for (let i = 0; i < 5; i++) sm.step();
        expect(read(IRQ)).toBe(1);
        sm.enabled = false;
        sm.restart();
      }
    });
  });

  it('applies GPIOBASE to the JMP pin', () => {
    const pio = chip.pio[0];
    const sm = pio.machines[0];
    write(GPIOBASE, 16);
    for (let i = 0; i < 48; i++) chip.gpio[i].setInputValue(false);
    chip.gpio[16 + 3].setInputValue(true);
    pio.instructions[0] = 0x00c3; // jmp pin, 3
    pio.instructions[1] = SET_X(9);
    pio.instructions[2] = 0x0002;
    pio.instructions[3] = SET_X(5);
    pio.instructions[4] = 0x0004;
    write(SM0_EXECCTRL, (4 << 12) | (3 << 24));
    write(SM0_INSTR, 0x0000);
    sm.enabled = true;
    for (let i = 0; i < 4; i++) sm.step();
    expect(sm.x).toBe(5);
  });

  it('restarts the clock dividers of neighbouring PIOs', () => {
    chip.pio[1].machines[0].curClockPhase = 100;
    chip.pio[2].machines[1].curClockPhase = 100;
    // PIO0: next PIO (PIO1) state machine 0 and previous PIO (PIO2) state machine 1
    write(0x000, (1 << 26) | (0x1 << 20) | (0x2 << 16));
    expect(chip.pio[1].machines[0].curClockPhase).toBe(0);
    expect(chip.pio[2].machines[1].curClockPhase).toBe(0);
  });
});
