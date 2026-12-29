import { AlarmCallback, IAlarm } from '../clock/clock';
import { IRPChip } from '../rpchip';
import { rotateRight, tmdsBalance, tmdsEncode } from '../tmds';
import { FIFO } from '../utils/fifo';
import { SaveStateStream } from '../utils/save-state';
import { Float64, Int53, Uint32 } from '../utils/types';
import { DREQChannel2350 } from './dma_rp2350';
import { BasePeripheral, Peripheral } from './peripheral';

const CSR = 0x00;
const BIT0 = 0x04;
const BIT7 = 0x20;
const EXPAND_SHIFT = 0x24;
const EXPAND_TMDS = 0x28;

const CSR_EN = 1 << 0;
const CSR_EXPAND_EN = 1 << 1;
const CSR_COUPLED_MODE = 1 << 4;
const CSR_SHIFT_SHIFT = 8;
const CSR_N_SHIFTS_SHIFT = 16;
const CSR_CLKPHASE_SHIFT = 24;
const CSR_CLKDIV_SHIFT = 28;
const CSR_MASK = 0xff1f1f73;
const CSR_RESET = 0x10050600;

const BIT_SEL_N_SHIFT = 8;
const BIT_INV = 1 << 16;
const BIT_CLK = 1 << 17;
const BIT_MASK = 0x31f1f;

const EXPAND_SHIFT_MASK = 0x1f1f1f1f;
const EXPAND_SHIFT_RESET = 0x01000100;
const EXPAND_TMDS_MASK = 0xffffff;

const FIFO_STAT = 0x0;
const FIFO_FIFO = 0x4;
const STAT_FULL = 1 << 8;
const STAT_EMPTY = 1 << 9;
const STAT_WOF = 1 << 10;

const CMD_RAW = 0x0;
const CMD_RAW_REPEAT = 0x1;
const CMD_TMDS = 0x2;
const CMD_TMDS_REPEAT = 0x3;
const CMD_NOP = 0xf;

export const HSTX_FIFO_SIZE = 8;
/** HSTX outputs 0 to 7 are GPIO 12 to 19. */
export const HSTX_FIRST_GPIO = 12;
export const HSTX_OUTPUTS = 8;

/** clk_hstx cycles until a word written to the empty FIFO can be popped. */
const FIFO_CROSSING_CYCLES = 3;

/**
 * RP2350 HSTX (datasheet 12.11; what it leaves open is measured, see test/hstx_probe).
 *
 * FIFO -> command expander (optional) -> output shifter -> crossbar -> GPIO 12 to 19, two bits per
 * clk_hstx cycle and pin. The expander takes one word from the FIFO per cycle, a command or data,
 * and prepares one word ahead of the shifter.
 *
 * One alarm per word drives all this. The pins are derived from the word and the time when someone
 * looks at them, so GPIO listeners don't see the single bits: use onShift and outputs() for these.
 *
 * Not modelled: the coupled mode with a PIO.
 */
export class RP2350HSTX<ChipType extends IRPChip = IRPChip>
  extends BasePeripheral<ChipType>
  implements Peripheral, AlarmCallback
{
  /** Called whenever the output shifter takes a word; outputs() then tells the pins while it goes out. */
  public onShift?: (word: Uint32) => void;

  private csr: Uint32 = CSR_RESET;
  private readonly bitControl = new Uint32Array(HSTX_OUTPUTS);
  private expandShift: Uint32 = EXPAND_SHIFT_RESET;
  private expandTmds: Uint32 = 0;

  private readonly fifo = new FIFO(HSTX_FIFO_SIZE);
  private fifoOverflow = false;

  // Time in clk_hstx cycles: `cycleBase` was at `nanosBase`.
  private frequency: Float64 = 0;
  private nanosBase: Float64 = 0;
  private cycleBase: Float64 = 0;

  /** The current command: its opcode, the words it still puts out, and whether it never ends. */
  private opcode = CMD_NOP;
  private outputsLeft = 0;
  private endless = false;
  /** The expansion shifter, and the words it still gives before it reloads. */
  private expandWord: Uint32 = 0;
  private expandUsesLeft = 0;
  private readonly balance = new Int32Array(3);
  /** The first cycle in which the expander can take the next word. */
  private nextPop: Int53 = 0;
  /** The first cycle in which the latest word is at the HSTX's end of the FIFO. */
  private fifoArrival: Int53 = 0;

  /** The word that goes to the output shifter next, and the first cycle in which it can. */
  private prepared = false;
  private preparedWord: Uint32 = 0;
  private preparedCycle: Int53 = 0;

  /** The word in the output shifter as it was loaded, and when; the shifter holds after its last shift. */
  private shiftWord: Uint32 = 0;
  private shiftStart: Int53 = 0;
  private shiftEnd: Int53 = 0;
  /** Whether a word has been loaded since EN was set. */
  private shifted = false;
  /** The count of the clock generator at shiftStart, in halves of a cycle. */
  private clockPhase = 0;

  private readonly alarm: IAlarm;

  constructor(rpchip: ChipType, name: string) {
    super(rpchip, name);
    this.alarm = rpchip.clock.createAlarm(this);
  }

  reset() {
    this.csr = CSR_RESET;
    for (let i = 0; i < HSTX_OUTPUTS; i++) this.bitControl[i] = 0;
    this.expandShift = EXPAND_SHIFT_RESET;
    this.expandTmds = 0;
    this.fifo.reset();
    this.fifoOverflow = false;
    this.stop();
  }

  get enabled() {
    return !!(this.csr & CSR_EN);
  }

  /** The number of clk_hstx cycles that a word stays in the output shifter. */
  get shiftCount(): number {
    const count = (this.csr >>> CSR_N_SHIFTS_SHIFT) & 0x1f;
    return count ? count : 32;
  }

  /** clk_hstx in Hz, 0 while it is stopped. */
  get clockFrequency(): Float64 {
    return this.frequency;
  }

  setClockFrequency(frequency: Float64) {
    if (frequency === this.frequency) return;
    this.cycleBase = this.cyclesNow();
    this.nanosBase = this.rpchip.clock.getNanos();
    this.frequency = frequency;
    this.scheduleNext();
  }

  /** The DMA requests for the room in the FIFO. */
  get requests() {
    return HSTX_FIFO_SIZE - this.fifo.itemCount;
  }

  /**
   * All outputs (bit 0 is GPIO 12) in a given half of a clk_hstx cycle, counted from the time when
   * the output shifter took its present word. Holds the last state from 2 * shiftCount on.
   */
  outputs(halfCycle: number): number {
    const secondHalf = halfCycle & 1;
    const shifts = Math.min(halfCycle >>> 1, this.shiftCount);
    const shift = (this.csr >>> CSR_SHIFT_SHIFT) & 0x1f;
    const word = rotateRight(this.shiftWord, (shifts * shift) & 0x1f);
    const period = this.clockPeriod();
    const phase = this.shifted
      ? this.clockPhase + Math.min(halfCycle, 2 * this.shiftCount)
      : this.clockPhase;
    const clockHigh = phase % (2 * period) >= period ? 1 : 0;
    let result = 0;
    for (let i = 0; i < HSTX_OUTPUTS; i++) {
      const control = this.bitControl[i];
      const select = (secondHalf ? control >>> BIT_SEL_N_SHIFT : control) & 0x1f;
      let level = control & BIT_CLK ? clockHigh : (word >>> select) & 1;
      if (control & BIT_INV) level ^= 1;
      result |= level << i;
    }
    return result;
  }

  /** The present level of one output. */
  getPinValue(output: number): boolean {
    const halfCycle: Float64 = Math.floor(2 * (this.cyclesNow() - this.shiftStart));
    // Beyond the last shift, only the parity counts
    const last = 2 * this.shiftCount;
    const parity: Float64 = halfCycle - 2 * Math.floor(halfCycle / 2);
    const index = halfCycle < last ? halfCycle : last + parity;
    return !!(this.outputs(Math.max(index, 0)) & (1 << output));
  }

  private clockPeriod(): number {
    const period = this.csr >>> CSR_CLKDIV_SHIFT;
    return period ? period : 16;
  }

  private cyclesNow(): Float64 {
    const elapsed: Float64 = this.rpchip.clock.getNanos() - this.nanosBase;
    return this.cycleBase + (elapsed * this.frequency) / 1e9;
  }

  /** The state that EN = 0 holds: nothing in the shifters, and the FIFO isn't touched. */
  private stop() {
    this.alarm.cancel();
    this.opcode = CMD_NOP;
    this.outputsLeft = 0;
    this.endless = false;
    this.expandUsesLeft = 0;
    this.resetBalance();
    this.prepared = false;
    this.shiftWord = 0;
    this.shifted = false;
    this.clockPhase = (this.csr >>> CSR_CLKPHASE_SHIFT) & 0xf;
  }

  private start() {
    const cycle: Int53 = Math.floor(this.cyclesNow()) + 1;
    this.nextPop = cycle;
    this.shiftStart = cycle;
    this.shiftEnd = cycle;
    this.scheduleNext();
  }

  /** The next cycle in which a word moves, or -1 if that takes a write to the FIFO. */
  private nextEvent(): Int53 {
    if (this.prepared) return Math.max(this.preparedCycle, this.shiftEnd);
    if (this.expandNeedsFifo()) {
      if (this.fifo.empty) return -1;
      return Math.max(this.nextPop, this.fifoArrival);
    }
    return this.nextPop;
  }

  private scheduleNext() {
    const cycle: Int53 = this.enabled && this.frequency > 0 ? this.nextEvent() : -1;
    if (cycle < 0) {
      this.alarm.cancel();
      return;
    }
    const at: Float64 = this.nanosBase + ((cycle - this.cycleBase) * 1e9) / this.frequency;
    this.alarm.schedule(Math.max(at - this.rpchip.clock.getNanos(), 0));
  }

  fire() {
    const cycle: Int53 = this.nextEvent();
    if (cycle < 0) return;
    if (this.prepared) {
      this.loadShifter(cycle);
      this.nextPop = cycle;
      // The expander refills in the cycle in which the shifter takes its word
      if (this.nextEvent() === cycle) this.expand(cycle);
    } else {
      this.expand(cycle);
    }
    this.scheduleNext();
  }

  private loadShifter(cycle: Int53) {
    if (this.shifted) {
      this.clockPhase = (this.clockPhase + 2 * this.shiftCount) % (2 * this.clockPeriod());
    }
    this.shifted = true;
    this.shiftWord = this.preparedWord;
    this.shiftStart = cycle;
    this.shiftEnd = cycle + this.shiftCount;
    this.prepared = false;
    this.onShift?.(this.shiftWord);
  }

  private popFifo(): Uint32 {
    const word: Uint32 = this.fifo.pull();
    this.rpchip.dma_requestDREQ(DREQChannel2350.DREQ_HSTX, 1);
    return word;
  }

  private expandNeedsFifo(): boolean {
    return (
      !(this.csr & CSR_EXPAND_EN) ||
      (this.outputsLeft === 0 && !this.endless) ||
      this.expandUsesLeft === 0
    );
  }

  private prepare(word: Uint32, cycle: Int53) {
    this.prepared = true;
    this.preparedWord = word;
    this.preparedCycle = cycle + 1;
  }

  /** One cycle of the expander: takes a command, or prepares a word. */
  private expand(cycle: Int53) {
    if (!(this.csr & CSR_EXPAND_EN)) {
      this.prepare(this.popFifo(), cycle);
      return;
    }
    if (this.outputsLeft === 0 && !this.endless) {
      this.nextPop = cycle + 1;
      this.takeCommand(this.popFifo());
      return;
    }
    // All opcodes but the raw ones use the shift settings of the encoder, reserved ones as well
    const raw = this.opcode === CMD_RAW || this.opcode === CMD_RAW_REPEAT;
    const shifts = raw ? this.expandShift : this.expandShift >>> 16;
    if (this.expandUsesLeft === 0) {
      const uses = (shifts >>> 8) & 0x1f;
      this.expandUsesLeft = uses ? uses : 32;
      // A repeat reloads the same word from the FIFO, and removes it with the last reload
      const repeat = this.opcode === CMD_RAW_REPEAT || this.opcode === CMD_TMDS_REPEAT;
      if (repeat && (this.endless || this.outputsLeft > this.expandUsesLeft)) {
        this.expandWord = this.fifo.peek();
      } else {
        this.expandWord = this.popFifo();
      }
    }
    const encode = this.opcode === CMD_TMDS || this.opcode === CMD_TMDS_REPEAT;
    this.prepare(encode ? this.encodeWord(this.expandWord) : this.expandWord, cycle);
    this.expandWord = rotateRight(this.expandWord, shifts & 0x1f);
    this.expandUsesLeft--;
    if (!this.endless) {
      this.outputsLeft--;
      if (this.outputsLeft === 0) this.expandUsesLeft = 0;
    }
  }

  private takeCommand(command: Uint32) {
    this.opcode = (command >>> 12) & 0xf;
    if (this.opcode === CMD_NOP) return;
    this.outputsLeft = command & 0xfff;
    this.endless = this.outputsLeft === 0;
    this.expandUsesLeft = 0;
    // The balance goes on from one TMDS command to the next, even with NOPs or a pause
    // between them; EN = 0 and all other commands reset it
    if (this.opcode !== CMD_TMDS && this.opcode !== CMD_TMDS_REPEAT) this.resetBalance();
  }

  private resetBalance() {
    for (let lane = 0; lane < 3; lane++) this.balance[lane] = 0;
  }

  /** Three TMDS symbols, lane 0 lowest. Each lane takes its bits from bit 7 of the rotated word down. */
  private encodeWord(word: Uint32): Uint32 {
    let result = 0;
    for (let lane = 0; lane < 3; lane++) {
      const field = this.expandTmds >>> (8 * lane);
      const mask = (0xff00 >>> (((field >>> 5) & 7) + 1)) & 0xff;
      const symbol = tmdsEncode(rotateRight(word, field & 0x1f) & mask, this.balance[lane]);
      this.balance[lane] = tmdsBalance(symbol, this.balance[lane]);
      result |= symbol << (10 * lane);
    }
    return result;
  }

  readUint32(offset: number) {
    if (offset === CSR) return this.csr;
    if (offset >= BIT0 && offset <= BIT7) return this.bitControl[(offset - BIT0) >>> 2];
    if (offset === EXPAND_SHIFT) return this.expandShift;
    if (offset === EXPAND_TMDS) return this.expandTmds;
    return super.readUint32(offset);
  }

  writeUint32(offset: number, value: number) {
    if (offset === CSR) {
      this.writeCsr(value);
    } else if (offset >= BIT0 && offset <= BIT7) {
      this.bitControl[(offset - BIT0) >>> 2] = value & BIT_MASK;
    } else if (offset === EXPAND_SHIFT) {
      this.expandShift = value & EXPAND_SHIFT_MASK;
    } else if (offset === EXPAND_TMDS) {
      this.expandTmds = value & EXPAND_TMDS_MASK;
    } else {
      super.writeUint32(offset, value);
    }
  }

  private writeCsr(value: number) {
    const wasEnabled = this.enabled;
    this.csr = (value & CSR_MASK) >>> 0;
    if (this.csr & CSR_COUPLED_MODE) this.warn('The coupled mode with a PIO is not implemented');
    if (!this.enabled) {
      this.stop();
    } else if (!wasEnabled) {
      this.stop();
      this.start();
    }
  }

  readFifoRegister(offset: number): number {
    if (offset !== FIFO_STAT) return 0;
    return (
      this.fifo.itemCount |
      (this.fifo.full ? STAT_FULL : 0) |
      (this.fifo.empty ? STAT_EMPTY : 0) |
      (this.fifoOverflow ? STAT_WOF : 0)
    );
  }

  writeFifoRegister(offset: number, value: number) {
    if (offset === FIFO_STAT) {
      if (value & STAT_WOF) this.fifoOverflow = false;
    } else if (offset === FIFO_FIFO) {
      if (this.fifo.full) {
        this.fifoOverflow = true;
        return;
      }
      const wasEmpty = this.fifo.empty;
      this.fifo.push(value);
      if (wasEmpty) {
        this.fifoArrival = Math.ceil(this.cyclesNow()) + FIFO_CROSSING_CYCLES;
        this.scheduleNext();
      }
    }
  }

  transferState(s: SaveStateStream) {
    this.csr = s.u32(this.csr);
    s.u32array(this.bitControl, HSTX_OUTPUTS);
    this.expandShift = s.u32(this.expandShift);
    this.expandTmds = s.u32(this.expandTmds);
    this.fifo.transferState(s);
    this.fifoOverflow = s.bool(this.fifoOverflow);
    this.frequency = s.f64(this.frequency);
    this.nanosBase = s.f64(this.nanosBase);
    this.cycleBase = s.f64(this.cycleBase);
    this.opcode = s.i32(this.opcode);
    this.outputsLeft = s.i32(this.outputsLeft);
    this.endless = s.bool(this.endless);
    this.expandWord = s.u32(this.expandWord);
    this.expandUsesLeft = s.i32(this.expandUsesLeft);
    for (let i = 0; i < 3; i++) this.balance[i] = s.i32(this.balance[i]);
    this.nextPop = s.f64(this.nextPop);
    this.fifoArrival = s.f64(this.fifoArrival);
    this.prepared = s.bool(this.prepared);
    this.preparedWord = s.u32(this.preparedWord);
    this.preparedCycle = s.f64(this.preparedCycle);
    this.shiftWord = s.u32(this.shiftWord);
    this.shiftStart = s.f64(this.shiftStart);
    this.shiftEnd = s.f64(this.shiftEnd);
    this.shifted = s.bool(this.shifted);
    this.clockPhase = s.i32(this.clockPhase);
  }
}

/** The bus interface of the FIFO, which is separate from the control registers. */
export class RP2350HSTXFifo<ChipType extends IRPChip = IRPChip>
  extends BasePeripheral<ChipType>
  implements Peripheral
{
  constructor(rpchip: ChipType, name: string, private readonly hstx: RP2350HSTX) {
    super(rpchip, name);
  }

  readUint32(offset: number) {
    return this.hstx.readFifoRegister(offset);
  }

  writeUint32(offset: number, value: number) {
    this.hstx.writeFifoRegister(offset, value);
  }
}
