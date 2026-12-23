import { IRPChip } from '../rpchip';
import { BasePeripheral, Peripheral } from './peripheral';
import { dmaTransferCycles } from './dma_bus';
import { AlarmCallback, IAlarm } from '../clock/clock';
import { SaveStateStream } from '../utils/save-state';
import { Float64 } from '../utils/types';

export enum DREQChannel {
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
  DREQ_I2C0_TX,
  DREQ_I2C0_RX,
  DREQ_I2C1_TX,
  DREQ_I2C1_RX,
  DREQ_ADC,
  DREQ_XIP_STREAM,
  DREQ_XIP_SSITX,
  DREQ_XIP_SSIRX,
  DREQ_MAX,
}

enum TREQ {
  Timer0 = 0x3b,
  Timer1 = 0x3c,
  Timer2 = 0x3d,
  Timer3 = 0x3e,
  Permanent = 0x3f,
}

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
const CHANNEL_REGISTERS_SIZE = 12 * 0x40;
const CHANNEL_REGISTERS_MASK = 0x83f;

// General DMA registers
const INTR = 0x400; // Interrupt Status (raw)
const INTE0 = 0x404; // Interrupt Enables for IRQ 0
const INTF0 = 0x408; // Force Interrupts
const INTS0 = 0x40c; // Interrupt Status for IRQ 0
const INTE1 = 0x414; // Interrupt Enables for IRQ 1
const INTF1 = 0x418; // Force Interrupts for IRQ 1
const INTS1 = 0x41c; // Interrupt Status (masked) for IRQ 1
const TIMER0 = 0x420; // Pacing (X/Y) Fractional Timer
const TIMER1 = 0x424; // Pacing (X/Y) Fractional Timer
const TIMER2 = 0x428; // Pacing (X/Y) Fractional Timer
const TIMER3 = 0x42c; // Pacing (X/Y) Fractional Timer
const MULTI_CHAN_TRIGGER = 0x430; // Trigger one or more channels simultaneously
const SNIFF_CTRL = 0x434; // Sniffer Control
const SNIFF_DATA = 0x438; // Data accumulator for sniff hardware
const FIFO_LEVELS = 0x440; // Debug RAF, WAF, TDF levels
const CHAN_ABORT = 0x444; // Abort an in-progress transfer sequence on one or more channels
const N_CHANNELS = 0x448;

// CHn_CTRL_TRIG bits
const AHB_ERROR = 1 << 31;
const READ_ERROR = 1 << 30;
const WRITE_ERROR = 1 << 29;
const BUSY = 1 << 24;
const SNIFF_EN = 1 << 23;
const BSWAP = 1 << 22;
const IRQ_QUIET = 1 << 21;
const TREQ_SEL_MASK = 0x3f;
const TREQ_SEL_SHIFT = 15;
const CHAIN_TO_MASK = 0xf;
const CHAIN_TO_SHIFT = 11;
const RING_SEL = 1 << 10;
const RING_SIZE_MASK = 0xf;
const RING_SIZE_SHIFT = 6;
const INCR_WRITE = 1 << 5;
const INCR_READ = 1 << 4;
const DATA_SIZE_MASK = 0x3;
const DATA_SIZE_SHIFT = 2;
const HIGH_PRIORITY = 1 << 1;
const EN = 1 << 0;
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

/** Cycles from the trigger of a channel with a transfer count of 0 to its completion
 * (measured on an RP2350A). */
const DMA_EMPTY_CYCLES = 2;
/** DBG_CTDREQ is a 6-bit counter that stops at its maximum. */
const DMA_MAX_REQUESTS = 63;

/** Cycles from a trigger to the first request that the source sends again. */
const DMA_HANDSHAKE_CYCLES = 2;

/**
 * Whether a source sends requests per event, which each channel counts until it uses them.
 * The other DREQs are levels that a peripheral holds while its FIFO has data or room.
 */
function countsRequests(treq: number): boolean {
  return (
    treq <= DREQChannel.DREQ_SPI1_RX ||
    (treq >= DREQChannel.DREQ_PWM_WRAP0 && treq <= DREQChannel.DREQ_PWM_WRAP7) ||
    treq === DREQChannel.DREQ_ADC
  );
}

export class RPDMAChannel<ChipType extends IRPChip = IRPChip> implements AlarmCallback {
  private ctrl = 0;
  private readAddr = 0;
  private writeAddr = 0;
  private transCount = 0;
  /** Requests not used by a transfer yet (DBG_CTDREQ), for sources that send them per event. */
  private dreqCounter = 0;
  private transCountReload = 0;
  private treqValue = 0;
  private dataSize = 1;
  private transferKind = TransferKind.Direct8;
  private chainTo = 0;
  private ringMask = 0;
  private transferAlarm: IAlarm;
  /** When the channel's latest transfer is over, in nanoseconds of simulated time. */
  private transferEnd: Float64 = 0;

  constructor(readonly dma: RPDMA, readonly rpchip: ChipType, readonly index: number) {
    this.transferAlarm = rpchip.clock.createAlarm(this);
    this.reset();
  }

  start() {
    if (!(this.ctrl & EN) || this.ctrl & BUSY) {
      return;
    }
    this.ctrl |= BUSY;
    this.transCount = this.transCountReload;
    this.dreqCounter = this.dma.handshake(this);
    this.scheduleTransfer();
  }

  /** Takes requests from a source that sends them per event, whether or not the channel runs. */
  request(count: number) {
    // Idle channels get here often: at reset, all of them select the TX FIFO of PIO0
    if (this.dreqCounter >= DMA_MAX_REQUESTS) return;
    const idle = this.dreqCounter === 0;
    // Requests arrive one per cycle: a channel that waits for them uses the first ones meanwhile
    const limit = this.active && this.dreqCounter === 0 ? DMA_MAX_REQUESTS + 1 : DMA_MAX_REQUESTS;
    this.dreqCounter += count;
    if (this.dreqCounter > limit) this.dreqCounter = limit;
    // With earlier requests left, a transfer is already scheduled
    if (this.waiting && idle) {
      this.scheduleTransfer();
    }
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
    const { ctrl, dataSize, ringMask } = this;
    if (this.transCount === 0) {
      this.finish();
      return;
    }
    if (countsRequests(this.treqValue)) {
      // The request can be gone: cleared, or the source changed, while the transfer was waiting
      if (this.dreqCounter === 0) return;
      this.dreqCounter--;
    }
    const cycles = dmaTransferCycles(this.readAddr, this.writeAddr);
    const cycleNanos = 1e9 / this.rpchip.clkSys;
    this.transferEnd = this.rpchip.clock.getNanos() + cycles * cycleNanos;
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
    if (ctrl & INCR_READ) {
      if (ringMask && !(ctrl & RING_SEL)) {
        this.readAddr = (this.readAddr & ~ringMask) | ((this.readAddr + dataSize) & ringMask);
      } else {
        this.readAddr += dataSize;
      }
    }
    if (ctrl & INCR_WRITE) {
      if (ringMask && ctrl & RING_SEL) {
        this.writeAddr = (this.writeAddr & ~ringMask) | ((this.writeAddr + dataSize) & ringMask);
      } else {
        this.writeAddr += dataSize;
      }
    }
    this.transCount--;
    if (this.transCount > 0) {
      this.scheduleTransfer();
    } else if (cycles > 1) {
      // Stays busy until the bus has taken the last write
      this.transferAlarm.schedule((cycles - 1) * cycleNanos);
    } else {
      this.finish();
    }
  }

  /** Ends a transfer sequence: interrupt and chained channel. */
  private finish() {
    this.ctrl &= ~BUSY;
    if (!(this.ctrl & IRQ_QUIET)) {
      this.dma.intRaw |= 1 << this.index;
      this.dma.checkInterrupts();
    }
    // `chainTo` is 4-bit (0-15) but RP2040 has only 12 DMA channels (unlike RP2350,
    // where the mask matches CHANNEL_COUNT) — an explicit length check is needed to
    // no-op out-of-range values. (`?.` can't be used: cts2c can't transpile it.)
    if (this.chainTo !== this.index && this.chainTo < this.dma.channels.length) {
      this.dma.channels[this.chainTo].start();
    }
  }

  scheduleTransfer() {
    if (this.transCount === 0) {
      // Nothing to move, so the DREQ does not matter
      this.transferAlarm.schedule((DMA_EMPTY_CYCLES * 1e9) / this.rpchip.clkSys);
      return;
    }
    const now = this.rpchip.clock.getNanos();
    const busNanos: Float64 = this.transferEnd > now ? this.transferEnd - now : 0;
    if (countsRequests(this.treqValue)) {
      if (this.dreqCounter > 0) this.transferAlarm.schedule(busNanos);
      return;
    }
    // treqValue can also name a timer or the permanent request: no DREQ channel, and
    // past the end of dreq[] (a harmless undefined in JS, an overread in C).
    if (
      (this.treqValue < DREQChannel.DREQ_MAX && this.dma.dreq[this.treqValue]) ||
      this.treqValue === TREQ.Permanent
    ) {
      this.transferAlarm.schedule(busNanos);
    } else {
      const delay: Float64 = this.dma.getTimer(this.treqValue) * 1000;
      if (delay > 0) {
        this.transferAlarm.schedule(delay > busNanos ? delay : busNanos);
      }
    }
  }

  /** Ends the sequence without an interrupt or a chained channel, and clears the count. */
  abort() {
    this.ctrl &= ~BUSY;
    this.transCount = 0;
    this.transferAlarm.cancel();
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
        return this.transCount;

      case CHn_CTRL_TRIG:
      case CHn_AL1_CTRL:
      case CHn_AL2_CTRL:
      case CHn_AL3_CTRL:
        return this.ctrl;

      case CHn_DBG_CTDREQ:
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
        this.transCountReload = value;
        break;

      case CHn_CTRL_TRIG:
      case CHn_AL1_CTRL:
      case CHn_AL2_CTRL:
      case CHn_AL3_CTRL: {
        this.ctrl = (this.ctrl & ~CHn_CTRL_TRIG_WRITE_MASK) | (value & CHn_CTRL_TRIG_WRITE_MASK);
        this.ctrl &= ~(value & CHn_CTRL_TRIG_WC_MASK); // Handle write-clear (WC) bits
        this.treqValue = (this.ctrl >> TREQ_SEL_SHIFT) & TREQ_SEL_MASK;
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
          this.transferAlarm.cancel();
        }
        break;
      }

      case CHn_DBG_CTDREQ:
        this.dreqCounter = 0;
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
    this.abort();
    this.ctrl = 0;
    this.readAddr = 0;
    this.writeAddr = 0;
    this.transCount = 0;
    this.dreqCounter = 0;
    this.transCountReload = 0;
    this.treqValue = 0;
    this.dataSize = 1;
    this.transferKind = TransferKind.Direct8;
    this.chainTo = 0;
    this.ringMask = 0;
    this.transferEnd = 0;
  }

  transferState(s: SaveStateStream) {
    this.ctrl = s.i32(this.ctrl);
    this.readAddr = s.i32(this.readAddr);
    this.writeAddr = s.i32(this.writeAddr);
    this.transCount = s.i32(this.transCount);
    this.dreqCounter = s.i32(this.dreqCounter);
    this.transCountReload = s.i32(this.transCountReload);
    this.treqValue = s.i32(this.treqValue);
    this.dataSize = s.i32(this.dataSize);
    this.transferKind = s.i32(this.transferKind) as TransferKind;
    this.chainTo = s.i32(this.chainTo);
    this.ringMask = s.i32(this.ringMask);
    this.transferEnd = s.f64(this.transferEnd);
  }
}

export class RPDMA<ChipType extends IRPChip = IRPChip>
  extends BasePeripheral<ChipType>
  implements Peripheral
{
  readonly channels: RPDMAChannel[] = [
    new RPDMAChannel(this, this.rpchip, 0),
    new RPDMAChannel(this, this.rpchip, 1),
    new RPDMAChannel(this, this.rpchip, 2),
    new RPDMAChannel(this, this.rpchip, 3),
    new RPDMAChannel(this, this.rpchip, 4),
    new RPDMAChannel(this, this.rpchip, 5),
    new RPDMAChannel(this, this.rpchip, 6),
    new RPDMAChannel(this, this.rpchip, 7),
    new RPDMAChannel(this, this.rpchip, 8),
    new RPDMAChannel(this, this.rpchip, 9),
    new RPDMAChannel(this, this.rpchip, 10),
    new RPDMAChannel(this, this.rpchip, 11),
  ];

  intRaw = 0;
  private intEnable0 = 0;
  private intForce0 = 0;
  private intEnable1 = 0;
  private intForce1 = 0;
  private timer0 = 0;
  private timer1 = 0;
  private timer2 = 0;
  private timer3 = 0;

  readonly dreq: boolean[] = Array(DREQChannel.DREQ_MAX);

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
    this.intEnable0 = 0;
    this.intForce0 = 0;
    this.intEnable1 = 0;
    this.intForce1 = 0;
    this.timer0 = 0;
    this.timer1 = 0;
    this.timer2 = 0;
    this.timer3 = 0;
    this.handshakeTreq = -1;
    this.handshakeEnd = 0;
    this.checkInterrupts();
  }

  get intStatus0() {
    return (this.intRaw & this.intEnable0) | this.intForce0;
  }

  get intStatus1() {
    return (this.intRaw & this.intEnable1) | this.intForce1;
  }

  readUint32(offset: number) {
    if ((offset & 0x7ff) <= CHANNEL_REGISTERS_SIZE) {
      const channelIndex = (offset & 0x7ff) >> 6;
      return this.channels[channelIndex].readUint32(offset & CHANNEL_REGISTERS_MASK);
    }
    switch (offset) {
      case TIMER0:
        return this.timer0;
      case TIMER1:
        return this.timer1;
      case TIMER2:
        return this.timer2;
      case TIMER3:
        return this.timer3;
      case INTR:
        return this.intRaw;
      case INTE0:
        return this.intEnable0;
      case INTF0:
        return this.intForce0;
      case INTS0:
        return this.intStatus0;
      case INTE1:
        return this.intEnable1;
      case INTF1:
        return this.intForce1;
      case INTS1:
        return this.intStatus1;
      case CHAN_ABORT:
        return 0;
      case N_CHANNELS:
        return this.channels.length;
    }
    return super.readUint32(offset);
  }

  writeUint32(offset: number, value: number) {
    if ((offset & 0x7ff) <= CHANNEL_REGISTERS_SIZE) {
      const channelIndex = (offset & 0x7ff) >> 6;
      this.channels[channelIndex].writeUint32(offset & CHANNEL_REGISTERS_MASK, value);
      return;
    }
    switch (offset) {
      case TIMER0:
        this.timer0 = value;
        return;
      case TIMER1:
        this.timer1 = value;
        return;
      case TIMER2:
        this.timer2 = value;
        return;
      case TIMER3:
        this.timer3 = value;
        return;
      case INTR:
      case INTS0:
      case INTS1:
        this.intRaw &= ~this.rawWriteValue;
        this.checkInterrupts();
        return;
      case INTE0:
        this.intEnable0 = value & 0xffff;
        this.checkInterrupts();
        return;
      case INTF0:
        this.intForce0 = value & 0xffff;
        this.checkInterrupts();
        return;
      case INTE1:
        this.intEnable1 = value & 0xffff;
        this.checkInterrupts();
        return;
      case INTF1:
        this.intForce1 = value & 0xffff;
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

  setDREQ(dreqChannel: DREQChannel) {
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
  handshake(channel: RPDMAChannel): number {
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

  /** Sends requests to every channel that selects this source (see countsRequests). */
  requestDREQ(dreqChannel: DREQChannel, count: number) {
    for (const channel of this.channels) {
      if (channel.treq === dreqChannel) {
        channel.request(count);
      }
    }
  }

  clearDREQ(dreqChannel: DREQChannel) {
    this.dreq[dreqChannel] = false;
  }

  /**
   * Returns the number of microseconds between the requests of the given DMA timer, or 0 if the timer is disabled.
   */
  getTimer(treq: TREQ) {
    let dividend = 0,
      divisor = 1;
    switch (treq) {
      case TREQ.Permanent:
        dividend = 1;
        divisor = 1;
        break;
      case TREQ.Timer0:
        dividend = this.timer0 >>> 16;
        divisor = this.timer0 & 0xffff;
        break;
      case TREQ.Timer1:
        dividend = this.timer1 >>> 16;
        divisor = this.timer1 & 0xffff;
        break;
      case TREQ.Timer2:
        dividend = this.timer2 >>> 16;
        divisor = this.timer2 & 0xffff;
        break;
      case TREQ.Timer3:
        dividend = this.timer3 >>> 16;
        divisor = this.timer3 & 0xffff;
        break;
    }
    if (divisor === 0) {
      return 0;
    }
    if (dividend === 0) {
      return 0;
    }
    // The timer requests at X/Y of the system clock: a period of Y/X cycles
    return ((divisor / dividend) * 1e6) / this.rpchip.clkSys;
  }

  checkInterrupts() {
    this.rpchip.setInterrupt(this.dma_irq_base + 0, !!this.intStatus0);
    this.rpchip.setInterrupt(this.dma_irq_base + 1, !!this.intStatus1);
  }

  transferState(s: SaveStateStream) {
    this.intRaw = s.i32(this.intRaw);
    this.intEnable0 = s.i32(this.intEnable0);
    this.intForce0 = s.i32(this.intForce0);
    this.intEnable1 = s.i32(this.intEnable1);
    this.intForce1 = s.i32(this.intForce1);
    this.timer0 = s.i32(this.timer0);
    this.timer1 = s.i32(this.timer1);
    this.timer2 = s.i32(this.timer2);
    this.timer3 = s.i32(this.timer3);
    this.handshakeTreq = s.i32(this.handshakeTreq);
    this.handshakeEnd = s.f64(this.handshakeEnd);
    for (let i = 0; i < DREQChannel.DREQ_MAX; i++) {
      this.dreq[i] = s.bool(this.dreq[i]);
    }
    for (const channel of this.channels) {
      channel.transferState(s);
    }
  }
}
