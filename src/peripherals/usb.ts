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

// Endpoint control bits
const USB_CTRL_ENABLE = 1 << 31;
const USB_CTRL_INTERRUPT_PER_DOUBLE_BUFFER = 1 << 28;
const USB_CTRL_BUFFER_ADDRESS_MASK = 0xffc0;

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

// MAIN_CTRL bits
const SIM_TIMING = 1 << 31;
const HOST_NDEVICE = 1 << 1;
const CONTROLLER_EN = 1 << 0;

// SIE_CTRL bits (host)
const SIE_CTRL_PULLDOWN_EN = 1 << 15;
const SIE_CTRL_RESET_BUS = 1 << 13;
const SIE_CTRL_RESUME = 1 << 12;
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
const INTE_RP2350_ONLY = 0x00f00000;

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
const SIE_BUS_RESET = 1 << 19;
const SIE_TRANS_COMPLETE = 1 << 18;
const SIE_SETUP_REC = 1 << 17;
const SIE_CONNECTED = 1 << 16;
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

// Responses of an attached device's packet handlers (see usb/device.ts), plus the
// controller's own result for a device that does not answer.
const HOST_ACK = 0;
const HOST_NAK = -1;
const HOST_STALL = -2;
const HOST_TIMEOUT = -3;

// What a pass over the host's pending work found.
const HOST_PROGRESS = 1;
const HOST_NAKED = 2;

// Time from enabling the port (or plugging in) to the speed change being visible.
const HOST_CONNECT_DELAY_NANOS = 1_000_000;

// SIE Line states
enum SIELineState {
  SE0 = 0b00,
  J = 0b01,
  K = 0b10,
  SE1 = 0b11,
}

const SIE_WRITECLEAR_MASK =
  SIE_DATA_SEQ_ERROR |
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

// Runs the controller's host-mode work (connection changes, EPX and interrupt-endpoint
// packets) when its time comes.
class USBHostAlarm implements AlarmCallback {
  clockAlarm!: IAlarm;

  constructor(private readonly usb: RPUSBController) {}

  fire() {
    this.usb.hostPass();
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
  private readonly hostAlarm: USBHostAlarm;

  // Host mode
  private sieCtrl = 0;
  private usbPwr = 0;
  private nakPoll = 0;
  private sofWr = 0;
  private intEpCtrl = 0;
  private addrEndp = 0;
  private readonly addrEndpInt = new Int32Array(HOST_INT_EP_COUNT);
  private epxActive = false;
  private hostPassQueued = false;
  private hostConnDirty = false;
  // A connection shown in SIE_STATUS has ended, even if a device is attached again.
  private hostReplugPending = false;
  // The SETUP of the running EPX transaction is done and its data phase follows.
  private epxDataPhase = false;
  private warnedOnce = 0;
  private readonly isRP2350: boolean;
  // Scratch for packet payloads between DPRAM and the attached device.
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

  // Host mode: time per bus pass (one packet per active endpoint), and how long a
  // NAKed endpoint waits before the next attempt.
  hostPacketDelayMicroseconds = 25;
  hostNakRetryMicroseconds = 100;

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
    this.hostAlarm = new USBHostAlarm(this);
    this.hostAlarm.clockAlarm = clock.createAlarm(this.hostAlarm);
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
    this.hostAlarm.clockAlarm.cancel();
    this.epxActive = false;
    this.epxDataPhase = false;
    this.hostPassQueued = false;
    this.hostConnDirty = false;
    this.hostReplugPending = false;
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
        return 0;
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
        this.hostConnectionChanged();
        break;
      case SIE_CTRL:
        this.sieCtrl = value & ~SIE_CTRL_SELF_CLEARING;
        this.hostSieCtrlWritten(value);
        break;
      case SOF_WR:
        this.sofWr = value & 0x7ff;
        break;
      case INT_EP_CTRL:
        this.intEpCtrl = value & 0xfffe;
        this.scheduleHostPass(this.hostPacketDelayMicroseconds * 1000.0);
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
        break;
      case BUFF_STATUS:
        this.buffStatus &= ~this.rawWriteValue;
        this.buffStatusUpdated();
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
        this.sieStatusUpdated();
        break;
      case INTE:
        if (this.mainCtrl & HOST_NDEVICE) {
          if (value & INTE_HOST_SOF) {
            this.warnOnce(WARNED_HOST_SOF, 'The HOST_SOF interrupt is not modelled');
          }
          if (this.isRP2350 && value & INTE_RP2350_ONLY) {
            this.warnOnce(
              WARNED_RP2350_INTE,
              'Interrupts enabled by INTE bits 20-23 are not modelled'
            );
          }
        }
        this.intEnable = value & 0xfffff;
        this.checkInterrupts();
        break;
      case INTF:
        this.intForce = value & 0xfffff;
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
    this.mirrorSieBit(SIE_SUSPENDED, 1 << 14);
    this.mirrorSieBit(SIE_CONNECTED, 1 << 13);
    this.mirrorSieBit(SIE_BUS_RESET, 1 << 12);
    this.mirrorSieBit(SIE_VBUS_DETECTED, 1 << 11);
    this.mirrorSieBit(SIE_STALL_REC, 1 << 10);
    this.mirrorSieBit(SIE_CRC_ERROR, 1 << 9);
    this.mirrorSieBit(SIE_BIT_STUFF_ERROR, 1 << 8);
    this.mirrorSieBit(SIE_RX_OVERFLOW, 1 << 7);
    this.mirrorSieBit(SIE_RX_TIMEOUT, 1 << 6);
    this.mirrorSieBit(SIE_DATA_SEQ_ERROR, 1 << 5);
    this.checkInterrupts();
  }

  // ---- Host mode ----------------------------------------------------------
  // The controller is the bus master: it polls the endpoints the firmware armed and
  // runs each packet against the attached device after a short delay.

  /** Plugs a device into the host port. The firmware sees it once it has enabled the
   * port and its pull-downs, as a speed change with a HOST_CONN_DIS interrupt. */
  attachDevice(device: IUSBDevice) {
    this.hostUnplugging();
    device.reset();
    this.device = device;
    this.deviceAttached = true;
    this.hostConnectionChanged();
  }

  detachDevice() {
    this.hostUnplugging();
    this.deviceAttached = false;
    this.hostConnectionChanged();
  }

  /** To be called after a save state was loaded. The device on the port is not part of
   * it: a connection the state shows ends, and the attached device connects anew. */
  hostStateRestored() {
    if (this.sieStatus & SIE_SPEED_MASK) {
      this.hostReplugPending = true;
    }
    this.hostConnectionChanged();
  }

  // The attached device is about to go away. If the firmware has seen it, it also has
  // to see the disconnect, whatever is attached by the next bus pass.
  private hostUnplugging() {
    if (this.deviceAttached && this.sieStatus & SIE_SPEED_MASK) {
      this.hostReplugPending = true;
    }
  }

  // Packets reach the device only while SIE_STATUS shows its connection.
  private hostDeviceReachable(devAddr: number): boolean {
    return (
      this.deviceAttached &&
      !this.hostReplugPending &&
      (this.sieStatus & SIE_SPEED_MASK) !== 0 &&
      this.device.getAddress() === devAddr
    );
  }

  private hostFrameNumber() {
    if (this.mainCtrl & HOST_NDEVICE && this.sieCtrl & SIE_CTRL_SOF_EN) {
      // One SOF per millisecond.
      return (this.rpchip.clock.getNanos() / 1000000) & 0x7ff;
    }
    return 0;
  }

  private scheduleHostPass(delayNanos: Float64) {
    if (!this.hostPassQueued) {
      this.hostPassQueued = true;
      this.hostAlarm.clockAlarm.schedule(delayNanos);
    }
  }

  private hostConnectionChanged() {
    if (
      this.hostReplugPending ||
      this.hostSpeed() !== (this.sieStatus & SIE_SPEED_MASK) >> SIE_SPEED_SHIFT
    ) {
      this.hostConnDirty = true;
      this.scheduleHostPass(HOST_CONNECT_DELAY_NANOS);
    }
  }

  private hostSieCtrlWritten(value: number) {
    if (!(this.mainCtrl & HOST_NDEVICE)) {
      return;
    }
    this.hostConnectionChanged();
    if (value & SIE_CTRL_RESET_BUS && this.deviceAttached) {
      this.device.reset();
    }
    if (value & SIE_CTRL_STOP_TRANS) {
      this.epxActive = false;
    }
    if (value & SIE_CTRL_START_TRANS) {
      this.epxActive = true;
      this.epxDataPhase = false;
      this.scheduleHostPass(this.hostPacketDelayMicroseconds * 1000.0);
    }
  }

  private hostDPRAMUpdated(offset: number, value: number) {
    const available = (value | (value >>> USB_BUF1_SHIFT)) & USB_BUF_CTRL_AVAILABLE;
    if (!available) {
      return;
    }
    const intEp = offset - HOST_INT_EP_BUF_CTRL;
    if (
      offset === HOST_EPX_BUF_CTRL ||
      (intEp >= 0 && intEp < 8 * HOST_INT_EP_COUNT && (intEp & 7) === 0)
    ) {
      this.scheduleHostPass(this.hostPacketDelayMicroseconds * 1000.0);
    }
  }

  // The speed the firmware should see: that of the attached device while the port is
  // enabled in host mode with its pull-downs on, else 0 (nothing connected).
  private hostSpeed(): number {
    if (
      this.deviceAttached &&
      this.mainCtrl & HOST_NDEVICE &&
      this.mainCtrl & CONTROLLER_EN &&
      this.sieCtrl & SIE_CTRL_PULLDOWN_EN
    ) {
      return this.device.getSpeed();
    }
    return 0;
  }

  // Makes SIE_STATUS's speed field follow the device and port state.
  private applyHostConnection() {
    const shown = (this.sieStatus & SIE_SPEED_MASK) >> SIE_SPEED_SHIFT;
    let speed = this.hostSpeed();
    if (this.hostReplugPending) {
      this.hostReplugPending = false;
      if (shown !== 0 && speed !== 0) {
        // Show the disconnect now and the new connection in a later pass.
        speed = 0;
        this.hostConnDirty = true;
        this.scheduleHostPass(HOST_CONNECT_DELAY_NANOS);
      }
    }
    if (speed !== shown) {
      if (shown === 0) {
        this.device.reset();
      }
      this.sieStatus = (this.sieStatus & ~SIE_SPEED_MASK) | (speed << SIE_SPEED_SHIFT);
      this.sieStatus &= ~(SIE_LINE_STATE_MASK << SIE_LINE_STATE_SHIFT);
      if (speed === 2) {
        this.sieStatus |= SIELineState.J << SIE_LINE_STATE_SHIFT;
      } else if (speed === 1) {
        this.sieStatus |= SIELineState.K << SIE_LINE_STATE_SHIFT;
      }
      this.intRaw |= INTR_HOST_CONN_DIS;
      this.sieStatusUpdated();
    }
  }

  hostPass() {
    this.hostPassQueued = false;
    if (this.hostConnDirty) {
      this.hostConnDirty = false;
      this.applyHostConnection();
    }
    if (!(this.mainCtrl & HOST_NDEVICE) || !(this.mainCtrl & CONTROLLER_EN)) {
      return;
    }
    let found = 0;
    if (this.epxActive) {
      found |= this.hostEpxStep();
    }
    found |= this.hostIntEpStep();
    if (found & HOST_PROGRESS) {
      this.scheduleHostPass(this.hostPacketDelayMicroseconds * 1000.0);
    } else if (found & HOST_NAKED) {
      this.scheduleHostPass(this.hostNakRetryMicroseconds * 1000.0);
    }
  }

  // Runs one packet on the bus. OUT data comes from DPRAM at bufferOffset; IN data
  // is left in hostBuf. Returns the device's response (IN: its byte count).
  private hostPacket(
    devAddr: number,
    endpoint: number,
    isOut: boolean,
    bufferOffset: number,
    length: number
  ): number {
    if (!this.hostDeviceReachable(devAddr)) {
      return HOST_TIMEOUT;
    }
    const device = this.device;
    if (isOut) {
      const inside = this.dpramSpan(bufferOffset, length);
      for (let i = 0; i < length; i++) {
        if (i < inside) {
          this.hostBuf[i] = this.rpchip.usbDPRAM[bufferOffset + i];
        } else {
          this.hostBuf[i] = 0;
        }
      }
      return device.handleOut(endpoint, this.hostBuf, length);
    }
    return device.handleIn(endpoint, this.hostBuf, length);
  }

  // Records a transaction failure the way the SIE reports it.
  private hostFailed(result: number) {
    if (result === HOST_NAK) {
      this.sieStatus |= SIE_NAK_REC;
    } else if (result === HOST_STALL) {
      this.sieStatus |= SIE_STALL_REC;
    } else {
      this.sieStatus |= SIE_RX_TIMEOUT;
    }
    this.sieStatusUpdated();
  }

  private hostClearAvailable(bufferControlOffset: number) {
    const control = this.rpchip.usbDPRAMView.getUint32(bufferControlOffset, true);
    this.rpchip.usbDPRAMView.setUint32(
      bufferControlOffset,
      control & ~(USB_BUF_CTRL_AVAILABLE | (USB_BUF_CTRL_AVAILABLE << USB_BUF1_SHIFT)),
      true
    );
  }

  // Finishes the buffer in `slot` (0 or 1): hands it back to software with the
  // transferred length, and for IN copies the received bytes into DPRAM.
  private hostCompleteBuffer(
    bufferControlOffset: number,
    slot: number,
    isOut: boolean,
    bufferOffset: number,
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
      const inside = this.dpramSpan(bufferOffset, bytes);
      for (let i = 0; i < inside; i++) {
        this.rpchip.usbDPRAM[bufferOffset + i] = this.hostBuf[i];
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

  private hostEpxStep(): number {
    const sieCtrl = this.sieCtrl;
    const devAddr = this.addrEndp & 0x7f;
    const endpoint = (this.addrEndp >> 16) & 0xf;

    if (sieCtrl & SIE_CTRL_SEND_SETUP && !this.epxDataPhase) {
      for (let i = 0; i < 8; i++) {
        this.hostBuf[i] = this.rpchip.usbDPRAM[i];
      }
      let result = HOST_TIMEOUT;
      if (this.hostDeviceReachable(devAddr)) {
        result = this.device.handleSetup(this.hostBuf);
      }
      if (result !== HOST_ACK) {
        this.epxActive = false;
        this.hostFailed(result);
        return HOST_PROGRESS;
      }
      this.sieStatus |= SIE_ACK_REC;
      if (sieCtrl & (SIE_CTRL_SEND_DATA | SIE_CTRL_RECEIVE_DATA)) {
        // TRANS_COMPLETE comes at the end of the data phase.
        this.epxDataPhase = true;
      } else {
        this.epxActive = false;
        this.sieStatus |= SIE_TRANS_COMPLETE;
      }
      this.sieStatusUpdated();
      return HOST_PROGRESS;
    }

    const isOut = (sieCtrl & SIE_CTRL_SEND_DATA) !== 0;
    if (!isOut && !(sieCtrl & SIE_CTRL_RECEIVE_DATA)) {
      this.epxActive = false;
      return 0;
    }
    const epxCtrl = this.rpchip.usbDPRAMView.getUint32(HOST_EPX_CTRL, true);
    const doubleBuffered = (epxCtrl & USB_CTRL_DOUBLE_BUF) !== 0;
    let control = this.rpchip.usbDPRAMView.getUint32(HOST_EPX_BUF_CTRL, true);
    let slot = 0;
    if (!(control & USB_BUF_CTRL_AVAILABLE) && doubleBuffered) {
      slot = 1;
    }
    const half = (control >>> (slot * USB_BUF1_SHIFT)) & 0xffff;
    if (!this.hostBufferReady(half, isOut)) {
      // Waiting for software to arm the buffer.
      return 0;
    }
    const length = half & USB_BUF_CTRL_LEN_MASK;
    const bufferOffset = (epxCtrl & USB_CTRL_BUFFER_ADDRESS_MASK) + slot * USB_BUF1_OFFSET;

    const result = this.hostPacket(devAddr, endpoint, isOut, bufferOffset, length);
    if (result === HOST_NAK) {
      this.hostFailed(result);
      return HOST_NAKED;
    }
    if (result < 0) {
      this.epxActive = false;
      this.hostClearAvailable(HOST_EPX_BUF_CTRL);
      this.hostFailed(result);
      return HOST_PROGRESS;
    }

    let bytes = length;
    if (!isOut) {
      bytes = Math.min(result, length);
    } else {
      this.sieStatus |= SIE_ACK_REC;
    }
    this.hostCompleteBuffer(HOST_EPX_BUF_CTRL, slot, isOut, bufferOffset, bytes);
    const last = (half & USB_BUF_CTRL_LAST) !== 0;
    const short = !isOut && (bytes < length || bytes === 0);
    const done = last || short;
    if (done) {
      // The transfer ends here: a second armed buffer is not part of it.
      this.hostClearAvailable(HOST_EPX_BUF_CTRL);
      this.epxActive = false;
    }
    control = this.rpchip.usbDPRAMView.getUint32(HOST_EPX_BUF_CTRL, true);
    const otherArmed = ((control >>> USB_BUF1_SHIFT) & USB_BUF_CTRL_AVAILABLE) !== 0;
    const perBuffer = (epxCtrl & USB_CTRL_INTERRUPT_PER_TRANSFER) !== 0;
    const perPair = (epxCtrl & USB_CTRL_INTERRUPT_PER_DOUBLE_BUFFER) !== 0;
    if (done || perBuffer || (perPair && (slot === 1 || !otherArmed))) {
      this.indicateBufferReady(0, false);
    }
    if (done) {
      this.sieStatus |= SIE_TRANS_COMPLETE;
    }
    this.sieStatusUpdated();
    return HOST_PROGRESS;
  }

  // Interrupt ("async") endpoints are single-buffered and polled while enabled in
  // INT_EP_CTRL with an available buffer. TinyUSB uses them for bulk as well. The
  // endpoint's polling interval is not modelled; a NAKed endpoint is retried after
  // hostNakRetryMicroseconds.
  private hostIntEpStep(): number {
    let found = 0;
    if (!this.intEpCtrl) {
      return 0;
    }
    for (let n = 1; n <= HOST_INT_EP_COUNT; n++) {
      if (!(this.intEpCtrl & (1 << n))) {
        continue;
      }
      const controlOffset = HOST_INT_EP_CTRL + 8 * (n - 1);
      const bufferControlOffset = HOST_INT_EP_BUF_CTRL + 8 * (n - 1);
      const endpointControl = this.rpchip.usbDPRAMView.getUint32(controlOffset, true);
      const bufferControl = this.rpchip.usbDPRAMView.getUint32(bufferControlOffset, true);
      const address = this.addrEndpInt[n - 1];
      const devAddr = address & 0x7f;
      const endpoint = (address >> 16) & 0xf;
      const isOut = (address & (1 << 25)) !== 0;
      if (
        !(endpointControl & USB_CTRL_ENABLE) ||
        !this.hostBufferReady(bufferControl & 0xffff, isOut)
      ) {
        continue;
      }
      const length = bufferControl & USB_BUF_CTRL_LEN_MASK;
      const bufferOffset = endpointControl & USB_CTRL_BUFFER_ADDRESS_MASK;

      const result = this.hostPacket(devAddr, endpoint, isOut, bufferOffset, length);
      if (result === HOST_NAK) {
        this.hostFailed(result);
        found |= HOST_NAKED;
        continue;
      }
      found |= HOST_PROGRESS;
      if (result < 0) {
        this.hostClearAvailable(bufferControlOffset);
        this.hostFailed(result);
        continue;
      }
      let bytes = length;
      if (!isOut) {
        bytes = Math.min(result, length);
      } else {
        this.sieStatus |= SIE_ACK_REC;
      }
      this.hostCompleteBuffer(bufferControlOffset, 0, isOut, bufferOffset, bytes);
      this.indicateBufferReady(n, isOut);
    }
    return found;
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
    this.hostPacketDelayMicroseconds = s.i32(this.hostPacketDelayMicroseconds);
    this.hostNakRetryMicroseconds = s.i32(this.hostNakRetryMicroseconds);
    this.sieCtrl = s.i32(this.sieCtrl);
    this.usbPwr = s.i32(this.usbPwr);
    this.nakPoll = s.i32(this.nakPoll);
    this.sofWr = s.i32(this.sofWr);
    this.intEpCtrl = s.i32(this.intEpCtrl);
    this.addrEndp = s.i32(this.addrEndp);
    s.i32array(this.addrEndpInt, HOST_INT_EP_COUNT);
    this.epxActive = s.bool(this.epxActive);
    this.hostPassQueued = s.bool(this.hostPassQueued);
    this.hostConnDirty = s.bool(this.hostConnDirty);
    this.hostReplugPending = s.bool(this.hostReplugPending);
    this.epxDataPhase = s.bool(this.epxDataPhase);
    this.warnedOnce = s.i32(this.warnedOnce);
    for (let i = 0; i < ENDPOINT_COUNT; i++) {
      this.endpointReadAlarms[i].transferState(s);
      this.endpointWriteAlarms[i].transferState(s);
    }
  }
}
