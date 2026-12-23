// Runs a probe image on the emulated RP2350 with an emulated stick and prints its RTT output:
//
//   arm-none-eabi-objcopy -O ihex <build>/msc.elf <build>/msc.hex
//   npx tsx test/usb_host_probe/emu.ts <build>/msc.hex <build>/msc.elf <wall-clock seconds>
import { execFileSync } from 'child_process';
import { RP2350 } from '../../src/rp2350';
import { USBMSCDevice } from '../../src/usb/msc-device';

const [hex, elf, seconds] = process.argv.slice(2);
const sym = execFileSync('arm-none-eabi-nm', [elf])
  .toString()
  .split('\n')
  .find((l) => / _SEGGER_RTT$/.test(l))!;
const cb = parseInt(sym.split(' ')[0], 16);

const chip = new RP2350({ loadFirmware: hex, coreArch: 'arm' });
chip.logger.warn = () => {};
// The real stick's bulk OUT is endpoint 2, the emulated one's is 1.
const msc = new USBMSCDevice(new Uint8Array(8192 * 512), 8192);
const stick = new Proxy(msc, {
  get(target: any, key) {
    if (key === 'handleOut')
      return (ep: number, data: Uint8Array, len: number, nanos: number) =>
        target.handleOut(ep === 2 ? 1 : ep, data, len, nanos);
    if (key === 'handleSetup')
      return (p: Uint8Array) => {
        const q = p.slice(0, 8);
        if (q[0] === 2 && q[4] === 2) q[4] = 1;
        return target.handleSetup(q);
      };
    const v = target[key];
    return typeof v === 'function' ? v.bind(target) : v;
  },
});
chip.usbCtrl.attachDevice(stick);

let out = '';
let done = false;
function drain() {
  const buf = chip.readUint32(cb + 28);
  const size = chip.readUint32(cb + 32);
  const wr = chip.readUint32(cb + 36);
  let rd = chip.readUint32(cb + 40);
  // the control block is valid once its ID has been written
  if (chip.readUint32(cb) !== 0x47474553 || !size || wr >= size) return;
  let s = '';
  while (rd !== wr) {
    s += String.fromCharCode(chip.readUint8(buf + rd));
    rd = (rd + 1) % size;
  }
  chip.writeUint32(cb + 40, rd);
  if (s) {
    process.stdout.write(s);
    out = (out + s).slice(-200);
    done = out.includes('END_OF_TEST');
  }
}
const start = Date.now();
const limit = Number(seconds) * 1000;
while (!done && Date.now() - start < limit) {
  for (let i = 0; i < 100000; i++) chip.step();
  drain();
}
console.log(
  `\nemu: ${done ? 'done' : 'time limit'}, ${(chip.clock.nanos / 1e9).toFixed(2)} s simulated`
);
