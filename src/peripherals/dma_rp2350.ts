import { IRPChip } from '../rpchip';
import { DMATimer, DMA_TIMER_EVERY_CYCLE, TREQ_PERMANENT, TREQ_TIMER0 } from './dma_timer';
import { BasePeripheral, Peripheral } from './peripheral';
import { dmaTransferCycles } from './dma_bus';
import { AlarmCallback, IAlarm } from '../clock/clock';
import { SaveStateStream } from '../utils/save-state';
import { Float64 } from '../utils/types';

export enum DREQChannel2350 {
  DREQ_PIO0_TX0,
  DREQ_PIO0_TX1,
  DREQ_PIO0_TX2,
  DREQ_PIO0_TX3,
  DREQ_PIO0_RX0,
  DREQ_PIO0_RX1,
  DREQ_PIO0_RX2,
  DREQ_PIO0_RX3,
  DREQ_PIO1_TX0,
  DREQ_PIO1_TX1,
  DREQ_PIO1_TX2,
  DREQ_PIO1_TX3,
  DREQ_PIO1_RX0,
  DREQ_PIO1_RX1,
  DREQ_PIO1_RX2,
  DREQ_PIO1_RX3,
  DREQ_PIO2_TX0,
  DREQ_PIO2_TX1,
  DREQ_PIO2_TX2,
  DREQ_PIO2_TX3,
  DREQ_PIO2_RX0,
  DREQ_PIO2_RX1,
  DREQ_PIO2_RX2,
  DREQ_PIO2_RX3,
  DREQ_SPI0_TX,
  DREQ_SPI0_RX,
  DREQ_SPI1_TX,
  DREQ_SPI1_RX,
  DREQ_UART0_TX,
  DREQ_UART0_RX,
  DREQ_UART1_TX,
  DREQ_UART1_RX,
  DREQ_PWM_WRAP0,
  DREQ_PWM_WRAP1,
  DREQ_PWM_WRAP2,
  DREQ_PWM_WRAP3,
  DREQ_PWM_WRAP4,
  DREQ_PWM_WRAP5,
  DREQ_PWM_WRAP6,
  DREQ_PWM_WRAP7,
  DREQ_PWM_WRAP8,
  DREQ_PWM_WRAP9,
  DREQ_PWM_WRAP10,
  DREQ_PWM_WRAP11,
  DREQ_I2C0_TX,
  DREQ_I2C0_RX,
  DREQ_I2C1_TX,
  DREQ_I2C1_RX,
  DREQ_ADC,
  DREQ_XIP_STREAM,
  DREQ_XIP_QMITX,
  DREQ_XIP_QMIRX,
  DREQ_HSTX,
  DREQ_CORESIGHT,
  DREQ_SHA256,
  DREQ_MAX,
}

const CHANNEL_COUNT = 16;
const REGISTERS_SIZE_PER_CHANNEL = 0x40;
const DEBUG_REGISTER_START = 0x800;

// Per-channel registers
const CHn_READ_ADDR = 0x000; // DMA Channel n Read Address pointer
const CHn_WRITE_ADDR = 0x004; // DMA Channel n Write Address pointer
const CHn_TRANS_COUNT = 0x008; // DMA Channel n Transfer Count
const CHn_CTRL_TRIG = 0x00c; // DMA Channel n Control and Status
const CHn_AL1_CTRL = 0x010; // Alias for channel n CTRL register
const CHn_AL1_READ_ADDR = 0x014; // Alias for channel n READ_ADDR register
const CHn_AL1_WRITE_ADDR = 0x018; // Alias for channel n WRITE_ADDR register
const CHn_AL1_TRANS_COUNT_TRIG = 0x01c; // Alias for channel n TRANS_COUNT register
const CHn_AL2_CTRL = 0x020; // Alias for channel n CTRL register
const CHn_AL2_TRANS_COUNT = 0x024; // Alias for channel n TRANS_COUNT register
const CHn_AL2_READ_ADDR = 0x028; // Alias for channel n READ_ADDR register
const CHn_AL2_WRITE_ADDR_TRIG = 0x02c; // Alias for channel n WRITE_ADDR register
const CHn_AL3_CTRL = 0x030; // Alias for channel n CTRL register
const CHn_AL3_WRITE_ADDR = 0x034; // Alias for channel n WRITE_ADDR register
const CHn_AL3_TRANS_COUNT = 0x038; // Alias for channel n TRANS_COUNT register
const CHn_AL3_READ_ADDR_TRIG = 0x03c; // Alias for channel n READ_ADDR register
const CHn_DBG_CTDREQ = 0x800;
const CHn_DBG_TCR = 0x804;

// General DMA registers
const INTR = 0x400; // Interrupt Status (raw)
const INTE0 = 0x404; // Interrupt Enables for IRQ 0
const INTF0 = 0x408; // Force Interrupts
const INTS0 = 0x40c; // Interrupt Status for IRQ 0
const INTE1 = 0x414; // Interrupt Enables for IRQ 1
const INTF1 = 0x418; // Force Interrupts for IRQ 1
const INTS1 = 0x41c; // Interrupt Status (masked) for IRQ 1
const INTE2 = 0x424; // Interrupt Enables for IRQ 2
const INTF2 = 0x428; // Force Interrupts for IRQ 2
const INTS2 = 0x42c; // Interrupt Status (masked) for IRQ 2
const INTE3 = 0x434; // Interrupt Enables for IRQ 3
const INTF3 = 0x438; // Force Interrupts for IRQ 3
const INTS3 = 0x43c; // Interrupt Status (masked) for IRQ 3
const TIMER0 = 0x440; // Pacing (X/Y) Fractional Timer
const TIMER1 = 0x444; // Pacing (X/Y) Fractional Timer
const TIMER2 = 0x448; // Pacing (X/Y) Fractional Timer
const TIMER3 = 0x44c; // Pacing (X/Y) Fractional Timer
const MULTI_CHAN_TRIGGER = 0x450; // Trigger one or more channels simultaneously
const SNIFF_CTRL = 0x454; // Sniffer Control
const SNIFF_DATA = 0x458; // Data accumulator for sniff hardware
const FIFO_LEVELS = 0x460; // Debug RAF, WAF, TDF levels
const CHAN_ABORT = 0x464; // Abort an in-progress transfer sequence on one or more channels
const N_CHANNELS = 0x468;

// CHn_CTRL_TRIG bits
const AHB_ERROR = 1 << 31;
const READ_ERROR = 1 << 30;
const WRITE_ERROR = 1 << 29;
const BUSY = 1 << 26;
const SNIFF_EN = 1 << 25;
const BSWAP = 1 << 24;
const IRQ_QUIET = 1 << 23;
const TREQ_SEL_MASK = 0x3f;
const TREQ_SEL_SHIFT = 17;
const CHAIN_TO_MASK = 0xf;
const CHAIN_TO_SHIFT = 13;
const RING_SEL = 1 << 12;
const RING_SIZE_MASK = 0xf;
const RING_SIZE_SHIFT = 8;
const INCR_WRITE_REV = 1 << 7;
const INCR_WRITE = 1 << 6;
const INCR_READ_REV = 1 << 5;
const INCR_READ = 1 << 4;
const DATA_SIZE_MASK = 0x3;
const DATA_SIZE_SHIFT = 2;
const HIGH_PRIORITY = 1 << 1;
const EN = 1 << 0;
// Timing, fitted to an RP2350A (test/dma_timing). The channels share one engine that moves
// a 32-bit word per cycle; start-up and channel switches cost extra cycles.
/** Cycles from a trigger write to the first transfer. */
const DMA_START_CYCLES = 4;
/** Cycles from the trigger of a channel with a transfer count of 0 to its completion. */
const DMA_EMPTY_CYCLES = 2;
/** DBG_CTDREQ is a 6-bit counter that stops at its maximum. */
const DMA_MAX_REQUESTS = 63;
/** Cycles from a finished sequence to the first transfer of the channel chained to it. */
const DMA_CHAIN_CYCLES = 4;
/** The same for a channel that triggers itself. */
const DMA_SELF_TRIGGER_CYCLES = 5;
/** Cycles from CHAN_ABORT to the end of a sequence that waits, or that is moving data. They
 * end in the middle of a cycle, so rounding can't move an access to the other side. */
const DMA_ABORT_CYCLES = 2.5;
const DMA_ABORT_MOVING_CYCLES = 9.5;
/** Extra cycles for each transfer of channels that alternate every transfer, within SRAM. */
const DMA_SWITCH_CYCLES = 0.4;
/** Consecutive channel changes after which alternation costs DMA_SWITCH_CYCLES. */
const DMA_SWITCH_RUN = 3;
/** Delay, after the other channel is ready, of a transfer that gives way to it. */
const DMA_DEFER_NANOS = 0.001;
/**
 * Times closer than this count as equal. Times are sums of fractional cycle lengths, so
 * two events in the same cycle can differ by rounding, and that difference depends on
 * the absolute time; comparing with this margin keeps the outcome independent of it.
 */
const DMA_TIME_EPSILON = 0.0001;
/** Extra cycles, within SRAM, for a read or write that hits the same 32-bit word as the
 * channel's previous one (narrow transfers, a constant read address). */
const DMA_SAME_WORD_CYCLES = 0.65;
const CHn_CTRL_TRIG_WRITE_MASK = 0xffffff;
const CHn_CTRL_TRIG_WC_MASK = READ_ERROR | WRITE_ERROR;

// Which transfer function fire() uses — resolved once when CTRL is written
// (matching real hardware, which captures it then rather than re-checking
// BSWAP on every fire()).
enum TransferKind {
  Direct8,
  Direct16,
  Swap16,
  Direct32,
  Swap32,
}

/** The first channel of a set after `last` (-1 for none), starting over at the end; as a bit. */
function nextInTurn(channels: number, last: number): number {
  const above = (channels >>> (last + 1)) << (last + 1);
  return above ? above & -above : channels & -channels;
}

/** Cycles from a trigger to the first request that the source sends again. */
const DMA_HANDSHAKE_CYCLES = 2;

/**
 * Whether a source sends requests per event, which each channel counts until it uses them.
 * A channel doesn't wait for the permanent request, so that one is left out here.
 * The other DREQs are levels that a peripheral holds while its FIFO has data or room.
 */
function countsRequests2350(treq: number): boolean {
  return (
    treq <= DREQChannel2350.DREQ_SPI1_RX ||
    (treq >= DREQChannel2350.DREQ_PWM_WRAP0 && treq <= DREQChannel2350.DREQ_PWM_WRAP11) ||
    treq === DREQChannel2350.DREQ_ADC ||
    treq === DREQChannel2350.DREQ_XIP_STREAM ||
    treq === DREQChannel2350.DREQ_XIP_QMITX ||
    treq === DREQChannel2350.DREQ_XIP_QMIRX ||
    treq === DREQChannel2350.DREQ_HSTX ||
    treq === DREQChannel2350.DREQ_SHA256 ||
    (treq >= TREQ_TIMER0 && treq < TREQ_PERMANENT)
  );
}

/** Address change per transfer: INCR counts up (down with REV); REV alone counts up by twice the size. */
function addressStep(incr: number, rev: number, dataSize: number): number {
  if (incr) return rev ? -dataSize : dataSize;
  return rev ? dataSize * 2 : 0;
}

/** Adds step to addr; with a ring mask only the address bits inside the ring change. */
function nextAddress(addr: number, step: number, ringMask: number): number {
  if (ringMask) {
    return ((addr & ~ringMask) | ((addr + step) & ringMask)) >>> 0;
  }
  return (addr + step) >>> 0;
}

export class RP2350DMAChannel<ChipType extends IRPChip = IRPChip> implements AlarmCallback {
  private ctrl = 0;
  private readAddr = 0;
  private writeAddr = 0;
  private transCount = 0;
  /** Requests not used by a transfer yet (DBG_CTDREQ), for sources that send them per event. */
  private dreqCounter = 0;
  /** Ticks of the selected timer that dreqCounter includes. */
  private ticksTaken: Float64 = 0;
  private transCountReload = 0;
  private transMode = 0;
  private treqValue = 0;
  private dataSize = 1;
  private transferKind = TransferKind.Direct8;
  private chainTo = 0;
  private ringMask = 0;
  private transferAlarm: IAlarm;
  // Timing state, in nanoseconds of simulated time
  /** No transfer before this time (start-up latency). */
  private earliest: Float64 = 0;
  /** When the channel's next transfer is ready, before waiting for the engine. */
  private readyAt: Float64 = 0;
  private lastReadWord = -1;
  private lastWriteWord = -1;
  /** A transfer is scheduled (waiting for its time or for the engine). */
  private pending = false;
  /** CHAN_ABORT was written and the sequence has not ended yet. */
  aborting = false;
  /** When it ends, in nanoseconds of simulated time. */
  private abortEnd: Float64 = 0;
  /** The channel was triggered in the last cycle of the abort. */
  private abortTrigger = false;

  constructor(readonly dma: RP2350DMA, readonly rpchip: ChipType, readonly index: number) {
    this.transferAlarm = rpchip.clock.createAlarm(this);
    this.reset();
  }

  start(latencyCycles: number = DMA_START_CYCLES) {
    if (!(this.ctrl & EN)) return;
    if (this.ctrl & BUSY) {
      const lastCycle: Float64 = this.abortEnd - this.dma.cycleNanos() - DMA_TIME_EPSILON;
      if (this.aborting && this.rpchip.clock.getNanos() >= lastCycle) this.abortTrigger = true;
      return;
    }
    this.begin(latencyCycles);
  }

  private begin(latencyCycles: number) {
    this.ctrl |= BUSY;
    this.transCount = this.transCountReload;
    this.setRequests(this.dma.handshake(this));
    this.earliest = this.rpchip.clock.getNanos() + latencyCycles * this.dma.cycleNanos();
    this.lastReadWord = -1;
    this.lastWriteWord = -1;
    if (this.ctrl & EN) this.scheduleTransfer();
  }

  /** Takes the ticks of the selected timer since the last look at it as requests. */
  countTicks() {
    const ticks: Float64 = this.dma.timerTicks(this.treqValue);
    const count: Float64 = this.dreqCounter + (ticks - this.ticksTaken);
    this.dreqCounter = Math.max(0, Math.min(count, DMA_MAX_REQUESTS));
    this.ticksTaken = ticks;
  }

  /** Uses one request for a transfer; returns whether there is one. */
  private takeRequest(): boolean {
    if (this.treqValue === TREQ_PERMANENT) {
      this.ticksTaken++; // always there, so this needs no look at the time
      return true;
    }
    if (!countsRequests2350(this.treqValue)) return true;
    if (this.dreqCounter === 0 && this.treqValue >= TREQ_TIMER0) this.countTicks();
    if (this.dreqCounter === 0) return false;
    this.dreqCounter--;
    return true;
  }

  /** Starts to count requests again, with `count` of them. */
  private setRequests(count: number) {
    if (this.treqValue >= TREQ_TIMER0) this.countTicks();
    this.dreqCounter = count;
  }

  /** The register of the timer this channel selects is written. */
  timerRestarted() {
    this.ticksTaken = 0;
    if (this.waiting) this.scheduleTransfer();
  }

  /** Selects the source of the requests; the channel keeps the ones it has. */
  private selectRequests(treq: number) {
    if (treq === this.treqValue) return;
    if (this.treqValue >= TREQ_TIMER0) this.countTicks();
    this.treqValue = treq;
    if (treq >= TREQ_TIMER0) this.ticksTaken = this.dma.timerTicks(treq);
  }

  /** Takes requests from a source that sends them per event, whether or not the channel runs. */
  request(count: number) {
    // Idle channels get here often: at reset, all of them select the TX FIFO of PIO0
    if (this.dreqCounter >= DMA_MAX_REQUESTS) return;
    // Requests arrive one per cycle: a channel that waits for them uses the first ones meanwhile
    const limit = this.active && this.dreqCounter === 0 ? DMA_MAX_REQUESTS + 1 : DMA_MAX_REQUESTS;
    this.dreqCounter += count;
    if (this.dreqCounter > limit) this.dreqCounter = limit;
    if (this.waiting && !this.pending) {
      this.scheduleTransfer();
    }
  }

  get highPriority() {
    return (this.ctrl & HIGH_PRIORITY) !== 0;
  }

  get pendingAt(): Float64 {
    return this.readyAt;
  }

  get isPending() {
    return this.pending && this.active;
  }

  /** Running, with transfers left to make. */
  get waiting(): boolean {
    return (this.ctrl & EN) !== 0 && (this.ctrl & BUSY) !== 0 && this.transCount > 0;
  }

  get treq() {
    return this.treqValue;
  }

  get active() {
    return this.ctrl & EN && this.ctrl & BUSY;
  }

  transfer8() {
    const { rpchip } = this;
    rpchip.writeUint8(this.writeAddr, rpchip.readUint8(this.readAddr));
  }

  transfer16() {
    const { rpchip } = this;
    rpchip.writeUint16(this.writeAddr, rpchip.readUint16(this.readAddr));
  }

  transferSwap16() {
    const { rpchip } = this;
    const input = rpchip.readUint16(this.readAddr);
    rpchip.writeUint16(this.writeAddr, ((input & 0xff) << 8) | (input >> 8));
  }

  transfer32() {
    const { rpchip } = this;
    rpchip.writeUint32(this.writeAddr, rpchip.readUint32(this.readAddr));
  }

  transferSwap32() {
    const { rpchip } = this;
    const input = rpchip.readUint32(this.readAddr);
    rpchip.writeUint32(
      this.writeAddr,
      ((input & 0x000000ff) << 24) |
        ((input & 0x0000ff00) << 8) |
        ((input & 0x00ff0000) >> 8) |
        ((input >> 24) & 0xff)
    );
  }

  fire() {
    const { ctrl, dataSize, ringMask, dma } = this;
    const now = this.rpchip.clock.getNanos();
    const cycleNanos = dma.cycleNanos();
    this.pending = false;
    if (this.aborting) {
      this.finishAbort();
      return;
    }
    if (this.transCount === 0) {
      this.finish();
      return;
    }
    if (dma.engineFree > now + DMA_TIME_EPSILON) {
      // The engine is moving another channel's data
      this.pending = true;
      this.transferAlarm.schedule(dma.engineFree - now);
      return;
    }
    const deferUntil = dma.deferralTime(this, now);
    if (deferUntil >= 0) {
      // Retry just after the other channel's transfer has had its turn
      this.pending = true;
      this.transferAlarm.schedule((deferUntil > now ? deferUntil - now : 0) + DMA_DEFER_NANOS);
      return;
    }
    if (!this.takeRequest()) {
      // The request was cleared, or the source changed, while the transfer was waiting
      this.scheduleTransfer();
      return;
    }
    let cycles: Float64 = dmaTransferCycles(this.readAddr, this.writeAddr);
    const withinSram = this.readAddr >>> 28 === 2 && this.writeAddr >>> 28 === 2;
    const readWord = this.readAddr >>> 2;
    const writeWord = this.writeAddr >>> 2;
    if (withinSram) {
      if (readWord === this.lastReadWord) cycles += DMA_SAME_WORD_CYCLES;
      if (writeWord === this.lastWriteWord) cycles += DMA_SAME_WORD_CYCLES;
    }
    this.lastReadWord = readWord;
    this.lastWriteWord = writeWord;
    if (dma.lastChannel >= 0 && now - dma.engineFree <= cycleNanos + DMA_TIME_EPSILON) {
      if (dma.lastChannel !== this.index) {
        dma.switchRun++;
        if (withinSram && dma.switchRun >= DMA_SWITCH_RUN) cycles += DMA_SWITCH_CYCLES;
      } else {
        dma.switchRun = 0;
      }
    } else {
      dma.switchRun = 0;
    }
    if (ctrl & HIGH_PRIORITY) {
      dma.lastHighPriority = this.index;
    } else {
      dma.lastHighPriority = -1;
      dma.lastNormal = this.index;
    }
    // The channel can write to its own registers, or cause a request
    if (this.transMode !== 0xf) this.transCount--;
    this.rpchip.takeXipStall();
    switch (this.transferKind) {
      case TransferKind.Direct16:
        this.transfer16();
        break;
      case TransferKind.Swap16:
        this.transferSwap16();
        break;
      case TransferKind.Direct32:
        this.transfer32();
        break;
      case TransferKind.Swap32:
        this.transferSwap32();
        break;
      default:
        this.transfer8();
    }
    // Hardware (checked on an RP2350A): INCR with REV counts down by the transfer size, REV
    // alone counts up by twice the transfer size, and a ring wraps in both directions.
    const readStep = addressStep(ctrl & INCR_READ, ctrl & INCR_READ_REV, dataSize);
    if (readStep !== 0) {
      this.readAddr = nextAddress(this.readAddr, readStep, ctrl & RING_SEL ? 0 : ringMask);
    }
    const writeStep = addressStep(ctrl & INCR_WRITE, ctrl & INCR_WRITE_REV, dataSize);
    if (writeStep !== 0) {
      this.writeAddr = nextAddress(this.writeAddr, writeStep, ctrl & RING_SEL ? ringMask : 0);
    }
    cycles += this.rpchip.takeXipStall();
    dma.lastChannel = this.index;
    dma.engineFree = now + cycles * cycleNanos;
    if (this.aborting || !(this.ctrl & BUSY)) return; // the transfer aborted the sequence
    if (this.transCount > 0) {
      if (this.waiting) this.scheduleTransfer();
    } else if (cycles > 1) {
      // Stays busy until the bus has taken the last write
      this.transferAlarm.schedule((cycles - 1) * cycleNanos);
    } else {
      this.finish();
    }
  }

  /** Ends a transfer sequence: interrupt, chained channel, and the next round in self-trigger mode. */
  private finish() {
    if (!(this.ctrl & IRQ_QUIET)) {
      this.dma.intRaw |= 1 << this.index;
      this.dma.checkInterrupts();
    }
    this.chain();
    if (this.transMode === 1) {
      this.begin(DMA_SELF_TRIGGER_CYCLES);
    } else {
      this.ctrl &= ~BUSY;
    }
  }

  /** Triggers the chained channel, if there is one; returns whether it did. */
  private chain(): boolean {
    // Hardware tells the end of a sequence by the channel that made the last write. So one
    // without transfers (RP2350-E8) or with an abort (E5) chains only if this channel did.
    if (this.chainTo === this.index || this.dma.lastWriter !== this.index) return false;
    // `chainTo` is masked to CHAIN_TO_MASK (0-15) and `channels` is a full
    // Array(CHANNEL_COUNT === 16), so this index is always valid — no `?.`
    // needed (which cts2c can't transpile anyway).
    this.dma.channels[this.chainTo].start(DMA_CHAIN_CYCLES);
    return true;
  }

  scheduleTransfer() {
    const now = this.rpchip.clock.getNanos();
    if (this.transCount === 0) {
      // Nothing to move, so neither the DREQ nor the engine matters
      this.pending = false;
      this.transferAlarm.schedule(DMA_EMPTY_CYCLES * this.dma.cycleNanos());
      return;
    }
    let when: Float64 = this.earliest > now ? this.earliest : now;
    if (countsRequests2350(this.treqValue)) {
      if (this.dreqCounter === 0) {
        this.pending = false;
        if (this.treqValue < TREQ_TIMER0) return;
        const timer = this.dma.timers[this.treqValue - TREQ_TIMER0];
        const tickAt: Float64 = timer.timeOf(this.ticksTaken + 1, this.dma.cycleNanos());
        if (tickAt < 0) return;
        if (tickAt > when) when = tickAt;
      }
    } else if (
      // treqValue can also name the permanent request or nothing: no DREQ channel, and
      // past the end of dreq[] (a harmless undefined in JS, an overread in C).
      this.treqValue !== TREQ_PERMANENT &&
      !(this.treqValue < DREQChannel2350.DREQ_MAX && this.dma.dreq[this.treqValue])
    ) {
      this.pending = false;
      return;
    }
    this.readyAt = when;
    if (this.dma.engineFree > when) when = this.dma.engineFree;
    this.pending = true;
    this.transferAlarm.schedule(when - now);
  }

  /** Starts to end the sequence early. An idle channel ignores it. */
  abort() {
    if (!(this.ctrl & BUSY) || this.aborting) return;
    const cycleNanos = this.dma.cycleNanos();
    const now = this.rpchip.clock.getNanos();
    const moving = this.transCount === 0 || (this.pending && this.readyAt <= now + cycleNanos);
    const nanos: Float64 = (moving ? DMA_ABORT_MOVING_CYCLES : DMA_ABORT_CYCLES) * cycleNanos;
    this.pending = false;
    this.transCount = 0;
    this.aborting = true;
    this.abortTrigger = false;
    this.abortEnd = now + nanos;
    this.transferAlarm.schedule(nanos);
  }

  /** RP2350-E5: an abort can start the chained channel, whether or not this one is enabled. */
  private finishAbort() {
    this.aborting = false;
    this.ctrl &= ~BUSY;
    if (this.chain()) {
      this.dma.warn(
        `RP2350-E5: aborting DMA channel ${this.index} triggers channel ${this.chainTo} (CHAIN_TO)`
      );
    }
    if (this.abortTrigger) {
      this.abortTrigger = false;
      this.dma.warn(
        `RP2350-E5: DMA channel ${this.index} was triggered during its abort and completes at once`
      );
      this.ctrl |= BUSY;
      this.transferAlarm.schedule(this.dma.cycleNanos());
    }
  }

  readUint32(offset: number) {
    switch (offset) {
      case CHn_READ_ADDR:
      case CHn_AL1_READ_ADDR:
      case CHn_AL2_READ_ADDR:
      case CHn_AL3_READ_ADDR_TRIG:
        return this.readAddr;

      case CHn_WRITE_ADDR:
      case CHn_AL1_WRITE_ADDR:
      case CHn_AL2_WRITE_ADDR_TRIG:
      case CHn_AL3_WRITE_ADDR:
        return this.writeAddr;

      case CHn_TRANS_COUNT:
      case CHn_AL1_TRANS_COUNT_TRIG:
      case CHn_AL2_TRANS_COUNT:
      case CHn_AL3_TRANS_COUNT:
        return ((this.transMode << 28) | this.transCount) >>> 0;

      case CHn_CTRL_TRIG:
      case CHn_AL1_CTRL:
      case CHn_AL2_CTRL:
      case CHn_AL3_CTRL:
        return this.ctrl;

      case CHn_DBG_CTDREQ:
        if (this.treqValue >= TREQ_TIMER0) this.countTicks();
        return this.dreqCounter > DMA_MAX_REQUESTS ? DMA_MAX_REQUESTS : this.dreqCounter;

      case CHn_DBG_TCR:
        return this.transCountReload;
    }

    return 0;
  }

  writeUint32(offset: number, value: number) {
    switch (offset) {
      case CHn_READ_ADDR:
      case CHn_AL1_READ_ADDR:
      case CHn_AL2_READ_ADDR:
      case CHn_AL3_READ_ADDR_TRIG:
        this.readAddr = value;
        break;

      case CHn_WRITE_ADDR:
      case CHn_AL1_WRITE_ADDR:
      case CHn_AL2_WRITE_ADDR_TRIG:
      case CHn_AL3_WRITE_ADDR:
        this.writeAddr = value;
        break;

      case CHn_TRANS_COUNT:
      case CHn_AL1_TRANS_COUNT_TRIG:
      case CHn_AL2_TRANS_COUNT:
      case CHn_AL3_TRANS_COUNT:
        this.transCountReload = value & 0x0fffffff;
        this.transMode = value >>> 28;
        break;

      case CHn_CTRL_TRIG:
      case CHn_AL1_CTRL:
      case CHn_AL2_CTRL:
      case CHn_AL3_CTRL: {
        this.ctrl = (this.ctrl & ~CHn_CTRL_TRIG_WRITE_MASK) | (value & CHn_CTRL_TRIG_WRITE_MASK);
        this.ctrl &= ~(value & CHn_CTRL_TRIG_WC_MASK); // Handle write-clear (WC) bits
        this.selectRequests((this.ctrl >> TREQ_SEL_SHIFT) & TREQ_SEL_MASK);
        this.chainTo = (this.ctrl >> CHAIN_TO_SHIFT) & CHAIN_TO_MASK;
        const ringSize = (this.ctrl >> RING_SIZE_SHIFT) & RING_SIZE_MASK;
        this.ringMask = ringSize ? (1 << ringSize) - 1 : 0;
        switch ((this.ctrl >> DATA_SIZE_SHIFT) & DATA_SIZE_MASK) {
          case 1:
            this.dataSize = 2;
            this.transferKind = this.ctrl & BSWAP ? TransferKind.Swap16 : TransferKind.Direct16;
            break;
          case 2:
            this.dataSize = 4;
            this.transferKind = this.ctrl & BSWAP ? TransferKind.Swap32 : TransferKind.Direct32;
            break;
          case 0:
          default:
            this.dataSize = 1;
            this.transferKind = TransferKind.Direct8;
        }
        // Without transfers left, the end of the sequence no longer depends on CTRL
        if (this.waiting) {
          this.scheduleTransfer();
        } else if (this.transCount > 0) {
          this.pending = false;
          this.transferAlarm.cancel();
        }
        break;
      }

      case CHn_DBG_CTDREQ:
        this.setRequests(0);
        break;
    }

    if (
      offset === CHn_AL3_READ_ADDR_TRIG ||
      offset === CHn_AL2_WRITE_ADDR_TRIG ||
      offset === CHn_AL1_TRANS_COUNT_TRIG ||
      offset === CHn_CTRL_TRIG
    ) {
      if (value) {
        this.start();
      } else if (this.ctrl & IRQ_QUIET) {
        // Null trigger interrupts
        this.dma.intRaw |= 1 << this.index;
        this.dma.checkInterrupts();
      }
    }
  }

  reset() {
    this.transferAlarm.cancel();
    this.pending = false;
    this.aborting = false;
    this.abortEnd = 0;
    this.abortTrigger = false;
    this.ctrl = 0;
    this.readAddr = 0;
    this.writeAddr = 0;
    this.transCount = 0;
    this.dreqCounter = 0;
    this.ticksTaken = 0;
    this.transCountReload = 0;
    this.transMode = 0;
    this.treqValue = 0;
    this.dataSize = 1;
    this.transferKind = TransferKind.Direct8;
    this.chainTo = 0;
    this.ringMask = 0;
    this.earliest = 0;
    this.readyAt = 0;
    this.lastReadWord = -1;
    this.lastWriteWord = -1;
  }

  transferState(s: SaveStateStream) {
    this.ctrl = s.i32(this.ctrl);
    this.readAddr = s.i32(this.readAddr);
    this.writeAddr = s.i32(this.writeAddr);
    this.transCount = s.i32(this.transCount);
    this.dreqCounter = s.i32(this.dreqCounter);
    this.ticksTaken = s.f64(this.ticksTaken);
    this.transCountReload = s.i32(this.transCountReload);
    this.transMode = s.i32(this.transMode);
    this.treqValue = s.i32(this.treqValue);
    this.dataSize = s.i32(this.dataSize);
    this.transferKind = s.i32(this.transferKind) as TransferKind;
    this.chainTo = s.i32(this.chainTo);
    this.ringMask = s.i32(this.ringMask);
    this.earliest = s.f64(this.earliest);
    this.readyAt = s.f64(this.readyAt);
    this.lastReadWord = s.i32(this.lastReadWord);
    this.lastWriteWord = s.i32(this.lastWriteWord);
    this.pending = s.bool(this.pending);
    this.aborting = s.bool(this.aborting);
    this.abortEnd = s.f64(this.abortEnd);
    this.abortTrigger = s.bool(this.abortTrigger);
  }
}

export class RP2350DMA<ChipType extends IRPChip = IRPChip>
  extends BasePeripheral<ChipType>
  implements Peripheral
{
  readonly channels: Array<RP2350DMAChannel> = Array(CHANNEL_COUNT)
    .fill(0)
    .map((v, i) => new RP2350DMAChannel(this, this.rpchip, i));

  intRaw = 0;
  private intEnable = [0, 0, 0, 0];
  private intForce = [0, 0, 0, 0];
  /** The four pacing timers, and one for the permanent request. */
  readonly timers = [
    new DMATimer(0),
    new DMATimer(0),
    new DMATimer(0),
    new DMATimer(0),
    new DMATimer(DMA_TIMER_EVERY_CYCLE),
  ];

  readonly dreq: boolean[] = Array(DREQChannel2350.DREQ_MAX);

  /** When the shared transfer engine is free again, in nanoseconds of simulated time. */
  engineFree: Float64 = 0;
  /** The channel that made the last transfer, or -1. */
  lastChannel = -1;
  /** Consecutive transfers that were on a different channel than the one before. */
  switchRun = 0;
  /** The channel that made the last transfer of the round of high priority ones, or -1. */
  lastHighPriority = -1;
  /** The normal priority channel that made the last transfer, or -1. */
  lastNormal = -1;

  /** The source that answered a trigger last, and when it has sent its requests. */
  private handshakeTreq = -1;
  private handshakeEnd: Float64 = 0;

  constructor(readonly rpchip: ChipType, name: string, readonly dma_irq_base: number) {
    super(rpchip, name);
  }

  /**
   * Resets the block. The DREQ levels stay: they belong to the peripherals that drive them.
   */
  reset() {
    for (const channel of this.channels) {
      channel.reset();
    }
    this.intRaw = 0;
    for (let i = 0; i < 4; i++) {
      this.intEnable[i] = 0;
      this.intForce[i] = 0;
    }
    for (let i = 0; i < 4; i++) {
      this.timers[i].write(0, 0, 0);
    }
    this.handshakeTreq = -1;
    this.handshakeEnd = 0;
    this.engineFree = 0;
    this.lastChannel = -1;
    this.switchRun = 0;
    this.lastHighPriority = -1;
    this.lastNormal = -1;
    this.checkInterrupts();
  }

  /** The channel that counts as the last one to write; channel 0 after a reset. */
  get lastWriter() {
    return this.lastChannel < 0 ? 0 : this.lastChannel;
  }

  cycleNanos(): Float64 {
    return 1e9 / this.rpchip.clkSys;
  }

  /**
   * When `channel` has to give way at `now`, the time at which the transfer that goes first is
   * ready; otherwise -1.
   *
   * Checked on an RP2350A with all sets of high priority channels: a round
   * has one transfer of each high priority channel in ascending order, and then a slot for a
   * single normal channel, which passes unused if there is none. There is no slot if the last
   * channel of the round is channel 0 or the one below it wants to transfer as well, so these
   * can keep the normal channels from transferring at all. The normal channels take turns.
   */
  deferralTime(channel: RP2350DMAChannel, now: Float64): Float64 {
    const cycleNanos: Float64 = this.cycleNanos();
    const limit: Float64 = now + DMA_TIME_EPSILON;
    let high = 0;
    let normal = 0;
    for (const other of this.channels) {
      if (other.index === channel.index || (other.isPending && other.pendingAt <= limit)) {
        if (other.highPriority) high |= 1 << other.index;
        else normal |= 1 << other.index;
      }
    }
    const last = this.lastHighPriority;
    let next = nextInTurn(high || normal, high ? last : this.lastNormal);
    if (high && last > 0 && next <= 1 << last && !(high & (1 << (last - 1)))) {
      const slotEnd: Float64 = this.engineFree + cycleNanos;
      if (now < slotEnd - DMA_TIME_EPSILON) {
        if (!normal) return slotEnd;
        next = nextInTurn(normal, this.lastNormal);
      }
    }
    if (next & (1 << channel.index)) return -1;
    return this.channels[31 - Math.clz32(next)].pendingAt;
  }

  intStatus(intNum: number) {
    return (this.intRaw & this.intEnable[intNum]) | this.intForce[intNum];
  }

  intNumFromOffset(offset: number) {
    return ((offset - INTE0) / (INTE1 - INTE0)) >>> 0;
  }

  readUint32(offset: number) {
    if (offset % DEBUG_REGISTER_START < CHANNEL_COUNT * REGISTERS_SIZE_PER_CHANNEL) {
      // this handles both the normal CHn registers (starting at 0x0) as well as the CHn_DBG registers (starting at DEBUG_REGISTER_START)
      const channelIndex = ((offset % DEBUG_REGISTER_START) / REGISTERS_SIZE_PER_CHANNEL) >>> 0;
      return this.channels[channelIndex].readUint32(
        offset & (DEBUG_REGISTER_START | (REGISTERS_SIZE_PER_CHANNEL - 1))
      );
    }
    switch (offset) {
      case TIMER0:
      case TIMER1:
      case TIMER2:
      case TIMER3:
        return this.timers[(offset - TIMER0) >> 2].register;
      case INTR:
        return this.intRaw;
      case INTE0:
      case INTE1:
      case INTE2:
      case INTE3:
        return this.intEnable[this.intNumFromOffset(offset)];
      case INTF0:
      case INTF1:
      case INTF2:
      case INTF3:
        return this.intForce[this.intNumFromOffset(offset)];
      case INTS0:
      case INTS1:
      case INTS2:
      case INTS3:
        return this.intStatus(this.intNumFromOffset(offset));
      case CHAN_ABORT: {
        let aborting = 0;
        for (const chan of this.channels) {
          if (chan.aborting) aborting |= 1 << chan.index;
        }
        return aborting;
      }
      case N_CHANNELS:
        return this.channels.length;
    }
    return super.readUint32(offset);
  }

  writeUint32(offset: number, value: number) {
    if (offset % DEBUG_REGISTER_START < CHANNEL_COUNT * REGISTERS_SIZE_PER_CHANNEL) {
      // this handles both the normal CHn registers (starting at 0x0) as well as the CHn_DBG registers (starting at DEBUG_REGISTER_START)
      const channelIndex = ((offset % DEBUG_REGISTER_START) / REGISTERS_SIZE_PER_CHANNEL) >>> 0;
      this.channels[channelIndex].writeUint32(
        offset & (DEBUG_REGISTER_START | (REGISTERS_SIZE_PER_CHANNEL - 1)),
        value
      );
      return;
    }
    switch (offset) {
      case TIMER0:
      case TIMER1:
      case TIMER2:
      case TIMER3:
        this.writeTimer((offset - TIMER0) >> 2, value);
        return;
      case INTR:
      case INTS0:
      case INTS1:
      case INTS2:
      case INTS3:
        this.intRaw &= ~this.rawWriteValue;
        this.checkInterrupts();
        return;
      case INTE0:
      case INTE1:
      case INTE2:
      case INTE3:
        this.intEnable[this.intNumFromOffset(offset)] = value & 0xffff;
        this.checkInterrupts();
        return;
      case INTF0:
      case INTF1:
      case INTF2:
      case INTF3:
        this.intForce[this.intNumFromOffset(offset)] = value & 0xffff;
        this.checkInterrupts();
        return;
      case MULTI_CHAN_TRIGGER:
        for (const chan of this.channels) {
          if (value & (1 << chan.index)) {
            chan.start();
          }
        }
        return;
      case CHAN_ABORT:
        for (const chan of this.channels) {
          if (value & (1 << chan.index)) {
            chan.abort();
          }
        }
        return;
      default:
        super.writeUint32(offset, value);
    }
  }

  setDREQ(dreqChannel: DREQChannel2350) {
    const { dreq } = this;
    if (!dreq[dreqChannel]) {
      dreq[dreqChannel] = true;
      for (const channel of this.channels) {
        if (channel.treq === dreqChannel && channel.waiting) {
          channel.scheduleTransfer();
        }
      }
    }
  }

  /**
   * On a trigger, the source of the channel sends what it asks for at present, which replaces
   * the requests the channel had. The other channels that select the source receive it as
   * well, unless this one interrupts the answer to an earlier trigger.
   */
  handshake(channel: RP2350DMAChannel): number {
    const { treq } = channel;
    const count = this.rpchip.dma_restartRequests(treq);
    if (count > 0) {
      const now = this.rpchip.clock.getNanos();
      if (treq !== this.handshakeTreq || now >= this.handshakeEnd) {
        for (const other of this.channels) {
          if (other.index !== channel.index && other.treq === treq) other.request(count);
        }
      }
      this.handshakeTreq = treq;
      this.handshakeEnd = now + ((DMA_HANDSHAKE_CYCLES + count) * 1e9) / this.rpchip.clkSys;
    }
    return count;
  }

  /** Sends requests to every channel that selects this source (see countsRequests2350). */
  requestDREQ(dreqChannel: DREQChannel2350, count: number) {
    for (const channel of this.channels) {
      if (channel.treq === dreqChannel) {
        channel.request(count);
      }
    }
  }

  clearDREQ(dreqChannel: DREQChannel2350) {
    this.dreq[dreqChannel] = false;
  }

  /** Ticks so far of the timer (or permanent request) that a TREQ_SEL value names. */
  timerTicks(treq: number): Float64 {
    const now = this.rpchip.clock.getNanos();
    return this.timers[treq - TREQ_TIMER0].ticksAt(now, this.cycleNanos());
  }

  /** Writes the register of a timer, which starts it over. */
  private writeTimer(index: number, value: number) {
    const treq = TREQ_TIMER0 + index;
    for (const channel of this.channels) {
      if (channel.treq === treq) channel.countTicks();
    }
    this.timers[index].write(value, this.rpchip.clock.getNanos(), this.cycleNanos());
    for (const channel of this.channels) {
      if (channel.treq === treq) channel.timerRestarted();
    }
  }

  clkSysChanged(oldClkSys: number) {
    for (const timer of this.timers) {
      timer.clkSysChanged(this.rpchip.clock.getNanos(), oldClkSys, this.rpchip.clkSys);
    }
  }

  checkInterrupts() {
    this.rpchip.setInterrupt(this.dma_irq_base + 0, !!this.intStatus(0));
    this.rpchip.setInterrupt(this.dma_irq_base + 1, !!this.intStatus(1));
    this.rpchip.setInterrupt(this.dma_irq_base + 2, !!this.intStatus(2));
    this.rpchip.setInterrupt(this.dma_irq_base + 3, !!this.intStatus(3));
  }

  transferState(s: SaveStateStream) {
    this.intRaw = s.i32(this.intRaw);
    for (let i = 0; i < 4; i++) {
      this.intEnable[i] = s.i32(this.intEnable[i]);
      this.intForce[i] = s.i32(this.intForce[i]);
    }
    for (const timer of this.timers) {
      timer.transferState(s);
    }
    this.handshakeTreq = s.i32(this.handshakeTreq);
    this.handshakeEnd = s.f64(this.handshakeEnd);
    this.engineFree = s.f64(this.engineFree);
    this.lastChannel = s.i32(this.lastChannel);
    this.switchRun = s.i32(this.switchRun);
    this.lastHighPriority = s.i32(this.lastHighPriority);
    this.lastNormal = s.i32(this.lastNormal);
    for (let i = 0; i < DREQChannel2350.DREQ_MAX; i++) {
      this.dreq[i] = s.bool(this.dreq[i]);
    }
    for (const channel of this.channels) {
      channel.transferState(s);
    }
  }
}
