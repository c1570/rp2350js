import { RP2350 } from '../rp2350';
import { IRPChip } from '../rpchip';
import { BasePeripheral } from './peripheral';
import { AlarmCallback, IAlarm } from '../clock/clock.js';
import { Float64 } from '../utils/types';
import { SaveStateStream } from '../utils/save-state';
import { IUSBDevice } from '../usb/device';

const ENDPOINT_COUNT = 16;
const DPRAM_SIZE = 4096;

// USB DPSRAM Registers
const EP1_IN_CONTROL = 0x8;
const EP0_IN_BUFFER_CONTROL = 0x80;
const EP0_OUT_BUFFER_CONTROL = 0x84;
const EP15_OUT_BUFFER_CONTROL = 0xfc;

// Endpoint Control bits
const USB_CTRL_DOUBLE_BUF = 1 << 30;
const USB_CTRL_INTERRUPT_PER_TRANSFER = 1 << 29;

// Buffer Control bits
const USB_BUF_CTRL_AVAILABLE = 1 << 10;
const USB_BUF_CTRL_FULL = 1 << 15;
const USB_BUF_CTRL_LAST = 1 << 14;
const USB_BUF_CTRL_LEN_MASK = 0x3ff;
// Buffer1
const USB_BUF1_SHIFT = 16;
const USB_BUF1_OFFSET = 64;

// Host-mode DPRAM layout (usb_host_dpram_t): the setup packet at 0, the interrupt
// ("async") endpoints' control words from 0x8 (8 bytes each, endpoints 1..15), EPX's
// buffer control at 0x80, the interrupt endpoints' buffer control from 0x88, and
// EPX's control at 0x100.
const HOST_INT_EP_CTRL = 0x8;
const HOST_EPX_BUF_CTRL = 0x80;
const HOST_INT_EP_BUF_CTRL = 0x88;
const HOST_EPX_CTRL = 0x100;
const HOST_INT_EP_COUNT = 15;
const HOST_DPRAM_MASK = DPRAM_SIZE - 1;

// Endpoint control bits
const USB_CTRL_ENABLE = 1 << 31;
const USB_CTRL_INTERRUPT_PER_DOUBLE_BUFFER = 1 << 28;
const USB_CTRL_BUFFER_ADDRESS_MASK = 0xffc0;
const USB_CTRL_HOST_INTERVAL_SHIFT = 16;
const USB_CTRL_HOST_INTERVAL_MASK = 0x3ff;

// USB Peripheral Register
const ADDR_ENDP = 0x00;
const ADDR_ENDP1 = 0x04;
const ADDR_ENDP15 = 0x3c;
const MAIN_CTRL = 0x40;
const SOF_WR = 0x44;
const SOF_RD = 0x48;
const SIE_CTRL = 0x4c;
const SIE_STATUS = 0x50;
const INT_EP_CTRL = 0x54;
const BUFF_STATUS = 0x58;
const BUFF_CPU_SHOULD_HANDLE = 0x5c;
const NAK_POLL = 0x6c;
const USB_MUXING = 0x74;
const USB_PWR = 0x78;
const INTR = 0x8c;
const INTE = 0x90;
const INTF = 0x94;
const INTS = 0x98;
const EP_TX_ERROR = 0x10c; // RP2350
const EP_RX_ERROR = 0x110; // RP2350

// MAIN_CTRL bits
const SIM_TIMING = 1 << 31;
const HOST_NDEVICE = 1 << 1;
const CONTROLLER_EN = 1 << 0;

// SIE_CTRL bits (host)
const SIE_CTRL_PULLDOWN_EN = 1 << 15;
const SIE_CTRL_RESET_BUS = 1 << 13;
const SIE_CTRL_RESUME = 1 << 12;
const SIE_CTRL_KEEP_ALIVE_EN = 1 << 10;
const SIE_CTRL_SOF_EN = 1 << 9;
const SIE_CTRL_STOP_TRANS = 1 << 4;
const SIE_CTRL_RECEIVE_DATA = 1 << 3;
const SIE_CTRL_SEND_DATA = 1 << 2;
const SIE_CTRL_SEND_SETUP = 1 << 1;
const SIE_CTRL_START_TRANS = 1 << 0;
// Bits that act once when written and read back as 0.
const SIE_CTRL_SELF_CLEARING =
  SIE_CTRL_RESET_BUS | SIE_CTRL_RESUME | SIE_CTRL_STOP_TRANS | SIE_CTRL_START_TRANS;

// Register reset values
const SIE_CTRL_RESET_RP2350 = SIE_CTRL_PULLDOWN_EN;
const NAK_POLL_RESET = 0x00100010;

// Host-mode features that are not modelled
const NAK_POLL_STOP_EPX_ON_NAK = 1 << 26; // RP2350
const INTE_HOST_SOF = 1 << 2;
const INTE_RP2350_UNMODELLED = 0x00c00000;

// Bits of warnedOnce
const WARNED_STOP_EPX_ON_NAK = 1 << 0;
const WARNED_HOST_SOF = 1 << 1;
const WARNED_RP2350_INTE = 1 << 2;
const WARNED_DPRAM_RANGE = 1 << 3;

// SIE_STATUS bits
const SIE_DATA_SEQ_ERROR = 1 << 31;
const SIE_ACK_REC = 1 << 30;
const SIE_STALL_REC = 1 << 29;
const SIE_NAK_REC = 1 << 28;
const SIE_RX_TIMEOUT = 1 << 27;
const SIE_RX_OVERFLOW = 1 << 26;
const SIE_BIT_STUFF_ERROR = 1 << 25;
const SIE_CRC_ERROR = 1 << 24;
const SIE_ENDPOINT_ERROR = 1 << 23; // RP2350
const SIE_BUS_RESET = 1 << 19;
const SIE_TRANS_COMPLETE = 1 << 18;
const SIE_SETUP_REC = 1 << 17;
const SIE_CONNECTED = 1 << 16;
const SIE_SHORT_PACKET = 1 << 12; // RP2350
const SIE_RESUME = 1 << 11;
const SIE_VBUS_OVER_CURR = 1 << 10;
const SIE_SPEED_SHIFT = 8;
const SIE_SPEED_MASK = 3 << SIE_SPEED_SHIFT;
const SIE_SUSPENDED = 1 << 4;
const SIE_LINE_STATE_MASK = 0x3;
const SIE_LINE_STATE_SHIFT = 2;
const SIE_VBUS_DETECTED = 1 << 0;

// USB_MUXING bits
const SOFTCON = 1 << 3;
const TO_DIGITAL_PAD = 1 << 2;
const TO_EXTPHY = 1 << 1;
const TO_PHY = 1 << 0;

// INTR bits
const INTR_HOST_CONN_DIS = 1 << 0;
const INTR_TRANS_COMPLETE = 1 << 3;
const INTR_BUFF_STATUS = 1 << 4;
const INTR_SHORT_PACKET = 1 << 20; // RP2350
const INTR_ENDPOINT_ERROR = 1 << 21; // RP2350

// Responses of an attached device's packet handlers (see usb/device.ts), plus the
// controller's own result for a device that does not answer.
const HOST_ACK = 0;
const HOST_NAK = -1;
const HOST_STALL = -2;
const HOST_TIMEOUT = -3;

// Host-mode timing in nanoseconds, measured on an RP2350 with a full-speed stick
// (test/usb_host_probe). The RP2040 is assumed to behave the same.
//
// Bus: a device is reset once CONTROLLER_EN and PULLDOWN_EN have been set for the
// debounce time; SPEED appears shortly after the reset's SE0.
const HOST_DEBOUNCE_NANOS = 100_000_000;
const HOST_RESET_NANOS = 50_002_700;
const HOST_RESUME_NANOS = 20_002_400;
const HOST_SUSPEND_NANOS = 3_000_000;
// Unplugging was not measured.
const HOST_DETACH_NANOS = 1_000_000;

// Frames: a transaction goes out after the SOF packet, and one that would start too late
// in a frame waits for the next one.
const HOST_FRAME_NANOS = 1_000_000;
const HOST_SOF_NANOS = 2_900;
const HOST_LATEST_START_NANOS = 937_000;

// Transaction durations: a constant per token type plus the data bits (stuffed bits
// included) at 12 Mbit/s. The constants are fitted to the measured START_TRANS to
// TRANS_COMPLETE times for IN of 0 to 64 bytes, OUT of 31 and 64 bytes and SETUP, and
// reproduce the medians within 0.2 us. A packet that follows another one of the same
// transfer takes the same time in both directions.
const HOST_IN_NANOS = 7_060;
const HOST_OUT_NANOS = 8_750;
const HOST_SETUP_NANOS = 8_600;
const HOST_NEXT_PACKET_NANOS = 8_700;
const HOST_NEXT_IN_LEAD_NANOS = HOST_NEXT_PACKET_NANOS - HOST_IN_NANOS;
const HOST_IN_NAK_NANOS = 5_300;
const HOST_IN_STALL_NANOS = 5_500;
const HOST_IN_TIMEOUT_NANOS = 4_800;
const HOST_SETUP_TIMEOUT_NANOS = 13_300;
// An unanswered OUT is given up this much before its handshake would have ended.
const HOST_OUT_TIMEOUT_EARLY_NANOS = 500;
// A NAKed EPX transaction is repeated NAK_POLL.DELAY_FS + 6 us after it started.
const HOST_NAK_OVERHEAD_MICROS = 6;
// The hardware repeats an unanswered transaction at once. While that changes no status
// bit, the emulator repeats it at this interval (and on register writes) instead.
const HOST_IDLE_RETRY_NANOS = 1_000_000;

// State of the host port's bus.
const enum HostLink {
  Down, // no device, or the port is off
  Debounce,
  Reset,
  Up,
  Suspended,
  Resuming,
}

// State of the EPX transaction.
const enum HostEpx {
  Idle,
  Waiting, // for a buffer, or for the bus
  Scheduled, // the alarm starts the next packet
  Flight, // the alarm ends the packet
}

// SIE Line states
enum SIELineState {
  SE0 = 0b00,
  J = 0b01,
  K = 0b10,
  SE1 = 0b11,
}

const SIE_WRITECLEAR_MASK =
  SIE_DATA_SEQ_ERROR |
  SIE_ENDPOINT_ERROR |
  SIE_SHORT_PACKET |
  SIE_ACK_REC |
  SIE_STALL_REC |
  SIE_NAK_REC |
  SIE_RX_TIMEOUT |
  SIE_RX_OVERFLOW |
  SIE_BIT_STUFF_ERROR |
  SIE_CONNECTED |
  SIE_CRC_ERROR |
  SIE_BUS_RESET |
  SIE_TRANS_COMPLETE |
  SIE_SETUP_REC |
  SIE_RESUME;

// Fixed capacity for USBEndpointAlarm's pending-buffer queue. In practice at
// most 1-2 buffers are ever pending between a schedule() and the alarm firing;
// this is a generous ceiling, not a real expected depth.
const MAX_PENDING_BUFFERS = 8;

// Largest transfer the buffer-control length field can express (0x3ff), rounded
// up. USBEndpointAlarm's pool slots are sized to this.
const MAX_BUFFER_SIZE = 1024;

class USBEndpointAlarm implements AlarmCallback {
  // Fixed-capacity queue of lazily-allocated, reused buffers (no per-transfer
  // allocation): schedule() copies the source bytes into the next slot and
  // fire() hands the slot to the callback, which must consume it synchronously —
  // the slot is reused by the next schedule() after that.
  private readonly buffers: Uint8Array[] = new Array(MAX_PENDING_BUFFERS);
  private readonly lengths = new Int32Array(MAX_PENDING_BUFFERS);
  private bufferCount = 0;
  clockAlarm!: IAlarm;

  constructor(
    private readonly usb: RPUSBController,
    private readonly endpoint: number,
    private readonly isWrite: boolean
  ) {}

  private bufferSlot(index: number): Uint8Array {
    let buffer = this.buffers[index];
    if (!buffer) {
      buffer = new Uint8Array(MAX_BUFFER_SIZE);
      this.buffers[index] = buffer;
    }
    return buffer;
  }

  // Queues `length` bytes; only the first `available` are read from src, the rest are zero.
  schedule(
    src: Uint8Array,
    srcOffset: number,
    length: number,
    available: number,
    delayNanos: Float64
  ) {
    if (this.bufferCount >= MAX_PENDING_BUFFERS) {
      throw new Error(`USBEndpointAlarm: pending buffer queue full (> ${MAX_PENDING_BUFFERS})`);
    }
    const slot = this.bufferSlot(this.bufferCount);
    for (let i = 0; i < length; i++) {
      if (i < available) {
        slot[i] = src[srcOffset + i];
      } else {
        slot[i] = 0;
      }
    }
    this.lengths[this.bufferCount] = length;
    this.bufferCount++;
    this.clockAlarm.schedule(delayNanos);
  }

  fire() {
    if (this.isWrite) {
      for (let i = 0; i < this.bufferCount; i++) {
        this.usb.onEndpointWrite?.(this.endpoint, this.buffers[i], this.lengths[i]);
      }
      this.bufferCount = 0;
    } else if (this.bufferCount > 0) {
      const buffer = this.buffers[0];
      const length = this.lengths[0];
      for (let i = 0; i < this.bufferCount - 1; i++) {
        this.buffers[i] = this.buffers[i + 1];
        this.lengths[i] = this.lengths[i + 1];
      }
      this.bufferCount--;
      // Return the delivered slot's array to the vacated tail so it can be
      // reused by the next schedule() without aliasing queued entries.
      this.buffers[this.bufferCount] = buffer;
      this.lengths[this.bufferCount] = length;
      this.usb.finishRead(this.endpoint, buffer, length);
    }
  }

  // Drops the queued buffers and their pending delivery.
  flush() {
    this.bufferCount = 0;
    this.clockAlarm.cancel();
  }

  // Only the queued buffers are state; the rest of each slot, and the slots behind
  // the queue, are scratch left over from earlier transfers.
  transferState(s: SaveStateStream) {
    if (s.measuring) {
      // Variable-size section: reserve the worst case so serializeSize() stays constant.
      s.skip(MAX_PENDING_BUFFERS * (1 + MAX_BUFFER_SIZE / 4));
      return;
    }
    this.bufferCount = s.i32(this.bufferCount);
    s.i32array(this.lengths, MAX_PENDING_BUFFERS);
    for (let i = 0; i < this.bufferCount && i < MAX_PENDING_BUFFERS; i++) {
      const length = this.lengths[i];
      if (length < 0) {
        s.ok = false;
        return;
      }
      // A length past the slot can only come from the host overrunning it, which
      // schedule() already truncates silently: only what the slot holds is state.
      s.u8array(this.bufferSlot(i), Math.min(length, MAX_BUFFER_SIZE));
    }
    if (this.bufferCount < 0 || this.bufferCount > MAX_PENDING_BUFFERS) {
      s.ok = false;
    }
  }
}

const enum HostAlarmKind {
  Link,
  Suspend,
  Epx,
  IntEp,
}

// Each of the controller's host-mode activities has an alarm of its own.
class USBHostAlarm implements AlarmCallback {
  clockAlarm!: IAlarm;

  constructor(private readonly usb: RPUSBController, private readonly kind: number) {}

  fire() {
    switch (this.kind) {
      case HostAlarmKind.Link:
        this.usb.hostLinkFired();
        break;
      case HostAlarmKind.Suspend:
        this.usb.hostSuspendFired();
        break;
      case HostAlarmKind.Epx:
        this.usb.hostEpxFired();
        break;
      default:
        this.usb.hostIntEpFired();
    }
  }
}

export class RPUSBController<ChipType extends IRPChip = IRPChip>
  extends BasePeripheral<ChipType>
  implements AlarmCallback
{
  private mainCtrl = 0;
  private intRaw = 0;
  private intEnable = 0;
  private intForce = 0;
  private sieStatus = 0;
  private buffStatus = 0;

  private readonly endpointReadAlarms = new Array<USBEndpointAlarm>(ENDPOINT_COUNT);
  private readonly endpointWriteAlarms = new Array<USBEndpointAlarm>(ENDPOINT_COUNT);
  private readonly resetAlarm: IAlarm;
  private readonly linkAlarm: USBHostAlarm;
  private readonly suspendAlarm: USBHostAlarm;
  private readonly epxAlarm: USBHostAlarm;
  private readonly intEpAlarm: USBHostAlarm;

  // Host mode
  private sieCtrl = 0;
  private usbPwr = 0;
  private nakPoll = 0;
  private sofWr = 0;
  private intEpCtrl = 0;
  private addrEndp = 0;
  private readonly addrEndpInt = new Int32Array(HOST_INT_EP_COUNT);
  private epRxError = 0;
  private hostLink = HostLink.Down;
  // A connection shown in SIE_STATUS has ended, even if a device is attached again.
  private hostReplugPending = false;
  // Frame counter. SOFs are spaced from sofAnchorNanos; SOF_RD is the number of frames
  // since then plus sofOffset while they run, else sofFrozen.
  private sofRunning = false;
  private sofAnchorNanos: Float64 = 0;
  private sofOffset = 0;
  private sofFrozen = 0;
  private lastPacketNanos: Float64 = 0;
  // A second completion of a BUFF_STATUS bit that is still set, and which buffer each
  // completion used.
  private buffSecond = 0;
  private buffSecondHalf = 0;
  private buffCpuShouldHandle = 0;

  // EPX transaction
  private epxState = HostEpx.Idle;
  // The SETUP of the running EPX transaction is done and its data phase follows.
  private epxDataPhase = false;
  private epxNextSlot = 0;
  private epxTimedOut = false;
  // A new transaction replaced an unanswered one, whose last attempt still reports.
  private epxStaleTimeout = false;
  private epxStopped = false;
  private epxFollows = false;
  // The packet on the bus
  private epxResult = 0;
  private epxIsSetup = false;
  private epxIsOut = false;
  private epxSlot = 0;
  private epxLength = 0;
  private epxBufferOffset = 0;
  private epxRetryNanos: Float64 = 0;
  private readonly epxData = new Uint8Array(MAX_BUFFER_SIZE);

  // Interrupt endpoints: those still to be served in this frame, the packet on the bus,
  // and the frame each endpoint was last served in.
  private intEpScheduled = false;
  private intEpFlight = false;
  private intEpDue = 0;
  private intEpNumber = 0;
  private intEpResult = 0;
  private intEpIsOut = false;
  private intEpLength = 0;
  private intEpBufferOffset = 0;
  private readonly intEpPolledFrame = new Int32Array(HOST_INT_EP_COUNT + 1);
  private readonly intEpData = new Uint8Array(MAX_BUFFER_SIZE);

  private warnedOnce = 0;
  private readonly isRP2350: boolean;
  // Scratch for the payload of SETUP and OUT packets.
  private readonly hostBuf = new Uint8Array(MAX_BUFFER_SIZE);
  // The device plugged into the host port. Host-side, so not part of a save state;
  // `device` is only meaningful while `deviceAttached` (an interface value cannot be
  // null-checked in the C build).
  private device!: IUSBDevice;
  private deviceAttached = false;

  onUSBEnabled?: () => void;
  onResetReceived?: () => void;
  // Buffers handed to callbacks are USBEndpointAlarm pool slots, valid only for
  // the duration of the callback.
  onEndpointWrite?: (endpoint: number, buffer: Uint8Array, length: number) => void;
  onEndpointRead?: (endpoint: number, byteCount: number) => void;

  readDelayMicroseconds = 10;
  writeDelayMicroseconds = 10; // Determined empirically

  get intStatus() {
    return (this.intRaw & this.intEnable) | this.intForce;
  }

  constructor(readonly rpchip: ChipType, name: string, readonly usbctrl_irq: number) {
    super(rpchip, name);
    this.isRP2350 = rpchip instanceof RP2350;
    this.resetRegisters();
    const clock = rpchip.clock;
    for (let i = 0; i < ENDPOINT_COUNT; ++i) {
      const readAlarm = new USBEndpointAlarm(this, i, false);
      readAlarm.clockAlarm = clock.createAlarm(readAlarm);
      this.endpointReadAlarms[i] = readAlarm;

      const writeAlarm = new USBEndpointAlarm(this, i, true);
      writeAlarm.clockAlarm = clock.createAlarm(writeAlarm);
      this.endpointWriteAlarms[i] = writeAlarm;
    }
    this.resetAlarm = clock.createAlarm(this);
    this.linkAlarm = new USBHostAlarm(this, HostAlarmKind.Link);
    this.linkAlarm.clockAlarm = clock.createAlarm(this.linkAlarm);
    this.suspendAlarm = new USBHostAlarm(this, HostAlarmKind.Suspend);
    this.suspendAlarm.clockAlarm = clock.createAlarm(this.suspendAlarm);
    this.epxAlarm = new USBHostAlarm(this, HostAlarmKind.Epx);
    this.epxAlarm.clockAlarm = clock.createAlarm(this.epxAlarm);
    this.intEpAlarm = new USBHostAlarm(this, HostAlarmKind.IntEp);
    this.intEpAlarm.clockAlarm = clock.createAlarm(this.intEpAlarm);
  }

  private resetRegisters() {
    this.mainCtrl = 0;
    this.intRaw = 0;
    this.intEnable = 0;
    this.intForce = 0;
    this.sieStatus = 0;
    this.buffStatus = 0;
    this.sieCtrl = this.isRP2350 ? SIE_CTRL_RESET_RP2350 : 0;
    this.usbPwr = 0;
    this.nakPoll = NAK_POLL_RESET;
    this.sofWr = 0;
    this.intEpCtrl = 0;
    this.addrEndp = 0;
    for (let i = 0; i < HOST_INT_EP_COUNT; i++) {
      this.addrEndpInt[i] = 0;
    }
  }

  /** Returns the block to its power-on state and cancels its pending work. The device
   * on the host port, the host hooks and the timing settings are outside the block. */
  reset() {
    for (let i = 0; i < ENDPOINT_COUNT; i++) {
      this.endpointReadAlarms[i].flush();
      this.endpointWriteAlarms[i].flush();
    }
    this.resetAlarm.cancel();
    if (this.deviceAttached && this.hostLink !== HostLink.Down) {
      this.device.reset();
    }
    this.hostStop();
    this.sofRunning = false;
    this.sofAnchorNanos = 0;
    this.sofOffset = 0;
    this.sofFrozen = 0;
    this.lastPacketNanos = 0;
    this.buffSecond = 0;
    this.buffSecondHalf = 0;
    this.buffCpuShouldHandle = 0;
    this.epRxError = 0;
    for (let i = 0; i <= HOST_INT_EP_COUNT; i++) {
      this.intEpPolledFrame[i] = 0;
    }
    this.resetRegisters();
    this.checkInterrupts();
  }

  private warnOnce(bit: number, message: string) {
    if (!(this.warnedOnce & bit)) {
      this.warnedOnce |= bit;
      this.warn(message);
    }
  }

  // Buffer addresses come from the firmware: returns how much of a buffer lies inside
  // DPRAM. The rest reads as zero and is not written.
  private dpramSpan(offset: number, length: number): number {
    const inside = Math.max(0, Math.min(length, DPRAM_SIZE - offset));
    if (inside < length) {
      this.warnOnce(
        WARNED_DPRAM_RANGE,
        `USB buffer at 0x${offset.toString(16)} with length ${length} exceeds DPRAM`
      );
    }
    return inside;
  }

  fire() {
    this.sieStatus |= SIE_BUS_RESET;
    this.sieStatusUpdated();
  }

  readUint32(offset: number) {
    switch (offset) {
      case MAIN_CTRL:
        return this.mainCtrl;
      case SIE_CTRL:
        return this.sieCtrl;
      case SOF_WR:
        return this.sofWr;
      case SOF_RD:
        return this.hostFrameNumber();
      case EP_TX_ERROR:
        if (this.hostHasRP2350Errors()) {
          return 0;
        }
        break;
      case EP_RX_ERROR:
        if (this.hostHasRP2350Errors()) {
          return this.epRxError;
        }
        break;
      case SIE_STATUS:
        return this.sieStatus;
      case INT_EP_CTRL:
        return this.intEpCtrl;
      case NAK_POLL:
        return this.nakPoll;
      case USB_PWR:
        return this.usbPwr;
      case ADDR_ENDP:
        return this.addrEndp;
      case BUFF_STATUS:
        return this.buffStatus;
      case BUFF_CPU_SHOULD_HANDLE:
        return this.buffCpuShouldHandle;
      case INTR:
        return this.intRaw;
      case INTE:
        return this.intEnable;
      case INTF:
        return this.intForce;
      case INTS:
        return this.intStatus;
    }
    if (offset >= ADDR_ENDP1 && offset <= ADDR_ENDP15) {
      return this.addrEndpInt[(offset - ADDR_ENDP1) >> 2];
    }
    return super.readUint32(offset);
  }

  writeUint32(offset: number, value: number) {
    switch (offset) {
      case MAIN_CTRL:
        this.mainCtrl = value & (SIM_TIMING | CONTROLLER_EN | HOST_NDEVICE);
        if (value & CONTROLLER_EN && !(value & HOST_NDEVICE)) {
          this.onUSBEnabled?.();
        }
        this.hostPortChanged();
        break;
      case SIE_CTRL: {
        const previous = this.sieCtrl;
        this.sieCtrl = value & ~SIE_CTRL_SELF_CLEARING;
        this.hostSieCtrlWritten(previous, value);
        break;
      }
      case SOF_WR:
        this.sofWr = value & 0x7ff;
        if (this.sofRunning) {
          this.sofOffset = this.sofWr - this.hostFrameIndex();
        } else if (this.mainCtrl & HOST_NDEVICE) {
          this.sofFrozen = this.sofWr;
        }
        break;
      case INT_EP_CTRL:
        this.intEpCtrl = value & 0xfffe;
        this.hostScheduleIntEp();
        break;
      case NAK_POLL:
        this.nakPoll = value;
        if (this.isRP2350 && this.mainCtrl & HOST_NDEVICE && value & NAK_POLL_STOP_EPX_ON_NAK) {
          this.warnOnce(WARNED_STOP_EPX_ON_NAK, 'NAK_POLL.STOP_EPX_ON_NAK is not modelled');
        }
        break;
      case USB_PWR:
        this.usbPwr = value;
        break;
      case ADDR_ENDP:
        this.addrEndp = value & 0x000f007f;
        this.hostRetryEpxNow();
        break;
      case BUFF_STATUS: {
        this.buffStatus &= ~this.rawWriteValue;
        // A bit with a second completion stays set, now for that one.
        const again = this.buffSecond & this.rawWriteValue;
        this.buffSecond &= ~again;
        this.buffStatus |= again;
        this.buffCpuShouldHandle =
          (this.buffCpuShouldHandle & ~again) | (this.buffSecondHalf & again);
        this.buffStatusUpdated();
        break;
      }
      case EP_RX_ERROR:
        if (this.hostHasRP2350Errors()) {
          this.epRxError &= ~this.rawWriteValue;
          if (!this.epRxError) {
            this.sieStatus &= ~SIE_ENDPOINT_ERROR;
          }
          this.sieStatusUpdated();
          this.hostRetryEpxNow();
        } else {
          super.writeUint32(offset, value);
        }
        break;
      case USB_MUXING:
        // Workaround for busy wait in hw_enumeration_fix_force_ls_j() / hw_enumeration_fix_finish():
        if (value & TO_DIGITAL_PAD && !(value & TO_PHY)) {
          this.sieStatus |= SIE_CONNECTED;
        }
        break;
      case SIE_STATUS:
        this.sieStatus &= ~(this.rawWriteValue & SIE_WRITECLEAR_MASK);
        if (this.rawWriteValue & SIE_BUS_RESET && !(this.mainCtrl & HOST_NDEVICE)) {
          this.onResetReceived?.();
          this.sieStatus &= ~(SIE_LINE_STATE_MASK << SIE_LINE_STATE_SHIFT);
          this.sieStatus |= (SIELineState.J << SIE_LINE_STATE_SHIFT) | SIE_CONNECTED;
        }
        if (this.rawWriteValue & SIE_SPEED_MASK) {
          // The speed field itself follows the attached device; clearing it only
          // acknowledges the connect/disconnect interrupt.
          this.intRaw &= ~INTR_HOST_CONN_DIS;
        }
        if (this.rawWriteValue & SIE_ENDPOINT_ERROR) {
          this.epRxError = 0;
        }
        this.sieStatusUpdated();
        this.hostRetryEpxNow();
        break;
      case INTE:
        if (this.mainCtrl & HOST_NDEVICE) {
          if (value & INTE_HOST_SOF) {
            this.warnOnce(WARNED_HOST_SOF, 'The HOST_SOF interrupt is not modelled');
          }
          if (this.isRP2350 && value & INTE_RP2350_UNMODELLED) {
            this.warnOnce(
              WARNED_RP2350_INTE,
              'Interrupts enabled by INTE bits 22-23 are not modelled'
            );
          }
        }
        this.intEnable = value & this.interruptMask();
        this.checkInterrupts();
        break;
      case INTF:
        this.intForce = value & this.interruptMask();
        this.checkInterrupts();
        break;

      default:
        if (offset >= ADDR_ENDP1 && offset <= ADDR_ENDP15) {
          this.addrEndpInt[(offset - ADDR_ENDP1) >> 2] = value & 0x060f007f;
        } else {
          super.writeUint32(offset, value);
        }
    }
  }

  // The host-mode interrupts of the RP2350 extend into bits 20-23.
  private interruptMask() {
    return this.isRP2350 && this.mainCtrl & HOST_NDEVICE ? 0xffffff : 0xfffff;
  }

  private readEndpointControlReg(endpoint: number, out: boolean) {
    const controlRegOffset = EP1_IN_CONTROL + 8 * (endpoint - 1) + (out ? 4 : 0);
    return this.rpchip.usbDPRAMView.getUint32(controlRegOffset, true);
  }

  private getEndpointBufferOffset(endpoint: number, out: boolean) {
    if (endpoint === 0) {
      return 0x100;
    }
    return this.readEndpointControlReg(endpoint, out) & 0xffc0;
  }

  DPRAMUpdated(offset: number, value: number) {
    if (this.mainCtrl & HOST_NDEVICE) {
      this.hostDPRAMUpdated(offset, value);
      return;
    }
    if (
      value & USB_BUF_CTRL_AVAILABLE &&
      offset >= EP0_IN_BUFFER_CONTROL &&
      offset <= EP15_OUT_BUFFER_CONTROL
    ) {
      const endpoint = (offset - EP0_IN_BUFFER_CONTROL) >> 3;
      const bufferOut = offset & 4 ? true : false;
      let doubleBuffer = false;
      let interrupt = true;
      if (endpoint != 0) {
        const control = this.readEndpointControlReg(endpoint, bufferOut);
        doubleBuffer = !!(control & USB_CTRL_DOUBLE_BUF);
        interrupt = !!(control & USB_CTRL_INTERRUPT_PER_TRANSFER);
      }

      if (doubleBuffer && (value >> USB_BUF1_SHIFT) & USB_BUF_CTRL_AVAILABLE) {
        const bufferLength = (value >> USB_BUF1_SHIFT) & USB_BUF_CTRL_LEN_MASK;
        const bufferOffset = this.getEndpointBufferOffset(endpoint, bufferOut) + USB_BUF1_OFFSET;
        this.debug(
          `Start USB transfer, endPoint=${endpoint}, direction=${
            bufferOut ? 'out' : 'in'
          } buffer=${bufferOffset.toString(16)} length=${bufferLength}`
        );
        value &= ~(USB_BUF_CTRL_AVAILABLE << USB_BUF1_SHIFT);
        this.rpchip.usbDPRAMView.setUint32(offset, value, true);
        if (bufferOut) {
          this.onEndpointRead?.(endpoint, bufferLength);
        } else {
          value &= ~(USB_BUF_CTRL_FULL << USB_BUF1_SHIFT);
          this.rpchip.usbDPRAMView.setUint32(offset, value, true);
          this.indicateBufferReady(endpoint, false);
          this.endpointWriteAlarms[endpoint].schedule(
            this.rpchip.usbDPRAM,
            bufferOffset,
            bufferLength,
            this.dpramSpan(bufferOffset, bufferLength),
            this.writeDelayMicroseconds * 1000.0
          );
        }
      }

      const bufferLength = value & USB_BUF_CTRL_LEN_MASK;
      const bufferOffset = this.getEndpointBufferOffset(endpoint, bufferOut);
      this.debug(
        `Start USB transfer, endPoint=${endpoint}, direction=${
          bufferOut ? 'out' : 'in'
        } buffer=${bufferOffset.toString(16)} length=${bufferLength}`
      );
      value &= ~USB_BUF_CTRL_AVAILABLE;
      this.rpchip.usbDPRAMView.setUint32(offset, value, true);
      if (bufferOut) {
        this.onEndpointRead?.(endpoint, bufferLength);
      } else {
        value &= ~USB_BUF_CTRL_FULL;
        this.rpchip.usbDPRAMView.setUint32(offset, value, true);
        if (interrupt || !doubleBuffer) {
          this.indicateBufferReady(endpoint, false);
        }
        this.endpointWriteAlarms[endpoint].schedule(
          this.rpchip.usbDPRAM,
          bufferOffset,
          bufferLength,
          this.dpramSpan(bufferOffset, bufferLength),
          this.writeDelayMicroseconds * 1000.0
        );
      }
    }
  }

  endpointReadDone(
    endpoint: number,
    src: Uint8Array,
    length: number,
    delay = this.readDelayMicroseconds
  ) {
    this.endpointReadAlarms[endpoint].schedule(src, 0, length, length, delay * 1000.0);
  }

  finishRead(endpoint: number, buffer: Uint8Array, length: number) {
    const bufferOffset = this.getEndpointBufferOffset(endpoint, true);
    const bufControlReg = EP0_OUT_BUFFER_CONTROL + endpoint * 8;
    let bufControl = this.rpchip.usbDPRAMView.getUint32(bufControlReg, true);
    const requestedLength = bufControl & USB_BUF_CTRL_LEN_MASK;
    const newLength = Math.min(length, requestedLength);
    bufControl |= USB_BUF_CTRL_FULL;
    bufControl = (bufControl & ~USB_BUF_CTRL_LEN_MASK) | (newLength & USB_BUF_CTRL_LEN_MASK);
    this.rpchip.usbDPRAMView.setUint32(bufControlReg, bufControl, true);
    const inside = this.dpramSpan(bufferOffset, newLength);
    for (let i = 0; i < inside; i++) {
      this.rpchip.usbDPRAMView.setUint8(bufferOffset + i, buffer[i]);
    }
    this.indicateBufferReady(endpoint, true);
  }

  private checkInterrupts() {
    const { intStatus } = this;
    this.rpchip.setInterrupt(this.usbctrl_irq, !!intStatus);
  }

  resetDevice() {
    this.resetAlarm.schedule(10_000_000); // USB reset takes ~10ms
  }

  sendSetupPacket(setupPacket: Uint8Array) {
    // Setup packets are fixed 8 bytes per the USB spec (createSetupPacket's size).
    for (let i = 0; i < 8; i++) {
      this.rpchip.usbDPRAMView.setUint8(i, setupPacket[i]);
    }
    this.sieStatus |= SIE_SETUP_REC;
    this.sieStatusUpdated();
  }

  private indicateBufferReady(endpoint: number, out: boolean) {
    this.buffStatus |= 1 << (endpoint * 2 + (out ? 1 : 0));
    this.buffStatusUpdated();
  }

  private buffStatusUpdated() {
    if (this.buffStatus) {
      this.intRaw |= INTR_BUFF_STATUS;
    } else {
      this.intRaw &= ~INTR_BUFF_STATUS;
    }
    this.checkInterrupts();
  }

  private mirrorSieBit(sieBit: number, intRawBit: number) {
    if (this.sieStatus & sieBit) {
      this.intRaw |= intRawBit;
    } else {
      this.intRaw &= ~intRawBit;
    }
  }

  private sieStatusUpdated() {
    this.mirrorSieBit(SIE_TRANS_COMPLETE, INTR_TRANS_COMPLETE);
    this.mirrorSieBit(SIE_SETUP_REC, 1 << 16);
    this.mirrorSieBit(SIE_RESUME, 1 << 15);
    if (!(this.mainCtrl & HOST_NDEVICE)) {
      this.mirrorSieBit(SIE_SUSPENDED, 1 << 14);
    }
    this.mirrorSieBit(SIE_CONNECTED, 1 << 13);
    this.mirrorSieBit(SIE_BUS_RESET, 1 << 12);
    this.mirrorSieBit(SIE_VBUS_DETECTED, 1 << 11);
    this.mirrorSieBit(SIE_STALL_REC, 1 << 10);
    this.mirrorSieBit(SIE_CRC_ERROR, 1 << 9);
    this.mirrorSieBit(SIE_BIT_STUFF_ERROR, 1 << 8);
    this.mirrorSieBit(SIE_RX_OVERFLOW, 1 << 7);
    this.mirrorSieBit(SIE_RX_TIMEOUT, 1 << 6);
    this.mirrorSieBit(SIE_DATA_SEQ_ERROR, 1 << 5);
    this.mirrorSieBit(SIE_SHORT_PACKET, INTR_SHORT_PACKET);
    this.mirrorSieBit(SIE_ENDPOINT_ERROR, INTR_ENDPOINT_ERROR);
    this.checkInterrupts();
  }

  // ---- Host mode ----------------------------------------------------------
  // The controller is the bus master: it runs each packet of the endpoints the firmware
  // armed against the attached device. The device sees a packet when it starts; DPRAM and
  // the status registers show the outcome when it ends.

  /** Plugs a device into the host port. With the port and its pull-downs enabled, the
   * firmware sees it after the debounce time and a bus reset, as a speed change with a
   * HOST_CONN_DIS interrupt. */
  attachDevice(device: IUSBDevice) {
    this.hostUnplugging();
    this.device = device;
    this.deviceAttached = true;
    this.hostPortChanged();
  }

  detachDevice() {
    this.hostUnplugging();
    this.deviceAttached = false;
    this.hostPortChanged();
  }

  /** To be called after a save state was loaded. The device on the port is not part of
   * it: a connection the state shows ends, and the attached device connects anew. */
  hostStateRestored() {
    if (this.hostShowsConnection()) {
      this.hostUnplug();
    }
    this.hostPortChanged();
  }

  // The firmware has a device that it has not been told to have lost.
  private hostShowsConnection(): boolean {
    return (
      this.hostLink === HostLink.Up ||
      this.hostLink === HostLink.Suspended ||
      this.hostLink === HostLink.Resuming
    );
  }

  // The attached device is about to go away. If the firmware has seen it, it also has
  // to see the disconnect, whatever is attached by then.
  private hostUnplugging() {
    if (this.deviceAttached && this.hostShowsConnection()) {
      this.hostUnplug();
    }
  }

  private hostUnplug() {
    this.hostReplugPending = true;
    this.suspendAlarm.clockAlarm.cancel();
    this.linkAlarm.clockAlarm.schedule(HOST_DETACH_NANOS);
  }

  // Follows changes of the port's enables and of the attached device.
  private hostPortChanged() {
    const enabled = (this.mainCtrl & HOST_NDEVICE) !== 0 && (this.mainCtrl & CONTROLLER_EN) !== 0;
    if (!enabled) {
      if (this.hostLink !== HostLink.Down) {
        // Disabling the controller drops the connection without an interrupt.
        if (this.deviceAttached) {
          this.device.reset();
        }
        this.hostStop();
        this.sieStatus &= ~(SIE_SPEED_MASK | SIE_SUSPENDED);
        this.hostSetLineState(SIELineState.SE0);
        this.sieStatusUpdated();
      }
      this.hostUpdateFrames();
      return;
    }
    if (!this.hostReplugPending) {
      const debounced = this.deviceAttached && (this.sieCtrl & SIE_CTRL_PULLDOWN_EN) !== 0;
      if (this.hostLink === HostLink.Down && debounced) {
        this.hostLink = HostLink.Debounce;
        this.hostSetLineState(this.hostIdleState());
        this.linkAlarm.clockAlarm.schedule(HOST_DEBOUNCE_NANOS);
      } else if (
        (this.hostLink === HostLink.Debounce && !debounced) ||
        (this.hostLink === HostLink.Reset && !this.deviceAttached)
      ) {
        this.hostLink = HostLink.Down;
        this.hostSetLineState(SIELineState.SE0);
        this.linkAlarm.clockAlarm.cancel();
      }
    }
    this.hostUpdateFrames();
    this.hostScheduleIntEp();
  }

  // Cancels all bus activity.
  private hostStop() {
    this.linkAlarm.clockAlarm.cancel();
    this.suspendAlarm.clockAlarm.cancel();
    this.hostEndEpx();
    this.intEpAlarm.clockAlarm.cancel();
    this.intEpScheduled = false;
    this.intEpFlight = false;
    this.intEpDue = 0;
    this.hostLink = HostLink.Down;
    this.hostReplugPending = false;
  }

  private hostEndEpx() {
    this.epxAlarm.clockAlarm.cancel();
    this.epxState = HostEpx.Idle;
    this.epxDataPhase = false;
    this.epxTimedOut = false;
    this.epxStaleTimeout = false;
    this.epxStopped = false;
    this.epxFollows = false;
  }

  private hostSetLineState(state: number) {
    this.sieStatus &= ~(SIE_LINE_STATE_MASK << SIE_LINE_STATE_SHIFT);
    this.sieStatus |= state << SIE_LINE_STATE_SHIFT;
  }

  private hostIdleState(): number {
    return this.device.getSpeed() === 1 ? SIELineState.K : SIELineState.J;
  }

  private hostConnectionInterrupt() {
    this.intRaw |= INTR_HOST_CONN_DIS;
    this.sieStatusUpdated();
  }

  hostLinkFired() {
    if (this.hostReplugPending) {
      this.hostReplugPending = false;
      this.hostLink = HostLink.Down;
      this.sieStatus &= ~(SIE_SPEED_MASK | SIE_SUSPENDED);
      this.hostSetLineState(SIELineState.SE0);
      if (this.epxState !== HostEpx.Idle) {
        this.hostEndEpx();
        this.sieStatus |= SIE_RX_TIMEOUT;
      }
      this.hostConnectionInterrupt();
      this.hostPortChanged();
      return;
    }
    switch (this.hostLink) {
      case HostLink.Debounce:
        this.hostBusReset();
        break;
      case HostLink.Reset:
        this.device.reset();
        this.hostConnect();
        break;
      case HostLink.Resuming:
        this.hostConnect();
        break;
    }
  }

  private hostBusReset() {
    this.hostLink = HostLink.Reset;
    this.hostSetLineState(SIELineState.SE0);
    this.suspendAlarm.clockAlarm.cancel();
    this.linkAlarm.clockAlarm.schedule(HOST_RESET_NANOS);
    this.hostUpdateFrames();
  }

  private hostConnect() {
    this.hostLink = HostLink.Up;
    this.sieStatus &= ~SIE_SPEED_MASK;
    this.sieStatus |= this.device.getSpeed() << SIE_SPEED_SHIFT;
    this.hostSetLineState(this.hostIdleState());
    // The first SOF follows a frame later.
    this.sofRunning = this.hostFreezeFrames();
    this.sofAnchorNanos = this.rpchip.clock.getNanos();
    this.hostUpdateFrames();
    this.hostArmSuspend();
    this.hostConnectionInterrupt();
    this.hostKickEpx();
    this.hostScheduleIntEp();
  }

  private hostSieCtrlWritten(previous: number, value: number) {
    if (!(this.mainCtrl & HOST_NDEVICE)) {
      return;
    }
    this.hostPortChanged();
    const sofBits = SIE_CTRL_SOF_EN | SIE_CTRL_KEEP_ALIVE_EN;
    if (!(this.sieCtrl & sofBits)) {
      if (previous & sofBits) {
        this.hostArmSuspend();
      }
    } else {
      this.suspendAlarm.clockAlarm.cancel();
      if (this.hostLink === HostLink.Suspended && !this.hostReplugPending) {
        this.hostResume();
      }
    }
    if (
      value & SIE_CTRL_RESET_BUS &&
      this.mainCtrl & CONTROLLER_EN &&
      this.hostShowsConnection() &&
      !this.hostReplugPending
    ) {
      this.sieStatus &= ~(SIE_SPEED_MASK | SIE_SUSPENDED);
      this.hostBusReset();
      this.hostConnectionInterrupt();
    }
    if (value & SIE_CTRL_STOP_TRANS) {
      // A packet on the bus still completes and reports the device's answer. (The board
      // shows this for NAK; the other answers are assumed to behave the same.)
      if (this.epxState === HostEpx.Flight && this.epxResult !== HOST_TIMEOUT) {
        this.epxStopped = true;
      } else {
        this.hostEndEpx();
      }
    }
    if (value & SIE_CTRL_START_TRANS) {
      const unanswered = this.epxState !== HostEpx.Idle && this.epxTimedOut;
      this.hostEndEpx();
      this.epxStaleTimeout = unanswered;
      this.epxNextSlot = 0;
      this.hostScheduleEpx(0);
    }
  }

  // ---- Suspend ------------------------------------------------------------

  // Without SOFs or keep-alives, a bus that carries no packets gets suspended.
  private hostArmSuspend() {
    if (
      this.hostLink === HostLink.Up &&
      !(this.sieCtrl & (SIE_CTRL_SOF_EN | SIE_CTRL_KEEP_ALIVE_EN))
    ) {
      this.lastPacketNanos = this.rpchip.clock.getNanos();
      this.suspendAlarm.clockAlarm.schedule(HOST_SUSPEND_NANOS);
    }
  }

  hostSuspendFired() {
    if (this.hostLink !== HostLink.Up) {
      return;
    }
    const idle: Float64 = this.rpchip.clock.getNanos() - this.lastPacketNanos;
    if (
      this.epxState === HostEpx.Scheduled ||
      this.epxState === HostEpx.Flight ||
      this.hostArmedIntEps()
    ) {
      this.suspendAlarm.clockAlarm.schedule(HOST_SUSPEND_NANOS);
    } else if (idle < HOST_SUSPEND_NANOS - 1) {
      this.suspendAlarm.clockAlarm.schedule(HOST_SUSPEND_NANOS - idle);
    } else {
      this.hostLink = HostLink.Suspended;
      this.sieStatus &= ~SIE_SPEED_MASK;
      this.sieStatus |= SIE_SUSPENDED;
      this.hostUpdateFrames();
      this.hostConnectionInterrupt();
    }
  }

  private hostResume() {
    this.hostLink = HostLink.Resuming;
    this.sieStatus &= ~SIE_SUSPENDED;
    this.hostSetLineState(this.hostIdleState() ^ (SIELineState.J | SIELineState.K));
    this.linkAlarm.clockAlarm.schedule(HOST_RESUME_NANOS);
    this.sieStatusUpdated();
  }

  // ---- Frames -------------------------------------------------------------

  private hostFrameIndex(): number {
    return Math.floor((this.rpchip.clock.getNanos() - this.sofAnchorNanos) / HOST_FRAME_NANOS);
  }

  // Time since the current frame began.
  private hostFrameOffset(): Float64 {
    const elapsed: Float64 = this.rpchip.clock.getNanos() - this.sofAnchorNanos;
    return elapsed - Math.floor(elapsed / HOST_FRAME_NANOS) * HOST_FRAME_NANOS;
  }

  private hostFrameNumber() {
    if (!(this.mainCtrl & HOST_NDEVICE)) {
      return 0;
    }
    return this.sofRunning ? (this.hostFrameIndex() + this.sofOffset) & 0x7ff : this.sofFrozen;
  }

  // Stops the frame counter at its current value; returns false for sofRunning.
  private hostFreezeFrames(): boolean {
    if (this.sofRunning) {
      this.sofFrozen = (this.hostFrameIndex() + this.sofOffset) & 0x7ff;
    }
    return false;
  }

  private hostUpdateFrames() {
    const run =
      (this.mainCtrl & HOST_NDEVICE) !== 0 &&
      (this.mainCtrl & CONTROLLER_EN) !== 0 &&
      (this.sieCtrl & SIE_CTRL_SOF_EN) !== 0 &&
      this.hostLink !== HostLink.Reset &&
      this.hostLink !== HostLink.Suspended &&
      this.hostLink !== HostLink.Resuming;
    if (run && !this.sofRunning) {
      this.sofOffset = this.sofFrozen - this.hostFrameIndex();
      this.sofRunning = true;
    } else if (!run && this.sofRunning) {
      this.sofRunning = this.hostFreezeFrames();
    }
  }

  // ---- Packets ------------------------------------------------------------

  // Packets reach the device only while SIE_STATUS shows its connection.
  private hostDeviceReachable(devAddr: number): boolean {
    return (
      this.hostLink === HostLink.Up &&
      !this.hostReplugPending &&
      this.device.getAddress() === devAddr
    );
  }

  // Time the bits of a data field take, including the stuffed bit after six ones.
  private hostDataNanos(data: Uint8Array, length: number): Float64 {
    let bits = 8 * length;
    let ones = 0;
    for (let i = 0; i < length; i++) {
      const value = data[i];
      for (let bit = 0; bit < 8; bit++) {
        if ((value >> bit) & 1) {
          ones++;
          if (ones === 6) {
            bits++;
            ones = 0;
          }
        } else {
          ones = 0;
        }
      }
    }
    return (bits * 1000) / 12;
  }

  // Buffer addresses wrap at the end of DPRAM.
  private hostReadBuffer(bufferOffset: number, length: number) {
    for (let i = 0; i < length; i++) {
      this.hostBuf[i] = this.rpchip.usbDPRAM[(bufferOffset + i) & HOST_DPRAM_MASK];
    }
  }

  // Finishes the buffer in `slot` (0 or 1): hands it back to software, and for IN
  // copies the received bytes into DPRAM.
  private hostCompleteBuffer(
    bufferControlOffset: number,
    slot: number,
    isOut: boolean,
    bufferOffset: number,
    data: Uint8Array,
    bytes: number
  ) {
    const shift = slot * USB_BUF1_SHIFT;
    let control = this.rpchip.usbDPRAMView.getUint32(bufferControlOffset, true);
    let half = (control >>> shift) & 0xffff;
    half &= ~USB_BUF_CTRL_AVAILABLE;
    if (isOut) {
      half &= ~USB_BUF_CTRL_FULL;
    } else {
      half |= USB_BUF_CTRL_FULL;
      half = (half & ~USB_BUF_CTRL_LEN_MASK) | (bytes & USB_BUF_CTRL_LEN_MASK);
      for (let i = 0; i < bytes; i++) {
        this.rpchip.usbDPRAM[(bufferOffset + i) & HOST_DPRAM_MASK] = data[i];
      }
    }
    control = (control & ~(0xffff << shift)) | (half << shift);
    this.rpchip.usbDPRAMView.setUint32(bufferControlOffset, control, true);
  }

  // A buffer runs once software has made it AVAILABLE, with FULL saying that it holds
  // data: set for OUT, clear for IN.
  private hostBufferReady(half: number, isOut: boolean): boolean {
    return (half & USB_BUF_CTRL_AVAILABLE) !== 0 && ((half & USB_BUF_CTRL_FULL) !== 0) === isOut;
  }

  private hostBufferDone(bit: number, slot: number, doubleBuffered: boolean) {
    const mask = 1 << bit;
    const half = slot ? mask : 0;
    if (doubleBuffered && this.buffStatus & mask) {
      this.buffSecond |= mask;
      this.buffSecondHalf = (this.buffSecondHalf & ~mask) | half;
    } else {
      this.buffStatus |= mask;
      this.buffCpuShouldHandle = (this.buffCpuShouldHandle & ~mask) | half;
    }
    this.buffStatusUpdated();
  }

  private hostDPRAMUpdated(offset: number, value: number) {
    const available = (value | (value >>> USB_BUF1_SHIFT)) & USB_BUF_CTRL_AVAILABLE;
    if (offset === HOST_EPX_BUF_CTRL) {
      if (available) {
        this.hostKickEpx();
        this.hostRetryEpxNow();
      }
    } else if (
      offset >= HOST_INT_EP_CTRL &&
      offset < HOST_INT_EP_BUF_CTRL + 8 * HOST_INT_EP_COUNT
    ) {
      this.hostScheduleIntEp();
    }
  }

  // ---- EPX ----------------------------------------------------------------

  private hostScheduleEpx(delayNanos: Float64) {
    this.epxState = HostEpx.Scheduled;
    this.epxAlarm.clockAlarm.schedule(delayNanos);
  }

  private hostKickEpx() {
    if (this.epxState === HostEpx.Waiting) {
      this.hostScheduleEpx(0);
    }
  }

  // Ends the pause between two attempts of an unanswered transaction.
  private hostRetryEpxNow() {
    if (this.epxState === HostEpx.Scheduled && this.epxTimedOut) {
      this.hostScheduleEpx(0);
    }
  }

  hostEpxFired() {
    if (this.epxState === HostEpx.Scheduled) {
      this.hostStartEpxPacket();
    } else if (this.epxState === HostEpx.Flight) {
      this.hostEndEpxPacket();
    }
  }

  private hostStartEpxPacket() {
    if (!(this.mainCtrl & CONTROLLER_EN) || this.hostLink === HostLink.Suspended) {
      this.hostEndEpx();
      return;
    }
    if (this.hostLink === HostLink.Reset || this.hostLink === HostLink.Resuming) {
      this.epxState = HostEpx.Waiting;
      return;
    }
    const sieCtrl = this.sieCtrl;
    const isSetup = (sieCtrl & SIE_CTRL_SEND_SETUP) !== 0 && !this.epxDataPhase;
    const isOut = (sieCtrl & SIE_CTRL_SEND_DATA) !== 0;
    if (!isSetup && !isOut && !(sieCtrl & SIE_CTRL_RECEIVE_DATA)) {
      this.hostEndEpx();
      return;
    }
    let slot = 0;
    let length = 8;
    let bufferOffset = 0;
    if (!isSetup) {
      const epxCtrl = this.rpchip.usbDPRAMView.getUint32(HOST_EPX_CTRL, true);
      const control = this.rpchip.usbDPRAMView.getUint32(HOST_EPX_BUF_CTRL, true);
      slot = epxCtrl & USB_CTRL_DOUBLE_BUF ? this.epxNextSlot : 0;
      const half = (control >>> (slot * USB_BUF1_SHIFT)) & 0xffff;
      if (!this.hostBufferReady(half, isOut)) {
        this.epxState = HostEpx.Waiting;
        this.epxFollows = false;
        return;
      }
      length = half & USB_BUF_CTRL_LEN_MASK;
      bufferOffset = (epxCtrl & USB_CTRL_BUFFER_ADDRESS_MASK) + slot * USB_BUF1_OFFSET;
    }
    if (this.sofRunning) {
      const offset: Float64 = this.hostFrameOffset();
      // The token of a following IN packet goes out a little after the previous status.
      const lead = this.epxFollows && !isOut ? HOST_NEXT_IN_LEAD_NANOS : 0;
      const late = offset + lead > HOST_LATEST_START_NANOS;
      if (offset < HOST_SOF_NANOS - 1 || late) {
        const frame = late ? HOST_FRAME_NANOS : 0;
        this.epxFollows = false;
        this.hostScheduleEpx(frame + HOST_SOF_NANOS - offset);
        return;
      }
    }

    this.epxState = HostEpx.Flight;
    this.epxIsSetup = isSetup;
    this.epxIsOut = isOut || isSetup;
    this.epxSlot = slot;
    this.epxLength = length;
    this.epxBufferOffset = bufferOffset;
    if (this.epxStaleTimeout) {
      this.epxResult = HOST_TIMEOUT;
      this.epxAlarm.clockAlarm.schedule(HOST_IN_TIMEOUT_NANOS);
      return;
    }

    const address = this.addrEndp;
    const devAddr = address & 0x7f;
    const endpoint = (address >> 16) & 0xf;
    const reachable = this.hostDeviceReachable(devAddr);
    const now: Float64 = this.rpchip.clock.getNanos();
    let result = HOST_TIMEOUT;
    let duration: Float64 = 0;
    if (this.epxIsOut) {
      let base = this.epxFollows ? HOST_NEXT_PACKET_NANOS : HOST_OUT_NANOS;
      if (isSetup) {
        base = HOST_SETUP_NANOS;
        for (let i = 0; i < 8; i++) {
          this.hostBuf[i] = this.rpchip.usbDPRAM[i];
        }
      } else {
        this.hostReadBuffer(bufferOffset, length);
      }
      duration = base + this.hostDataNanos(this.hostBuf, length);
      if (!reachable) {
        duration = isSetup ? HOST_SETUP_TIMEOUT_NANOS : duration - HOST_OUT_TIMEOUT_EARLY_NANOS;
      } else if (isSetup) {
        result = this.device.handleSetup(this.hostBuf);
      } else {
        result = this.device.handleOut(endpoint, this.hostBuf, length, now + duration);
      }
    } else {
      const base = this.epxFollows ? HOST_NEXT_PACKET_NANOS : HOST_IN_NANOS;
      if (reachable) {
        const end: Float64 = now + base + (length * 2000) / 3;
        result = this.device.handleIn(endpoint, this.epxData, length, end);
      }
      if (result >= 0) {
        result = Math.min(result, length);
        duration = base + this.hostDataNanos(this.epxData, result);
      } else if (result === HOST_NAK) {
        duration = HOST_IN_NAK_NANOS;
      } else if (result === HOST_STALL) {
        duration = HOST_IN_STALL_NANOS;
      } else {
        duration = HOST_IN_TIMEOUT_NANOS;
      }
    }
    this.epxResult = result;
    const delayFs = (this.nakPoll >>> 16) & 0x3ff;
    const spacing = (delayFs + HOST_NAK_OVERHEAD_MICROS) * 1000;
    this.epxRetryNanos = spacing > duration ? spacing - duration : 0;
    this.epxAlarm.clockAlarm.schedule(duration);
  }

  private hostHasRP2350Errors(): boolean {
    return this.isRP2350 && (this.mainCtrl & HOST_NDEVICE) !== 0;
  }

  // Reports an unanswered EPX packet. Returns whether that changed any status.
  private hostEpxTimeout(): boolean {
    let bits = SIE_RX_TIMEOUT;
    if (!this.epxIsSetup && this.isRP2350) {
      bits |= SIE_ENDPOINT_ERROR;
      this.epRxError |= 1;
    }
    const changed = (this.sieStatus & bits) !== bits;
    this.sieStatus |= bits;
    this.sieStatusUpdated();
    return changed;
  }

  private hostEndEpxPacket() {
    this.lastPacketNanos = this.rpchip.clock.getNanos();
    if (this.epxStaleTimeout) {
      this.epxStaleTimeout = false;
      this.hostEpxTimeout();
      this.hostScheduleEpx(0);
      return;
    }
    const result = this.epxResult;
    this.epxTimedOut = result === HOST_TIMEOUT;
    if (result === HOST_NAK) {
      this.sieStatus |= SIE_NAK_REC;
      this.sieStatusUpdated();
      if (this.epxStopped) {
        this.hostEndEpx();
      } else {
        this.hostScheduleEpx(this.epxRetryNanos);
      }
      return;
    }
    if (result === HOST_TIMEOUT) {
      // Retried until STOP_TRANS; the buffer stays AVAILABLE.
      this.hostScheduleEpx(this.hostEpxTimeout() ? 0 : HOST_IDLE_RETRY_NANOS);
      return;
    }
    if (result === HOST_STALL) {
      if (!this.epxIsSetup) {
        // The buffer in use is handed back empty (IN) or unsent (OUT).
        this.hostCompleteBuffer(
          HOST_EPX_BUF_CTRL,
          this.epxSlot,
          this.epxIsOut,
          this.epxBufferOffset,
          this.epxData,
          0
        );
      }
      this.hostEndEpx();
      this.sieStatus |= SIE_STALL_REC;
      this.sieStatusUpdated();
      return;
    }

    if (this.epxIsOut) {
      this.sieStatus |= SIE_ACK_REC;
    }
    if (this.epxIsSetup) {
      if (this.sieCtrl & (SIE_CTRL_SEND_DATA | SIE_CTRL_RECEIVE_DATA) && !this.epxStopped) {
        // TRANS_COMPLETE comes at the end of the data phase.
        this.epxDataPhase = true;
        this.sieStatusUpdated();
        this.hostStartEpxPacket();
      } else {
        this.hostEndEpx();
        this.sieStatus |= SIE_TRANS_COMPLETE;
        this.sieStatusUpdated();
      }
      return;
    }

    const isOut = this.epxIsOut;
    const slot = this.epxSlot;
    const length = this.epxLength;
    const bytes = isOut ? length : result;
    const control = this.rpchip.usbDPRAMView.getUint32(HOST_EPX_BUF_CTRL, true);
    const last = ((control >>> (slot * USB_BUF1_SHIFT)) & USB_BUF_CTRL_LAST) !== 0;
    const short = !isOut && bytes < length;
    const done = last || short || (!isOut && bytes === 0);
    this.hostCompleteBuffer(
      HOST_EPX_BUF_CTRL,
      slot,
      isOut,
      this.epxBufferOffset,
      this.epxData,
      bytes
    );
    const epxCtrl = this.rpchip.usbDPRAMView.getUint32(HOST_EPX_CTRL, true);
    const doubleBuffered = (epxCtrl & USB_CTRL_DOUBLE_BUF) !== 0;
    if (doubleBuffered) {
      this.epxNextSlot = slot ^ 1;
    }
    const perBuffer = (epxCtrl & USB_CTRL_INTERRUPT_PER_TRANSFER) !== 0;
    const perPair = (epxCtrl & USB_CTRL_INTERRUPT_PER_DOUBLE_BUFFER) !== 0;
    if (perBuffer || (perPair && (done || slot === 1))) {
      this.hostBufferDone(0, slot, doubleBuffered);
    }
    if (short && this.isRP2350) {
      this.sieStatus |= SIE_SHORT_PACKET;
    }
    if (done) {
      this.sieStatus |= SIE_TRANS_COMPLETE;
    }
    this.sieStatusUpdated();
    if (done || this.epxStopped) {
      this.hostEndEpx();
    } else {
      this.epxFollows = true;
      this.hostStartEpxPacket();
    }
  }

  // ---- Interrupt endpoints ------------------------------------------------
  // Single-buffered, served once per frame while enabled in INT_EP_CTRL with an
  // available buffer, one after the other following the SOF. TinyUSB uses them for bulk
  // as well. Only a completed buffer is reported: no status for NAK, STALL or timeout.

  private hostIntEpArmed(n: number): boolean {
    if (!(this.intEpCtrl & (1 << n))) {
      return false;
    }
    const endpointControl = this.rpchip.usbDPRAMView.getUint32(
      HOST_INT_EP_CTRL + 8 * (n - 1),
      true
    );
    const bufferControl = this.rpchip.usbDPRAMView.getUint32(
      HOST_INT_EP_BUF_CTRL + 8 * (n - 1),
      true
    );
    const isOut = (this.addrEndpInt[n - 1] & (1 << 25)) !== 0;
    return (
      (endpointControl & USB_CTRL_ENABLE) !== 0 &&
      this.hostBufferReady(bufferControl & 0xffff, isOut)
    );
  }

  private hostArmedIntEps(): number {
    let armed = 0;
    if (this.intEpCtrl) {
      for (let n = 1; n <= HOST_INT_EP_COUNT; n++) {
        if (this.hostIntEpArmed(n)) {
          armed |= 1 << n;
        }
      }
    }
    return armed;
  }

  // Wakes at the start of the next frame if there is an endpoint to serve then.
  private hostScheduleIntEp() {
    if (
      this.intEpScheduled ||
      this.intEpFlight ||
      !(this.mainCtrl & CONTROLLER_EN) ||
      !this.hostArmedIntEps()
    ) {
      return;
    }
    this.intEpScheduled = true;
    this.intEpAlarm.clockAlarm.schedule(HOST_FRAME_NANOS - this.hostFrameOffset() + HOST_SOF_NANOS);
  }

  hostIntEpFired() {
    if (this.intEpFlight) {
      this.intEpFlight = false;
      this.hostEndIntEpPacket();
    } else {
      this.intEpScheduled = false;
      // Endpoints armed from now on wait for the next frame.
      const frame = this.hostFrameIndex();
      const armed = this.hostArmedIntEps();
      this.intEpDue = 0;
      for (let n = 1; n <= HOST_INT_EP_COUNT; n++) {
        const endpointControl = this.rpchip.usbDPRAMView.getUint32(
          HOST_INT_EP_CTRL + 8 * (n - 1),
          true
        );
        const interval =
          ((endpointControl >>> USB_CTRL_HOST_INTERVAL_SHIFT) & USB_CTRL_HOST_INTERVAL_MASK) + 1;
        const since = frame - this.intEpPolledFrame[n];
        if (armed & (1 << n) && (since >= interval || since < 0)) {
          this.intEpDue |= 1 << n;
          this.intEpPolledFrame[n] = frame;
        }
      }
    }
    for (let n = 1; n <= HOST_INT_EP_COUNT && this.intEpDue; n++) {
      if (this.intEpDue & (1 << n)) {
        this.intEpDue &= ~(1 << n);
        if (this.hostStartIntEpPacket(n)) {
          return;
        }
      }
    }
    this.hostScheduleIntEp();
  }

  private hostStartIntEpPacket(n: number): boolean {
    const busy =
      this.hostLink === HostLink.Reset ||
      this.hostLink === HostLink.Suspended ||
      this.hostLink === HostLink.Resuming;
    if (busy || !this.hostIntEpArmed(n)) {
      return false;
    }
    const endpointControl = this.rpchip.usbDPRAMView.getUint32(
      HOST_INT_EP_CTRL + 8 * (n - 1),
      true
    );
    const bufferControl = this.rpchip.usbDPRAMView.getUint32(
      HOST_INT_EP_BUF_CTRL + 8 * (n - 1),
      true
    );
    const address = this.addrEndpInt[n - 1];
    const devAddr = address & 0x7f;
    const endpoint = (address >> 16) & 0xf;
    const isOut = (address & (1 << 25)) !== 0;
    const length = bufferControl & USB_BUF_CTRL_LEN_MASK;
    const bufferOffset = endpointControl & USB_CTRL_BUFFER_ADDRESS_MASK;
    const reachable = this.hostDeviceReachable(devAddr);
    const now: Float64 = this.rpchip.clock.getNanos();
    let result = HOST_TIMEOUT;
    let duration: Float64 = 0;
    if (isOut) {
      this.hostReadBuffer(bufferOffset, length);
      duration = HOST_OUT_NANOS + this.hostDataNanos(this.hostBuf, length);
      if (reachable) {
        result = this.device.handleOut(endpoint, this.hostBuf, length, now + duration);
      }
    } else {
      duration = HOST_IN_TIMEOUT_NANOS;
      if (reachable) {
        const end: Float64 = now + HOST_IN_NANOS + (length * 2000) / 3;
        result = this.device.handleIn(endpoint, this.intEpData, length, end);
      }
      if (result >= 0) {
        result = Math.min(result, length);
        duration = HOST_IN_NANOS + this.hostDataNanos(this.intEpData, result);
      }
    }
    this.intEpFlight = true;
    this.intEpNumber = n;
    this.intEpResult = result;
    this.intEpIsOut = isOut;
    this.intEpLength = length;
    this.intEpBufferOffset = bufferOffset;
    this.intEpAlarm.clockAlarm.schedule(duration);
    return true;
  }

  private hostEndIntEpPacket() {
    this.lastPacketNanos = this.rpchip.clock.getNanos();
    const result = this.intEpResult;
    if (result < 0) {
      return;
    }
    const n = this.intEpNumber;
    const isOut = this.intEpIsOut;
    if (isOut) {
      this.sieStatus |= SIE_ACK_REC;
      this.sieStatusUpdated();
    }
    this.hostCompleteBuffer(
      HOST_INT_EP_BUF_CTRL + 8 * (n - 1),
      0,
      isOut,
      this.intEpBufferOffset,
      this.intEpData,
      isOut ? this.intEpLength : result
    );
    if (!isOut) {
      // A received buffer reads back with LAST set, whether or not it was armed so.
      const offset = HOST_INT_EP_BUF_CTRL + 8 * (n - 1);
      const control = this.rpchip.usbDPRAMView.getUint32(offset, true);
      this.rpchip.usbDPRAMView.setUint32(offset, control | USB_BUF_CTRL_LAST, true);
    }
    const endpointControl = this.rpchip.usbDPRAMView.getUint32(
      HOST_INT_EP_CTRL + 8 * (n - 1),
      true
    );
    if (endpointControl & USB_CTRL_INTERRUPT_PER_TRANSFER) {
      // Both directions report on the endpoint's IN bit.
      this.hostBufferDone(2 * n, 0, false);
    }
  }

  transferState(s: SaveStateStream) {
    this.mainCtrl = s.i32(this.mainCtrl);
    this.intRaw = s.i32(this.intRaw);
    this.intEnable = s.i32(this.intEnable);
    this.intForce = s.i32(this.intForce);
    this.sieStatus = s.i32(this.sieStatus);
    this.buffStatus = s.i32(this.buffStatus);
    this.readDelayMicroseconds = s.i32(this.readDelayMicroseconds);
    this.writeDelayMicroseconds = s.i32(this.writeDelayMicroseconds);
    this.sieCtrl = s.i32(this.sieCtrl);
    this.usbPwr = s.i32(this.usbPwr);
    this.nakPoll = s.i32(this.nakPoll);
    this.sofWr = s.i32(this.sofWr);
    this.intEpCtrl = s.i32(this.intEpCtrl);
    this.addrEndp = s.i32(this.addrEndp);
    s.i32array(this.addrEndpInt, HOST_INT_EP_COUNT);
    this.epRxError = s.i32(this.epRxError);
    this.hostLink = s.i32(this.hostLink);
    this.hostReplugPending = s.bool(this.hostReplugPending);
    this.sofRunning = s.bool(this.sofRunning);
    this.sofAnchorNanos = s.f64(this.sofAnchorNanos);
    this.sofOffset = s.i32(this.sofOffset);
    this.sofFrozen = s.i32(this.sofFrozen);
    this.lastPacketNanos = s.f64(this.lastPacketNanos);
    this.buffSecond = s.i32(this.buffSecond);
    this.buffSecondHalf = s.i32(this.buffSecondHalf);
    this.buffCpuShouldHandle = s.i32(this.buffCpuShouldHandle);
    this.epxState = s.i32(this.epxState);
    this.epxDataPhase = s.bool(this.epxDataPhase);
    this.epxNextSlot = s.i32(this.epxNextSlot);
    this.epxTimedOut = s.bool(this.epxTimedOut);
    this.epxStaleTimeout = s.bool(this.epxStaleTimeout);
    this.epxStopped = s.bool(this.epxStopped);
    this.epxFollows = s.bool(this.epxFollows);
    this.epxResult = s.i32(this.epxResult);
    this.epxIsSetup = s.bool(this.epxIsSetup);
    this.epxIsOut = s.bool(this.epxIsOut);
    this.epxSlot = s.i32(this.epxSlot);
    this.epxLength = s.i32(this.epxLength);
    this.epxBufferOffset = s.i32(this.epxBufferOffset);
    this.epxRetryNanos = s.f64(this.epxRetryNanos);
    s.u8array(this.epxData, MAX_BUFFER_SIZE);
    this.intEpScheduled = s.bool(this.intEpScheduled);
    this.intEpFlight = s.bool(this.intEpFlight);
    this.intEpDue = s.i32(this.intEpDue);
    this.intEpNumber = s.i32(this.intEpNumber);
    this.intEpResult = s.i32(this.intEpResult);
    this.intEpIsOut = s.bool(this.intEpIsOut);
    this.intEpLength = s.i32(this.intEpLength);
    this.intEpBufferOffset = s.i32(this.intEpBufferOffset);
    s.i32array(this.intEpPolledFrame, HOST_INT_EP_COUNT + 1);
    s.u8array(this.intEpData, MAX_BUFFER_SIZE);
    this.warnedOnce = s.i32(this.warnedOnce);
    for (let i = 0; i < ENDPOINT_COUNT; i++) {
      this.endpointReadAlarms[i].transferState(s);
      this.endpointWriteAlarms[i].transferState(s);
    }
  }
}
