import { describe, expect, it } from 'vitest';
import { USB_ACK, USB_NAK, USB_STALL } from './device';
import { MSC_BLOCK_SIZE, USBMSCDevice } from './msc-device';
import {
  createSetupPacket,
  getDescriptorPacket,
  setDeviceAddressPacket,
  setDeviceConfigurationPacket,
} from './setup';
import { DataDirection, DescriptorType, SetupRecipient, SetupType } from './interfaces';

function makeDisk(blocks: number) {
  const disk = new Uint8Array(blocks * MSC_BLOCK_SIZE);
  for (let i = 0; i < disk.length; i++) {
    disk[i] = (i * 13 + (i >> 9)) & 0xff;
  }
  return disk;
}

function controlIn(dev: USBMSCDevice, setup: Uint8Array, mps = 64) {
  expect(dev.handleSetup(setup)).toBe(USB_ACK);
  const out: number[] = [];
  const buf = new Uint8Array(64);
  const wLength = setup[6] | (setup[7] << 8);
  while (out.length < wLength) {
    const n = dev.handleIn(0, buf, Math.min(mps, wLength - out.length));
    expect(n).toBeGreaterThanOrEqual(0);
    out.push(...buf.slice(0, n));
    if (n < mps) break;
  }
  expect(dev.handleOut(0, buf, 0)).toBe(USB_ACK); // status stage
  return Uint8Array.from(out);
}

function controlNoData(dev: USBMSCDevice, setup: Uint8Array) {
  expect(dev.handleSetup(setup)).toBe(USB_ACK);
  expect(dev.handleIn(0, new Uint8Array(64), 0)).toBe(0);
}

function getStringPacket(index: number) {
  return createSetupPacket({
    dataDirection: DataDirection.DeviceToHost,
    type: SetupType.Standard,
    recipient: SetupRecipient.Device,
    bRequest: 6,
    wValue: (DescriptorType.String << 8) | index,
    wIndex: 0x0409,
    wLength: 255,
  });
}

function cbw(tag: number, length: number, deviceToHost: boolean, cdb: number[]) {
  const b = new Uint8Array(31);
  const v = new DataView(b.buffer);
  v.setUint32(0, 0x43425355, true);
  v.setUint32(4, tag, true);
  v.setUint32(8, length, true);
  b[12] = deviceToHost ? 0x80 : 0;
  b[14] = cdb.length;
  b.set(cdb, 15);
  return b;
}

function configured() {
  const dev = new USBMSCDevice(makeDisk(16), 16);
  dev.readLatencyMicroseconds = 0;
  dev.writeLatencyMicroseconds = 0;
  controlNoData(dev, setDeviceAddressPacket(3));
  expect(dev.getAddress()).toBe(3);
  controlNoData(dev, setDeviceConfigurationPacket(1));
  return dev;
}

/** The device ACKs the SETUP, STALLs both directions of endpoint 0 from then on, and
 * recovers with the next SETUP. */
function expectRejected(dev: USBMSCDevice, setup: Uint8Array) {
  expect(dev.handleSetup(setup)).toBe(USB_ACK);
  for (let i = 0; i < 2; i++) {
    expect(dev.handleIn(0, new Uint8Array(64), 64)).toBe(USB_STALL);
    expect(dev.handleOut(0, new Uint8Array(0), 0)).toBe(USB_STALL);
  }
  expect(controlIn(dev, getDescriptorPacket(DescriptorType.Device, 18)).length).toBe(18);
}

/** Runs one BOT command, collecting IN data and the CSW. */
function runCommand(dev: USBMSCDevice, length: number, cdb: number[], out?: Uint8Array) {
  const dataIn: number[] = [];
  const buf = new Uint8Array(64);
  expect(dev.handleOut(1, cbw(0x1234, length, !out, cdb), 31)).toBe(USB_ACK);
  if (out) {
    for (let o = 0; o < out.length; o += 64) {
      const chunk = out.slice(o, o + 64);
      expect(dev.handleOut(1, chunk, chunk.length)).toBe(USB_ACK);
    }
  } else {
    while (length > dataIn.length) {
      const n = dev.handleIn(1, buf, 64);
      if (n === 13 && buf[0] === 0x55 && buf[1] === 0x53) {
        // CSW arrived instead of more data (handled below)
        return finish(buf, n, dataIn);
      }
      dataIn.push(...buf.slice(0, n));
      if (n < 64) break;
    }
  }
  const n = dev.handleIn(1, buf, 64);
  return finish(buf, n, dataIn);

  function finish(b: Uint8Array, count: number, data: number[]) {
    expect(count).toBe(13);
    const v = new DataView(b.buffer, 0, 13);
    expect(v.getUint32(0, true)).toBe(0x53425355);
    expect(v.getUint32(4, true)).toBe(0x1234);
    return { data: Uint8Array.from(data), residue: v.getUint32(8, true), status: b[12] };
  }
}

describe('USBMSCDevice control', () => {
  it('returns standard device and configuration descriptors', () => {
    const dev = new USBMSCDevice(makeDisk(4), 4);
    const desc = controlIn(dev, getDescriptorPacket(DescriptorType.Device, 18));
    expect(desc.length).toBe(18);
    expect(desc[1]).toBe(1);
    expect(desc[7]).toBe(64);

    const header = controlIn(dev, getDescriptorPacket(DescriptorType.Configration, 9), 8);
    expect(header.length).toBe(9);
    const total = header[2] | (header[3] << 8);
    const config = controlIn(dev, getDescriptorPacket(DescriptorType.Configration, total));
    expect(config.length).toBe(total);
    // interface: class 8 (MSC), subclass 6 (SCSI), protocol 0x50 (BOT)
    expect(Array.from(config.slice(9 + 5, 9 + 8))).toEqual([0x08, 0x06, 0x50]);
    expect(Array.from(config.slice(18, 25))).toEqual([7, 5, 0x81, 2, 64, 0, 0]);
    expect(Array.from(config.slice(25, 32))).toEqual([7, 5, 0x01, 2, 64, 0, 0]);
  });

  it('applies SET_ADDRESS only after the status stage', () => {
    const dev = new USBMSCDevice(makeDisk(4), 4);
    expect(dev.handleSetup(setDeviceAddressPacket(9))).toBe(USB_ACK);
    expect(dev.getAddress()).toBe(0);
    expect(dev.handleIn(0, new Uint8Array(8), 0)).toBe(0);
    expect(dev.getAddress()).toBe(9);
    dev.reset();
    expect(dev.getAddress()).toBe(0);
  });

  it('serves string descriptors and stalls unknown ones', () => {
    const dev = new USBMSCDevice(makeDisk(4), 4);
    const lang = controlIn(dev, getStringPacket(0));
    expect(Array.from(lang)).toEqual([4, 3, 9, 4]);
    const product = controlIn(dev, getStringPacket(2));
    expect(product[0]).toBe(product.length);
    expectRejected(dev, getStringPacket(9));
    expectRejected(dev, getDescriptorPacket(6, 10));
  });

  it('answers GET_MAX_LUN and stalls unsupported requests', () => {
    const dev = configured();
    const maxLun = controlIn(
      dev,
      createSetupPacket({
        dataDirection: DataDirection.DeviceToHost,
        type: SetupType.Class,
        recipient: SetupRecipient.Interface,
        bRequest: 0xfe,
        wValue: 0,
        wIndex: 0,
        wLength: 1,
      })
    );
    expect(Array.from(maxLun)).toEqual([0]);
    expectRejected(
      dev,
      createSetupPacket({
        dataDirection: DataDirection.HostToDevice,
        type: SetupType.Vendor,
        recipient: SetupRecipient.Device,
        bRequest: 1,
        wValue: 0,
        wIndex: 0,
        wLength: 0,
      })
    );
    expectRejected(dev, setDeviceConfigurationPacket(2));
    expect(dev.getConfiguration()).toBe(1);
  });

  it('requires configuration before bulk traffic', () => {
    const dev = new USBMSCDevice(makeDisk(4), 4);
    expect(dev.handleOut(1, cbw(1, 0, true, [0]), 31)).toBe(USB_STALL);
  });
});

describe('USBMSCDevice bulk-only transport', () => {
  it('answers INQUIRY', () => {
    const dev = configured();
    const r = runCommand(dev, 36, [0x12, 0, 0, 0, 36, 0]);
    expect(r.status).toBe(0);
    expect(r.residue).toBe(0);
    expect(r.data.length).toBe(36);
    expect(r.data[0]).toBe(0);
    expect(r.data[1]).toBe(0x80);
    expect(String.fromCharCode(...r.data.slice(8, 16)).trim()).toBe('RP2350JS');
  });

  it('reports TEST UNIT READY, capacity and removal prevention', () => {
    const dev = configured();
    expect(runCommand(dev, 0, [0x00, 0, 0, 0, 0, 0]).status).toBe(0);
    expect(runCommand(dev, 0, [0x1e, 0, 0, 0, 1, 0]).status).toBe(0);
    const cap = runCommand(dev, 8, [0x25, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    const v = new DataView(cap.data.buffer);
    expect(v.getUint32(0)).toBe(15);
    expect(v.getUint32(4)).toBe(512);
  });

  it('answers MODE SENSE(6) with a bare header', () => {
    const dev = configured();
    const r = runCommand(dev, 4, [0x1a, 0, 0x3f, 0, 4, 0]);
    expect(r.status).toBe(0);
    expect(Array.from(r.data)).toEqual([3, 0, 0, 0]);
  });

  it('reads blocks', () => {
    const dev = configured();
    const r = runCommand(dev, 1024, [0x28, 0, 0, 0, 0, 2, 0, 0, 2, 0]);
    expect(r.status).toBe(0);
    expect(r.data).toEqual(dev.disk.slice(2 * 512, 4 * 512));
  });

  it('writes blocks and reports them', () => {
    const dev = configured();
    const writes: number[][] = [];
    dev.onWrite = (lba, blocks) => writes.push([lba, blocks]);
    const payload = new Uint8Array(1024).map((_, i) => (i * 3 + 1) & 0xff);
    const r = runCommand(dev, 1024, [0x2a, 0, 0, 0, 0, 5, 0, 0, 2, 0], payload);
    expect(r.status).toBe(0);
    expect(dev.disk.slice(5 * 512, 7 * 512)).toEqual(payload);
    expect(writes).toEqual([[5, 2]]);
  });

  it('fails out-of-range access with sense data', () => {
    const dev = configured();
    const r = runCommand(dev, 512, [0x28, 0, 0, 0, 0, 16, 0, 0, 1, 0]);
    expect(r.status).toBe(1);
    expect(r.residue).toBe(512);
    expect(r.data.length).toBe(0);
    const sense = runCommand(dev, 18, [0x03, 0, 0, 0, 18, 0]);
    expect(sense.status).toBe(0);
    expect(sense.data[0]).toBe(0x70);
    expect(sense.data[2]).toBe(5); // ILLEGAL REQUEST
    expect(sense.data[12]).toBe(0x21); // LBA out of range
    // sense is cleared once reported
    expect(runCommand(dev, 18, [0x03, 0, 0, 0, 18, 0]).data[2]).toBe(0);
  });

  it('fails unknown commands with CHECK CONDITION and sense', () => {
    const dev = configured();
    const r = runCommand(dev, 0, [0xaa, 0, 0, 0, 0, 0]);
    expect(r.status).toBe(1);
    const sense = runCommand(dev, 18, [0x03, 0, 0, 0, 18, 0]);
    expect(sense.data[2]).toBe(5);
    expect(sense.data[12]).toBe(0x20);
  });

  it('terminates a short data stage that ends on a packet boundary', () => {
    const dev = configured();
    const r = runCommand(dev, 512, [0xaa, 0, 0, 0, 0, 0]);
    expect(r.status).toBe(1);
    expect(r.residue).toBe(512);
  });

  it('halts on an invalid CBW until a bulk-only reset', () => {
    const dev = configured();
    expect(dev.handleOut(1, new Uint8Array(31), 31)).toBe(USB_STALL);
    expect(dev.handleIn(1, new Uint8Array(64), 64)).toBe(USB_STALL);
    controlNoData(
      dev,
      createSetupPacket({
        dataDirection: DataDirection.HostToDevice,
        type: SetupType.Class,
        recipient: SetupRecipient.Interface,
        bRequest: 0xff,
        wValue: 0,
        wIndex: 0,
        wLength: 0,
      })
    );
    expect(runCommand(dev, 0, [0, 0, 0, 0, 0, 0]).status).toBe(0);
  });

  it('NAKs IN while waiting for a command', () => {
    const dev = configured();
    expect(dev.handleIn(1, new Uint8Array(64), 64)).toBe(USB_NAK);
  });
});

describe('USBMSCDevice latency', () => {
  const READ = [0x28, 0, 0, 0, 0, 2, 0, 0, 1, 0];
  const WRITE = [0x2a, 0, 0, 0, 0, 2, 0, 0, 1, 0];

  const slow = () => {
    const dev = new USBMSCDevice(makeDisk(16), 16);
    controlNoData(dev, setDeviceAddressPacket(3));
    controlNoData(dev, setDeviceConfigurationPacket(1));
    return dev;
  };
  const buf = new Uint8Array(64);

  it('NAKs the first data of a READ(10) for 640 us', () => {
    const dev = slow();
    expect(dev.handleOut(1, cbw(1, 512, true, READ), 31, 1_000_000)).toBe(USB_ACK);
    expect(dev.handleIn(1, buf, 64, 1_639_999)).toBe(USB_NAK);
    expect(dev.handleIn(1, buf, 64, 1_640_000)).toBe(64);
  });

  it('NAKs the status of a WRITE(10) for 390 us after the last data', () => {
    const dev = slow();
    dev.handleOut(1, cbw(1, 512, false, WRITE), 31, 0);
    for (let i = 0; i < 8; i++) {
      expect(dev.handleOut(1, new Uint8Array(64), 64, 1000 * i)).toBe(USB_ACK);
    }
    expect(dev.handleIn(1, buf, 64, 396_999)).toBe(USB_NAK);
    expect(dev.handleIn(1, buf, 64, 397_000)).toBe(13);
  });

  it('answers other commands and the status of a read at once', () => {
    const dev = slow();
    dev.handleOut(1, cbw(1, 36, true, [0x12, 0, 0, 0, 36, 0]), 31, 0);
    expect(dev.handleIn(1, buf, 64, 0)).toBe(36);
    expect(dev.handleIn(1, buf, 64, 0)).toBe(13);
    dev.handleOut(1, cbw(2, 64, true, READ), 31, 0);
    expect(dev.handleIn(1, buf, 64, 640_000)).toBe(64);
    expect(dev.handleIn(1, buf, 64, 640_000)).toBe(13);
  });

  it('can be switched off, and a reset ends the wait', () => {
    const dev = slow();
    dev.handleOut(1, cbw(1, 512, true, READ), 31, 0);
    dev.reset();
    controlNoData(dev, setDeviceConfigurationPacket(1));
    dev.readLatencyMicroseconds = 0;
    dev.handleOut(1, cbw(2, 512, true, READ), 31, 0);
    expect(dev.handleIn(1, buf, 64, 0)).toBe(64);
  });
});
