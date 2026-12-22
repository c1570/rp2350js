import { IUSBDevice, USB_ACK, USB_NAK, USB_SPEED_FULL, USB_STALL } from './device';
import { Float64 } from '../utils/types';

// Full-speed USB mass-storage device speaking SCSI over Bulk-Only Transport,
// backed by a caller-provided disk image.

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

const VENDOR_ID = 0xcafe;
const PRODUCT_ID = 0x4001;

const STRINGS = ['rp2350js', 'Emulated MSC Disk', '000000000001'];

function buildDeviceDescriptor(): Uint8Array {
  return new Uint8Array([
    18,
    DESC_DEVICE,
    0x00,
    0x02,
    0x00,
    0x00,
    0x00,
    EP0_MAX_PACKET,
    VENDOR_ID & 0xff,
    VENDOR_ID >> 8,
    PRODUCT_ID & 0xff,
    PRODUCT_ID >> 8,
    0x00,
    0x01,
    1,
    2,
    3,
    1,
  ]);
}

function buildConfigDescriptor(): Uint8Array {
  return new Uint8Array([
    // configuration: total length 32, 1 interface, config 1, bus powered 100 mA
    9,
    DESC_CONFIGURATION,
    32,
    0,
    1,
    1,
    0,
    0x80,
    50,
    // interface 0: 2 endpoints, mass storage / SCSI transparent / bulk-only
    9,
    4,
    0,
    0,
    2,
    0x08,
    0x06,
    0x50,
    0,
    // bulk IN
    7,
    5,
    0x80 | BULK_IN_ENDPOINT,
    0x02,
    BULK_MAX_PACKET,
    0,
    0,
    // bulk OUT
    7,
    5,
    BULK_OUT_ENDPOINT,
    0x02,
    BULK_MAX_PACKET,
    0,
    0,
  ]);
}

function buildStringDescriptor(index: number): Uint8Array | null {
  if (index === 0) {
    return new Uint8Array([4, DESC_STRING, 0x09, 0x04]);
  }
  if (index > STRINGS.length) {
    return null;
  }
  const text = STRINGS[index - 1];
  const out = new Uint8Array(2 + 2 * text.length);
  out[0] = out.length;
  out[1] = DESC_STRING;
  for (let i = 0; i < text.length; i++) {
    out[2 + 2 * i] = text.charCodeAt(i);
  }
  return out;
}

function readBE32(buf: Uint8Array, offset: number): number {
  return (
    ((buf[offset] << 24) | (buf[offset + 1] << 16) | (buf[offset + 2] << 8) | buf[offset + 3]) >>> 0
  );
}

function writeBE32(buf: Uint8Array, offset: number, value: number) {
  buf[offset] = (value >>> 24) & 0xff;
  buf[offset + 1] = (value >>> 16) & 0xff;
  buf[offset + 2] = (value >>> 8) & 0xff;
  buf[offset + 3] = value & 0xff;
}

export class USBMSCDevice implements IUSBDevice {
  private address = 0;
  private pendingAddress = -1;
  private configuration = 0;
  private bulkInHalted = false;
  private bulkOutHalted = false;

  private controlPhase = ControlPhase.Idle;
  private controlData: Uint8Array = new Uint8Array(0);
  private controlPos = 0;
  private controlRequested = 0;

  private botState = BotState.Cbw;
  private tag = 0;
  private expectedLength = 0;
  private dataSource: Uint8Array = new Uint8Array(0);
  private dataPos = 0;
  private dataSent = 0;
  private writeLba = -1; // block address of the next WRITE(10) byte, or -1
  private writeOffset = 0;
  private transferred = 0;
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

  constructor(readonly disk: Uint8Array) {}

  get blockCount(): number {
    return Math.floor(this.disk.length / MSC_BLOCK_SIZE);
  }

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
    let response: Uint8Array | null = null;

    if (type === 0) {
      switch (request) {
        case REQ_GET_DESCRIPTOR:
          response = this.getDescriptor(value >> 8, value & 0xff);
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
          response = new Uint8Array([this.configuration]);
          break;
        case REQ_GET_STATUS:
          response = new Uint8Array([recipient === 2 && this.isHalted(index) ? 1 : 0, 0]);
          break;
        case REQ_GET_INTERFACE:
          response = new Uint8Array([0]);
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
        response = new Uint8Array([0]);
      } else if (request === BOT_REQ_RESET && !deviceToHost) {
        this.resetTransport();
        return this.beginStatusIn();
      } else {
        return this.rejectRequest();
      }
    } else {
      return this.rejectRequest();
    }

    if (response === null) {
      return this.rejectRequest();
    }
    if (!deviceToHost) {
      return this.rejectRequest();
    }
    this.controlData = response;
    this.controlPos = 0;
    this.controlRequested = length;
    if (length === 0 || response.length === 0) {
      this.controlPhase = ControlPhase.StatusOut;
    } else {
      this.controlPhase = ControlPhase.DataIn;
    }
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

  private getDescriptor(type: number, index: number): Uint8Array | null {
    switch (type) {
      case DESC_DEVICE:
        return buildDeviceDescriptor();
      case DESC_CONFIGURATION:
        return buildConfigDescriptor();
      case DESC_STRING:
        return buildStringDescriptor(index);
    }
    return null;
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
        const data = this.controlData;
        const limit = Math.min(data.length, this.controlRequested);
        let n = Math.min(EP0_MAX_PACKET, maxLength, limit - this.controlPos);
        if (n < 0) {
          n = 0;
        }
        for (let i = 0; i < n; i++) {
          buffer[i] = data[this.controlPos + i];
        }
        this.controlPos += n;
        const finished =
          this.controlPos >= this.controlRequested ||
          (this.controlPos >= data.length && n < EP0_MAX_PACKET);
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
    const signature = (data[0] | (data[1] << 8) | (data[2] << 16) | (data[3] << 24)) >>> 0;
    if (length !== CBW_LENGTH || signature !== CBW_SIGNATURE) {
      // Invalid CBW: the device halts both endpoints until a BOT reset.
      this.bulkInHalted = true;
      this.bulkOutHalted = true;
      return USB_STALL;
    }
    this.tag = (data[4] | (data[5] << 8) | (data[6] << 16) | (data[7] << 24)) >>> 0;
    this.expectedLength = (data[8] | (data[9] << 8) | (data[10] << 16) | (data[11] << 24)) >>> 0;
    const deviceToHost = (data[12] & 0x80) !== 0;
    const cdb = data.slice(15, 31);
    this.dataSource = new Uint8Array(0);
    this.dataPos = 0;
    this.dataSent = 0;
    this.transferred = 0;
    this.writeLba = -1;
    this.cswStatus = this.executeScsi(cdb);
    this.readyNanos = 0;
    const delayed = cdb[0] === SCSI_READ_10 && this.cswStatus === CSW_GOOD;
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
      const base = this.writeLba * MSC_BLOCK_SIZE + this.writeOffset;
      for (let i = 0; i < length; i++) {
        if (base + i < this.disk.length) {
          this.disk[base + i] = data[i];
        }
      }
      this.writeOffset += length;
    }
    this.transferred += length;
    if (this.transferred >= this.expectedLength || length < BULK_MAX_PACKET) {
      if (this.writeLba >= 0 && this.onWrite) {
        const blocks = Math.ceil(this.writeOffset / MSC_BLOCK_SIZE);
        this.onWrite(this.writeLba, blocks);
      }
      if (this.writeLba >= 0 && this.writeLatencyMicroseconds) {
        this.readyNanos = nanos + this.writeLatencyMicroseconds * 1000.0;
      }
      this.botState = BotState.Csw;
    }
  }

  private sendData(buffer: Uint8Array, maxLength: number): number {
    const available = this.dataSource.length - this.dataPos;
    const remaining = this.expectedLength - this.dataSent;
    const n = Math.max(0, Math.min(maxLength, available, remaining));
    for (let i = 0; i < n; i++) {
      buffer[i] = this.dataSource[this.dataPos + i];
    }
    this.dataPos += n;
    this.dataSent += n;
    this.transferred = this.dataSent;
    if (this.dataSent >= this.expectedLength) {
      this.botState = BotState.Csw;
    } else if (this.dataPos >= this.dataSource.length && n < BULK_MAX_PACKET) {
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
    const view = new DataView(buffer.buffer, buffer.byteOffset, CSW_LENGTH);
    view.setUint32(0, CSW_SIGNATURE, true);
    view.setUint32(4, this.tag, true);
    const residue = Math.max(0, this.expectedLength - this.transferred);
    view.setUint32(8, residue, true);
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

  private executeScsi(cdb: Uint8Array): number {
    const opcode = cdb[0];
    switch (opcode) {
      case SCSI_TEST_UNIT_READY:
      case SCSI_PREVENT_ALLOW_MEDIUM_REMOVAL:
        return CSW_GOOD;

      case SCSI_REQUEST_SENSE: {
        const sense = new Uint8Array(18);
        sense[0] = 0x70;
        sense[2] = this.senseKey;
        sense[7] = 10;
        sense[12] = this.senseAsc;
        sense[13] = this.senseAscq;
        this.senseKey = SENSE_NONE;
        this.senseAsc = 0;
        this.senseAscq = 0;
        this.provide(sense, cdb[4]);
        return CSW_GOOD;
      }

      case SCSI_INQUIRY: {
        if (cdb[1] & 1 || cdb[2] !== 0) {
          return this.fail(SENSE_ILLEGAL_REQUEST, ASC_INVALID_FIELD_IN_CDB, 0);
        }
        const inquiry = new Uint8Array(36);
        inquiry[0] = 0x00; // direct-access block device
        inquiry[1] = 0x80; // removable
        inquiry[2] = 0x04; // SPC-2
        inquiry[3] = 0x02; // response data format
        inquiry[4] = 31; // additional length
        const vendor = 'RP2350JS ';
        const product = 'Emulated MSC    ';
        const revision = '1.00';
        for (let i = 0; i < 8; i++) {
          inquiry[8 + i] = vendor.charCodeAt(i);
        }
        for (let i = 0; i < 16; i++) {
          inquiry[16 + i] = product.charCodeAt(i);
        }
        for (let i = 0; i < 4; i++) {
          inquiry[32 + i] = revision.charCodeAt(i);
        }
        this.provide(inquiry, (cdb[3] << 8) | cdb[4]);
        return CSW_GOOD;
      }

      case SCSI_MODE_SENSE_6: {
        // Header only: no mode pages, no block descriptors.
        this.provide(new Uint8Array([3, 0, 0, 0]), cdb[4]);
        return CSW_GOOD;
      }

      case SCSI_READ_CAPACITY_10: {
        const capacity = new Uint8Array(8);
        writeBE32(capacity, 0, this.blockCount - 1);
        writeBE32(capacity, 4, MSC_BLOCK_SIZE);
        this.provide(capacity, 8);
        return CSW_GOOD;
      }

      case SCSI_READ_10:
      case SCSI_WRITE_10: {
        const lba = readBE32(cdb, 2);
        const blocks = (cdb[7] << 8) | cdb[8];
        if (lba + blocks > this.blockCount) {
          return this.fail(SENSE_ILLEGAL_REQUEST, ASC_LBA_OUT_OF_RANGE, 0);
        }
        if (opcode === SCSI_READ_10) {
          const start = lba * MSC_BLOCK_SIZE;
          this.dataSource = this.disk.subarray(start, start + blocks * MSC_BLOCK_SIZE);
        } else {
          this.writeLba = lba;
          this.writeOffset = 0;
        }
        return CSW_GOOD;
      }
    }
    return this.fail(SENSE_ILLEGAL_REQUEST, ASC_INVALID_COMMAND, 0);
  }

  private provide(data: Uint8Array, allocationLength: number) {
    this.dataSource = data.length > allocationLength ? data.subarray(0, allocationLength) : data;
  }
}
