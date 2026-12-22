import { describe, expect, it, vi } from 'vitest';
import { RP2040 } from '../rp2040';
import { RP2350 } from '../rp2350';
import { SAVE_STATE_VERSION } from '../utils/save-state';
import { USBMSCDevice, MSC_BLOCK_SIZE } from './msc-device';
import { USB_ACK, USB_NAK, USB_SPEED_FULL, USB_STALL, IUSBDevice } from './device';

// Drives the controller's host side the way TinyUSB's hcd_rp2040.c does: EPX for
// control transfers, the interrupt endpoints for bulk.

const DPRAM = 0x50100000;
const USB = 0x50110000;
const ATOMIC_CLEAR = 0x3000;
const ATOMIC_SET = 0x2000;

const ADDR_ENDP = 0x00;
const ADDR_ENDP1 = 0x04;
const MAIN_CTRL = 0x40;
const SIE_CTRL = 0x4c;
const SIE_STATUS = 0x50;
const INT_EP_CTRL = 0x54;
const BUFF_STATUS = 0x58;
const INTR = 0x8c;
const INTE = 0x90;
const INTS = 0x98;
const SOF_RD = 0x48;
const NAK_POLL = 0x6c;

const RESETS_RP2040 = 0x4000c000;
const RESETS_RP2350 = 0x40020000;

const SIE_CTRL_BASE = (1 << 9) | (1 << 10) | (1 << 15) | (1 << 29); // SOF, keep-alive, pull-down, EP0 int
const START_TRANS = 1;
const SEND_SETUP = 2;
const SEND_DATA = 4;
const RECEIVE_DATA = 8;
const STOP_TRANS = 1 << 4;
const RESUME = 1 << 12;
const RESET_BUS = 1 << 13;

const STATUS_SPEED_SHIFT = 8;
const STATUS_ACK_REC = 1 << 30;
const STATUS_STALL_REC = 1 << 29;
const STATUS_NAK_REC = 1 << 28;
const STATUS_RX_TIMEOUT = 1 << 27;
const STATUS_TRANS_COMPLETE = 1 << 18;

const INT_HOST_CONN_DIS = 1 << 0;
const INT_TRANS_COMPLETE = 1 << 3;
const INT_BUFF_STATUS = 1 << 4;
const INT_STALL = 1 << 10;
const INT_RX_TIMEOUT = 1 << 6;

const BUF_FULL = 1 << 15;
const BUF_LAST = 1 << 14;
const BUF_PID1 = 1 << 13;
const BUF_SEL = 1 << 12;
const BUF_AVAIL = 1 << 10;

const EP_ENABLE = 1 << 31;
const EP_DOUBLE = 1 << 30;
const EP_PER_BUFFER = 1 << 29;
const EP_PER_PAIR = 1 << 28;

// Host DPRAM layout
const EPX_BUF_CTRL = 0x80;
const EPX_CTRL = 0x100;
const EPX_DATA = 0x180;
const intEpCtrl = (n: number) => 0x08 + 8 * (n - 1);
const intEpBufCtrl = (n: number) => 0x88 + 8 * (n - 1);
const intEpData = (n: number) => 0x180 + 64 * (n + 1);

/** A device whose answers the test sets. */
class ScriptedDevice implements IUSBDevice {
  address = 0;
  resets = 0;
  setups = 0;
  outs: number[] = [];
  inResult = USB_NAK;
  inFill = 0x55;

  getSpeed() {
    return USB_SPEED_FULL;
  }
  getAddress() {
    return this.address;
  }
  reset() {
    this.resets++;
    this.address = 0;
  }
  handleSetup() {
    this.setups++;
    return USB_ACK;
  }
  handleOut(_endpoint: number, _data: Uint8Array, length: number) {
    this.outs.push(length);
    return USB_ACK;
  }
  handleIn(_endpoint: number, buffer: Uint8Array, maxLength: number) {
    buffer.fill(this.inFill, 0, maxLength);
    return this.inResult;
  }
}

class Host {
  readonly dev: USBMSCDevice;

  constructor(readonly chip: RP2350 | RP2040, disk = new Uint8Array(32 * MSC_BLOCK_SIZE)) {
    this.dev = new USBMSCDevice(disk);
  }

  reg(offset: number) {
    return this.chip.readUint32(USB + offset) >>> 0;
  }
  write(offset: number, value: number) {
    this.chip.writeUint32(USB + offset, value);
  }
  clear(offset: number, value: number) {
    this.chip.writeUint32(USB + ATOMIC_CLEAR + offset, value);
  }
  set(offset: number, value: number) {
    this.chip.writeUint32(USB + ATOMIC_SET + offset, value);
  }
  dpramWrite(offset: number, value: number) {
    this.chip.writeUint32(DPRAM + offset, value);
  }
  dpramRead(offset: number) {
    return this.chip.readUint32(DPRAM + offset) >>> 0;
  }
  tick(micros: number) {
    this.chip.clock.tick(micros * 1000);
  }

  // reset_block() followed by unreset_block()
  resetBlock() {
    const rp2350 = this.chip instanceof RP2350;
    const resets = rp2350 ? RESETS_RP2350 : RESETS_RP2040;
    const bit = 1 << (rp2350 ? 28 : 24);
    this.chip.writeUint32(resets + ATOMIC_SET, bit);
    this.chip.writeUint32(resets + ATOMIC_CLEAR, bit);
  }

  /** Starts an EPX transfer in the given direction with the DPRAM words as given. */
  startEpx(bufferControl: number, flags: number, addr = 0, control = EP_ENABLE | EP_PER_BUFFER) {
    this.dpramWrite(EPX_CTRL, control | EPX_DATA);
    this.dpramWrite(EPX_BUF_CTRL, bufferControl >>> 0);
    this.write(ADDR_ENDP, addr);
    this.write(SIE_CTRL, SIE_CTRL_BASE | flags);
    this.write(SIE_CTRL, SIE_CTRL_BASE | flags | START_TRANS);
  }

  /** The speeds shown at each connection interrupt over the next few milliseconds,
   * acknowledging each one like the driver. */
  connectionEvents() {
    const speeds: number[] = [];
    for (let i = 0; i < 100; i++) {
      this.tick(50);
      if (this.reg(INTR) & INT_HOST_CONN_DIS) {
        speeds.push(this.speed());
        this.clear(SIE_STATUS, 3 << STATUS_SPEED_SHIFT);
      }
    }
    return speeds;
  }

  // hcd_init()
  init() {
    this.write(MAIN_CTRL, 3);
    this.write(SIE_CTRL, SIE_CTRL_BASE);
    this.write(
      INTE,
      INT_BUFF_STATUS | INT_HOST_CONN_DIS | INT_STALL | INT_TRANS_COMPLETE | INT_RX_TIMEOUT
    );
  }

  speed() {
    return (this.reg(SIE_STATUS) >> STATUS_SPEED_SHIFT) & 3;
  }

  // hcd_setup_send()
  sendSetup(addr: number, setup: number[]) {
    for (let i = 0; i < 8; i += 4) {
      this.dpramWrite(
        i,
        setup[i] | (setup[i + 1] << 8) | (setup[i + 2] << 16) | (setup[i + 3] << 24)
      );
    }
    this.write(ADDR_ENDP, addr);
    this.write(SIE_CTRL, SIE_CTRL_BASE | SEND_SETUP);
    this.write(SIE_CTRL, SIE_CTRL_BASE | SEND_SETUP | START_TRANS);
  }

  /** Arms EPX with one buffer and starts the transaction. */
  epxPacket(
    addr: number,
    ep: number,
    dirIn: boolean,
    length: number,
    pid: number,
    data?: number[]
  ) {
    this.dpramWrite(EPX_CTRL, EP_ENABLE | EP_PER_BUFFER | EPX_DATA);
    if (data) {
      data.forEach((b, i) => this.chip.writeUint8(DPRAM + EPX_DATA + i, b));
    }
    this.dpramWrite(
      EPX_BUF_CTRL,
      length | BUF_LAST | BUF_SEL | (pid ? BUF_PID1 : 0) | (dirIn ? 0 : BUF_FULL) | BUF_AVAIL
    );
    this.write(ADDR_ENDP, addr | (ep << 16));
    const flags = SIE_CTRL_BASE | (dirIn ? RECEIVE_DATA : SEND_DATA);
    this.write(SIE_CTRL, flags);
    this.write(SIE_CTRL, flags | START_TRANS);
  }

  epxBytes(length: number) {
    return Array.from({ length }, (_, i) => this.chip.readUint8(DPRAM + EPX_DATA + i));
  }

  /** hcd_edpt_open() for an interrupt/async endpoint. */
  openIntEp(n: number, addr: number, ep: number, dirOut: boolean) {
    this.dpramWrite(intEpCtrl(n), EP_ENABLE | EP_PER_BUFFER | intEpData(n));
    this.write(ADDR_ENDP1 + 4 * (n - 1), addr | (ep << 16) | (dirOut ? 1 << 25 : 0));
    this.set(INT_EP_CTRL, 1 << n);
  }

  intPacket(n: number, dirOut: boolean, length: number, data?: Uint8Array) {
    if (data) {
      for (let i = 0; i < length; i++) {
        this.chip.writeUint8(DPRAM + intEpData(n) + i, data[i]);
      }
    }
    this.dpramWrite(
      intEpBufCtrl(n),
      length | BUF_LAST | BUF_SEL | (dirOut ? BUF_FULL : 0) | BUF_AVAIL
    );
  }

  intBytes(n: number, length: number) {
    return Uint8Array.from({ length }, (_, i) => this.chip.readUint8(DPRAM + intEpData(n) + i));
  }

  /** Control transfer without data stage on EPX; returns once the status stage is done. */
  controlNoData(addr: number, setup: number[]) {
    this.sendSetup(addr, setup);
    this.tick(100);
    this.clear(SIE_STATUS, STATUS_TRANS_COMPLETE | STATUS_ACK_REC);
    this.epxPacket(addr, 0, true, 0, 1); // status IN
    this.tick(100);
    this.clear(BUFF_STATUS, 1);
  }
}

const getDescriptor = (type: number, length: number) => [
  0x80,
  6,
  0,
  type,
  0,
  0,
  length & 0xff,
  length >> 8,
];
const setAddress = (a: number) => [0, 5, a, 0, 0, 0, 0, 0];
const setConfig = (c: number) => [0, 9, c, 0, 0, 0, 0, 0];

describe.each([
  ['RP2350', () => new RP2350({ coreArch: 'arm' })],
  ['RP2040', () => new RP2040()],
])('USB host mode (%s)', (_name, makeChip) => {
  const make = () => {
    const chip = makeChip();
    chip.logger.warn = () => {};
    return new Host(chip);
  };

  describe('connection', () => {
    it('reports an attached full-speed device after the port is enabled', () => {
      const h = make();
      h.init();
      h.chip.usbCtrl.attachDevice(h.dev);
      expect(h.speed()).toBe(0);
      h.tick(2000);
      expect(h.speed()).toBe(USB_SPEED_FULL);
      expect(h.reg(INTR) & INT_HOST_CONN_DIS).toBe(INT_HOST_CONN_DIS);
      expect(h.reg(INTS) & INT_HOST_CONN_DIS).toBe(INT_HOST_CONN_DIS);
      // Acknowledged the way hcd_rp2040_irq() does it: clearing SPEED
      h.clear(SIE_STATUS, 3 << STATUS_SPEED_SHIFT);
      expect(h.reg(INTR) & INT_HOST_CONN_DIS).toBe(0);
      expect(h.speed()).toBe(USB_SPEED_FULL);
    });

    it('sees a device attached before the firmware enables host mode', () => {
      const h = make();
      h.chip.usbCtrl.attachDevice(h.dev);
      h.tick(2000);
      expect(h.speed()).toBe(0);
      h.init();
      h.tick(2000);
      expect(h.speed()).toBe(USB_SPEED_FULL);
    });

    it('reports detach as speed 0 with an interrupt', () => {
      const h = make();
      h.init();
      h.chip.usbCtrl.attachDevice(h.dev);
      h.tick(2000);
      h.clear(SIE_STATUS, 3 << STATUS_SPEED_SHIFT);
      h.chip.usbCtrl.detachDevice();
      h.tick(2000);
      expect(h.speed()).toBe(0);
      expect(h.reg(INTS) & INT_HOST_CONN_DIS).toBe(INT_HOST_CONN_DIS);
    });

    it('needs the pull-downs enabled to see a device', () => {
      const h = make();
      h.write(MAIN_CTRL, 3);
      h.write(SIE_CTRL, 0);
      h.chip.usbCtrl.attachDevice(h.dev);
      h.tick(2000);
      expect(h.speed()).toBe(0);
      h.write(SIE_CTRL, SIE_CTRL_BASE);
      h.tick(2000);
      expect(h.speed()).toBe(USB_SPEED_FULL);
    });

    it('counts frames in SOF_RD while SOF is enabled', () => {
      const h = make();
      h.init();
      const a = h.reg(SOF_RD);
      h.tick(3000);
      expect((h.reg(SOF_RD) - a) & 0x7ff).toBe(3);
    });

    it('does not act on host registers in device mode', () => {
      const h = make();
      h.chip.usbCtrl.attachDevice(h.dev);
      h.write(MAIN_CTRL, 1);
      h.write(SIE_CTRL, SIE_CTRL_BASE);
      h.tick(5000);
      expect(h.speed()).toBe(0);
    });
  });

  describe('control transfers on EPX', () => {
    const attached = () => {
      const h = make();
      h.init();
      h.chip.usbCtrl.attachDevice(h.dev);
      h.tick(2000);
      return h;
    };

    it('completes a SETUP with TRANS_COMPLETE after a delay, not synchronously', () => {
      const h = attached();
      h.sendSetup(0, getDescriptor(1, 8));
      expect(h.reg(SIE_STATUS) & STATUS_TRANS_COMPLETE).toBe(0);
      h.tick(1);
      expect(h.reg(SIE_STATUS) & STATUS_TRANS_COMPLETE).toBe(0);
      h.tick(100);
      expect(h.reg(SIE_STATUS) & STATUS_TRANS_COMPLETE).toBe(STATUS_TRANS_COMPLETE);
      expect(h.reg(SIE_STATUS) & STATUS_ACK_REC).toBe(STATUS_ACK_REC);
      expect(h.reg(INTS) & INT_TRANS_COMPLETE).toBe(INT_TRANS_COMPLETE);
      // START_TRANS is self-clearing; SEND_SETUP stays for the interrupt handler to see.
      expect(h.reg(SIE_CTRL) & START_TRANS).toBe(0);
      expect(h.reg(SIE_CTRL) & SEND_SETUP).toBe(SEND_SETUP);
      h.clear(SIE_STATUS, STATUS_TRANS_COMPLETE);
      expect(h.reg(INTS) & INT_TRANS_COMPLETE).toBe(0);
    });

    it('reads the device descriptor and assigns an address', () => {
      const h = attached();
      // 8 byte read at address 0 (device descriptor header, mps 8 until learnt)
      h.sendSetup(0, getDescriptor(1, 8));
      h.tick(100);
      h.clear(SIE_STATUS, STATUS_TRANS_COMPLETE);
      h.epxPacket(0, 0, true, 8, 1);
      h.tick(100);
      expect(h.reg(BUFF_STATUS) & 1).toBe(1);
      expect(h.reg(INTS) & INT_BUFF_STATUS).toBe(INT_BUFF_STATUS);
      const control = h.dpramRead(EPX_BUF_CTRL);
      expect(control & BUF_AVAIL).toBe(0);
      expect(control & BUF_FULL).toBe(BUF_FULL);
      expect(control & 0x3ff).toBe(8);
      const bytes = h.epxBytes(8);
      expect(bytes[0]).toBe(18);
      expect(bytes[1]).toBe(1);
      expect(bytes[7]).toBe(64);
      h.clear(BUFF_STATUS, 1);
      expect(h.reg(INTS) & INT_BUFF_STATUS).toBe(0);
      h.clear(SIE_STATUS, STATUS_TRANS_COMPLETE);
      h.epxPacket(0, 0, false, 0, 1, []); // status OUT
      h.tick(100);
      expect(h.dpramRead(EPX_BUF_CTRL) & (BUF_AVAIL | BUF_FULL)).toBe(0);
      expect(h.reg(SIE_STATUS) & STATUS_ACK_REC).toBe(STATUS_ACK_REC);
      h.clear(BUFF_STATUS, 1);

      h.controlNoData(0, setAddress(1));
      expect(h.dev.getAddress()).toBe(1);

      // Full descriptor at the new address
      h.sendSetup(1, getDescriptor(1, 18));
      h.tick(100);
      h.epxPacket(1, 0, true, 18, 1);
      h.tick(100);
      expect(h.epxBytes(18).slice(8, 12)).toEqual([0xfe, 0xca, 0x01, 0x40]);
    });

    it('times out against an address nobody answers to', () => {
      const h = attached();
      h.sendSetup(7, getDescriptor(1, 8));
      h.tick(100);
      expect(h.reg(SIE_STATUS) & STATUS_RX_TIMEOUT).toBe(STATUS_RX_TIMEOUT);
      expect(h.reg(INTS) & INT_RX_TIMEOUT).toBe(INT_RX_TIMEOUT);
      expect(h.reg(SIE_STATUS) & STATUS_TRANS_COMPLETE).toBe(0);
    });

    it('reports STALL for a rejected request', () => {
      const h = attached();
      h.sendSetup(0, [0x40, 0x77, 0, 0, 0, 0, 0, 0]); // vendor request
      h.tick(100);
      expect(h.reg(SIE_STATUS) & STATUS_STALL_REC).toBe(STATUS_STALL_REC);
      expect(h.reg(INTS) & INT_STALL).toBe(INT_STALL);
      h.clear(SIE_STATUS, STATUS_STALL_REC);
      expect(h.reg(INTS) & INT_STALL).toBe(0);
    });

    it('splits a transfer over both buffers (double buffered)', () => {
      const h = attached();
      h.controlNoData(0, setAddress(1));
      // config header: 9 bytes requested through two 8-byte buffers, device mps 64
      h.sendSetup(1, getDescriptor(2, 9));
      h.tick(100);
      h.clear(SIE_STATUS, STATUS_TRANS_COMPLETE);
      h.dpramWrite(EPX_CTRL, EP_ENABLE | EP_DOUBLE | EP_PER_PAIR | EPX_DATA);
      const first = 8 | BUF_SEL | BUF_AVAIL;
      const second = (1 | BUF_LAST | BUF_PID1 | BUF_AVAIL) << 16;
      h.dpramWrite(EPX_BUF_CTRL, (first | second) >>> 0);
      h.write(ADDR_ENDP, 1);
      h.write(SIE_CTRL, SIE_CTRL_BASE | RECEIVE_DATA);
      h.write(SIE_CTRL, SIE_CTRL_BASE | RECEIVE_DATA | START_TRANS);
      h.tick(200);
      const control = h.dpramRead(EPX_BUF_CTRL);
      expect(control & BUF_AVAIL).toBe(0);
      expect((control >>> 16) & BUF_AVAIL).toBe(0);
      expect(control & 0x3ff).toBe(8);
      expect((control >>> 16) & 0x3ff).toBe(1);
      expect(control & BUF_FULL).toBe(BUF_FULL);
      expect((control >>> 16) & BUF_FULL).toBe(BUF_FULL);
      expect(h.reg(BUFF_STATUS) & 1).toBe(1);
      expect(h.reg(SIE_STATUS) & STATUS_TRANS_COMPLETE).toBe(STATUS_TRANS_COMPLETE);
      expect(h.epxBytes(8)[0]).toBe(9);
      expect(h.chip.readUint8(DPRAM + EPX_DATA + 64)).toBe(50); // 9th byte lands in buffer 1
    });

    it('waits for software to arm the next buffer', () => {
      const h = attached();
      h.controlNoData(0, setAddress(1));
      h.sendSetup(1, getDescriptor(1, 18));
      h.tick(100);
      h.dpramWrite(EPX_CTRL, EP_ENABLE | EP_PER_BUFFER | EPX_DATA);
      // first packet: 8 of 18 bytes, not LAST
      h.dpramWrite(EPX_BUF_CTRL, 8 | BUF_SEL | BUF_AVAIL);
      h.write(ADDR_ENDP, 1);
      h.write(SIE_CTRL, SIE_CTRL_BASE | RECEIVE_DATA);
      h.write(SIE_CTRL, SIE_CTRL_BASE | RECEIVE_DATA | START_TRANS);
      h.clear(SIE_STATUS, STATUS_TRANS_COMPLETE);
      h.tick(100);
      expect(h.reg(BUFF_STATUS) & 1).toBe(1);
      expect(h.reg(SIE_STATUS) & STATUS_TRANS_COMPLETE).toBe(0);
      h.clear(BUFF_STATUS, 1);
      h.tick(1000); // nothing armed: the bus stays quiet
      expect(h.reg(BUFF_STATUS)).toBe(0);
      h.dpramWrite(EPX_BUF_CTRL, 10 | BUF_LAST | BUF_PID1 | BUF_AVAIL);
      h.tick(100);
      expect(h.reg(BUFF_STATUS) & 1).toBe(1);
      expect(h.dpramRead(EPX_BUF_CTRL) & 0x3ff).toBe(10);
      expect(h.reg(SIE_STATUS) & STATUS_TRANS_COMPLETE).toBe(STATUS_TRANS_COMPLETE);
    });
  });

  describe('interrupt endpoints (bulk)', () => {
    const configured = () => {
      const h = make();
      h.init();
      h.chip.usbCtrl.attachDevice(h.dev);
      h.tick(2000);
      h.controlNoData(0, setAddress(1));
      h.controlNoData(1, setConfig(1));
      h.openIntEp(1, 1, 1, false); // bulk IN
      h.openIntEp(2, 1, 1, true); // bulk OUT
      return h;
    };

    const cbw = (tag: number, length: number, dirIn: boolean, cdb: number[]) => {
      const b = new Uint8Array(31);
      new DataView(b.buffer).setUint32(0, 0x43425355, true);
      new DataView(b.buffer).setUint32(4, tag, true);
      new DataView(b.buffer).setUint32(8, length, true);
      b[12] = dirIn ? 0x80 : 0;
      b[14] = cdb.length;
      b.set(cdb, 15);
      return b;
    };

    it('runs a SCSI READ(10) as CBW, data packets and CSW', () => {
      const disk = new Uint8Array(32 * MSC_BLOCK_SIZE).map((_, i) => (i * 5) & 0xff);
      const h = new Host(makeChip(), disk);
      h.chip.logger.warn = () => {};
      h.init();
      h.chip.usbCtrl.attachDevice(h.dev);
      h.tick(2000);
      h.controlNoData(0, setAddress(1));
      h.controlNoData(1, setConfig(1));
      h.openIntEp(1, 1, 1, false);
      h.openIntEp(2, 1, 1, true);

      h.intPacket(2, true, 31, cbw(7, 512, true, [0x28, 0, 0, 0, 0, 3, 0, 0, 1, 0]));
      h.tick(100);
      expect(h.reg(BUFF_STATUS) & (1 << 5)).toBe(1 << 5); // int ep 2 OUT: bit 2*2+1
      expect(h.dpramRead(intEpBufCtrl(2)) & (BUF_AVAIL | BUF_FULL)).toBe(0);
      h.clear(BUFF_STATUS, 1 << 5);

      const read: number[] = [];
      for (let i = 0; i < 8; i++) {
        h.intPacket(1, false, 64);
        h.tick(100);
        expect(h.reg(BUFF_STATUS) & (1 << 2)).toBe(1 << 2); // int ep 1 IN: bit 2*1
        expect(h.dpramRead(intEpBufCtrl(1)) & BUF_FULL).toBe(BUF_FULL);
        expect(h.dpramRead(intEpBufCtrl(1)) & 0x3ff).toBe(64);
        read.push(...h.intBytes(1, 64));
        h.clear(BUFF_STATUS, 1 << 2);
      }
      expect(Uint8Array.from(read)).toEqual(disk.slice(3 * 512, 4 * 512));

      h.intPacket(1, false, 13);
      h.tick(100);
      const csw = h.intBytes(1, 13);
      expect(Array.from(csw.slice(0, 4))).toEqual([0x55, 0x53, 0x42, 0x53]);
      expect(csw[12]).toBe(0);
    });

    it('writes data through an OUT interrupt endpoint', () => {
      const h = configured();
      h.intPacket(2, true, 31, cbw(1, 64, false, [0x2a, 0, 0, 0, 0, 2, 0, 0, 1, 0]));
      h.tick(100);
      h.clear(BUFF_STATUS, 1 << 5);
      const payload = new Uint8Array(64).map((_, i) => 200 - i);
      h.intPacket(2, true, 64, payload);
      h.tick(100);
      h.clear(BUFF_STATUS, 1 << 5);
      // 64 of 512 bytes: the short transfer ends the data stage
      expect(h.dev.disk.slice(2 * 512, 2 * 512 + 64)).toEqual(payload);
    });

    it('retries a NAKed IN until the device has data', () => {
      const h = configured();
      h.intPacket(1, false, 13); // CSW wanted before any command
      h.tick(100);
      expect(h.reg(SIE_STATUS) & STATUS_NAK_REC).toBe(STATUS_NAK_REC);
      expect(h.dpramRead(intEpBufCtrl(1)) & BUF_AVAIL).toBe(BUF_AVAIL);
      expect(h.reg(BUFF_STATUS)).toBe(0);
      h.intPacket(2, true, 31, cbw(9, 0, false, [0, 0, 0, 0, 0, 0]));
      h.tick(500);
      expect(h.dpramRead(intEpBufCtrl(1)) & BUF_AVAIL).toBe(0);
      expect(h.reg(BUFF_STATUS) & (1 << 2)).toBe(1 << 2);
      expect(h.intBytes(1, 13)[12]).toBe(0);
    });

    it('does not poll a disabled interrupt endpoint', () => {
      const h = configured();
      h.clear(INT_EP_CTRL, 1 << 2);
      h.intPacket(2, true, 31, cbw(1, 0, false, [0, 0, 0, 0, 0, 0]));
      h.tick(1000);
      expect(h.dpramRead(intEpBufCtrl(2)) & BUF_AVAIL).toBe(BUF_AVAIL);
      h.set(INT_EP_CTRL, 1 << 2);
      h.tick(100);
      expect(h.dpramRead(intEpBufCtrl(2)) & BUF_AVAIL).toBe(0);
    });
  });

  const connected = <D extends IUSBDevice>(device: D) => {
    const h = make();
    h.init();
    h.chip.usbCtrl.attachDevice(device);
    h.tick(2000);
    h.clear(SIE_STATUS, 3 << STATUS_SPEED_SHIFT);
    return h;
  };
  const enumerated = () => {
    const h = make();
    h.init();
    h.chip.usbCtrl.attachDevice(h.dev);
    h.tick(2000);
    h.controlNoData(0, setAddress(1));
    h.clear(SIE_STATUS, 0xffffff00);
    return h;
  };
  const warnings = (h: Host) => {
    const list: string[] = [];
    h.chip.logger.warn = (_name: string, message: string) => list.push(message);
    return list;
  };

  describe('controller reset', () => {
    it.each(['RESETS', 'chip.reset()'])('restores the power-on registers (%s)', (how) => {
      const h = enumerated();
      h.openIntEp(1, 1, 1, false);
      h.write(NAK_POLL, 0x00200020);
      h.dpramWrite(intEpBufCtrl(1), 13 | BUF_AVAIL);
      h.sendSetup(1, getDescriptor(1, 8));
      h.tick(100);
      h.epxPacket(1, 0, true, 8, 1);
      h.tick(100);
      expect(h.reg(BUFF_STATUS)).not.toBe(0);
      const interrupt = vi.spyOn(h.chip, 'setInterrupt');
      if (how === 'RESETS') {
        h.resetBlock();
      } else {
        h.chip.reset();
      }
      expect(interrupt).toHaveBeenLastCalledWith(h.chip.usbCtrl.usbctrl_irq, false);
      for (const offset of [MAIN_CTRL, SIE_STATUS, INT_EP_CTRL, BUFF_STATUS, INTR, INTE, INTS]) {
        expect(h.reg(offset)).toBe(0);
      }
      expect(h.reg(ADDR_ENDP)).toBe(0);
      expect(h.reg(ADDR_ENDP1)).toBe(0);
      expect(h.reg(SIE_CTRL)).toBe(h.chip instanceof RP2350 ? 0x8000 : 0);
      expect(h.reg(NAK_POLL)).toBe(0x00100010);
    });

    it('finds the attached device again after RESETS and hcd_init', () => {
      const h = enumerated();
      h.resetBlock();
      h.init();
      expect(h.connectionEvents()).toEqual([USB_SPEED_FULL]);
      expect(h.dev.getAddress()).toBe(0);
    });

    it('resets only when the block enters reset', () => {
      const h = enumerated();
      const resets = h.chip instanceof RP2350 ? RESETS_RP2350 : RESETS_RP2040;
      const bit = 1 << (h.chip instanceof RP2350 ? 28 : 24);
      h.chip.writeUint32(resets + ATOMIC_SET, bit);
      h.write(MAIN_CTRL, 3);
      h.chip.writeUint32(resets + ATOMIC_SET, bit); // already in reset
      h.chip.writeUint32(resets + ATOMIC_SET, bit >>> 1); // another block
      expect(h.reg(MAIN_CTRL)).toBe(3);
    });

    it('cancels pending endpoint transfers and bus resets', () => {
      const h = make();
      const written: number[] = [];
      const read: number[] = [];
      h.chip.usbCtrl.onEndpointWrite = (endpoint) => written.push(endpoint);
      h.write(MAIN_CTRL, 1);
      h.dpramWrite(0x8, EP_ENABLE | EP_PER_BUFFER | 0x180);
      h.dpramWrite(0x88, 8 | BUF_FULL | BUF_AVAIL); // EP1 IN
      h.dpramWrite(0x8c, 64 | BUF_AVAIL); // EP1 OUT
      h.chip.usbCtrl.endpointReadDone(1, new Uint8Array(8), 8);
      h.chip.usbCtrl.resetDevice();
      h.chip.usbCtrl.onEndpointRead = (endpoint) => read.push(endpoint);
      h.resetBlock();
      h.tick(20_000);
      expect(written).toEqual([]);
      expect(h.reg(BUFF_STATUS)).toBe(0);
      expect(h.reg(SIE_STATUS)).toBe(0);
    });
  });

  describe('connection changes', () => {
    it('resets the device each time the firmware sees it connect', () => {
      const h = enumerated();
      h.write(MAIN_CTRL, 0);
      h.tick(2000);
      expect(h.dev.getAddress()).toBe(1);
      h.init();
      h.tick(2000);
      expect(h.dev.getAddress()).toBe(0);
    });

    it('shows a disconnect for a replug between two bus passes', () => {
      const h = enumerated();
      h.chip.usbCtrl.detachDevice();
      h.chip.usbCtrl.attachDevice(h.dev);
      expect(h.connectionEvents()).toEqual([0, USB_SPEED_FULL]);
    });

    it('shows a disconnect when another device replaces the attached one', () => {
      const h = enumerated();
      const other = new ScriptedDevice();
      h.chip.usbCtrl.attachDevice(other);
      h.sendSetup(0, getDescriptor(1, 8)); // the firmware still talks to the old one
      h.tick(1100);
      expect(other.setups).toBe(0);
      expect(h.reg(SIE_STATUS) & STATUS_RX_TIMEOUT).toBe(STATUS_RX_TIMEOUT);
      expect(h.connectionEvents()).toEqual([0, USB_SPEED_FULL]);
    });

    it('ends a running transfer when the device is detached', () => {
      const device = new ScriptedDevice();
      const h = connected(device);
      h.startEpx(64 | BUF_LAST | BUF_AVAIL, RECEIVE_DATA);
      h.tick(1000);
      expect(h.reg(SIE_STATUS) & STATUS_NAK_REC).toBe(STATUS_NAK_REC);
      h.chip.usbCtrl.detachDevice();
      h.tick(2000);
      expect(h.reg(SIE_STATUS) & STATUS_RX_TIMEOUT).toBe(STATUS_RX_TIMEOUT);
      expect(h.reg(SIE_STATUS) & STATUS_TRANS_COMPLETE).toBe(0);
      expect(h.speed()).toBe(0);
      // EPX is idle: a new device gets no packets without a new START_TRANS.
      device.inResult = 8;
      h.chip.usbCtrl.attachDevice(device);
      h.tick(2000);
      h.dpramWrite(EPX_BUF_CTRL, 64 | BUF_LAST | BUF_AVAIL);
      h.tick(2000);
      expect(h.reg(BUFF_STATUS)).toBe(0);
    });
  });

  describe('save states', () => {
    const save = (h: Host) => {
      const state = new Uint8Array(h.chip.serializeSize());
      expect(h.chip.serialize(state, state.length)).toBe(true);
      return state;
    };

    it('reconnects the device after restoring a state that had one', () => {
      const h = enumerated();
      const state = save(h);
      expect(h.chip.unserialize(state, state.length)).toBe(true);
      expect(h.connectionEvents()).toEqual([0, USB_SPEED_FULL]);
      expect(h.dev.getAddress()).toBe(0);
    });

    it('disconnects when a state with a device is restored without one', () => {
      const h = enumerated();
      const state = save(h);
      h.chip.usbCtrl.detachDevice();
      h.tick(2000);
      h.clear(SIE_STATUS, 3 << STATUS_SPEED_SHIFT);
      expect(h.chip.unserialize(state, state.length)).toBe(true);
      expect(h.connectionEvents()).toEqual([0]);
    });

    it('connects a device that the restored state did not have', () => {
      const h = make();
      h.init();
      const state = save(h);
      h.chip.usbCtrl.attachDevice(h.dev);
      h.tick(2000);
      h.clear(SIE_STATUS, 3 << STATUS_SPEED_SHIFT);
      expect(h.chip.unserialize(state, state.length)).toBe(true);
      expect(h.connectionEvents()).toEqual([USB_SPEED_FULL]);
    });

    it('restores a state without a device unchanged', () => {
      const h = make();
      h.init();
      const state = save(h);
      expect(h.chip.unserialize(state, state.length)).toBe(true);
      expect(save(h)).toEqual(state);
    });

    it('refuses the previous state layout', () => {
      const h = make();
      const state = save(h);
      new DataView(state.buffer).setUint32(4, SAVE_STATE_VERSION - 1, true);
      expect(SAVE_STATE_VERSION).toBe(7);
      expect(h.chip.unserialize(state, state.length)).toBe(false);
    });
  });

  describe('EPX transfers', () => {
    it.each([
      ['IN', RECEIVE_DATA, 0],
      ['OUT', SEND_DATA, BUF_FULL],
    ])('runs the %s data phase that comes with a SETUP', (_dir, flag, full) => {
      const device = new ScriptedDevice();
      device.inResult = 8;
      const h = connected(device);
      h.startEpx(0, SEND_SETUP | flag);
      h.tick(100);
      expect(device.setups).toBe(1);
      expect(h.reg(SIE_STATUS) & STATUS_TRANS_COMPLETE).toBe(0);
      h.dpramWrite(EPX_BUF_CTRL, 8 | BUF_LAST | BUF_PID1 | full | BUF_AVAIL);
      h.tick(100);
      expect(device.setups).toBe(1);
      expect(h.reg(BUFF_STATUS) & 1).toBe(1);
      expect(h.reg(SIE_STATUS) & STATUS_TRANS_COMPLETE).toBe(STATUS_TRANS_COMPLETE);
      expect(h.reg(SIE_CTRL) & SEND_SETUP).toBe(SEND_SETUP);
      expect(device.outs).toEqual(flag === SEND_DATA ? [8] : []);
    });

    it('ends on a short packet and disarms the second buffer', () => {
      const device = new ScriptedDevice();
      device.inResult = 9;
      const h = connected(device);
      const first = 64 | BUF_SEL | BUF_AVAIL;
      const second = (64 | BUF_LAST | BUF_PID1 | BUF_AVAIL) << 16;
      h.startEpx(first | second, RECEIVE_DATA, 0, EP_ENABLE | EP_DOUBLE | EP_PER_PAIR);
      h.tick(500);
      const control = h.dpramRead(EPX_BUF_CTRL);
      expect(control & 0x3ff).toBe(9);
      expect((control >>> 16) & BUF_AVAIL).toBe(0);
      expect((control >>> 16) & BUF_FULL).toBe(0);
      expect(h.reg(SIE_STATUS) & STATUS_TRANS_COMPLETE).toBe(STATUS_TRANS_COMPLETE);
      expect(h.reg(BUFF_STATUS) & 1).toBe(1);
    });

    it('raises BUFF_STATUS once per buffer pair in that mode', () => {
      const device = new ScriptedDevice();
      device.inResult = 64;
      const h = connected(device);
      const pair = (64 | BUF_AVAIL | ((64 | BUF_PID1 | BUF_AVAIL) << 16)) >>> 0;
      h.startEpx(pair, RECEIVE_DATA, 0, EP_ENABLE | EP_DOUBLE | EP_PER_PAIR);
      h.tick(30);
      expect(h.dpramRead(EPX_BUF_CTRL) & BUF_FULL).toBe(BUF_FULL);
      expect(h.reg(BUFF_STATUS)).toBe(0);
      h.tick(30);
      expect(h.reg(BUFF_STATUS)).toBe(1);
    });

    it('raises no BUFF_STATUS before the end without a per-buffer mode', () => {
      const device = new ScriptedDevice();
      device.inResult = 64;
      const h = connected(device);
      h.startEpx(64 | BUF_AVAIL, RECEIVE_DATA, 0, EP_ENABLE);
      h.tick(100);
      expect(h.dpramRead(EPX_BUF_CTRL) & BUF_FULL).toBe(BUF_FULL);
      expect(h.reg(BUFF_STATUS)).toBe(0);
    });

    it('never takes more IN bytes than the buffer asks for', () => {
      const device = new ScriptedDevice();
      device.inResult = 100;
      const h = connected(device);
      h.startEpx(8 | BUF_LAST | BUF_AVAIL, RECEIVE_DATA);
      h.tick(100);
      expect(h.dpramRead(EPX_BUF_CTRL) & 0x3ff).toBe(8);
      expect(h.chip.readUint8(DPRAM + EPX_DATA + 8)).toBe(0);
    });

    it('ends on a zero-length packet even with a zero-length buffer', () => {
      const device = new ScriptedDevice();
      device.inResult = 0;
      const h = connected(device);
      h.startEpx(BUF_AVAIL, RECEIVE_DATA);
      h.tick(100);
      expect(h.reg(SIE_STATUS) & STATUS_TRANS_COMPLETE).toBe(STATUS_TRANS_COMPLETE);
    });

    it('stops at STOP_TRANS', () => {
      const device = new ScriptedDevice();
      const h = connected(device);
      h.startEpx(8 | BUF_LAST | BUF_AVAIL, RECEIVE_DATA);
      h.tick(500);
      h.set(SIE_CTRL, STOP_TRANS);
      expect(h.reg(SIE_CTRL) & STOP_TRANS).toBe(0);
      device.inResult = 8;
      h.tick(1000);
      expect(h.reg(BUFF_STATUS)).toBe(0);
      expect(h.dpramRead(EPX_BUF_CTRL) & BUF_AVAIL).toBe(BUF_AVAIL);
    });

    it('reports a STALL in the data stage', () => {
      const device = new ScriptedDevice();
      device.inResult = USB_STALL;
      const h = connected(device);
      h.startEpx(8 | BUF_LAST | BUF_AVAIL, SEND_SETUP | RECEIVE_DATA);
      h.tick(500);
      expect(device.setups).toBe(1);
      expect(h.reg(SIE_STATUS) & STATUS_STALL_REC).toBe(STATUS_STALL_REC);
      expect(h.reg(INTS) & INT_STALL).toBe(INT_STALL);
      expect(h.reg(SIE_STATUS) & STATUS_TRANS_COMPLETE).toBe(0);
      device.inResult = 8;
      h.dpramWrite(EPX_BUF_CTRL, 8 | BUF_LAST | BUF_AVAIL);
      h.tick(500);
      expect(h.reg(BUFF_STATUS)).toBe(0);
    });

    it.each([
      ['OUT without FULL', SEND_DATA, 0],
      ['IN with FULL', RECEIVE_DATA, BUF_FULL],
    ])('does not run a buffer for %s', (_name2, flag, full) => {
      const device = new ScriptedDevice();
      device.inResult = 8;
      const h = connected(device);
      h.startEpx(8 | BUF_LAST | full | BUF_AVAIL, flag);
      h.tick(500);
      expect(h.reg(BUFF_STATUS)).toBe(0);
      expect(device.outs).toEqual([]);
      h.dpramWrite(EPX_BUF_CTRL, 8 | BUF_LAST | (full ^ BUF_FULL) | BUF_AVAIL);
      h.tick(500);
      expect(h.reg(BUFF_STATUS)).toBe(1);
    });

    it('applies the FULL rule to interrupt endpoints', () => {
      const device = new ScriptedDevice();
      device.inResult = 8;
      const h = connected(device);
      h.openIntEp(1, 0, 1, false);
      h.openIntEp(2, 0, 1, true);
      h.dpramWrite(intEpBufCtrl(1), 8 | BUF_FULL | BUF_AVAIL);
      h.dpramWrite(intEpBufCtrl(2), 8 | BUF_AVAIL);
      h.tick(500);
      expect(h.reg(BUFF_STATUS)).toBe(0);
      expect(device.outs).toEqual([]);
    });
  });

  describe('registers', () => {
    it('resets the device on RESET_BUS', () => {
      const h = enumerated();
      h.write(SIE_CTRL, SIE_CTRL_BASE | RESET_BUS);
      expect(h.dev.getAddress()).toBe(0);
      expect(h.reg(SIE_CTRL) & RESET_BUS).toBe(0);
    });

    it('clears RESUME by itself', () => {
      const h = make();
      h.init();
      h.set(SIE_CTRL, RESUME);
      expect(h.reg(SIE_CTRL)).toBe(SIE_CTRL_BASE);
    });

    it('starts with the reset values', () => {
      const h = make();
      expect(h.reg(SIE_CTRL)).toBe(h.chip instanceof RP2350 ? 0x8000 : 0);
      expect(h.reg(NAK_POLL)).toBe(0x00100010);
    });

    it('takes a SIE_STATUS write in host mode as an acknowledgement only', () => {
      const h = connected(new ScriptedDevice());
      const reset = vi.fn();
      h.chip.usbCtrl.onResetReceived = reset;
      h.write(SIE_STATUS, 0xffffffff);
      expect(reset).not.toHaveBeenCalled();
      expect(h.reg(SIE_STATUS) & (1 << 16)).toBe(0); // CONNECTED
      expect(h.speed()).toBe(USB_SPEED_FULL);
    });

    it('warns once about unmodelled host features', () => {
      const h = make();
      const list = warnings(h);
      h.init();
      expect(list).toEqual([]);
      for (let i = 0; i < 2; i++) {
        h.write(NAK_POLL, (1 << 26) | 0x00100010);
        h.write(INTE, (1 << 2) | (1 << 23));
      }
      const rp2350 = h.chip instanceof RP2350;
      expect(list.filter((m) => m.includes('HOST_SOF'))).toHaveLength(1);
      expect(list.filter((m) => m.includes('STOP_EPX_ON_NAK'))).toHaveLength(rp2350 ? 1 : 0);
      expect(list.filter((m) => m.includes('INTE bits'))).toHaveLength(rp2350 ? 1 : 0);
    });
  });

  describe('buffers outside DPRAM', () => {
    it.each([
      ['IN', RECEIVE_DATA, 0],
      ['OUT', SEND_DATA, BUF_FULL],
    ])('completes a host %s transfer and warns', (_dir, flag, full) => {
      const device = new ScriptedDevice();
      device.inResult = 64;
      const h = connected(device);
      const list = warnings(h);
      h.dpramWrite(EPX_CTRL, EP_ENABLE | EP_PER_BUFFER | 0xffc0);
      h.dpramWrite(EPX_BUF_CTRL, 64 | BUF_LAST | full | BUF_AVAIL);
      h.write(SIE_CTRL, SIE_CTRL_BASE | flag | START_TRANS);
      h.tick(100);
      expect(h.reg(BUFF_STATUS)).toBe(1);
      expect(list.filter((m) => m.includes('exceeds DPRAM'))).toHaveLength(1);
    });

    it.each([
      ['IN', 0x8, 0x88],
      ['OUT', 0xc, 0x8c],
    ])('completes a device-mode %s transfer and warns', (dir, control, bufferControl) => {
      const h = make();
      const list = warnings(h);
      h.write(MAIN_CTRL, 1);
      h.dpramWrite(control, EP_ENABLE | EP_PER_BUFFER | 0xffc0);
      h.dpramWrite(bufferControl, 64 | (dir === 'IN' ? BUF_FULL : 0) | BUF_AVAIL);
      if (dir === 'OUT') {
        h.chip.usbCtrl.endpointReadDone(1, new Uint8Array(64), 64);
      }
      h.tick(100);
      expect(list.filter((m) => m.includes('exceeds DPRAM'))).toHaveLength(1);
    });
  });

  it('works with any device implementing IUSBDevice', () => {
    const h = make();
    const seen: string[] = [];
    let address = 0;
    const custom: IUSBDevice = {
      getSpeed: () => 1,
      getAddress: () => address,
      reset: () => {
        address = 0;
      },
      handleSetup: () => {
        seen.push('setup');
        return USB_ACK;
      },
      handleOut: () => USB_NAK,
      handleIn: () => USB_NAK,
    };
    h.init();
    h.chip.usbCtrl.attachDevice(custom);
    h.tick(2000);
    expect(h.speed()).toBe(1); // low speed
    h.sendSetup(0, getDescriptor(1, 8));
    h.tick(100);
    expect(seen).toEqual(['setup']);
  });
});
