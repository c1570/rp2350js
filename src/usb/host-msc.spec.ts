import { describe, expect, it } from 'vitest';
import { RP2350 } from '../rp2350';
import { USBCDC } from './cdc';
import { MSC_BLOCK_SIZE, USBMSCDevice } from './msc-device';

// Boots the TinyUSB host-mode MSC exerciser (demo/usb_host_msc) on an RP2350 with an
// emulated mass-storage stick on the USB port. The firmware logs each result line with a
// "[  <us>] " timestamp on UART0, then switches the controller to device mode and
// repeats the whole log on a CDC port.

const FIRMWARE = './demo/usb_host_msc/usb_host_msc.hex';
const BLOCKS = 64;
const MAX_STEPS = 200_000_000;
// The firmware blinks for 3 s of simulated time (about 450M steps) before switching roles.
const SWAP_STEPS = 1_500_000_000;

const TIMESTAMP = /^\[\s*\d+\] /;

function stripTimestamps(text: string) {
  return text.split('\n').map((line) => line.trim().replace(TIMESTAMP, ''));
}

function writtenPattern() {
  return Uint8Array.from({ length: MSC_BLOCK_SIZE }, (_, i) => (i * 7 + 0x5a) & 0xff);
}

describe('TinyUSB host MSC firmware', () => {
  it('mounts the stick, reads, writes and reads back a block', () => {
    const chip = new RP2350({ loadFirmware: FIRMWARE, coreArch: 'arm' });
    chip.logger.warn = () => {};
    const disk = Uint8Array.from({ length: BLOCKS * MSC_BLOCK_SIZE }, (_, i) => (i * 3) & 0xff);
    const original = disk.slice();
    const device = new USBMSCDevice(disk, BLOCKS);
    chip.usbCtrl.attachDevice(device);

    let output = '';
    chip.uart[0].onByte = (value: number) => {
      output += String.fromCharCode(value);
    };
    for (let i = 0; i < MAX_STEPS && !/msc: (done|\w+ FAIL)/.test(output); i++) {
      chip.step();
    }

    expect(output).not.toMatch(/FAIL/);
    const lines = stripTimestamps(output);
    expect(output).toMatch(/^\[\s*\d+\] usbh: start$/m);
    const indexOf = (prefix: string) => lines.findIndex((line) => line.startsWith(prefix));
    expect(lines).toContain('usbh: start');
    expect(lines).toContain('usbh: mount addr=1');
    expect(lines).toContain('msc: mounted addr=1');
    expect(lines).toContain('msc: inquiry RP2350JS Emulated MSC');
    expect(lines).toContain(`msc: capacity blocks=${BLOCKS} size=512`);
    const read0 = Array.from(original.slice(0, 16), (b) => b.toString(16).padStart(2, '0')).join(
      ' '
    );
    expect(lines).toContain(`msc: read0 ${read0}`);
    const order = [
      'msc: inquiry',
      'msc: capacity',
      'msc: read0',
      'msc: write1 ok',
      'msc: readback ok',
      'msc: done',
    ];
    const positions = order.map(indexOf);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    expect(positions.every((p) => p >= 0)).toBe(true);

    // Block 1 holds the pattern; everything else is untouched.
    const expected = original.slice();
    expected.set(writtenPattern(), MSC_BLOCK_SIZE);
    expect(disk).toEqual(expected);
    expect(device.getAddress()).toBe(1);
    expect(device.getConfiguration()).toBe(1);
  }, 240_000);

  it('mounts the stick again after a chip reset', () => {
    const chip = new RP2350({ loadFirmware: FIRMWARE, coreArch: 'arm' });
    chip.logger.warn = () => {};
    chip.usbCtrl.attachDevice(new USBMSCDevice(new Uint8Array(BLOCKS * MSC_BLOCK_SIZE), BLOCKS));
    let output = '';
    chip.uart[0].onByte = (value: number) => {
      output += String.fromCharCode(value);
    };
    const runToDone = () => {
      for (let i = 0; i < MAX_STEPS && !output.includes('msc: done'); i++) {
        chip.step();
      }
    };
    runToDone();
    expect(output).toContain('msc: done');
    output = '';
    chip.reset();
    runToDone();
    expect(output).toContain('usbh: mount addr=1');
    expect(output).toContain('msc: done');
  }, 480_000);

  it('notices the stick being unplugged', () => {
    const chip = new RP2350({ loadFirmware: FIRMWARE, coreArch: 'arm' });
    chip.logger.warn = () => {};
    chip.usbCtrl.attachDevice(new USBMSCDevice(new Uint8Array(BLOCKS * MSC_BLOCK_SIZE), BLOCKS));
    let output = '';
    chip.uart[0].onByte = (value: number) => {
      output += String.fromCharCode(value);
    };
    for (let i = 0; i < MAX_STEPS && !output.includes('msc: done'); i++) {
      chip.step();
    }
    expect(output).toContain('msc: done');
    chip.usbCtrl.detachDevice();
    for (
      let i = 0;
      i < MAX_STEPS &&
      !(output.includes('usbh: unmount addr=1') && output.includes('msc: unmounted addr=1'));
      i++
    ) {
      chip.step();
    }
    expect(output).toContain('msc: unmounted addr=1');
    expect(output).toContain('usbh: unmount addr=1');
  }, 240_000);

  it('reports the log on a CDC port after switching to device mode', () => {
    const chip = new RP2350({ loadFirmware: FIRMWARE, coreArch: 'arm' });
    chip.logger.warn = () => {};
    chip.usbCtrl.attachDevice(new USBMSCDevice(new Uint8Array(BLOCKS * MSC_BLOCK_SIZE), BLOCKS));
    let output = '';
    chip.uart[0].onByte = (value: number) => {
      output += String.fromCharCode(value);
    };
    for (let i = 0; i < MAX_STEPS && !output.includes('msc: done'); i++) {
      chip.step();
    }
    expect(output).toContain('msc: done');

    // The cable moves to a PC: the stick goes away and a CDC host appears as soon as
    // the firmware enables the controller as a device.
    chip.usbCtrl.detachDevice();
    let serial = '';
    let cdc: USBCDC | null = null;
    chip.usbCtrl.onUSBEnabled = () => {
      const usb = chip.usbCtrl;
      cdc = new USBCDC(usb);
      cdc.onSerialData = (buffer, length) => {
        for (let i = 0; i < length; i++) {
          serial += String.fromCharCode(buffer[i]);
        }
      };
      usb.resetDevice();
    };
    for (let i = 0; i < SWAP_STEPS && !serial.includes('=== end ==='); i++) {
      chip.step();
    }
    expect(cdc).not.toBeNull();

    const lines = serial.split('\r\n');
    const start = lines.indexOf('=== results ===');
    const end = lines.indexOf('=== end ===');
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const block = lines.slice(start + 1, end);
    expect(block.every((line) => TIMESTAMP.test(line))).toBe(true);
    const stripped = block.map((line) => line.replace(TIMESTAMP, ''));
    expect(stripped.slice(0, 4)).toEqual([
      'usbh: start',
      'msc: mounted addr=1',
      'usbh: mount addr=1',
      'msc: inquiry RP2350JS Emulated MSC',
    ]);
    expect(stripped).toContain(`msc: capacity blocks=${BLOCKS} size=512`);
    expect(stripped).toContain('msc: write1 ok');
    expect(stripped).toContain('msc: readback ok');
    expect(stripped).toContain('msc: done');
    expect(stripped).toContain('usbh: unmount addr=1');
    // The block on the wire is the log the firmware printed on UART0 before the swap.
    const uartLines = output
      .split('\n')
      .map((line) => line.trim())
      .filter((l) => l);
    expect(block.slice(0, uartLines.length)).toEqual(uartLines);
  }, 480_000);
});
