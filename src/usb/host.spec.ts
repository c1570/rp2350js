import { describe, expect, it, vi } from 'vitest';
import { RP2040 } from '../rp2040';
import { RP2350 } from '../rp2350';
import { SimulationClock } from '../clock/simulation-clock';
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
const SOF_WR = 0x44;
const SOF_RD = 0x48;
const BUFF_CPU_SHOULD_HANDLE = 0x5c;
const NAK_POLL = 0x6c;
const EP_TX_ERROR = 0x10c;
const EP_RX_ERROR = 0x110;

const RESETS_RP2040 = 0x4000c000;
const RESETS_RP2350 = 0x40020000;

const PULLDOWN_EN = 1 << 15;
const SOF_BITS = (1 << 9) | (1 << 10); // SOF_EN, KEEP_ALIVE_EN
const SIE_CTRL_BASE = SOF_BITS | PULLDOWN_EN | (1 << 29); // EP0 int
const SIE_CTRL_QUIET = SIE_CTRL_BASE & ~SOF_BITS;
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
const STATUS_SHORT_PACKET = 1 << 12;
const STATUS_ENDPOINT_ERROR = 1 << 23;
const STATUS_SUSPENDED = 1 << 4;
const STATUS_LINE_STATE_SHIFT = 2;

const INT_HOST_CONN_DIS = 1 << 0;
const INT_TRANS_COMPLETE = 1 << 3;
const INT_BUFF_STATUS = 1 << 4;
const INT_STALL = 1 << 10;
const INT_RX_TIMEOUT = 1 << 6;
const INT_DEV_SUSPEND = 1 << 14;
const INT_SHORT_PACKET = 1 << 20;
const INT_ENDPOINT_ERROR = 1 << 21;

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
  setupResult = USB_ACK;
  outResult = USB_ACK;
  // Results for the next IN packets, before inResult applies.
  inQueue: number[] = [];
  // Simulated time of each IN and OUT packet, as the clock reads when it starts.
  starts: number[] = [];
  now = () => 0;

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
    return this.setupResult;
  }
  handleOut(_endpoint: number, _data: Uint8Array, length: number) {
    this.starts.push(this.now());
    this.outs.push(length);
    return this.outResult;
  }
  handleIn(_endpoint: number, buffer: Uint8Array, maxLength: number) {
    this.starts.push(this.now());
    buffer.fill(this.inFill, 0, maxLength);
    return this.inQueue.length ? this.inQueue.shift()! : this.inResult;
  }
}

// Debounce and bus reset, after which a device shows.
const CONNECT_MICROS = 150_003;
// Long enough for a transaction started at any point of a frame.
const RUN_MICROS = 200;

class Host {
  readonly dev: USBMSCDevice;

  constructor(readonly chip: RP2350 | RP2040, disk = new Uint8Array(32 * MSC_BLOCK_SIZE)) {
    this.dev = new USBMSCDevice(disk);
    this.dev.readLatencyMicroseconds = 0;
    this.dev.writeLatencyMicroseconds = 0;
  }

  status(bits: number) {
    return (this.reg(SIE_STATUS) & bits) >>> 0;
  }

  /** Attaches a device, waits until it shows and acknowledges that. */
  connect(device: IUSBDevice = this.dev) {
    this.chip.usbCtrl.attachDevice(device);
    this.tick(CONNECT_MICROS);
    this.clear(SIE_STATUS, 3 << STATUS_SPEED_SHIFT);
  }

  /** Advances to the given time after the start of a frame. */
  toFrameOffset(micros: number) {
    const frame = this.reg(SOF_RD);
    while (this.reg(SOF_RD) === frame) {
      this.tick(0.05);
    }
    this.tick(micros);
  }

  /** Time until the condition holds, in microseconds. */
  timeUntil(condition: () => boolean, limit = 500_000, step = 0.05) {
    let steps = 0;
    while (!condition()) {
      this.tick(step);
      if (++steps * step > limit) {
        throw Error('condition not met');
      }
    }
    return steps * step;
  }

  nanos() {
    return this.chip.clock.nanos;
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
    for (let i = 0; i < 400; i++) {
      this.tick(500);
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
    this.tick(RUN_MICROS);
    this.clear(SIE_STATUS, STATUS_TRANS_COMPLETE | STATUS_ACK_REC);
    this.epxPacket(addr, 0, true, 0, 1); // status IN
    this.tick(RUN_MICROS);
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
    it('shows a device after 100 ms of debounce and 50 ms of bus reset', () => {
      const h = make();
      h.init();
      const reset = vi.spyOn(h.dev, 'reset');
      h.chip.usbCtrl.attachDevice(h.dev);
      const lineState = () => (h.reg(SIE_STATUS) >> STATUS_LINE_STATE_SHIFT) & 3;
      h.tick(99_999);
      expect(lineState()).toBe(1); // J: the device's pull-up
      h.tick(2);
      expect(lineState()).toBe(0); // SE0
      h.tick(49_999);
      expect(h.speed()).toBe(0);
      expect(h.reg(INTR) & INT_HOST_CONN_DIS).toBe(0);
      expect(reset).not.toHaveBeenCalled();
      h.tick(3);
      expect(h.speed()).toBe(USB_SPEED_FULL);
      expect(lineState()).toBe(1);
      expect(h.reg(INTS) & INT_HOST_CONN_DIS).toBe(INT_HOST_CONN_DIS);
      expect(reset).toHaveBeenCalledTimes(1);
      // Acknowledged the way hcd_rp2040_irq() does it: clearing SPEED
      h.clear(SIE_STATUS, 3 << STATUS_SPEED_SHIFT);
      expect(h.reg(INTR) & INT_HOST_CONN_DIS).toBe(0);
      expect(h.speed()).toBe(USB_SPEED_FULL);
      // and no further reset
      expect(h.connectionEvents()).toEqual([]);
      expect(reset).toHaveBeenCalledTimes(1);
    });

    it.each(['CONTROLLER_EN', 'PULLDOWN_EN'])('counts from the later enable, %s', (later) => {
      const h = make();
      h.chip.usbCtrl.attachDevice(h.dev);
      h.write(MAIN_CTRL, later === 'CONTROLLER_EN' ? 2 : 3);
      h.write(SIE_CTRL, later === 'CONTROLLER_EN' ? SIE_CTRL_BASE : SOF_BITS);
      h.tick(400_000);
      expect(h.speed()).toBe(0);
      h.write(MAIN_CTRL, 3);
      h.write(SIE_CTRL, SIE_CTRL_BASE);
      h.tick(150_000);
      expect(h.speed()).toBe(0);
      h.tick(3);
      expect(h.speed()).toBe(USB_SPEED_FULL);
    });

    it('starts the debounce again when the pull-downs go away during it', () => {
      const h = make();
      h.init();
      h.chip.usbCtrl.attachDevice(h.dev);
      h.tick(60_000);
      h.clear(SIE_CTRL, PULLDOWN_EN);
      h.tick(200_000);
      expect(h.speed()).toBe(0);
      h.set(SIE_CTRL, PULLDOWN_EN);
      h.tick(150_000);
      expect(h.speed()).toBe(0);
      h.tick(3);
      expect(h.speed()).toBe(USB_SPEED_FULL);
    });

    it('reports detach as speed 0 with an interrupt', () => {
      const h = make();
      h.init();
      h.connect();
      h.chip.usbCtrl.detachDevice();
      h.tick(2000);
      expect(h.speed()).toBe(0);
      expect(h.reg(INTS) & INT_HOST_CONN_DIS).toBe(INT_HOST_CONN_DIS);
    });

    it('runs a manual bus reset for 50 ms, raising CONN_DIS at both ends', () => {
      const h = make();
      h.init();
      h.connect();
      h.controlNoData(0, setAddress(1));
      h.set(SIE_CTRL, RESET_BUS);
      expect(h.reg(SIE_CTRL) & RESET_BUS).toBe(0);
      expect(h.speed()).toBe(0);
      expect(h.reg(INTS) & INT_HOST_CONN_DIS).toBe(INT_HOST_CONN_DIS);
      h.clear(SIE_STATUS, 3 << STATUS_SPEED_SHIFT);
      h.tick(50_000);
      expect(h.speed()).toBe(0);
      expect(h.reg(INTR) & INT_HOST_CONN_DIS).toBe(0);
      h.tick(3);
      expect(h.speed()).toBe(USB_SPEED_FULL);
      expect(h.reg(INTS) & INT_HOST_CONN_DIS).toBe(INT_HOST_CONN_DIS);
      expect(h.dev.getAddress()).toBe(0);
    });

    it('drops the connection without an interrupt when the controller is disabled', () => {
      const h = make();
      h.init();
      h.connect();
      h.controlNoData(0, setAddress(1));
      h.write(MAIN_CTRL, 2);
      expect(h.speed()).toBe(0);
      expect(h.reg(INTR) & INT_HOST_CONN_DIS).toBe(0);
      expect(h.dev.getAddress()).toBe(0);
      h.tick(10_000);
      expect(h.reg(INTR) & INT_HOST_CONN_DIS).toBe(0);
      h.write(MAIN_CTRL, 3);
      expect(h.connectionEvents()).toEqual([USB_SPEED_FULL]);
    });

    it('keeps a connection when the pull-downs are disabled', () => {
      const h = make();
      h.init();
      h.connect();
      h.clear(SIE_CTRL, PULLDOWN_EN);
      expect(h.connectionEvents()).toEqual([]);
      expect(h.speed()).toBe(USB_SPEED_FULL);
    });

    it('does not act on host registers in device mode', () => {
      const h = make();
      h.chip.usbCtrl.attachDevice(h.dev);
      h.write(MAIN_CTRL, 1);
      h.write(SIE_CTRL, SIE_CTRL_BASE);
      h.tick(200_000);
      expect(h.speed()).toBe(0);
    });

    it('needs no alarm while connected and idle', () => {
      const h = make();
      h.init();
      h.connect();
      h.tick(5000);
      expect((h.chip.clock as SimulationClock).nanosToNextAlarm).toBe(0);
    });
  });

  describe('suspend', () => {
    const connectedHost = () => {
      const h = make();
      h.init();
      h.connect();
      h.controlNoData(0, setAddress(1));
      return h;
    };

    it('suspends 3 ms after SOFs and keep-alives stop', () => {
      const h = connectedHost();
      h.write(SIE_CTRL, SIE_CTRL_QUIET);
      h.tick(2999);
      expect(h.speed()).toBe(USB_SPEED_FULL);
      expect(h.status(STATUS_SUSPENDED)).toBe(0);
      h.tick(2);
      expect(h.status(STATUS_SUSPENDED)).toBe(STATUS_SUSPENDED);
      expect(h.speed()).toBe(0);
      expect(h.reg(INTS) & INT_HOST_CONN_DIS).toBe(INT_HOST_CONN_DIS);
      expect(h.reg(INTR) & INT_DEV_SUSPEND).toBe(0);
    });

    it('stays awake after a pause shorter than 3 ms', () => {
      const h = connectedHost();
      h.write(SIE_CTRL, SIE_CTRL_QUIET);
      h.tick(2000);
      h.write(SIE_CTRL, SIE_CTRL_BASE);
      h.tick(5000);
      expect(h.status(STATUS_SUSPENDED)).toBe(0);
      expect(h.reg(INTR) & INT_HOST_CONN_DIS).toBe(0);
    });

    it('resumes for 20 ms when SOFs return, keeping the device address', () => {
      const h = connectedHost();
      h.write(SIE_CTRL, SIE_CTRL_QUIET);
      h.tick(10_000);
      h.clear(SIE_STATUS, 3 << STATUS_SPEED_SHIFT);
      h.write(SIE_CTRL, SIE_CTRL_BASE);
      expect(h.status(STATUS_SUSPENDED)).toBe(0);
      expect((h.reg(SIE_STATUS) >> STATUS_LINE_STATE_SHIFT) & 3).toBe(2); // K
      h.tick(20_000);
      expect(h.speed()).toBe(0);
      h.tick(3);
      expect(h.speed()).toBe(USB_SPEED_FULL);
      expect(h.reg(INTS) & INT_HOST_CONN_DIS).toBe(INT_HOST_CONN_DIS);
      expect(h.dev.getAddress()).toBe(1);
    });

    it('runs no transaction while suspended', () => {
      const device = new ScriptedDevice();
      const h = make();
      h.init();
      h.connect(device);
      h.write(SIE_CTRL, SIE_CTRL_QUIET);
      h.tick(4000);
      h.write(SIE_CTRL, SIE_CTRL_QUIET | SEND_SETUP);
      h.write(SIE_CTRL, SIE_CTRL_QUIET | SEND_SETUP | START_TRANS);
      h.tick(5000);
      expect(device.setups).toBe(0);
      expect(h.status(0xff0f1800 | STATUS_ENDPOINT_ERROR)).toBe(0);
    });

    it('does not suspend a bus that interrupt endpoints keep busy', () => {
      const device = new ScriptedDevice();
      const h = make();
      h.init();
      h.connect(device);
      h.openIntEp(1, 0, 1, false);
      h.intPacket(1, false, 8);
      h.write(SIE_CTRL, SIE_CTRL_QUIET);
      h.tick(20_000);
      expect(h.status(STATUS_SUSPENDED)).toBe(0);
      expect(device.starts.length).toBeGreaterThan(15);
    });
  });

  describe('frame counter', () => {
    const running = () => {
      const h = make();
      h.init();
      h.connect();
      return h;
    };

    it('steps every millisecond from the first SOF, 1 ms after the connect', () => {
      const h = make();
      h.init();
      h.chip.usbCtrl.attachDevice(h.dev);
      h.timeUntil(() => h.speed() !== 0, 200_000, 1);
      const first = h.reg(SOF_RD);
      expect(h.timeUntil(() => h.reg(SOF_RD) !== first, 2000, 1)).toBeGreaterThanOrEqual(998);
      h.tick(3000);
      expect((h.reg(SOF_RD) - first) & 0x7ff).toBe(4);
    });

    it('wraps after 2047', () => {
      const h = running();
      h.write(SOF_WR, 2046);
      h.tick(1000);
      expect(h.reg(SOF_RD)).toBe(2047);
      h.tick(1000);
      expect(h.reg(SOF_RD)).toBe(0);
    });

    it('takes SOF_WR at once and freezes while SOFs are off', () => {
      const h = running();
      h.write(SOF_WR, 1000);
      expect(h.reg(SOF_RD)).toBe(1000);
      h.write(SIE_CTRL, SIE_CTRL_QUIET);
      h.tick(10_000);
      expect(h.reg(SOF_RD)).toBe(1000);
      h.write(SIE_CTRL, SIE_CTRL_BASE);
      h.tick(3000); // still resuming
      expect(h.reg(SOF_RD)).toBe(1000);
      h.tick(20_000);
      expect(h.reg(SOF_RD)).toBeGreaterThan(1000);
    });
  });

  describe('control transfers on EPX', () => {
    const attached = () => {
      const h = make();
      h.init();
      h.connect();
      return h;
    };

    it('completes a SETUP with TRANS_COMPLETE after a delay, not synchronously', () => {
      const h = attached();
      h.sendSetup(0, getDescriptor(1, 8));
      expect(h.reg(SIE_STATUS) & STATUS_TRANS_COMPLETE).toBe(0);
      h.tick(1);
      expect(h.reg(SIE_STATUS) & STATUS_TRANS_COMPLETE).toBe(0);
      h.tick(RUN_MICROS);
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
      h.tick(RUN_MICROS);
      h.clear(SIE_STATUS, STATUS_TRANS_COMPLETE);
      h.epxPacket(0, 0, true, 8, 1);
      h.tick(RUN_MICROS);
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
      h.tick(RUN_MICROS);
      expect(h.dpramRead(EPX_BUF_CTRL) & (BUF_AVAIL | BUF_FULL)).toBe(0);
      expect(h.reg(SIE_STATUS) & STATUS_ACK_REC).toBe(STATUS_ACK_REC);
      h.clear(BUFF_STATUS, 1);

      h.controlNoData(0, setAddress(1));
      expect(h.dev.getAddress()).toBe(1);

      // Full descriptor at the new address
      h.sendSetup(1, getDescriptor(1, 18));
      h.tick(RUN_MICROS);
      h.epxPacket(1, 0, true, 18, 1);
      h.tick(RUN_MICROS);
      expect(h.epxBytes(18).slice(8, 12)).toEqual([0xfe, 0xca, 0x01, 0x40]);
    });

    it('times out against an address nobody answers to', () => {
      const h = attached();
      h.sendSetup(7, getDescriptor(1, 8));
      h.tick(RUN_MICROS);
      expect(h.reg(SIE_STATUS) & STATUS_RX_TIMEOUT).toBe(STATUS_RX_TIMEOUT);
      expect(h.reg(INTS) & INT_RX_TIMEOUT).toBe(INT_RX_TIMEOUT);
      expect(h.reg(SIE_STATUS) & STATUS_TRANS_COMPLETE).toBe(0);
    });

    it('reports STALL for a rejected request', () => {
      const h = attached();
      h.sendSetup(0, [0x40, 0x77, 0, 0, 0, 0, 0, 0]); // vendor request
      h.tick(RUN_MICROS);
      const setupDone = STATUS_ACK_REC | STATUS_TRANS_COMPLETE;
      expect(h.status(setupDone | STATUS_STALL_REC)).toBe(setupDone);
      h.clear(SIE_STATUS, setupDone);
      h.epxPacket(0, 0, true, 0, 1); // status IN
      h.tick(RUN_MICROS);
      expect(h.status(setupDone | STATUS_STALL_REC)).toBe(STATUS_STALL_REC);
      expect(h.reg(INTS) & INT_STALL).toBe(INT_STALL);
      h.clear(SIE_STATUS, STATUS_STALL_REC);
      expect(h.reg(INTS) & INT_STALL).toBe(0);
    });

    it('splits a transfer over both buffers (double buffered)', () => {
      const h = attached();
      h.controlNoData(0, setAddress(1));
      // config header: 9 bytes requested through two 8-byte buffers, device mps 64
      h.sendSetup(1, getDescriptor(2, 9));
      h.tick(RUN_MICROS);
      h.clear(SIE_STATUS, STATUS_TRANS_COMPLETE);
      h.dpramWrite(EPX_CTRL, EP_ENABLE | EP_DOUBLE | EP_PER_PAIR | EPX_DATA);
      const first = 8 | BUF_SEL | BUF_AVAIL;
      const second = (1 | BUF_LAST | BUF_PID1 | BUF_AVAIL) << 16;
      h.dpramWrite(EPX_BUF_CTRL, (first | second) >>> 0);
      h.write(ADDR_ENDP, 1);
      h.write(SIE_CTRL, SIE_CTRL_BASE | RECEIVE_DATA);
      h.write(SIE_CTRL, SIE_CTRL_BASE | RECEIVE_DATA | START_TRANS);
      h.tick(RUN_MICROS);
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
      h.tick(RUN_MICROS);
      h.dpramWrite(EPX_CTRL, EP_ENABLE | EP_PER_BUFFER | EPX_DATA);
      // first packet: 8 of 18 bytes, not LAST
      h.dpramWrite(EPX_BUF_CTRL, 8 | BUF_SEL | BUF_AVAIL);
      h.write(ADDR_ENDP, 1);
      h.write(SIE_CTRL, SIE_CTRL_BASE | RECEIVE_DATA);
      h.write(SIE_CTRL, SIE_CTRL_BASE | RECEIVE_DATA | START_TRANS);
      h.clear(SIE_STATUS, STATUS_TRANS_COMPLETE);
      h.tick(RUN_MICROS);
      expect(h.reg(BUFF_STATUS) & 1).toBe(1);
      expect(h.reg(SIE_STATUS) & STATUS_TRANS_COMPLETE).toBe(0);
      h.clear(BUFF_STATUS, 1);
      h.tick(1000); // nothing armed: the bus stays quiet
      expect(h.reg(BUFF_STATUS)).toBe(0);
      h.dpramWrite(EPX_BUF_CTRL, 10 | BUF_LAST | BUF_PID1 | BUF_AVAIL);
      h.tick(RUN_MICROS);
      expect(h.reg(BUFF_STATUS) & 1).toBe(1);
      expect(h.dpramRead(EPX_BUF_CTRL) & 0x3ff).toBe(10);
      expect(h.reg(SIE_STATUS) & STATUS_TRANS_COMPLETE).toBe(STATUS_TRANS_COMPLETE);
    });
  });

  describe('interrupt endpoints (bulk)', () => {
    const configured = () => {
      const h = make();
      h.init();
      h.connect();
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
      h.connect();
      h.controlNoData(0, setAddress(1));
      h.controlNoData(1, setConfig(1));
      h.openIntEp(1, 1, 1, false);
      h.openIntEp(2, 1, 1, true);

      h.intPacket(2, true, 31, cbw(7, 512, true, [0x28, 0, 0, 0, 0, 3, 0, 0, 1, 0]));
      h.tick(1100);
      expect(h.reg(BUFF_STATUS)).toBe(1 << 4); // OUT reports on the IN bit, 2n
      expect(h.dpramRead(intEpBufCtrl(2)) & (BUF_AVAIL | BUF_FULL)).toBe(0);
      h.clear(BUFF_STATUS, 1 << 4);

      const read: number[] = [];
      for (let i = 0; i < 8; i++) {
        h.intPacket(1, false, 64);
        h.tick(1100);
        expect(h.reg(BUFF_STATUS) & (1 << 2)).toBe(1 << 2); // int ep 1 IN: bit 2*1
        expect(h.dpramRead(intEpBufCtrl(1)) & BUF_FULL).toBe(BUF_FULL);
        expect(h.dpramRead(intEpBufCtrl(1)) & 0x3ff).toBe(64);
        read.push(...h.intBytes(1, 64));
        h.clear(BUFF_STATUS, 1 << 2);
      }
      expect(Uint8Array.from(read)).toEqual(disk.slice(3 * 512, 4 * 512));

      h.intPacket(1, false, 13);
      h.tick(1100);
      const csw = h.intBytes(1, 13);
      expect(Array.from(csw.slice(0, 4))).toEqual([0x55, 0x53, 0x42, 0x53]);
      expect(csw[12]).toBe(0);
    });

    it('writes data through an OUT interrupt endpoint', () => {
      const h = configured();
      h.intPacket(2, true, 31, cbw(1, 64, false, [0x2a, 0, 0, 0, 0, 2, 0, 0, 1, 0]));
      h.tick(1100);
      h.clear(BUFF_STATUS, 1 << 4);
      const payload = new Uint8Array(64).map((_, i) => 200 - i);
      h.intPacket(2, true, 64, payload);
      h.tick(1100);
      h.clear(BUFF_STATUS, 1 << 4);
      // 64 of 512 bytes: the short transfer ends the data stage
      expect(h.dev.disk.slice(2 * 512, 2 * 512 + 64)).toEqual(payload);
    });

    it('NAKs silently until the device has data', () => {
      const h = configured();
      h.intPacket(1, false, 13); // CSW wanted before any command
      h.tick(3000);
      expect(h.status(STATUS_NAK_REC)).toBe(0);
      expect(h.dpramRead(intEpBufCtrl(1)) & BUF_AVAIL).toBe(BUF_AVAIL);
      expect(h.reg(BUFF_STATUS)).toBe(0);
      h.intPacket(2, true, 31, cbw(9, 0, false, [0, 0, 0, 0, 0, 0]));
      h.tick(2000);
      expect(h.dpramRead(intEpBufCtrl(1)) & BUF_AVAIL).toBe(0);
      expect(h.reg(BUFF_STATUS) & (1 << 2)).toBe(1 << 2);
      expect(h.intBytes(1, 13)[12]).toBe(0);
    });

    it('does not poll a disabled interrupt endpoint', () => {
      const h = configured();
      h.clear(INT_EP_CTRL, 1 << 2);
      h.intPacket(2, true, 31, cbw(1, 0, false, [0, 0, 0, 0, 0, 0]));
      h.tick(3000);
      expect(h.dpramRead(intEpBufCtrl(2)) & BUF_AVAIL).toBe(BUF_AVAIL);
      h.set(INT_EP_CTRL, 1 << 2);
      h.tick(1100);
      expect(h.dpramRead(intEpBufCtrl(2)) & BUF_AVAIL).toBe(0);
    });
  });

  describe('interrupt endpoint pacing', () => {
    const scripted = () => {
      const device = new ScriptedDevice();
      device.inResult = 8;
      const h = make();
      h.init();
      h.connect(device);
      device.now = () => h.nanos() / 1000;
      return { h, device };
    };

    /** Keeps endpoint 1 armed and returns the times of its completions. */
    const completions = (h: Host, count: number) => {
      const times: number[] = [];
      for (let i = 0; i < count; i++) {
        h.intPacket(1, false, 8);
        h.timeUntil(() => h.reg(BUFF_STATUS) !== 0, 50_000, 0.5);
        times.push(h.nanos() / 1000);
        h.clear(BUFF_STATUS, 1 << 2);
      }
      return times.slice(1).map((t, i) => Math.round(t - times[i]));
    };

    it.each([0, 1, 3, 9])('polls every N+1 frames for interval %d', (interval) => {
      const { h } = scripted();
      h.openIntEp(1, 0, 1, false);
      h.dpramWrite(intEpCtrl(1), EP_ENABLE | EP_PER_BUFFER | (interval << 16) | intEpData(1));
      const gap = (interval + 1) * 1000;
      expect(completions(h, 4)).toEqual([gap, gap, gap]);
    });

    it('serves an endpoint armed during a frame after the next SOF', () => {
      const { h, device } = scripted();
      h.openIntEp(1, 0, 1, false);
      h.toFrameOffset(300);
      const armed = h.nanos() / 1000;
      h.intPacket(1, false, 8);
      h.tick(699);
      expect(device.starts).toEqual([]);
      h.tick(10);
      expect(device.starts.length).toBe(1);
      expect(device.starts[0] - armed).toBeCloseTo(702.9, 0);
    });

    it('serves every endpoint once per frame, independent of EPX and NAK_POLL', () => {
      const { h, device } = scripted();
      device.inResult = USB_NAK;
      h.openIntEp(1, 0, 1, false);
      h.openIntEp(2, 0, 2, false);
      h.write(NAK_POLL, 1 << 16);
      h.toFrameOffset(500);
      h.intPacket(1, false, 8);
      h.intPacket(2, false, 8);
      h.tick(10_000);
      expect(device.starts.length).toBe(20);
      h.startEpx(8 | BUF_LAST | BUF_AVAIL, RECEIVE_DATA);
      device.starts.length = 0;
      h.tick(10_000);
      expect(device.starts.length).toBeGreaterThan(1000); // EPX retries every 7 us
      h.set(SIE_CTRL, STOP_TRANS);
      device.starts.length = 0;
      h.tick(10_000);
      expect(device.starts.length).toBe(20); // not stopped by STOP_TRANS
    });

    it.each([
      ['timeout', 5, USB_ACK],
      ['NAK', 0, USB_NAK],
      ['STALL', 0, USB_STALL],
    ])('reports no status for a %s and stays armed', (_kind, address, result) => {
      const { h, device } = scripted();
      device.inResult = result;
      h.openIntEp(1, address, 1, false);
      h.intPacket(1, false, 8);
      h.tick(10_000);
      expect(h.status(0xff0f1800 | STATUS_ENDPOINT_ERROR)).toBe(0);
      expect(h.reg(BUFF_STATUS)).toBe(0);
      expect(h.dpramRead(intEpBufCtrl(1)) & BUF_AVAIL).toBe(BUF_AVAIL);
    });

    it('sets LAST in a received buffer', () => {
      const { h } = scripted();
      h.openIntEp(1, 0, 1, false);
      h.intPacket(1, false, 64);
      h.tick(2000);
      expect(h.dpramRead(intEpBufCtrl(1)) & BUF_LAST).toBe(BUF_LAST);
    });

    it('uses only buffer 0, and BUFF_STATUS only with the per-buffer interrupt', () => {
      const { h } = scripted();
      h.openIntEp(1, 0, 1, false);
      h.dpramWrite(intEpCtrl(1), EP_ENABLE | EP_DOUBLE | EP_PER_PAIR | intEpData(1));
      const half = 8 | BUF_AVAIL;
      h.dpramWrite(intEpBufCtrl(1), (half | (half << 16)) >>> 0);
      h.tick(5000);
      expect(h.dpramRead(intEpBufCtrl(1)) & BUF_FULL).toBe(BUF_FULL);
      expect((h.dpramRead(intEpBufCtrl(1)) >>> 16) & (BUF_AVAIL | BUF_FULL)).toBe(BUF_AVAIL);
      expect(h.reg(BUFF_STATUS)).toBe(0);
    });

    it('needs no alarm when nothing is armed', () => {
      const { h } = scripted();
      h.openIntEp(1, 0, 1, false);
      h.intPacket(1, false, 8);
      h.tick(5000);
      expect((h.chip.clock as SimulationClock).nanosToNextAlarm).toBe(0);
    });
  });

  const connected = <D extends IUSBDevice>(device: D) => {
    const h = make();
    h.init();
    h.connect(device);
    if (device instanceof ScriptedDevice) {
      device.now = () => h.nanos() / 1000;
    }
    return h;
  };
  const enumerated = () => {
    const h = make();
    h.init();
    h.connect();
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
      h.tick(RUN_MICROS);
      h.epxPacket(1, 0, true, 8, 1);
      h.tick(RUN_MICROS);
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
    it('resets the device before each connect', () => {
      const h = enumerated();
      const reset = vi.spyOn(h.dev, 'reset');
      h.resetBlock();
      h.init();
      reset.mockClear();
      h.tick(150_000);
      expect(reset).not.toHaveBeenCalled();
      h.tick(3);
      expect(reset).toHaveBeenCalledTimes(1);
    });

    it('shows a disconnect for a replug before the firmware has seen the detach', () => {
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
      h.tick(500);
      expect(other.setups).toBe(0);
      expect(h.status(STATUS_RX_TIMEOUT)).toBe(STATUS_RX_TIMEOUT);
      expect(h.connectionEvents()).toEqual([0, USB_SPEED_FULL]);
    });

    it('ends a running transfer when the device is detached', () => {
      const device = new ScriptedDevice();
      const h = connected(device);
      h.startEpx(64 | BUF_LAST | BUF_AVAIL, RECEIVE_DATA);
      h.tick(1000);
      expect(h.status(STATUS_NAK_REC)).toBe(STATUS_NAK_REC);
      h.chip.usbCtrl.detachDevice();
      h.tick(2000);
      expect(h.status(STATUS_RX_TIMEOUT)).toBe(STATUS_RX_TIMEOUT);
      expect(h.status(STATUS_TRANS_COMPLETE)).toBe(0);
      expect(h.speed()).toBe(0);
      // EPX is idle: a new device gets no packets without a new START_TRANS.
      device.inResult = 8;
      h.connect(device);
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

    it('disconnects a suspended device and connects anew', () => {
      const h = enumerated();
      h.write(SIE_CTRL, SIE_CTRL_QUIET);
      h.tick(5000);
      h.clear(SIE_STATUS, 3 << STATUS_SPEED_SHIFT);
      const state = save(h);
      expect(h.chip.unserialize(state, state.length)).toBe(true);
      // the port stays quiet, so the new connection suspends again
      expect(h.connectionEvents()).toEqual([0, USB_SPEED_FULL, 0]);
      expect(h.status(STATUS_SUSPENDED)).toBe(STATUS_SUSPENDED);
      expect(h.dev.getAddress()).toBe(0);
    });

    it('abandons a debounce when the device is gone on restore', () => {
      const h = make();
      h.init();
      h.chip.usbCtrl.attachDevice(h.dev);
      h.tick(50_000);
      const state = save(h);
      h.chip.usbCtrl.detachDevice();
      expect(h.chip.unserialize(state, state.length)).toBe(true);
      expect(h.connectionEvents()).toEqual([]);
      expect((h.chip.clock as SimulationClock).nanosToNextAlarm).toBe(0);
    });

    it('replays a running transfer without a device exactly', () => {
      const h = make();
      h.init();
      h.startEpx(8 | BUF_LAST | BUF_AVAIL, RECEIVE_DATA);
      h.openIntEp(1, 1, 1, false);
      h.intPacket(1, false, 8);
      h.tick(1005);
      const state = save(h);
      h.tick(5000);
      const after = save(h);
      expect(h.chip.unserialize(state, state.length)).toBe(true);
      h.tick(5000);
      expect(save(h)).toEqual(after);
    });

    it('connects a device that the restored state did not have', () => {
      const h = make();
      h.init();
      const state = save(h);
      h.connect();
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
      expect(SAVE_STATE_VERSION).toBe(12);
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
      h.tick(RUN_MICROS);
      expect(device.setups).toBe(1);
      expect(h.reg(SIE_STATUS) & STATUS_TRANS_COMPLETE).toBe(0);
      h.dpramWrite(EPX_BUF_CTRL, 8 | BUF_LAST | BUF_PID1 | full | BUF_AVAIL);
      h.tick(RUN_MICROS);
      expect(device.setups).toBe(1);
      expect(h.reg(BUFF_STATUS) & 1).toBe(1);
      expect(h.reg(SIE_STATUS) & STATUS_TRANS_COMPLETE).toBe(STATUS_TRANS_COMPLETE);
      expect(h.reg(SIE_CTRL) & SEND_SETUP).toBe(SEND_SETUP);
      expect(device.outs).toEqual(flag === SEND_DATA ? [8] : []);
    });

    const interruptBits = () => INT_SHORT_PACKET | INT_TRANS_COMPLETE | INT_BUFF_STATUS;

    it('ends on a short packet and leaves the second buffer armed', () => {
      const device = new ScriptedDevice();
      device.inResult = 9;
      const h = connected(device);
      h.write(INTE, interruptBits());
      const first = 64 | BUF_SEL | BUF_AVAIL;
      const second = (64 | BUF_LAST | BUF_PID1 | BUF_AVAIL) << 16;
      h.startEpx(first | second, RECEIVE_DATA, 0, EP_ENABLE | EP_DOUBLE | EP_PER_PAIR);
      h.tick(500);
      const control = h.dpramRead(EPX_BUF_CTRL);
      expect(control & 0x3ff).toBe(9);
      expect((control >>> 16) & BUF_AVAIL).toBe(BUF_AVAIL);
      expect((control >>> 16) & BUF_FULL).toBe(0);
      expect(h.status(STATUS_TRANS_COMPLETE)).toBe(STATUS_TRANS_COMPLETE);
      expect(h.reg(BUFF_STATUS)).toBe(1);
      const rp2350 = h.chip instanceof RP2350;
      expect(h.status(STATUS_SHORT_PACKET)).toBe(rp2350 ? STATUS_SHORT_PACKET : 0);
      expect(h.reg(INTS) & INT_SHORT_PACKET).toBe(rp2350 ? INT_SHORT_PACKET : 0);
      h.clear(SIE_STATUS, STATUS_SHORT_PACKET);
      expect(h.reg(INTS) & INT_SHORT_PACKET).toBe(0);
      expect(device.starts.length).toBe(1);
    });

    it.each([
      [0, false],
      [64, true],
    ])('takes a zero-length IN armed with %d bytes, short: %s', (length, short) => {
      const device = new ScriptedDevice();
      device.inResult = 0;
      const h = connected(device);
      h.startEpx(length | BUF_AVAIL, RECEIVE_DATA);
      h.tick(RUN_MICROS);
      expect(h.status(STATUS_TRANS_COMPLETE)).toBe(STATUS_TRANS_COMPLETE);
      const expected = short && h.chip instanceof RP2350 ? STATUS_SHORT_PACKET : 0;
      expect(h.status(STATUS_SHORT_PACKET)).toBe(expected);
    });

    it('waits after a full packet without LAST', () => {
      const device = new ScriptedDevice();
      device.inResult = 64;
      const h = connected(device);
      h.startEpx(64 | BUF_AVAIL, RECEIVE_DATA);
      h.tick(3000);
      expect(device.starts.length).toBe(1);
      expect(h.status(STATUS_TRANS_COMPLETE)).toBe(0);
      expect(h.reg(BUFF_STATUS)).toBe(1);
    });

    it('raises BUFF_STATUS once per buffer pair in that mode', () => {
      const device = new ScriptedDevice();
      device.inResult = 64;
      const h = connected(device);
      const pair = (64 | BUF_AVAIL | ((64 | BUF_PID1 | BUF_AVAIL) << 16)) >>> 0;
      h.toFrameOffset(100);
      h.startEpx(pair, RECEIVE_DATA, 0, EP_ENABLE | EP_DOUBLE | EP_PER_PAIR);
      h.tick(80);
      expect(h.dpramRead(EPX_BUF_CTRL) & BUF_FULL).toBe(BUF_FULL);
      expect(h.reg(BUFF_STATUS)).toBe(0);
      h.tick(80);
      expect(h.reg(BUFF_STATUS)).toBe(1);
    });

    it.each([
      ['without LAST', 0, 0],
      ['with LAST', BUF_LAST, 1],
    ])('reports a lone buffer 0 per pair only %s', (_kind, last, buffStatus) => {
      const device = new ScriptedDevice();
      device.inResult = 64;
      const h = connected(device);
      h.startEpx(64 | last | BUF_AVAIL, RECEIVE_DATA, 0, EP_ENABLE | EP_DOUBLE | EP_PER_PAIR);
      h.tick(RUN_MICROS);
      expect(h.reg(BUFF_STATUS)).toBe(buffStatus);
    });

    it.each([
      ['a short packet', 9, 64 | BUF_LAST],
      ['a full packet with LAST', 64, 64 | BUF_LAST],
    ])('sets no BUFF_STATUS for %s without an interrupt enable', (_kind, result, control) => {
      const device = new ScriptedDevice();
      device.inResult = result;
      const h = connected(device);
      h.startEpx(control | BUF_AVAIL, RECEIVE_DATA, 0, EP_ENABLE);
      h.tick(RUN_MICROS);
      expect(h.status(STATUS_TRANS_COMPLETE)).toBe(STATUS_TRANS_COMPLETE);
      expect(h.reg(BUFF_STATUS)).toBe(0);
    });

    it('starts every transfer with buffer 0 and then alternates', () => {
      const device = new ScriptedDevice();
      device.inResult = 64;
      const h = connected(device);
      const armed = 64 | BUF_AVAIL;
      const full = () => [0, 16].map((shift) => (h.dpramRead(EPX_BUF_CTRL) >>> shift) & BUF_FULL);
      const control = EP_ENABLE | EP_DOUBLE | EP_PER_BUFFER;

      h.startEpx(armed, RECEIVE_DATA, 0, control);
      h.tick(RUN_MICROS);
      expect(full()).toEqual([BUF_FULL, 0]);
      h.dpramWrite(EPX_BUF_CTRL, armed); // buffer 0 again: buffer 1 is next
      h.tick(2000);
      expect(device.starts.length).toBe(1);
      h.dpramWrite(EPX_BUF_CTRL, (armed | (armed << 16)) >>> 0);
      h.tick(RUN_MICROS);
      expect(device.starts.length).toBe(3); // buffer 1, then buffer 0
      expect(full()).toEqual([BUF_FULL, BUF_FULL]);

      h.set(SIE_CTRL, STOP_TRANS);
      device.starts.length = 0;
      h.startEpx((armed << 16) >>> 0, RECEIVE_DATA, 0, control); // only buffer 1
      h.tick(2000);
      expect(device.starts.length).toBe(0);
    });

    it('keeps BUFF_STATUS set for a second completion, with its buffer', () => {
      const device = new ScriptedDevice();
      device.inResult = 64;
      const h = connected(device);
      const pair = (64 | BUF_AVAIL | ((64 | BUF_LAST | BUF_AVAIL) << 16)) >>> 0;
      h.startEpx(pair, RECEIVE_DATA, 0, EP_ENABLE | EP_DOUBLE | EP_PER_BUFFER);
      h.tick(RUN_MICROS);
      expect([h.reg(BUFF_STATUS), h.reg(BUFF_CPU_SHOULD_HANDLE)]).toEqual([1, 0]);
      h.clear(BUFF_STATUS, 1);
      expect([h.reg(BUFF_STATUS), h.reg(BUFF_CPU_SHOULD_HANDLE)]).toEqual([1, 1]);
      h.clear(BUFF_STATUS, 1);
      expect([h.reg(BUFF_STATUS), h.reg(BUFF_CPU_SHOULD_HANDLE)]).toEqual([0, 1]);
    });

    it('never takes more IN bytes than the buffer asks for', () => {
      const device = new ScriptedDevice();
      device.inResult = 100;
      const h = connected(device);
      h.startEpx(8 | BUF_LAST | BUF_AVAIL, RECEIVE_DATA);
      h.tick(RUN_MICROS);
      expect(h.dpramRead(EPX_BUF_CTRL) & 0x3ff).toBe(8);
      expect(h.chip.readUint8(DPRAM + EPX_DATA + 8)).toBe(0);
    });

    it('stops NAK retries at STOP_TRANS, leaving the buffer and status', () => {
      const device = new ScriptedDevice();
      const h = connected(device);
      h.startEpx(8 | BUF_LAST | BUF_AVAIL, RECEIVE_DATA);
      h.tick(500);
      h.set(SIE_CTRL, STOP_TRANS);
      expect(h.reg(SIE_CTRL) & STOP_TRANS).toBe(0);
      const tokens = device.starts.length;
      device.inResult = 8;
      h.tick(1000);
      expect(device.starts.length).toBe(tokens);
      expect(h.status(STATUS_NAK_REC)).toBe(STATUS_NAK_REC);
      expect(h.reg(BUFF_STATUS)).toBe(0);
      expect(h.dpramRead(EPX_BUF_CTRL) & BUF_AVAIL).toBe(BUF_AVAIL);
    });

    it.each([
      ['NAK', USB_NAK, STATUS_NAK_REC, BUF_AVAIL | 8],
      ['STALL', USB_STALL, STATUS_STALL_REC, BUF_FULL],
      ['data', 8, STATUS_TRANS_COMPLETE, BUF_FULL | 8],
    ])('reports a %s for the packet on the bus at STOP_TRANS', (_name, result, status, half) => {
      const device = new ScriptedDevice();
      device.inResult = result;
      const h = connected(device);
      const answers = STATUS_NAK_REC | STATUS_STALL_REC | STATUS_TRANS_COMPLETE;
      h.startEpx(8 | BUF_LAST | BUF_AVAIL, RECEIVE_DATA);
      h.tick(3);
      h.set(SIE_CTRL, STOP_TRANS);
      expect(h.status(answers)).toBe(0);
      h.tick(1000);
      expect(h.status(answers)).toBe(status);
      expect(h.dpramRead(EPX_BUF_CTRL) & (BUF_AVAIL | BUF_FULL | 0x3ff)).toBe(half);
      expect(device.starts.length).toBe(1);

      // The next transfer runs as usual.
      h.clear(SIE_STATUS, answers);
      device.inResult = 8;
      h.startEpx(8 | BUF_LAST | BUF_AVAIL, RECEIVE_DATA);
      h.tick(RUN_MICROS);
      expect(h.status(answers)).toBe(STATUS_TRANS_COMPLETE);
    });

    it.each([
      // name, flags, buffer control, expected buffer 0 and 1 afterwards
      ['IN', RECEIVE_DATA, 64, BUF_FULL, BUF_AVAIL | 64],
      ['OUT', SEND_DATA, 31 | BUF_FULL, 31, BUF_AVAIL | BUF_FULL | 31],
    ])('stops at a STALL on %s', (_dir, flags, half, first, second) => {
      const device = new ScriptedDevice();
      device.inResult = USB_STALL;
      device.outResult = USB_STALL;
      const h = connected(device);
      const armed = half | BUF_AVAIL;
      h.startEpx((armed | (armed << 16)) >>> 0, flags, 0, EP_ENABLE | EP_DOUBLE | EP_PER_BUFFER);
      h.tick(RUN_MICROS);
      expect(h.status(STATUS_STALL_REC)).toBe(STATUS_STALL_REC);
      expect(h.reg(INTS) & INT_STALL).toBe(INT_STALL);
      expect(h.status(STATUS_TRANS_COMPLETE)).toBe(0);
      expect(h.reg(BUFF_STATUS)).toBe(0);
      const mask = BUF_AVAIL | BUF_FULL | 0x3ff;
      expect(h.dpramRead(EPX_BUF_CTRL) & mask).toBe(first);
      expect((h.dpramRead(EPX_BUF_CTRL) >>> 16) & mask).toBe(second);
      h.tick(2000);
      expect(device.starts.length).toBe(1);
    });

    it('reports a STALL in the data stage of a SETUP', () => {
      const device = new ScriptedDevice();
      device.inResult = USB_STALL;
      const h = connected(device);
      h.startEpx(8 | BUF_LAST | BUF_AVAIL, SEND_SETUP | RECEIVE_DATA);
      h.tick(RUN_MICROS);
      expect(device.setups).toBe(1);
      expect(h.status(STATUS_STALL_REC)).toBe(STATUS_STALL_REC);
      expect(h.status(STATUS_TRANS_COMPLETE)).toBe(0);
    });

    it('ACKs a SETUP before its data phase, which waits for the buffer', () => {
      const device = new ScriptedDevice();
      device.inResult = 8;
      const h = connected(device);
      h.toFrameOffset(100);
      h.startEpx(0, SEND_SETUP | RECEIVE_DATA);
      expect(h.timeUntil(() => h.status(STATUS_ACK_REC) !== 0)).toBeCloseTo(13.93, 0);
      h.tick(200);
      expect(h.status(STATUS_TRANS_COMPLETE)).toBe(0);
      expect(h.reg(BUFF_STATUS)).toBe(0);
      h.dpramWrite(EPX_BUF_CTRL, 8 | BUF_LAST | BUF_PID1 | BUF_AVAIL);
      h.tick(RUN_MICROS);
      expect(h.status(STATUS_TRANS_COMPLETE)).toBe(STATUS_TRANS_COMPLETE);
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
      h.tick(2000);
      expect(h.reg(BUFF_STATUS)).toBe(0);
      expect(device.outs).toEqual([]);
    });
  });

  describe('unanswered transactions', () => {
    const OUT = [SEND_DATA, 31 | BUF_FULL, 29] as const;
    const IN = [RECEIVE_DATA, 64, 4.8] as const;
    const SETUP = [SEND_SETUP, 0, 13.3] as const;
    const DEAD = 9;

    const started = (flags: number, half: number) => {
      const device = new ScriptedDevice();
      device.inResult = 8;
      const h = connected(device);
      h.write(INTE, INT_RX_TIMEOUT | INT_ENDPOINT_ERROR);
      h.toFrameOffset(100);
      h.startEpx(half ? half | BUF_LAST | BUF_AVAIL : 0, flags, DEAD);
      return { h, device };
    };

    it.each([
      ['SETUP', ...SETUP, false],
      ['IN', ...IN, true],
      ['OUT', ...OUT, true],
    ])('reports a %s timeout', (_dir, flags, half, micros, endpointError) => {
      const { h } = started(flags, half);
      const time = h.timeUntil(() => h.status(STATUS_RX_TIMEOUT) !== 0);
      expect(Math.abs(time - micros)).toBeLessThan(0.5);
      const errors = endpointError && h.chip instanceof RP2350;
      expect(h.status(STATUS_ENDPOINT_ERROR)).toBe(errors ? STATUS_ENDPOINT_ERROR : 0);
      expect(h.reg(INTS)).toBe(INT_RX_TIMEOUT | (errors ? INT_ENDPOINT_ERROR : 0));
      if (h.chip instanceof RP2350) {
        expect(h.reg(EP_RX_ERROR)).toBe(errors ? 1 : 0);
        expect(h.reg(EP_TX_ERROR)).toBe(0);
        h.clear(EP_RX_ERROR, 1);
        expect(h.status(STATUS_ENDPOINT_ERROR)).toBe(0);
      }
      expect(h.reg(SIE_CTRL) & START_TRANS).toBe(0);
      expect(h.status(STATUS_TRANS_COMPLETE)).toBe(0);
      expect(h.reg(BUFF_STATUS)).toBe(0);
      if (half) {
        expect(h.dpramRead(EPX_BUF_CTRL) & BUF_AVAIL).toBe(BUF_AVAIL);
      }
    });

    it.each([
      ['SETUP', ...SETUP],
      ['IN', ...IN],
      ['OUT', ...OUT],
    ])('retries a %s at once until STOP_TRANS', (_dir, flags, half, micros) => {
      const { h } = started(flags, half);
      h.tick(10_000);
      for (let i = 0; i < 3; i++) {
        h.clear(SIE_STATUS, STATUS_RX_TIMEOUT);
        const time = h.timeUntil(() => h.status(STATUS_RX_TIMEOUT) !== 0);
        expect(time).toBeLessThan(micros + 70); // may wait for the next frame
      }
      h.set(SIE_CTRL, STOP_TRANS);
      h.clear(SIE_STATUS, STATUS_RX_TIMEOUT);
      h.tick(10_000);
      expect(h.status(STATUS_RX_TIMEOUT)).toBe(0);
    });

    it('repeats rarely while no status changes', () => {
      const { h } = started(IN[0], IN[1]);
      const attempts = vi.spyOn(h.chip.usbCtrl, 'hostEpxFired');
      h.tick(100_000);
      expect(attempts.mock.calls.length).toBeLessThan(500);
    });

    it('reaches the device once ADDR_ENDP names it', () => {
      const { h, device } = started(IN[0], IN[1]);
      h.tick(3000);
      h.write(ADDR_ENDP, 0);
      h.tick(RUN_MICROS);
      expect(device.starts.length).toBe(1);
      expect(h.status(STATUS_TRANS_COMPLETE)).toBe(STATUS_TRANS_COMPLETE);
    });

    it('reports once more when a new transaction replaces one still retrying', () => {
      const { h, device } = started(SETUP[0], 0);
      h.tick(3000);
      h.clear(SIE_STATUS, STATUS_RX_TIMEOUT);
      h.write(ADDR_ENDP, 0);
      h.write(SIE_CTRL, SIE_CTRL_BASE | SEND_SETUP | START_TRANS);
      h.tick(RUN_MICROS);
      expect(h.status(STATUS_RX_TIMEOUT)).toBe(STATUS_RX_TIMEOUT);
      expect(h.status(STATUS_ACK_REC)).toBe(STATUS_ACK_REC);
      expect(device.setups).toBe(1);
    });

    it('starts clean after STOP_TRANS', () => {
      const { h, device } = started(SETUP[0], 0);
      h.tick(3000);
      h.set(SIE_CTRL, STOP_TRANS);
      h.clear(SIE_STATUS, STATUS_RX_TIMEOUT);
      h.write(ADDR_ENDP, 0);
      h.write(SIE_CTRL, SIE_CTRL_BASE | SEND_SETUP | START_TRANS);
      h.tick(RUN_MICROS);
      expect(h.status(STATUS_RX_TIMEOUT)).toBe(0);
      expect(device.setups).toBe(1);
    });
  });

  describe('timing', () => {
    const zeros = 0x00;
    const ones = 0xff;

    /** Time from START_TRANS to the status bit, for a transaction early in a frame. */
    const duration = (flags: number, length: number, fill: number, result = length) => {
      const device = new ScriptedDevice();
      device.inResult = result;
      device.inFill = fill;
      const h = connected(device);
      for (let i = 0; i < length; i++) {
        h.chip.writeUint8(DPRAM + EPX_DATA + i, fill);
      }
      h.toFrameOffset(100);
      if (flags === SEND_SETUP) {
        h.sendSetup(0, getDescriptor(1, 8));
      } else {
        const full = flags === SEND_DATA ? BUF_FULL : 0;
        h.startEpx(length | full | BUF_LAST | BUF_AVAIL, flags);
      }
      return h.timeUntil(() => h.status(STATUS_TRANS_COMPLETE) !== 0);
    };

    it.each([
      ['SETUP', SEND_SETUP, 0, zeros, 13.92],
      ['IN 8', RECEIVE_DATA, 8, zeros, 12.36],
      ['IN 13', RECEIVE_DATA, 13, zeros, 15.74],
      ['IN 18', RECEIVE_DATA, 18, zeros, 19.04],
      ['IN 64, zeros', RECEIVE_DATA, 64, zeros, 49.76],
      ['IN 64, ones', RECEIVE_DATA, 64, ones, 56.88],
      ['OUT 31', SEND_DATA, 31, zeros, 29.4],
      ['OUT 64, zeros', SEND_DATA, 64, zeros, 51.48],
      ['OUT 64, ones', SEND_DATA, 64, ones, 58.6],
    ])('takes the measured time for %s', (_name, flags, length, fill, micros) => {
      expect(Math.abs(duration(flags, length, fill) - micros)).toBeLessThan(0.25);
    });

    it.each([
      ['IN', RECEIVE_DATA, zeros, 51.36, 19],
      ['IN', RECEIVE_DATA, ones, 58.48, 16],
      ['OUT', SEND_DATA, zeros, 51.36, 19],
      ['OUT', SEND_DATA, ones, 58.48, 16],
    ])('sends %s packets back to back (data %d)', (_dir, flags, fill, spacing, perFrame) => {
      const device = new ScriptedDevice();
      device.inResult = 64;
      device.inFill = fill;
      const h = connected(device);
      for (let i = 0; i < 128; i++) {
        h.chip.writeUint8(DPRAM + EPX_DATA + i, fill);
      }
      const half = 64 | BUF_AVAIL | (flags === SEND_DATA ? BUF_FULL : 0);
      const pair = (half | (half << 16)) >>> 0;
      h.toFrameOffset(990); // held for the next frame
      h.startEpx(pair, flags, 0, EP_ENABLE | EP_DOUBLE | EP_PER_BUFFER);
      // Re-arm each half as it completes, and note when.
      const times: number[] = [];
      let slot = 0;
      while (times.length < 3 * perFrame) {
        const shift = 16 * slot;
        h.timeUntil(() => !((h.dpramRead(EPX_BUF_CTRL) >>> shift) & BUF_AVAIL), 2000);
        times.push(h.nanos() / 1000);
        h.chip.writeUint16(DPRAM + EPX_BUF_CTRL + 2 * slot, half);
        slot ^= 1;
      }
      const gaps = times.slice(1).map((t, i) => t - times[i]);
      const within = gaps.slice(0, perFrame - 1);
      for (const gap of within) {
        expect(Math.abs(gap - spacing)).toBeLessThan(0.2);
      }
      expect(gaps[perFrame - 1]).toBeGreaterThan(spacing + 10);
      expect(times[perFrame] - times[0]).toBeCloseTo(1000, 0);
    });

    it.each([
      [930, true],
      [936, true],
      [938, false],
      [980, false],
    ])('starts a transaction at %d us into the frame at once: %s', (offset, atOnce) => {
      const device = new ScriptedDevice();
      device.inResult = 8;
      const h = connected(device);
      h.toFrameOffset(offset);
      const frame = h.reg(SOF_RD);
      h.startEpx(8 | BUF_LAST | BUF_AVAIL, RECEIVE_DATA);
      const time = h.timeUntil(() => h.status(STATUS_TRANS_COMPLETE) !== 0);
      if (atOnce) {
        expect(time).toBeCloseTo(12.4, 0);
        expect(h.reg(SOF_RD)).toBe(frame);
      } else {
        expect(time).toBeCloseTo(1000 - offset + 2.9 + 12.4, 0);
      }
    });

    it.each([1, 4, 16, 64, 255])('retries a NAK every DELAY_FS + 6 us, DELAY_FS %d', (delay) => {
      const device = new ScriptedDevice();
      const h = connected(device);
      h.write(NAK_POLL, delay << 16);
      h.write(SIE_CTRL, SIE_CTRL_QUIET); // no frames to wait for
      h.dpramWrite(EPX_CTRL, EP_ENABLE | EPX_DATA);
      h.dpramWrite(EPX_BUF_CTRL, 64 | BUF_LAST | BUF_AVAIL);
      h.write(SIE_CTRL, SIE_CTRL_QUIET | RECEIVE_DATA | START_TRANS);
      h.tick(5000);
      const gaps = device.starts.slice(1).map((t, i) => t - device.starts[i]);
      expect(gaps.length).toBeGreaterThan(10);
      for (const gap of gaps) {
        expect(gap).toBeCloseTo(delay + 6, 3);
      }
      expect(h.status(STATUS_NAK_REC)).toBe(STATUS_NAK_REC);
    });
  });

  describe('registers', () => {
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

  describe('buffer addresses past DPRAM', () => {
    const bytes = (h: Host, offset: number, length: number) =>
      Array.from({ length }, (_, i) => h.chip.readUint8(DPRAM + offset + i));

    it.each([0x1200, 0x2200, 0x8200])('wraps a host address of 0x%x at 4 KiB', (address) => {
      const device = new ScriptedDevice();
      device.inResult = 8;
      const h = connected(device);
      h.dpramWrite(EPX_CTRL, EP_ENABLE | EP_PER_BUFFER | address);
      h.dpramWrite(EPX_BUF_CTRL, 8 | BUF_LAST | BUF_AVAIL);
      h.write(SIE_CTRL, SIE_CTRL_BASE | RECEIVE_DATA | START_TRANS);
      h.tick(RUN_MICROS);
      expect(bytes(h, 0x200, 8)).toEqual(Array(8).fill(0x55));
    });

    it.each([
      ['IN', RECEIVE_DATA, 0],
      ['OUT', SEND_DATA, BUF_FULL],
    ])('puts buffer 1 of 0xfc0 at 0 (%s)', (_dir, flags, full) => {
      const device = new ScriptedDevice();
      device.inResult = 64;
      let received: number[] = [];
      device.handleOut = (_ep: number, data: Uint8Array, length: number) => {
        received = Array.from(data.subarray(0, length));
        return USB_ACK;
      };
      const h = connected(device);
      for (let i = 0; i < 64; i++) {
        h.chip.writeUint8(DPRAM + i, i + 1);
      }
      h.dpramWrite(EPX_CTRL, EP_ENABLE | EP_DOUBLE | EP_PER_BUFFER | 0xfc0);
      const half = 64 | full | BUF_AVAIL;
      h.dpramWrite(EPX_BUF_CTRL, (half | ((half | BUF_LAST) << 16)) >>> 0);
      h.write(SIE_CTRL, SIE_CTRL_BASE | flags | START_TRANS);
      h.tick(RUN_MICROS);
      expect(h.status(STATUS_TRANS_COMPLETE)).toBe(STATUS_TRANS_COMPLETE);
      if (flags === SEND_DATA) {
        expect(received).toEqual(Array.from({ length: 64 }, (_, i) => i + 1));
      } else {
        expect(bytes(h, 0, 64)).toEqual(Array(64).fill(0x55));
      }
    });

    it('wraps the address of an interrupt endpoint', () => {
      const device = new ScriptedDevice();
      device.inResult = 8;
      const h = connected(device);
      h.openIntEp(1, 0, 1, false);
      h.dpramWrite(intEpCtrl(1), EP_ENABLE | EP_PER_BUFFER | 0x1200);
      h.intPacket(1, false, 8);
      h.tick(2000);
      expect(bytes(h, 0x200, 8)).toEqual(Array(8).fill(0x55));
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
    h.tick(CONNECT_MICROS);
    expect(h.speed()).toBe(1); // low speed
    h.sendSetup(0, getDescriptor(1, 8));
    h.tick(RUN_MICROS);
    expect(seen).toEqual(['setup']);
  });
});
