import { IRPChip } from '../rpchip';
import { FIFO } from '../utils/fifo';
import { BasePeripheral, Peripheral } from './peripheral';
import { SaveStateStream } from '../utils/save-state';
import {
  controlNeighbourPios,
  isRp2350Register,
  readRp2350Register,
  writeRp2350Register,
} from './pio_rp2350';

// Generic registers
const CTRL = 0x000;
const FSTAT = 0x004;
const FDEBUG = 0x008;
const FLEVEL = 0x00c;
const IRQ_REG = 0x030;
const IRQ_FORCE = 0x034;
const INPUT_SYNC_BYPASS = 0x038;
const DBG_PADOUT = 0x03c;
const DBG_PADOE = 0x040;
const DBG_CFGINFO = 0x044;
const INSTR_MEM0 = 0x48;
const INSTR_MEM31 = 0x0c4;

const INTR = 0x128; // Raw Interrupts
const IRQ0_INTE = 0x12c; // Interrupt Enable for irq0
const IRQ0_INTF = 0x130; // Interrupt Force for irq0
const IRQ0_INTS = 0x134; // Interrupt status after masking & forcing for irq0
const IRQ1_INTE = 0x138; // Interrupt Enable for irq1
const IRQ1_INTF = 0x13c; // Interrupt Force for irq1
const IRQ1_INTS = 0x140; // Interrupt status after masking & forcing for irq1

// State-machine specific registers
const TXF0 = 0x010;
const TXF1 = 0x014;
const TXF2 = 0x018;
const TXF3 = 0x01c;
const RXF0 = 0x020;
const RXF1 = 0x024;
const RXF2 = 0x028;
const RXF3 = 0x02c;
const SM0_CLKDIV = 0x0c8; // Clock divisor register for state machine 0
const SM0_EXECCTRL = 0x0cc; // Execution/behavioural settings for state machine 0
const SM0_SHIFTCTRL = 0x0d0; // Control behaviour of the input/output shift registers for state machine 0
const SM0_ADDR = 0x0d4; // Current instruction address of state machine 0
const SM0_INSTR = 0x0d8; // Write to execute an instruction immediately (including jumps) and then resume execution.
const SM0_PINCTRL = 0x0dc; //State machine pin control
const SM1_CLKDIV = 0x0e0;
const SM1_PINCTRL = 0x0f4;
const SM2_CLKDIV = 0x0f8;
const SM2_PINCTRL = 0x10c;
const SM3_CLKDIV = 0x110;
const SM3_PINCTRL = 0x124;

// FSTAT bits
const FSTAT_TXEMPTY = 1 << 24;
const FSTAT_TXFULL = 1 << 16;
const FSTAT_RXEMPTY = 1 << 8;
const FSTAT_RXFULL = 1 << 0;

// FDEBUG bits
const FDEBUG_TXSTALL = 1 << 24;
const FDEBUG_TXOVER = 1 << 16;
const FDEBUG_RXUNDER = 1 << 8;
const FDEBUG_RXSTALL = 1 << 0;

// SHIFTCTRL bits
const SHIFTCTRL_FJOIN_RX = 1 << 31;
const SHIFTCTRL_FJOIN_TX = 1 << 30;
// RP2350: the RX FIFO storage as random access registers for the state machine (PUT, GET)
const SHIFTCTRL_FJOIN_RX_PUT = 1 << 15;
const SHIFTCTRL_FJOIN_RX_GET = 1 << 14;
const SHIFTCTRL_AUTOPUSH = 1 << 16;
const SHIFTCTRL_AUTOPULL = 1 << 17;
const SHIFTCTRL_IN_SHIFTDIR = 1 << 18; // 1 = shift input shift register to right (data enters from left). 0 = to left
const SHIFTCTRL_OUT_SHIFTDIR = 1 << 19; // 1 = shift out of output shift register to right. 0 = to left

// EXECCTRL bits
const EXECCTRL_STATUS_SEL = 1 << 4; // RP2040; RP2350 has STATUS_SEL in bits 6:5
const EXECCTRL_OUT_STICKY = 1 << 17;
const EXECCTRL_INLINE_OUT_EN = 1 << 18;
const EXECCTRL_SIDE_PINDIR = 1 << 29;
const EXECCTRL_SIDE_EN = 1 << 30;
const EXECCTRL_EXEC_STALLED = 1 << 31;

export enum WaitType {
  None,
  Pin,
  rxFIFO,
  txFIFO,
  IRQ,
  Out, // Out instruction
}

interface IrqTarget {
  targetPio: RPPIO;
  irqBit: number;
}

function bitReverse(x: number) {
  x = ((x & 0x55555555) << 1) | ((x & 0xaaaaaaaa) >>> 1);
  x = ((x & 0x33333333) << 2) | ((x & 0xcccccccc) >>> 2);
  x = ((x & 0x0f0f0f0f) << 4) | ((x & 0xf0f0f0f0) >>> 4);
  x = ((x & 0x00ff00ff) << 8) | ((x & 0xff00ff00) >>> 8);
  x = ((x & 0x0000ffff) << 16) | ((x & 0xffff0000) >>> 16);
  return x >>> 0;
}

export class StateMachine<ChipType extends IRPChip = IRPChip> {
  private _enabled = false;

  // State machine registers
  x: number = 0;
  y: number = 0;
  pc: number = 0;
  inputShiftReg = 0;
  inputShiftCount = 0;
  outputShiftReg = 0;
  outputShiftCount = 0;
  cycles = 0;

  execOpcode: number = 0;
  execValid = false;
  nextPC: number = 0;

  clockDiv: number = 256; // INT*256 + FRAC
  curClockPhase: number = 0;
  // INT 0 (a divider of 65536): cycles until the next tick and the fraction accumulated so far
  zeroDivLeft: number = 0;
  zeroDivFrac: number = 0;
  remainingDelay: number = 0;
  execCtrl = 0x1f << 12;
  shiftCtrl = 0b11 << 18;
  pinCtrl = 0x5 << 26;
  rxFIFO = new FIFO(4);
  txFIFO = new FIFO(4);

  outPinValues: number = 0;
  outPinDirection: number = 0;

  // EXECCTRL.OUT_STICKY: the most recent OUT, SET or MOV write to the pins (or the pin
  // directions) is written again every cycle, also while the machine is disabled, until
  // another OUT/SET replaces it, an OUT with INLINE_OUT_EN clears it, or SM_RESTART.
  // Other writes (from other machines, or a side-set) only last one cycle.
  stickyActive = false;
  stickyIsDirs = false;
  stickyValue = 0;
  stickyFirstPin = 0;
  stickyCount = 0;

  waiting = false;
  waitType = WaitType.None;
  // The stall comes from IRQ WAIT (not WAIT IRQ): the machine already counts as past the instruction
  irqWaitStall = false;
  waitIndex = 0;
  waitPolarity = false;
  waitDelay = -1;
  waitTargetPio: RPPIO = this.pio;

  readonly dreqRx = this.pio.dreqRx_base + this.index;
  readonly dreqTx = this.pio.dreqTx_base + this.index;

  // Reused scratch output for resolveIrqTarget() (see its own comment) — no inline
  // initializer (would run before the `pio` param property is assigned); set from
  // the constructor's `pio` parameter instead. Scratch: not saved.
  private readonly irqTargetScratch: IrqTarget;

  constructor(readonly rpchip: ChipType, readonly pio: RPPIO, readonly index: number) {
    this.irqTargetScratch = { targetPio: pio, irqBit: 0 };
    this.updateFifoStat();
  }

  /** Each word taken from the TX FIFO requests a new one from the DMA. */
  private onTxPull() {
    this.updateFifoStat();
    this.rpchip.dma_requestDREQ(this.dreqTx, 1);
  }

  /** Each word put into the RX FIFO is a request to the DMA. */
  private onRxPush() {
    this.updateFifoStat();
    this.rpchip.dma_requestDREQ(this.dreqRx, 1);
  }

  writeFIFO(value: number) {
    if (this.txFIFO.full) {
      this.pio.fdebug |= FDEBUG_TXOVER << this.index;
      return;
    }
    this.txFIFO.push(value);
    this.updateFifoStat();
    this.checkWait();
    if (this.txFIFO.full) {
      this.pio.checkInterrupts();
    }
  }

  readFIFO() {
    if (this.rxFIFO.empty) {
      this.pio.fdebug |= FDEBUG_RXUNDER << this.index;
      return 0;
    }
    const result = this.rxFIFO.pull();
    this.updateFifoStat();
    this.checkWait();
    if (this.rxFIFO.empty) {
      this.pio.checkInterrupts();
    }
    return result;
  }

  get status() {
    if (this.pio.isRp2040) {
      const statusN = this.execCtrl & 0xf;
      if (this.execCtrl & EXECCTRL_STATUS_SEL) {
        return this.rxFIFO.itemCount < statusN ? 0xffffffff : 0;
      } else {
        return this.txFIFO.itemCount < statusN ? 0xffffffff : 0;
      }
    }
    // RP2350: STATUS_N is 5 bits, STATUS_SEL 2 bits (0 TX level, 1 RX level, 2 IRQ flag)
    const statusN = this.execCtrl & 0x1f;
    const statusSel = (this.execCtrl >> 5) & 3;
    if (statusSel === 0) {
      return this.txFIFO.itemCount < statusN ? 0xffffffff : 0;
    }
    if (statusSel === 1) {
      return this.rxFIFO.itemCount < statusN ? 0xffffffff : 0;
    }
    if (statusSel === 2) {
      // STATUS_N[4:3]: 0 this PIO, 1 the next lower-numbered PIO, 2 the next higher; 3 reserved
      const block = (statusN >> 3) & 3;
      if (block === 3) return 0;
      let target = this.pio;
      if (block === 1) target = this.pio.neighbour(-1);
      else if (block === 2) target = this.pio.neighbour(1);
      return target.irq & (1 << (statusN & 7)) ? 0xffffffff : 0;
    }
    return 0;
  }

  set enabled(value: boolean) {
    this._enabled = value;
    if (value) {
      this.pio.machinesRunning |= 1 << this.index;
    } else {
      this.pio.machinesRunning &= ~(1 << this.index);
    }
    this.rpchip.updatePioActiveLists();
  }

  get enabled() {
    return this._enabled;
  }

  jmpCondition(condition: number) {
    switch (condition) {
      // (no condition): Always
      case 0b000:
        return true;

      // !X: scratch X zero
      case 0b001:
        return this.x === 0;

      // X--: scratch X non-zero, post-decrement
      case 0b010: {
        const oldX = this.x;
        this.x = (this.x - 1) >>> 0;
        return oldX !== 0;
      }

      // !Y: scratch Y zero
      case 0b011:
        return this.y === 0;

      // Y--: scratch Y non-zero, post-decrement
      case 0b100: {
        const oldY = this.y;
        this.y = (this.y - 1) >>> 0;
        return oldY !== 0;
      }

      // X!=Y: scratch X not equal scratch Y
      case 0b101:
        return this.x >>> 0 !== this.y >>> 0;

      // PIN: branch on input pin
      case 0b110: {
        const { gpio } = this.rpchip;
        const jmpPin = this.jmpPin + this.pio.gpiobase;
        return jmpPin < gpio.length ? gpio[jmpPin].inputValue : false;
      }

      // !OSRE: output shift register not empty
      case 0b111:
        return this.outputShiftCount < this.pullThreshold;
    }

    this.pio.error(`jmpCondition with unsupported condition: ${condition}`);
    return false;
  }

  get inCountMask() {
    // IN_COUNT: RP2350 only, number of LSB pins NOT to mask to 0 in IN PINS/WAIT PIN/MOV x,PINS (0 = keep all pins)
    if (!this.pio.isRp2040) {
      const value = this.shiftCtrl & 0b11111;
      return value ? ((1 << value) >>> 0) - 1 : 0xffffffff;
    }
    return 0xffffffff;
  }

  get inPins() {
    const gpioValues = this.rpchip.gpioValues(this.pio.gpiobase);
    const { inBase } = this;
    return inBase ? (gpioValues << (32 - inBase)) | (gpioValues >>> inBase) : gpioValues;
  }

  inSourceValue(source: number) {
    switch (source) {
      // PINS
      case 0b000:
        return this.inPins & this.inCountMask;

      // X (scratch register X)
      case 0b001:
        return this.x;

      // Y (scratch register Y)
      case 0b010:
        return this.y;

      // NULL (all zeroes)
      case 0b011:
        return 0;

      // Reserved
      case 0b100:
        return 0;

      // Reserved for IN, STATUS for MOV
      case 0b101:
        return this.status;

      // ISR
      case 0b110:
        return this.inputShiftReg;

      // OSR
      case 0b111:
        return this.outputShiftReg;
    }

    this.pio.error(`inSourceValue with unsupported source: ${source}`);
    return 0;
  }

  writeOutValue(destination: number, value: number, bitCount: number) {
    if (
      this.execCtrl & EXECCTRL_INLINE_OUT_EN &&
      (destination === 0b000 || destination === 0b100) &&
      !((value >>> ((this.execCtrl >> 19) & 0x1f)) & 1)
    ) {
      // INLINE_OUT_EN: the data bit selected by OUT_EN_SEL is the write enable. A disabled
      // write leaves the pins alone and ends the sticky write.
      this.setStickyActive(false);
      return;
    }
    switch (destination) {
      // PINS
      case 0b000:
        this.setOutPins(value);
        break;

      // X (scratch register X)
      case 0b001:
        this.x = value;
        break;

      // Y (scratch register Y)
      case 0b010:
        this.y = value;
        break;

      // NULL (discard data)
      case 0b011:
        break;

      // PINDIRS
      case 0b100:
        this.setOutPinDirs(value);
        break;

      // PC
      case 0b101:
        this.nextPC = value & 0x1f;
        break;

      // ISR (also sets ISR shift counter to Bit count)
      case 0b110:
        this.inputShiftReg = value;
        this.inputShiftCount = bitCount;
        break;

      // EXEC (Execute OSR shift data as instruction)
      case 0b111:
        this.execOpcode = value;
        this.execValid = true;
        break;
    }
  }

  get pushThreshold() {
    const value = (this.shiftCtrl >> 20) & 0x1f;
    return value ? value : 32;
  }

  get pullThreshold() {
    const value = (this.shiftCtrl >> 25) & 0x1f;
    return value ? value : 32;
  }

  get sidesetCount() {
    return (this.pinCtrl >> 29) & 0x7;
  }

  get setCount() {
    return (this.pinCtrl >> 26) & 0x7;
  }

  get outCount() {
    return (this.pinCtrl >> 20) & 0x3f;
  }

  get inBase() {
    return (this.pinCtrl >> 15) & 0x1f;
  }

  get sidesetBase() {
    return (this.pinCtrl >> 10) & 0x1f;
  }

  get setBase() {
    return (this.pinCtrl >> 5) & 0x1f;
  }

  get outBase() {
    return (this.pinCtrl >> 0) & 0x1f;
  }

  get jmpPin() {
    return (this.execCtrl >> 24) & 0x1f;
  }

  get wrapTop() {
    return (this.execCtrl >> 12) & 0x1f;
  }

  get wrapBottom() {
    return (this.execCtrl >> 7) & 0x1f;
  }

  setOutPinDirs(value: number) {
    this.outPinDirection = value;
    this.pio.pinDirectionsChanged(value, this.outBase, this.outCount);
    if (this.execCtrl & EXECCTRL_OUT_STICKY) {
      this.latchSticky(true, value, this.outBase, this.outCount);
    }
  }

  setOutPins(value: number) {
    this.outPinValues = value;
    this.pio.pinValuesChanged(value, this.outBase, this.outCount);
    if (this.execCtrl & EXECCTRL_OUT_STICKY) {
      this.latchSticky(false, value, this.outBase, this.outCount);
    }
  }

  // Only called with OUT_STICKY set
  private latchSticky(isDirs: boolean, value: number, firstPin: number, count: number) {
    this.stickyIsDirs = isDirs;
    this.stickyValue = value;
    this.stickyFirstPin = firstPin;
    this.stickyCount = count;
    this.setStickyActive(true);
  }

  private setStickyActive(active: boolean) {
    if (active !== this.stickyActive) {
      this.stickyActive = active;
      this.pio.stickyChanged(this.index, active);
    }
  }

  /**
   * Writes the sticky pin state again. Every system clock cycle, enabled or not, and also
   * on the cycles a clock divider skips (measured on an RP2350A), before the machine's own
   * writes and after those of lower-numbered machines.
   */
  replaySticky() {
    if (this.stickyIsDirs) {
      this.pio.pinDirectionsChanged(this.stickyValue, this.stickyFirstPin, this.stickyCount);
    } else {
      this.pio.pinValuesChanged(this.stickyValue, this.stickyFirstPin, this.stickyCount);
    }
  }

  outInstruction(arg: number) {
    const bitCount = arg & 0x1f;
    const destination = arg >> 5;

    if (bitCount === 0) {
      this.writeOutValue(destination, this.outputShiftReg, 32);
      this.outputShiftCount = 32;
    } else {
      if (this.shiftCtrl & SHIFTCTRL_OUT_SHIFTDIR) {
        const value = this.outputShiftReg & ((1 << bitCount) - 1);
        this.outputShiftReg >>>= bitCount;
        this.writeOutValue(destination, value, bitCount);
      } else {
        const value = this.outputShiftReg >>> (32 - bitCount);
        this.outputShiftReg <<= bitCount;
        this.writeOutValue(destination, value, bitCount);
      }
      this.outputShiftCount += bitCount;
      if (this.outputShiftCount > 32) {
        this.outputShiftCount = 32;
      }
    }
  }

  executeInstruction(opcode: number) {
    const arg = opcode & 0xff;
    switch ((opcode >>> 13) & 0x7) {
      /* JMP */
      case 0b000:
        if (this.jmpCondition(arg >> 5)) {
          this.nextPC = arg & 0x1f;
        }
        break;

      /* WAIT */
      case 0b001: {
        const polarity = !!(arg & 0x80);
        const source = (arg >> 5) & 0x3;
        const index = arg & 0x1f;
        switch (source) {
          // GPIO:
          case 0b00:
            this.wait(WaitType.Pin, polarity, index);
            break;

          // PIN:
          case 0b01:
            this.wait(WaitType.Pin, polarity, (index + this.inBase) % 32);
            break;

          // IRQ:
          case 0b10: {
            this.resolveIrqTarget(index, this.irqTargetScratch);
            this.wait(
              WaitType.IRQ,
              polarity,
              this.irqTargetScratch.irqBit,
              this.irqTargetScratch.targetPio
            );
            break;
          }

          // JMPPIN (RP2350): the JMP pin plus an offset of 0-3
          case 0b11:
            if (!this.pio.isRp2040) {
              this.wait(WaitType.Pin, polarity, (this.jmpPin + (index & 3)) & 0x1f);
            }
            break;
        }
        break;
      }

      /* IN */
      case 0b010: {
        const bitCount = arg & 0x1f;
        let sourceValue = this.inSourceValue(arg >> 5);

        if (bitCount == 0) {
          this.inputShiftReg = sourceValue;
          this.inputShiftCount = 32;
        } else {
          sourceValue &= (1 << bitCount) - 1;
          if (this.shiftCtrl & SHIFTCTRL_IN_SHIFTDIR) {
            this.inputShiftReg >>>= bitCount;
            this.inputShiftReg |= sourceValue << (32 - bitCount);
          } else {
            this.inputShiftReg <<= bitCount;
            this.inputShiftReg |= sourceValue;
          }
          this.inputShiftCount += bitCount;
          if (this.inputShiftCount > 32) {
            this.inputShiftCount = 32;
          }
        }

        if (this.shiftCtrl & SHIFTCTRL_AUTOPUSH && this.inputShiftCount >= this.pushThreshold) {
          if (this.rxRandomAccess) {
            // No RX FIFO to push to: the word is dropped, but the DMA gets its request
            this.onRxPush();
          } else if (!this.rxFIFO.full) {
            this.rxFIFO.push(this.inputShiftReg);
            this.onRxPush();
            this.pio.checkInterrupts();
          } else {
            this.pio.fdebug |= FDEBUG_RXSTALL << this.index;
            this.wait(WaitType.rxFIFO, false, this.inputShiftReg);
          }
          this.inputShiftCount = 0;
          this.inputShiftReg = 0;
        }

        break;
      }

      /* OUT */
      case 0b011: {
        if (this.shiftCtrl & SHIFTCTRL_AUTOPULL && this.outputShiftCount >= this.pullThreshold) {
          this.outputShiftCount = 0;
          if (!this.txFIFO.empty) {
            this.outputShiftReg = this.txFIFO.pull();
            this.onTxPull();
            this.pio.checkInterrupts();
          } else {
            this.pio.fdebug |= FDEBUG_TXSTALL << this.index;
            this.wait(WaitType.Out, false, arg);
          }
        }

        if (!this.waiting) {
          this.outInstruction(arg);
        }
        break;
      }

      /* PUSH/PULL */
      case 0b100: {
        const block = !!(arg & (1 << 5));
        const ifFullOrEmpty = !!(arg & (1 << 6));
        if (arg & 0x1f) {
          // RP2350: MOV to/from the RX FIFO storage; anything else is an unknown instruction
          if (!this.pio.isRp2040 && arg & 0x10 && !(arg & 0x60)) {
            this.movRxFifo(arg);
          }
          break;
        }
        if (arg & 0x80) {
          // PULL
          if (ifFullOrEmpty && this.outputShiftCount < this.pullThreshold) {
            break;
          }
          if (!this.txFIFO.empty) {
            this.outputShiftReg = this.txFIFO.pull();
            this.onTxPull();
            this.pio.checkInterrupts();
          } else {
            this.pio.fdebug |= FDEBUG_TXSTALL << this.index;
            if (block) {
              this.wait(WaitType.txFIFO, false, 0);
            } else {
              this.outputShiftReg = this.x;
            }
          }
          this.outputShiftCount = 0;
        } else {
          // PUSH
          if (ifFullOrEmpty && this.inputShiftCount < this.pushThreshold) {
            break;
          }
          if (this.rxRandomAccess) {
            // No RX FIFO to push to: the word is dropped, but the DMA gets its request
            this.onRxPush();
          } else if (!this.rxFIFO.full) {
            this.rxFIFO.push(this.inputShiftReg);
            this.onRxPush();
            this.pio.checkInterrupts();
          } else {
            this.pio.fdebug |= FDEBUG_RXSTALL << this.index;
            if (block) {
              this.wait(WaitType.rxFIFO, false, this.inputShiftReg);
            }
          }
          this.inputShiftReg = 0;
          this.inputShiftCount = 0;
        }
        break;
      }

      /* MOV */
      case 0b101: {
        const source = arg & 0x7;
        const op = (arg >> 3) & 0x3;
        const destination = (arg >> 5) & 0x7;
        const value = this.inSourceValue(source);
        const transformedValue = this.transformMovValue(value, op) >>> 0;
        this.setMovDestination(destination, transformedValue);
        break;
      }

      /* IRQ */
      case 0b110: {
        if (arg & 0x80) {
          // Unknown instruction
          break;
        }
        const clear = !!(arg & 0x40);
        const wait = !!(arg & 0x20);
        this.resolveIrqTarget(arg & 0x1f, this.irqTargetScratch);
        const { targetPio, irqBit } = this.irqTargetScratch;
        // A flag raised in another PIO (PREV/NEXT) arrives as fast as one raised in this PIO:
        // on an RP2350B, state machines in every PIO see it in the same cycle either way.
        if (targetPio.irqDeferred) {
          targetPio.irqNext |= clear ? 1 << (irqBit + 8) : 1 << irqBit;
        } else if (clear) {
          targetPio.irq &= ~(1 << irqBit);
          targetPio.irqUpdated();
        } else {
          targetPio.irq |= 1 << irqBit;
          targetPio.irqUpdated();
        }
        if (!clear) {
          if (wait) {
            this.irqWaitStall = true;
            this.wait(WaitType.IRQ, false, irqBit, targetPio);
          }
        }
        break;
      }

      /* SET */
      case 0b111: {
        const data = arg & 0x1f;
        const destination = arg >> 5;
        switch (destination) {
          case 0b000:
            this.setSetPins(data);
            break;
          case 0b001:
            this.x = data;
            break;
          case 0b010:
            this.y = data;
            break;
          case 0b100:
            this.setSetPinDirs(data);
            break;
        }
        break;
      }
    }

    const { sidesetCount, execCtrl } = this;
    const delaySideset = (opcode >> 8) & 0x1f;
    const sideEn = !!(execCtrl & EXECCTRL_SIDE_EN);
    const delay = delaySideset & ((1 << (5 - sidesetCount)) - 1);

    if (sidesetCount && (!sideEn || delaySideset & 0x10)) {
      const sideset = delaySideset >> (5 - sidesetCount);
      this.setSideset(sideset, sideEn ? sidesetCount - 1 : sidesetCount);
    }

    if (this.execValid) {
      this.execValid = false;
      this.remainingDelay += 1 + delay; // the executed instruction takes a cycle; both delays count
      this.executeInstruction(this.execOpcode);
    } else if (this.waiting) {
      if (this.waitDelay < 0) {
        this.waitDelay = delay;
      }
      // An IRQ WAIT whose flag is still on its way to the end of the cycle keeps waiting
      if (!(this.irqWaitStall && this.pio.irqDeferred)) {
        this.checkWait();
      }
    } else {
      this.remainingDelay += delay;
    }
  }

  // With autopull the OSR is refilled as soon as it is empty and the TX FIFO has data, at the
  // end of the cycle that emptied it, rather than at the next OUT (RP2350A).
  autoPullRefill() {
    if (
      this.shiftCtrl & SHIFTCTRL_AUTOPULL &&
      !this.waiting &&
      this.outputShiftCount >= this.pullThreshold &&
      !this.txFIFO.empty
    ) {
      this.outputShiftCount = 0;
      this.outputShiftReg = this.txFIFO.pull();
      this.onTxPull();
      this.pio.checkInterrupts();
    }
  }

  // A forced instruction that stalls keeps retrying while the machine is disabled, which sets
  // the stall flags again on every cycle.
  refreshForcedStall() {
    if (this.waiting && this.execCtrl & EXECCTRL_EXEC_STALLED && !this._enabled) {
      if (this.waitType === WaitType.rxFIFO) this.pio.fdebug |= FDEBUG_RXSTALL << this.index;
      else if (this.waitType === WaitType.txFIFO || this.waitType === WaitType.Out)
        this.pio.fdebug |= FDEBUG_TXSTALL << this.index;
    }
  }

  // Writes the resolved target into `out` (the caller's own IrqTarget, e.g.
  // irqTargetScratch below) instead of returning a fresh object — an object-literal
  // return heap-allocates in C, and this is called on every IRQ-related PIO
  // instruction (WAIT-on-IRQ, SET/CLEAR-IRQ). An out-param needs no allocation.
  resolveIrqTarget(irqField: number, out: IrqTarget): void {
    const pio = this.pio;
    if (pio.isRp2040) {
      const rel = !!(irqField & 0x10);
      const irqBit = rel
        ? (irqField & 0x4) | (((irqField & 0x3) + this.index) & 0x3)
        : irqField & 0x7;
      out.targetPio = pio;
      out.irqBit = irqBit;
      return;
    }
    const idxMode = (irqField >> 3) & 3;
    const irqNum = irqField & 7;
    switch (idxMode) {
      case 0:
        out.targetPio = pio;
        out.irqBit = irqNum;
        return;
      case 1:
        out.targetPio = pio.neighbour(-1);
        out.irqBit = irqNum;
        return;
      case 2:
        out.targetPio = pio;
        out.irqBit = (irqNum & 4) | ((irqNum + this.index) & 3);
        return;
      case 3:
        out.targetPio = pio.neighbour(1);
        out.irqBit = irqNum;
        return;
      default:
        out.targetPio = pio;
        out.irqBit = irqNum;
    }
  }

  wait(type: WaitType, polarity: boolean, index: number, targetPio?: RPPIO) {
    this.waiting = true;
    this.waitType = type;
    this.waitPolarity = polarity;
    this.waitIndex = index;
    this.waitDelay = -1;
    this.waitTargetPio = targetPio ?? this.pio;
  }

  /** One system clock cycle: the sticky write, then the machine if it is enabled. */
  step() {
    if (this.stickyActive) {
      this.replaySticky();
    }
    if (this._enabled) {
      this.stepUnchecked();
    }
  }

  /** Steps the machine, assuming the caller has already checked `enabled` and replayed the sticky write. */
  stepUnchecked() {
    // Fractional clock divider via phase accumulator: advance by 256 each
    if (this.clockDiv !== 256) {
      if (this.clockDiv < 256) {
        // INT 0 ticks every 65536 cycles, except that FRAC/256 of the intervals last 1 cycle (RP2350A)
        if (this.zeroDivLeft === 0) this.zeroDivLeft = 65536;
        if (--this.zeroDivLeft > 0) return;
        this.zeroDivFrac += this.clockDiv;
        if (this.zeroDivFrac >= 256) {
          this.zeroDivFrac -= 256;
          this.zeroDivLeft = 1;
        } else {
          this.zeroDivLeft = 65536;
        }
      } else {
        this.curClockPhase += 256;
        if (this.curClockPhase < this.clockDiv) {
          return;
        }
        this.curClockPhase -= this.clockDiv;
      }
    }

    this.cycles++;

    if (this.remainingDelay > 0) {
      this.remainingDelay--;
      return;
    }

    if (this.waiting) {
      // A stalled IRQ wait that passes takes this cycle; the next instruction runs in the next
      // (RP2350B: 2 cycles from a flag raised to the instruction after a WAIT for it)
      const irqWait = this.waitType === WaitType.IRQ && this.pio.irqDeferred;
      this.checkWait();
      if (this.waiting) {
        this.cycles++;
        return;
      }
      if (irqWait) {
        return;
      }
      if (this.remainingDelay > 0) {
        this.remainingDelay--;
        return;
      }
    }

    this.pc = this.nextPC & 0x1f;
    this.nextPC = this.pc === this.wrapTop ? this.wrapBottom : this.pc + 1; // set default next PC
    this.executeInstruction(this.pio.instructions[this.pc]);
    this.autoPullRefill();
  }

  setSetPinDirs(value: number) {
    this.pio.pinDirectionsChanged(value, this.setBase, this.setCount);
    if (this.execCtrl & EXECCTRL_OUT_STICKY) {
      this.latchSticky(true, value, this.setBase, this.setCount);
    }
  }

  setSetPins(value: number) {
    this.pio.pinValuesChanged(value, this.setBase, this.setCount);
    if (this.execCtrl & EXECCTRL_OUT_STICKY) {
      this.latchSticky(false, value, this.setBase, this.setCount);
    }
  }

  setSideset(value: number, count: number) {
    if (this.execCtrl & EXECCTRL_SIDE_PINDIR) {
      this.pio.pinDirectionsChanged(value, this.sidesetBase, count);
    } else {
      this.pio.pinValuesChanged(value, this.sidesetBase, count);
    }
  }

  transformMovValue(value: number, op: number) {
    switch (op) {
      case 0b00:
        return value;
      case 0b01:
        return ~value;
      case 0b10:
        return bitReverse(value);
      case 0b11:
      default:
        return value; // reserved
    }
  }

  setMovDestination(destination: number, value: number) {
    switch (destination) {
      // PINS
      case 0b000:
        this.setOutPins(value);
        break;

      // X (scratch register X)
      case 0b001:
        this.x = value;
        break;

      // Y (scratch register Y)
      case 0b010:
        this.y = value;
        break;

      // PINDIRS (RP2350; reserved on RP2040)
      case 0b011:
        if (!this.pio.isRp2040) {
          this.setOutPinDirs(value);
        }
        break;

      // EXEC
      case 0b100:
        this.execOpcode = value;
        this.execValid = true;
        break;

      // PC
      case 0b101:
        this.nextPC = value & 0x1f;
        break;

      // ISR (Input shift counter is reset to 0 by this operation, i.e. empty)
      case 0b110:
        this.inputShiftReg = value;
        this.inputShiftCount = 0;
        break;

      // OSR (Output shift counter is reset to 0 by this operation, i.e. full)
      case 0b111:
        this.outputShiftReg = value;
        this.outputShiftCount = 0;
        break;
    }
  }

  readUint32(offset: number) {
    switch (offset + SM0_CLKDIV) {
      case SM0_CLKDIV:
        return ((this.clockDiv / 256) << 16) | (((this.clockDiv & 0xff) << 8) >>> 0);
      case SM0_EXECCTRL:
        return this.execCtrl;
      case SM0_SHIFTCTRL:
        return this.shiftCtrl;
      case SM0_ADDR:
        // A stopped machine, or one held by IRQ WAIT, reports the address it executes next
        return !this._enabled || (this.waiting && this.irqWaitStall) ? this.nextPC : this.pc;
      case SM0_INSTR:
        return this.pio.instructions[this.pc];
      case SM0_PINCTRL:
        return this.pinCtrl;
    }
    this.pio.error(`Read from invalid state machine register: ${offset}`);
    return 0;
  }

  writeUint32(offset: number, value: number) {
    switch (offset + SM0_CLKDIV) {
      case SM0_CLKDIV:
        this.clockDiv = (value >>> 16) * 256 + ((value >>> 8) & 0xff);
        break;
      case SM0_EXECCTRL:
        this.execCtrl = ((value & 0x7fffffff) | (this.execCtrl & 0x80000000)) >>> 0;
        if (!(this.execCtrl & EXECCTRL_OUT_STICKY)) {
          this.setStickyActive(false);
        }
        break;
      case SM0_SHIFTCTRL:
        this.writeShiftCtrl(value);
        break;
      case SM0_ADDR:
        /* read-only */
        break;
      case SM0_INSTR:
        if (this.execCtrl & EXECCTRL_EXEC_STALLED) {
          // A new forced instruction replaces the one that is stalled
          this.waiting = false;
          this.execCtrl &= ~EXECCTRL_EXEC_STALLED;
        }
        this.irqWaitStall = false;
        this.executeInstruction(value & 0xffff);
        this.autoPullRefill();
        if (this.waiting && !this.irqWaitStall) {
          this.execCtrl |= EXECCTRL_EXEC_STALLED;
        }
        break;
      case SM0_PINCTRL:
        this.pinCtrl = value;
        break;
      default:
        this.pio.error(`Write to invalid state machine register: ${offset}`);
    }
  }

  // RP2350: with FJOIN_RX_PUT or FJOIN_RX_GET the RX FIFO storage is four registers the
  // state machine reads or writes by index (MOV from/to RXFIFO) instead of a FIFO.
  // The storage is the buffer of rxFIFO, which stays empty.
  rxRandomAccess = false;

  /** Gives the FIFOs the sizes for a SHIFTCTRL value. Returns true if that replaced them. */
  private resizeFifos(shiftCtrl: number): boolean {
    const joinRx = !!(shiftCtrl & SHIFTCTRL_FJOIN_RX);
    const joinTx = !!(shiftCtrl & SHIFTCTRL_FJOIN_TX);
    let rxSize = 4;
    let txSize = 4;
    if (joinRx && joinTx && !this.pio.isRp2040) {
      rxSize = 0;
      txSize = 0;
    } else if (joinRx) {
      rxSize = 8;
      txSize = 0;
    } else if (joinTx) {
      rxSize = 0;
      txSize = 8;
    }
    if (rxSize === this.rxFIFO.capacity && txSize === this.txFIFO.capacity) {
      return false;
    }
    this.rxFIFO = new FIFO(rxSize);
    this.txFIFO = new FIFO(txSize);
    return true;
  }

  private writeShiftCtrl(value: number) {
    if (!this.pio.isRp2040 && value & (SHIFTCTRL_FJOIN_RX_PUT | SHIFTCTRL_FJOIN_RX_GET)) {
      // Setting PUT or GET clears the FIFO joins
      value &= ~(SHIFTCTRL_FJOIN_RX | SHIFTCTRL_FJOIN_TX);
    }
    const resized = this.resizeFifos(value);
    if (
      !resized &&
      (value ^ this.shiftCtrl) &
        (SHIFTCTRL_FJOIN_RX | SHIFTCTRL_FJOIN_TX | SHIFTCTRL_FJOIN_RX_PUT | SHIFTCTRL_FJOIN_RX_GET)
    ) {
      // The RX storage keeps its contents when switching between PUT, GET and neither
      this.rxFIFO.reset();
    }
    this.rxRandomAccess =
      !this.pio.isRp2040 && !!(value & (SHIFTCTRL_FJOIN_RX_PUT | SHIFTCTRL_FJOIN_RX_GET));
    this.shiftCtrl = value;
    // Requests already sent to the DMA stay as they are when the FIFOs change
    this.updateFifoStat();
  }

  // MOV RXFIFO[index], ISR and MOV OSR, RXFIFO[index] (RP2350). The index is Y (modulo 4) or an immediate.
  private movRxFifo(arg: number) {
    if (this.rxFIFO.capacity < 4) return; // FIFOs joined
    const index = arg & 8 ? arg & 3 : this.y & 3;
    const storage = this.rxFIFO.buffer;
    if (arg & 0x80) {
      this.outputShiftReg = storage[index];
      this.outputShiftCount = 0;
    } else if (this.rxRandomAccess) {
      if (this.shiftCtrl & SHIFTCTRL_FJOIN_RX_PUT) storage[index] = this.inputShiftReg;
      this.onRxPush();
    } else {
      // Without PUT it behaves as a push that leaves the ISR alone
      if (!this.rxFIFO.full) {
        this.rxFIFO.push(this.inputShiftReg);
        this.onRxPush();
        this.pio.checkInterrupts();
      } else {
        this.pio.fdebug |= FDEBUG_RXSTALL << this.index;
      }
    }
  }

  fifoStat = 0;

  updateFifoStat() {
    const result =
      (this.txFIFO.empty ? FSTAT_TXEMPTY : 0) |
      (this.txFIFO.full ? FSTAT_TXFULL : 0) |
      (this.rxFIFO.empty ? FSTAT_RXEMPTY : 0) |
      (this.rxFIFO.full ? FSTAT_RXFULL : 0);
    this.fifoStat = result << this.index;
  }

  restart() {
    this.cycles = 0;
    this.remainingDelay = 0;
    this.execCtrl &= ~EXECCTRL_EXEC_STALLED;
    this.irqWaitStall = false;
    this.inputShiftCount = 0;
    this.outputShiftCount = 32;
    this.inputShiftReg = 0;
    this.waiting = false;
    this.setStickyActive(false);
  }

  /** Resets the machine with its registers, which a restart by CTRL leaves alone. */
  reset() {
    this.enabled = false;
    this.restart();
    this.clkDivRestart();
    this.x = 0;
    this.y = 0;
    this.pc = 0;
    this.nextPC = 0;
    this.execOpcode = 0;
    this.execValid = false;
    this.outputShiftReg = 0;
    this.clockDiv = 256;
    this.execCtrl = 0x1f << 12;
    this.writeShiftCtrl(0b11 << 18);
    this.pinCtrl = 0x5 << 26;
    this.outPinValues = 0;
    this.outPinDirection = 0;
    this.waitDelay = -1;
    this.rxFIFO.reset();
    this.txFIFO.reset();
    this.updateFifoStat();
  }

  clkDivRestart() {
    this.curClockPhase = 0;
    this.zeroDivLeft = 0;
    this.zeroDivFrac = 0;
  }

  checkWait() {
    if (!this.waiting) {
      return;
    }

    switch (this.waitType) {
      case WaitType.IRQ: {
        const targetPio = this.waitTargetPio;
        const irqValue = !!(targetPio.irq & (1 << this.waitIndex));
        if (irqValue === this.waitPolarity) {
          this.waiting = false;
          if (targetPio.irqDeferred) {
            if (irqValue) targetPio.irqNext |= 1 << (this.waitIndex + 8);
          } else {
            if (irqValue) {
              targetPio.irq &= ~(1 << this.waitIndex);
            }
            if (targetPio !== this.pio) {
              targetPio.irqUpdated();
            }
          }
        }
        break;
      }

      case WaitType.Pin: {
        if (
          this.waitIndex < this.rpchip.gpio.length &&
          this.rpchip.gpio[this.waitIndex + this.pio.gpiobase].inputValue === this.waitPolarity
        ) {
          this.waiting = false;
        }
        break;
      }

      case WaitType.rxFIFO: {
        if (!this.rxFIFO.full) {
          this.rxFIFO.push(this.waitIndex);
          this.waiting = false;
          this.onRxPush();
          this.pio.checkInterrupts();
        } else {
          this.pio.fdebug |= FDEBUG_RXSTALL << this.index; // set again every cycle of the stall
        }
        break;
      }

      case WaitType.txFIFO: {
        if (!this.txFIFO.empty) {
          this.outputShiftReg = this.txFIFO.pull();
          this.waiting = false;
          this.onTxPull();
          this.pio.checkInterrupts();
        } else {
          this.pio.fdebug |= FDEBUG_TXSTALL << this.index; // set again every cycle of the stall
        }
        break;
      }

      case WaitType.Out: {
        if (!this.txFIFO.empty) {
          this.outputShiftReg = this.txFIFO.pull();
          this.outInstruction(this.waitIndex);
          this.waiting = false;
          this.onTxPull();
          this.pio.checkInterrupts();
        } else {
          this.pio.fdebug |= FDEBUG_TXSTALL << this.index;
        }
        break;
      }
    }

    if (!this.waiting) {
      this.irqWaitStall = false;
      this.remainingDelay += this.waitDelay;
      this.execCtrl &= ~EXECCTRL_EXEC_STALLED;
    }
  }

  transferState(s: SaveStateStream) {
    this._enabled = s.bool(this._enabled);
    this.x = s.i32(this.x);
    this.y = s.i32(this.y);
    this.pc = s.i32(this.pc);
    this.inputShiftReg = s.i32(this.inputShiftReg);
    this.inputShiftCount = s.i32(this.inputShiftCount);
    this.outputShiftReg = s.i32(this.outputShiftReg);
    this.outputShiftCount = s.i32(this.outputShiftCount);
    this.cycles = s.i32(this.cycles);
    this.execOpcode = s.i32(this.execOpcode);
    this.execValid = s.bool(this.execValid);
    this.nextPC = s.i32(this.nextPC);
    this.clockDiv = s.i32(this.clockDiv);
    this.curClockPhase = s.i32(this.curClockPhase);
    this.zeroDivLeft = s.i32(this.zeroDivLeft);
    this.irqWaitStall = s.bool(this.irqWaitStall);
    this.zeroDivFrac = s.i32(this.zeroDivFrac);
    this.remainingDelay = s.i32(this.remainingDelay);
    this.execCtrl = s.i32(this.execCtrl);
    this.shiftCtrl = s.i32(this.shiftCtrl);
    this.resizeFifos(this.shiftCtrl); // the FIFO contents below need the size they were saved with
    this.rxRandomAccess =
      !this.pio.isRp2040 && !!(this.shiftCtrl & (SHIFTCTRL_FJOIN_RX_PUT | SHIFTCTRL_FJOIN_RX_GET));
    this.pinCtrl = s.i32(this.pinCtrl);
    this.outPinValues = s.i32(this.outPinValues);
    this.outPinDirection = s.i32(this.outPinDirection);
    this.stickyActive = s.bool(this.stickyActive);
    this.stickyIsDirs = s.bool(this.stickyIsDirs);
    this.stickyValue = s.i32(this.stickyValue);
    this.stickyFirstPin = s.i32(this.stickyFirstPin);
    this.stickyCount = s.i32(this.stickyCount);
    this.waiting = s.bool(this.waiting);
    this.waitType = s.i32(this.waitType) as WaitType;
    this.waitIndex = s.i32(this.waitIndex);
    this.waitPolarity = s.bool(this.waitPolarity);
    this.waitDelay = s.i32(this.waitDelay);
    // A pointer to a PIO block (its own, or a neighbour's for a relative IRQ): saved as
    // that block's index, since the index is fixed by construction.
    this.waitTargetPio = this.rpchip.pio[s.i32(this.waitTargetPio.index)];
    this.fifoStat = s.i32(this.fifoStat);
    this.rxFIFO.transferState(s);
    this.txFIFO.transferState(s);
  }
}

export class RPPIO<ChipType extends IRPChip = IRPChip>
  extends BasePeripheral<ChipType>
  implements Peripheral
{
  readonly instructions = new Uint32Array(32);
  readonly machines = [
    new StateMachine(this.rpchip, this, 0),
    new StateMachine(this.rpchip, this, 1),
    new StateMachine(this.rpchip, this, 2),
    new StateMachine(this.rpchip, this, 3),
  ];

  machinesRunning = 0;
  // Machines with a sticky pin write; they are stepped even when disabled.
  machinesSticky = 0;
  fdebug = 0;
  inputSyncBypass = 0;
  irq = 0;
  // RP2350: while the chip steps its state machines, their flag changes collect here (sets in
  // bits 0-7, clears in bits 8-15) and take effect at the end of the cycle, a set winning over
  // a clear. Every machine in every PIO sees the flags as they were at the start of the cycle
  // (measured on an RP2350B). Empty outside the chip's cycle loop.
  irqDeferred = false;
  irqNext = 0;
  // Fixed by the chip type. readonly, so the save-state coverage test can tell.
  readonly isRp2040 = this.rpchip.identifier == 'rp2040';
  // RP2350 (see RPPIO2350)
  gpiobase = 0;
  pinValues = 0;
  pinDirections = 0;
  oldPinValues = 0;
  oldPinDirections = 0;
  // Left over from the old run() API; nothing assigns a timer any more. Not saved.
  private runTimer: NodeJS.Timeout | null = null;

  irq0IntEnable = 0;
  irq0IntForce = 0;
  irq1IntEnable = 0;
  irq1IntForce = 0;

  constructor(
    rpchip: ChipType,
    name: string,
    readonly firstIrq: number,
    readonly index: number,
    readonly dreqRx_base: number,
    readonly dreqTx_base: number,
    // Number of IRQ flags (4 on the RP2040, 8 on the RP2350); each has an interrupt bit
    // from bit 8 up.
    readonly irqFlagCount: number
  ) {
    super(rpchip, name);
  }

  /** Resets the block; the instruction memory keeps its contents (measured on an RP2350A). */
  reset() {
    for (const machine of this.machines) {
      machine.reset();
    }
    this.fdebug = 0;
    this.inputSyncBypass = 0;
    this.irq = 0;
    this.irqNext = 0;
    this.irq0IntEnable = 0;
    this.irq0IntForce = 0;
    this.irq1IntEnable = 0;
    this.irq1IntForce = 0;
    this.pinValues = 0;
    this.pinDirections = 0;
    this.checkChangedPins();
    this.gpiobase = 0;
    this.irqUpdated();
  }

  /** The PIO block `delta` positions up (or down) from this one, wrapping around. */
  neighbour(delta: number): RPPIO {
    const count = this.rpchip.pio.length;
    return this.rpchip.pio[(this.index + count + delta) % count];
  }

  get intMask() {
    return (((1 << this.irqFlagCount) - 1) << 8) | 0xff;
  }

  /** What a DREQ of this block asks for: room in the TX FIFOs (0-3), words in the RX FIFOs (4-7). */
  dmaRequests(index: number): number {
    const machine = this.machines[index & 3];
    if (index & 4) return machine.rxFIFO.itemCount;
    return machine.txFIFO.capacity - machine.txFIFO.itemCount;
  }

  /** The machines the chip has to step: the enabled ones and those with a sticky pin write. */
  get machinesActive() {
    return this.machinesRunning | this.machinesSticky;
  }

  get stopped() {
    return !this.machinesActive;
  }

  stickyChanged(index: number, active: boolean) {
    if (active) {
      this.machinesSticky |= 1 << index;
    } else {
      this.machinesSticky &= ~(1 << index);
    }
    this.rpchip.updatePioActiveLists();
  }

  get intRaw() {
    return (
      ((this.irq & ((1 << this.irqFlagCount) - 1)) << 8) |
      (!this.machines[3].txFIFO.full ? 0x80 : 0) |
      (!this.machines[2].txFIFO.full ? 0x40 : 0) |
      (!this.machines[1].txFIFO.full ? 0x20 : 0) |
      (!this.machines[0].txFIFO.full ? 0x10 : 0) |
      (!this.machines[3].rxFIFO.empty ? 0x08 : 0) |
      (!this.machines[2].rxFIFO.empty ? 0x04 : 0) |
      (!this.machines[1].rxFIFO.empty ? 0x02 : 0) |
      (!this.machines[0].rxFIFO.empty ? 0x01 : 0)
    );
  }

  get irq0IntStatus() {
    return (this.intRaw & this.irq0IntEnable) | this.irq0IntForce;
  }

  get irq1IntStatus() {
    return (this.intRaw & this.irq1IntEnable) | this.irq1IntForce;
  }

  readUint32(offset: number) {
    if (!this.isRp2040 && isRp2350Register(offset)) {
      return readRp2350Register(this, offset);
    }
    if (offset >= SM0_CLKDIV && offset <= SM0_PINCTRL) {
      return this.machines[0].readUint32(offset - SM0_CLKDIV);
    }
    if (offset >= SM1_CLKDIV && offset <= SM1_PINCTRL) {
      return this.machines[1].readUint32(offset - SM1_CLKDIV);
    }
    if (offset >= SM2_CLKDIV && offset <= SM2_PINCTRL) {
      return this.machines[2].readUint32(offset - SM2_CLKDIV);
    }
    if (offset >= SM3_CLKDIV && offset <= SM3_PINCTRL) {
      return this.machines[3].readUint32(offset - SM3_CLKDIV);
    }

    switch (offset) {
      case CTRL:
        return this.machinesRunning;
      case FSTAT:
        return (
          this.machines[0].fifoStat |
          this.machines[1].fifoStat |
          this.machines[2].fifoStat |
          this.machines[3].fifoStat
        );
      case FDEBUG:
        for (let index = 0; index < 4; index++) this.machines[index].refreshForcedStall();
        return this.fdebug;
      case FLEVEL:
        return (
          (this.machines[0].txFIFO.itemCount & 0xf) |
          ((this.machines[0].rxFIFO.itemCount & 0xf) << 4) |
          ((this.machines[1].txFIFO.itemCount & 0xf) << 8) |
          ((this.machines[1].rxFIFO.itemCount & 0xf) << 12) |
          ((this.machines[2].txFIFO.itemCount & 0xf) << 16) |
          ((this.machines[2].rxFIFO.itemCount & 0xf) << 20) |
          ((this.machines[3].txFIFO.itemCount & 0xf) << 24) |
          ((this.machines[3].rxFIFO.itemCount & 0xf) << 28)
        );

      case RXF0:
        return this.machines[0].readFIFO();
      case RXF1:
        return this.machines[1].readFIFO();
      case RXF2:
        return this.machines[2].readFIFO();
      case RXF3:
        return this.machines[3].readFIFO();
      case IRQ_REG:
        return this.irq;
      case IRQ_FORCE:
        return 0;
      case INPUT_SYNC_BYPASS:
        return this.inputSyncBypass;
      case DBG_PADOUT:
        return this.pinValues;
      case DBG_PADOE:
        return this.pinDirections;
      case DBG_CFGINFO:
        // RP2350: version 1 in bits 31:28
        return this.isRp2040 ? 0x200404 : 0x10200404;
      case INTR:
        return this.intRaw;
      case IRQ0_INTE:
        return this.irq0IntEnable;
      case IRQ0_INTF:
        return this.irq0IntForce;
      case IRQ0_INTS:
        return this.irq0IntStatus;
      case IRQ1_INTE:
        return this.irq1IntEnable;
      case IRQ1_INTF:
        return this.irq1IntForce;
      case IRQ1_INTS:
        return this.irq1IntStatus;
    }
    return super.readUint32(offset);
  }

  writeUint32(offset: number, value: number) {
    if (!this.isRp2040 && isRp2350Register(offset)) {
      writeRp2350Register(this, offset, value);
      return;
    }
    if (offset >= INSTR_MEM0 && offset <= INSTR_MEM31) {
      const index = (offset - INSTR_MEM0) >> 2;
      this.instructions[index] = value & 0xffff;
      return;
    }
    if (offset >= SM0_CLKDIV && offset <= SM0_PINCTRL) {
      this.machines[0].writeUint32(offset - SM0_CLKDIV, value);
      return;
    }
    if (offset >= SM1_CLKDIV && offset <= SM1_PINCTRL) {
      this.machines[1].writeUint32(offset - SM1_CLKDIV, value);
      return;
    }
    if (offset >= SM2_CLKDIV && offset <= SM2_PINCTRL) {
      this.machines[2].writeUint32(offset - SM2_CLKDIV, value);
      return;
    }
    if (offset >= SM3_CLKDIV && offset <= SM3_PINCTRL) {
      this.machines[3].writeUint32(offset - SM3_CLKDIV, value);
      return;
    }
    switch (offset) {
      case CTRL: {
        for (let index = 0; index < 4; index++) {
          this.machines[index].enabled = value & (1 << index) ? true : false;
          if (value & (1 << (4 + index))) {
            this.machines[index].restart();
          }
          if (value & (1 << (8 + index))) {
            this.machines[index].clkDivRestart();
          }
        }
        if (!this.isRp2040) {
          controlNeighbourPios(this, value);
        }
        break;
      }
      case FDEBUG:
        this.fdebug &= ~this.rawWriteValue;
        break;
      case TXF0:
        this.machines[0].writeFIFO(value);
        break;
      case TXF1:
        this.machines[1].writeFIFO(value);
        break;
      case TXF2:
        this.machines[2].writeFIFO(value);
        break;
      case TXF3:
        this.machines[3].writeFIFO(value);
        break;
      case IRQ_REG:
        this.irq &= ~this.rawWriteValue;
        this.irqUpdated();
        break;
      case INPUT_SYNC_BYPASS:
        this.inputSyncBypass = value;
        break;
      case IRQ_FORCE:
        this.irq |= value;
        this.irqUpdated();
        break;
      case IRQ0_INTE:
        this.irq0IntEnable = value & this.intMask;
        this.checkInterrupts();
        break;
      case IRQ0_INTF:
        this.irq0IntForce = value & this.intMask;
        this.checkInterrupts();
        break;
      case IRQ1_INTE:
        this.irq1IntEnable = value & this.intMask;
        this.checkInterrupts();
        break;
      case IRQ1_INTF:
        this.irq1IntForce = value & this.intMask;
        this.checkInterrupts();
        break;
      default:
        super.writeUint32(offset, value);
    }
  }

  getPinValue(chip_gpio_index: number) {
    const index = chip_gpio_index - this.gpiobase;
    if (index < 0 || index > 31) return false;
    return !!(this.pinValues & (1 << index));
  }

  getPinOutputEnabled(chip_gpio_index: number) {
    const index = chip_gpio_index - this.gpiobase;
    if (index < 0 || index > 31) return false;
    return !!(this.pinDirections & (1 << index));
  }

  // Rotates `bits` left by `rot` (0-31), so that a pin group running past pin 31 continues at pin 0.
  rotateLeft(bits: number, rot: number): number {
    return rot === 0 ? bits >>> 0 : ((bits << rot) | (bits >>> (32 - rot))) >>> 0;
  }

  // The pins covered by a group of `count` pins starting at `firstPin`.
  pinGroupMask(firstPin: number, count: number): number {
    const low = count >= 32 ? 0xffffffff : ((1 << count) - 1) >>> 0;
    return this.rotateLeft(low, firstPin & 31);
  }

  pinValuesChanged(value: number, firstPin: number, count: number) {
    const mask = this.pinGroupMask(firstPin, count);
    const shifted = this.rotateLeft(value, firstPin & 31) & mask;
    this.pinValues =
      ((this.pinValues & ~mask) | shifted) & (this.isRp2040 ? 0x3fffffff : 0xffffffff);
  }

  pinDirectionsChanged(value: number, firstPin: number, count: number) {
    const mask = this.pinGroupMask(firstPin, count);
    const shifted = this.rotateLeft(value, firstPin & 31) & mask;
    this.pinDirections =
      ((this.pinDirections & ~mask) | shifted) & (this.isRp2040 ? 0x3fffffff : 0xffffffff);
  }

  checkInterrupts() {
    const { firstIrq } = this;
    this.rpchip.setInterrupt(firstIrq, !!this.irq0IntStatus);
    this.rpchip.setInterrupt(firstIrq + 1, !!this.irq1IntStatus);
  }

  irqUpdated() {
    for (const machine of this.machines) {
      machine.checkWait();
    }
    this.checkInterrupts();
  }

  /** Applies the flag changes of the cycle that just ended (see irqNext). */
  applyIrqNext() {
    const next = this.irqNext;
    this.irqNext = 0;
    this.irq = (this.irq & ~(next >> 8)) | (next & 0xff);
    // A disabled machine stalled on a forced instruction is not stepped: it checks at once
    for (let i = 0; i < 4; i++) {
      const machine = this.machines[i];
      if (machine.waiting && !machine.enabled) machine.checkWait();
    }
    this.checkInterrupts();
  }

  checkChangedPins() {
    const changedPins =
      (this.oldPinDirections ^ this.pinDirections) | (this.oldPinValues ^ this.pinValues);
    if (changedPins) {
      this.oldPinDirections = this.pinDirections;
      this.oldPinValues = this.pinValues;

      // Notify GPIO about the changed pins: Walks only the set bits
      const { gpio } = this.rpchip;
      let remaining = changedPins;
      while (remaining) {
        const lowest = remaining & -remaining;
        gpio[31 - Math.clz32(lowest) + this.gpiobase].checkForUpdates();
        remaining ^= lowest;
      }
    }
  }

  step() {
    if (this.stopped) {
      return;
    }
    // `machinesActive` (synced with each machine's `enabled` setter and sticky state)
    // skips idle machines without calling StateMachine.step() — this runs every cycle for
    // every PIO, so otherwise each disabled machine would pay a full call just to bail out
    // immediately. Machine order is write priority: higher-numbered machines win.
    const active = this.machinesActive;
    for (let i = 0; i < this.machines.length; i++) {
      if (active & (1 << i)) {
        this.machines[i].step();
      }
    }
    this.checkChangedPins();
  }

  stop() {
    for (const machine of this.machines) {
      machine.enabled = false;
    }
    if (this.runTimer) {
      clearTimeout(this.runTimer);
      this.runTimer = null;
    }
  }

  transferState(s: SaveStateStream) {
    s.u32array(this.instructions, 32);
    this.machinesRunning = s.i32(this.machinesRunning);
    this.fdebug = s.i32(this.fdebug);
    this.inputSyncBypass = s.i32(this.inputSyncBypass);
    this.irq = s.i32(this.irq);
    this.gpiobase = s.i32(this.gpiobase);
    this.pinValues = s.i32(this.pinValues);
    this.pinDirections = s.i32(this.pinDirections);
    this.oldPinValues = s.i32(this.oldPinValues);
    this.oldPinDirections = s.i32(this.oldPinDirections);
    this.irq0IntEnable = s.i32(this.irq0IntEnable);
    this.irq0IntForce = s.i32(this.irq0IntForce);
    this.irq1IntEnable = s.i32(this.irq1IntEnable);
    this.irq1IntForce = s.i32(this.irq1IntForce);
    this.machinesSticky = 0;
    for (const machine of this.machines) {
      machine.transferState(s);
      if (machine.stickyActive) this.machinesSticky |= 1 << machine.index;
    }
  }
}
