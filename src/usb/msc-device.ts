import { IUSBDevice, USB_ACK, USB_NAK, USB_SPEED_FULL, USB_STALL } from './device';
import { Float64, Int53, Uint32 } from '../utils/types';

// Full-speed USB mass-storage device speaking SCSI over Bulk-Only Transport,
// backed by a caller-provided disk image. Written in the subset of TypeScript that cts2c
// transpiles: replies are built in fixed buffers, and lengths are passed along.

export const MSC_BLOCK_SIZE = 512;

const EP0_MAX_PACKET = 64;
const BULK_MAX_PACKET = 64;
const BULK_OUT_ENDPOINT = 1;
const BULK_IN_ENDPOINT = 1;

// Standard requests
const REQ_GET_STATUS = 0;
const REQ_CLEAR_FEATURE = 1;
const REQ_SET_FEATURE = 3;
const REQ_SET_ADDRESS = 5;
const REQ_GET_DESCRIPTOR = 6;
const REQ_GET_CONFIGURATION = 8;
const REQ_SET_CONFIGURATION = 9;
const REQ_GET_INTERFACE = 10;
const REQ_SET_INTERFACE = 11;
const FEATURE_ENDPOINT_HALT = 0;

// Bulk-Only Transport class requests
const BOT_REQ_GET_MAX_LUN = 0xfe;
const BOT_REQ_RESET = 0xff;

const DESC_DEVICE = 1;
const DESC_CONFIGURATION = 2;
const DESC_STRING = 3;

const CBW_LENGTH = 31;
/** Offset of the SCSI command in a CBW. */
const CBW_CDB = 15;
const CBW_SIGNATURE = 0x43425355; // 'USBC'
const CSW_LENGTH = 13;
const CSW_SIGNATURE = 0x53425355; // 'USBS'
const CSW_GOOD = 0;
const CSW_FAILED = 1;

// SCSI opcodes
const SCSI_TEST_UNIT_READY = 0x00;
const SCSI_REQUEST_SENSE = 0x03;
const SCSI_INQUIRY = 0x12;
const SCSI_MODE_SENSE_6 = 0x1a;
const SCSI_PREVENT_ALLOW_MEDIUM_REMOVAL = 0x1e;
const SCSI_READ_CAPACITY_10 = 0x25;
const SCSI_READ_10 = 0x28;
const SCSI_WRITE_10 = 0x2a;

// Sense keys / codes
const SENSE_NONE = 0;
const SENSE_ILLEGAL_REQUEST = 5;
const ASC_INVALID_COMMAND = 0x20;
const ASC_LBA_OUT_OF_RANGE = 0x21;
const ASC_INVALID_FIELD_IN_CDB = 0x24;

const enum ControlPhase {
  Idle,
  DataIn,
  StatusIn,
  StatusOut,
}

const enum BotState {
  Cbw,
  DataOut,
  DataIn,
  Csw,
}

// Tables hold plain numbers only: cts2c leaves out those with named constants.

const DEVICE_DESCRIPTOR = new Uint8Array([
  18,
  1, // DEVICE
  0x00, // USB 2.0
  0x02,
  0x00, // class per interface
  0x00,
  0x00,
  64, // EP0_MAX_PACKET
  0xfe, // vendor ID 0xcafe
  0xca,
  0x01, // product ID 0x4001
  0x40,
  0x00, // release 1.0
  0x01,
  1, // strings: manufacturer, product, serial number
  2,
  3,
  1, // configurations
]);

const CONFIG_DESCRIPTOR = new Uint8Array([
  // configuration: total length 32, 1 interface, config 1, bus powered 100 mA
  9, 2, 32, 0, 1, 1, 0, 0x80, 50,
  // interface 0: 2 endpoints, mass storage / SCSI transparent / bulk-only
  9, 4, 0, 0, 2, 0x08, 0x06, 0x50, 0,
  // bulk IN endpoint 1, 64-byte packets
  7, 5, 0x81, 0x02, 64, 0, 0,
  // bulk OUT endpoint 1, 64-byte packets
  7, 5, 0x01, 0x02, 64, 0, 0,
]);

const LANGUAGE_DESCRIPTOR = new Uint8Array([4, 3, 0x09, 0x04]);
/** "rp2350js" */
const MANUFACTURER = new Uint8Array([0x72, 0x70, 0x32, 0x33, 0x35, 0x30, 0x6a, 0x73]);
/** "Emulated MSC Disk" */
const PRODUCT = new Uint8Array([
  0x45, 0x6d, 0x75, 0x6c, 0x61, 0x74, 0x65, 0x64, 0x20, 0x4d, 0x53, 0x43, 0x20, 0x44, 0x69, 0x73,
  0x6b,
]);
/** "000000000001" */
const SERIAL_NUMBER = new Uint8Array([
  0x30, 0x30, 0x30, 0x30, 0x30, 0x30, 0x30, 0x30, 0x30, 0x30, 0x30, 0x31,
]);

/** Standard INQUIRY data of a removable direct-access block device. */
const INQUIRY = new Uint8Array([
  0x00,
  0x80, // removable
  0x04, // SPC-2
  0x02, // response data format
  31, // additional length
  0,
  0,
  0,
  // vendor "RP2350JS"
  0x52,
  0x50,
  0x32,
  0x33,
  0x35,
  0x30,
  0x4a,
  0x53,
  // product "Emulated MSC    "
  0x45,
  0x6d,
  0x75,
  0x6c,
  0x61,
  0x74,
  0x65,
  0x64,
  0x20,
  0x4d,
  0x53,
  0x43,
  0x20,
  0x20,
  0x20,
  0x20,
  // revision "1.00"
  0x31,
  0x2e,
  0x30,
  0x30,
]);

/** Holds every descriptor. */
const CONTROL_BUFFER_SIZE = 64;
/** Holds the reply to every SCSI command but READ(10), the longest one being INQUIRY. */
const REPLY_BUFFER_SIZE = 36;

function readBE32(buf: Uint8Array, offset: number): Uint32 {
  return (
    ((buf[offset] << 24) | (buf[offset + 1] << 16) | (buf[offset + 2] << 8) | buf[offset + 3]) >>> 0
  );
}

function writeBE32(buf: Uint8Array, offset: number, value: Uint32) {
  buf[offset] = (value >>> 24) & 0xff;
  buf[offset + 1] = (value >>> 16) & 0xff;
  buf[offset + 2] = (value >>> 8) & 0xff;
  buf[offset + 3] = value & 0xff;
}

function readLE32(buf: Uint8Array, offset: number): Uint32 {
  return (
    (buf[offset] | (buf[offset + 1] << 8) | (buf[offset + 2] << 16) | (buf[offset + 3] << 24)) >>> 0
  );
}

function writeLE32(buf: Uint8Array, offset: number, value: Uint32) {
  buf[offset] = value & 0xff;
  buf[offset + 1] = (value >>> 8) & 0xff;
  buf[offset + 2] = (value >>> 16) & 0xff;
  buf[offset + 3] = (value >>> 24) & 0xff;
}

export class USBMSCDevice implements IUSBDevice {
  private address = 0;
  private pendingAddress = -1;
  private configuration = 0;
  private bulkInHalted = false;
  private bulkOutHalted = false;

  private controlPhase = ControlPhase.Idle;
  private readonly controlData = new Uint8Array(CONTROL_BUFFER_SIZE);
  private controlLength = 0;
  private controlPos = 0;
  private controlRequested = 0;

  private botState = BotState.Cbw;
  private tag: Uint32 = 0;
  private expectedLength: Int53 = 0;
  private transferred: Int53 = 0;
  // Data for the host: from the disk image at readOffset, or from the reply if that is -1
  private readonly reply = new Uint8Array(REPLY_BUFFER_SIZE);
  private readOffset: Int53 = -1;
  private dataLength = 0;
  private dataPos = 0;
  private writeLba: Int53 = -1; // block address of the WRITE(10) in progress, or -1
  private writeOffset: Int53 = 0;
  private cswStatus = CSW_GOOD;
  // The data of a READ(10) and the CSW of a WRITE(10) are NAKed until this time.
  private readyNanos: Float64 = 0;

  private senseKey = SENSE_NONE;
  private senseAsc = 0;
  private senseAscq = 0;

  /** Time a READ(10) takes from the command to its first data, and a WRITE(10) from
   * the last data to the status, as measured on a USB stick. 0 answers at once. */
  readLatencyMicroseconds = 640;
  writeLatencyMicroseconds = 390;

  /** Called after each block range the firmware wrote to the image. */
  onWrite?: (lba: number, blocks: number) => void;

  /** `disk` holds at least `blockCount` blocks of MSC_BLOCK_SIZE bytes. */
  constructor(readonly disk: Uint8Array, readonly blockCount: Int53) {}

  getSpeed(): number {
    return USB_SPEED_FULL;
  }

  getAddress(): number {
    return this.address;
  }

  getConfiguration(): number {
    return this.configuration;
  }

  reset() {
    this.address = 0;
    this.pendingAddress = -1;
    this.configuration = 0;
    this.controlPhase = ControlPhase.Idle;
    this.resetTransport();
  }

  private resetTransport() {
    this.botState = BotState.Cbw;
    this.bulkInHalted = false;
    this.bulkOutHalted = false;
    this.writeLba = -1;
    this.readyNanos = 0;
  }

  // ---- control endpoint -------------------------------------------------

  handleSetup(setup: Uint8Array): number {
    const requestType = setup[0];
    const request = setup[1];
    const value = setup[2] | (setup[3] << 8);
    const index = setup[4] | (setup[5] << 8);
    const length = setup[6] | (setup[7] << 8);
    const deviceToHost = (requestType & 0x80) !== 0;
    const type = (requestType >> 5) & 3;
    const recipient = requestType & 0x1f;

    this.controlPhase = ControlPhase.Idle;

    if (type === 0) {
      switch (request) {
        case REQ_GET_DESCRIPTOR:
          if (!this.loadDescriptor(value >> 8, value & 0xff)) {
            return this.rejectRequest();
          }
          break;
        case REQ_SET_ADDRESS:
          this.pendingAddress = value & 0x7f;
          return this.beginStatusIn();
        case REQ_SET_CONFIGURATION:
          if (value > 1) {
            return this.rejectRequest();
          }
          this.configuration = value;
          if (value === 1) {
            this.resetTransport();
          }
          return this.beginStatusIn();
        case REQ_GET_CONFIGURATION:
          this.controlData[0] = this.configuration;
          this.controlLength = 1;
          break;
        case REQ_GET_STATUS:
          this.controlData[0] = recipient === 2 && this.isHalted(index) ? 1 : 0;
          this.controlData[1] = 0;
          this.controlLength = 2;
          break;
        case REQ_GET_INTERFACE:
          this.controlData[0] = 0;
          this.controlLength = 1;
          break;
        case REQ_SET_INTERFACE:
          return value === 0 ? this.beginStatusIn() : this.rejectRequest();
        case REQ_CLEAR_FEATURE:
        case REQ_SET_FEATURE:
          if (recipient === 2 && value === FEATURE_ENDPOINT_HALT) {
            this.setHalted(index, request === REQ_SET_FEATURE);
          }
          return this.beginStatusIn();
        default:
          return this.rejectRequest();
      }
    } else if (type === 1 && recipient === 1) {
      if (request === BOT_REQ_GET_MAX_LUN && deviceToHost) {
        this.controlData[0] = 0;
        this.controlLength = 1;
      } else if (request === BOT_REQ_RESET && !deviceToHost) {
        this.resetTransport();
        return this.beginStatusIn();
      } else {
        return this.rejectRequest();
      }
    } else {
      return this.rejectRequest();
    }

    if (!deviceToHost) {
      return this.rejectRequest();
    }
    this.controlPos = 0;
    this.controlRequested = length;
    this.controlPhase = length === 0 ? ControlPhase.StatusOut : ControlPhase.DataIn;
    return USB_ACK;
  }

  // A device always ACKs a SETUP. It rejects the request by answering the next stage with
  // STALL, which both directions do while no stage is expected.
  private rejectRequest(): number {
    this.controlPhase = ControlPhase.Idle;
    return USB_ACK;
  }

  private beginStatusIn(): number {
    this.controlPhase = ControlPhase.StatusIn;
    return USB_ACK;
  }

  /** Returns false if there is no such descriptor. */
  private loadDescriptor(type: number, index: number): boolean {
    switch (type) {
      case DESC_DEVICE:
        this.loadControlData(DEVICE_DESCRIPTOR, 18);
        return true;
      case DESC_CONFIGURATION:
        this.loadControlData(CONFIG_DESCRIPTOR, 32);
        return true;
      case DESC_STRING:
        return this.loadString(index);
    }
    return false;
  }

  private loadString(index: number): boolean {
    switch (index) {
      case 0:
        this.loadControlData(LANGUAGE_DESCRIPTOR, 4);
        return true;
      case 1:
        this.loadText(MANUFACTURER, 8);
        return true;
      case 2:
        this.loadText(PRODUCT, 17);
        return true;
      case 3:
        this.loadText(SERIAL_NUMBER, 12);
        return true;
    }
    return false;
  }

  private loadControlData(source: Uint8Array, length: number) {
    for (let i = 0; i < length; i++) {
      this.controlData[i] = source[i];
    }
    this.controlLength = length;
  }

  /** A string descriptor: the ASCII text as UTF-16LE. */
  private loadText(text: Uint8Array, length: number) {
    this.controlLength = 2 + 2 * length;
    this.controlData[0] = this.controlLength;
    this.controlData[1] = DESC_STRING;
    for (let i = 0; i < length; i++) {
      this.controlData[2 + 2 * i] = text[i];
      this.controlData[3 + 2 * i] = 0;
    }
  }

  private isHalted(endpointAddress: number): boolean {
    if (endpointAddress === (0x80 | BULK_IN_ENDPOINT)) {
      return this.bulkInHalted;
    }
    return endpointAddress === BULK_OUT_ENDPOINT && this.bulkOutHalted;
  }

  private setHalted(endpointAddress: number, halted: boolean) {
    if (endpointAddress === (0x80 | BULK_IN_ENDPOINT)) {
      this.bulkInHalted = halted;
    } else if (endpointAddress === BULK_OUT_ENDPOINT) {
      this.bulkOutHalted = halted;
    }
  }

  private controlIn(buffer: Uint8Array, maxLength: number): number {
    switch (this.controlPhase) {
      case ControlPhase.DataIn: {
        const limit = Math.min(this.controlLength, this.controlRequested);
        const n = Math.max(
          0,
          Math.min(Math.min(EP0_MAX_PACKET, maxLength), limit - this.controlPos)
        );
        for (let i = 0; i < n; i++) {
          buffer[i] = this.controlData[this.controlPos + i];
        }
        this.controlPos += n;
        const finished =
          this.controlPos >= this.controlRequested ||
          (this.controlPos >= this.controlLength && n < EP0_MAX_PACKET);
        if (finished) {
          this.controlPhase = ControlPhase.StatusOut;
        }
        return n;
      }
      case ControlPhase.StatusIn:
        if (this.pendingAddress >= 0) {
          this.address = this.pendingAddress;
          this.pendingAddress = -1;
        }
        this.controlPhase = ControlPhase.Idle;
        return 0;
    }
    return USB_STALL;
  }

  private controlOut(): number {
    if (this.controlPhase === ControlPhase.StatusOut) {
      this.controlPhase = ControlPhase.Idle;
      return USB_ACK;
    }
    return USB_STALL;
  }

  // ---- bulk-only transport -----------------------------------------------

  handleOut(endpoint: number, data: Uint8Array, length: number, nanos: Float64 = 0): number {
    if (endpoint === 0) {
      return this.controlOut();
    }
    if (endpoint !== BULK_OUT_ENDPOINT || this.configuration === 0) {
      return USB_STALL;
    }
    if (this.bulkOutHalted) {
      return USB_STALL;
    }
    switch (this.botState) {
      case BotState.Cbw:
        return this.receiveCbw(data, length, nanos);
      case BotState.DataOut:
        this.receiveData(data, length, nanos);
        return USB_ACK;
    }
    return USB_STALL;
  }

  handleIn(endpoint: number, buffer: Uint8Array, maxLength: number, nanos: Float64 = 0): number {
    if (endpoint === 0) {
      return this.controlIn(buffer, maxLength);
    }
    if (endpoint !== BULK_IN_ENDPOINT || this.configuration === 0) {
      return USB_STALL;
    }
    if (this.bulkInHalted) {
      return USB_STALL;
    }
    if (nanos < this.readyNanos) {
      return USB_NAK;
    }
    switch (this.botState) {
      case BotState.DataIn:
        return this.sendData(buffer, maxLength);
      case BotState.Csw:
        return this.sendCsw(buffer, maxLength);
    }
    return USB_NAK;
  }

  private receiveCbw(data: Uint8Array, length: number, nanos: Float64): number {
    if (length !== CBW_LENGTH || readLE32(data, 0) !== CBW_SIGNATURE) {
      // Invalid CBW: the device halts both endpoints until a BOT reset.
      this.bulkInHalted = true;
      this.bulkOutHalted = true;
      return USB_STALL;
    }
    this.tag = readLE32(data, 4);
    this.expectedLength = readLE32(data, 8);
    const deviceToHost = (data[12] & 0x80) !== 0;
    this.readOffset = -1;
    this.dataLength = 0;
    this.dataPos = 0;
    this.transferred = 0;
    this.writeLba = -1;
    this.cswStatus = this.executeScsi(data);
    this.readyNanos = 0;
    const delayed = data[CBW_CDB] === SCSI_READ_10 && this.cswStatus === CSW_GOOD;
    if (delayed && this.readLatencyMicroseconds) {
      this.readyNanos = nanos + this.readLatencyMicroseconds * 1000.0;
    }

    if (this.expectedLength === 0) {
      this.botState = BotState.Csw;
    } else if (deviceToHost) {
      this.botState = BotState.DataIn;
    } else {
      this.botState = BotState.DataOut;
    }
    return USB_ACK;
  }

  private receiveData(data: Uint8Array, length: number, nanos: Float64) {
    if (this.writeLba >= 0) {
      const base: Int53 = this.writeLba * MSC_BLOCK_SIZE + this.writeOffset;
      const end: Int53 = this.blockCount * MSC_BLOCK_SIZE;
      for (let i = 0; i < length && base + i < end; i++) {
        this.disk[base + i] = data[i];
      }
      this.writeOffset += length;
    }
    this.transferred += length;
    if (this.transferred >= this.expectedLength || length < BULK_MAX_PACKET) {
      if (this.writeLba >= 0) {
        this.onWrite?.(this.writeLba, (this.writeOffset + MSC_BLOCK_SIZE - 1) >>> 9);
      }
      if (this.writeLba >= 0 && this.writeLatencyMicroseconds) {
        this.readyNanos = nanos + this.writeLatencyMicroseconds * 1000.0;
      }
      this.botState = BotState.Csw;
    }
  }

  private sendData(buffer: Uint8Array, maxLength: number): number {
    const available = this.dataLength - this.dataPos;
    const remaining: Int53 = this.expectedLength - this.transferred;
    let n = Math.min(maxLength, available);
    if (n > remaining) n = remaining;
    for (let i = 0; i < n; i++) {
      buffer[i] =
        this.readOffset >= 0
          ? this.disk[this.readOffset + this.dataPos + i]
          : this.reply[this.dataPos + i];
    }
    this.dataPos += n;
    this.transferred += n;
    if (this.transferred >= this.expectedLength) {
      this.botState = BotState.Csw;
    } else if (this.dataPos >= this.dataLength && n < BULK_MAX_PACKET) {
      // The command had less data than the host allowed: a short (or zero-length)
      // packet ends the data stage.
      this.botState = BotState.Csw;
    }
    return n;
  }

  private sendCsw(buffer: Uint8Array, maxLength: number): number {
    if (maxLength < CSW_LENGTH) {
      return USB_STALL;
    }
    writeLE32(buffer, 0, CSW_SIGNATURE);
    writeLE32(buffer, 4, this.tag);
    const residue: Int53 = this.expectedLength - this.transferred;
    writeLE32(buffer, 8, residue > 0 ? residue : 0);
    buffer[12] = this.cswStatus;
    this.botState = BotState.Cbw;
    return CSW_LENGTH;
  }

  // ---- SCSI ----------------------------------------------------------------

  private fail(key: number, asc: number, ascq: number): number {
    this.senseKey = key;
    this.senseAsc = asc;
    this.senseAscq = ascq;
    return CSW_FAILED;
  }

  /** Runs the SCSI command in `cbw`; returns the status for the CSW. */
  private executeScsi(cbw: Uint8Array): number {
    const opcode = cbw[CBW_CDB];
    const allocationLength = cbw[CBW_CDB + 4];
    switch (opcode) {
      case SCSI_TEST_UNIT_READY:
      case SCSI_PREVENT_ALLOW_MEDIUM_REMOVAL:
        return CSW_GOOD;

      case SCSI_REQUEST_SENSE:
        this.beginReply(18, allocationLength);
        this.reply[0] = 0x70;
        this.reply[2] = this.senseKey;
        this.reply[7] = 10;
        this.reply[12] = this.senseAsc;
        this.reply[13] = this.senseAscq;
        this.senseKey = SENSE_NONE;
        this.senseAsc = 0;
        this.senseAscq = 0;
        return CSW_GOOD;

      case SCSI_INQUIRY:
        if (cbw[CBW_CDB + 1] & 1 || cbw[CBW_CDB + 2] !== 0) {
          return this.fail(SENSE_ILLEGAL_REQUEST, ASC_INVALID_FIELD_IN_CDB, 0);
        }
        this.beginReply(36, (cbw[CBW_CDB + 3] << 8) | allocationLength);
        for (let i = 0; i < 36; i++) {
          this.reply[i] = INQUIRY[i];
        }
        return CSW_GOOD;

      case SCSI_MODE_SENSE_6:
        // Header only: no mode pages, no block descriptors.
        this.beginReply(4, allocationLength);
        this.reply[0] = 3;
        return CSW_GOOD;

      case SCSI_READ_CAPACITY_10:
        this.beginReply(8, 8);
        writeBE32(this.reply, 0, this.blockCount - 1);
        writeBE32(this.reply, 4, MSC_BLOCK_SIZE);
        return CSW_GOOD;

      case SCSI_READ_10:
      case SCSI_WRITE_10: {
        const lba: Int53 = readBE32(cbw, CBW_CDB + 2);
        const blocks = (cbw[CBW_CDB + 7] << 8) | cbw[CBW_CDB + 8];
        if (lba + blocks > this.blockCount) {
          return this.fail(SENSE_ILLEGAL_REQUEST, ASC_LBA_OUT_OF_RANGE, 0);
        }
        if (opcode === SCSI_READ_10) {
          this.readOffset = lba * MSC_BLOCK_SIZE;
          this.dataLength = blocks * MSC_BLOCK_SIZE;
        } else {
          this.writeLba = lba;
          this.writeOffset = 0;
        }
        return CSW_GOOD;
      }
    }
    return this.fail(SENSE_ILLEGAL_REQUEST, ASC_INVALID_COMMAND, 0);
  }

  /** Clears the reply buffer for `length` bytes, of which the host accepts `allocationLength`. */
  private beginReply(length: number, allocationLength: number) {
    for (let i = 0; i < length; i++) {
      this.reply[i] = 0;
    }
    this.dataLength = Math.min(length, allocationLength);
  }
}
