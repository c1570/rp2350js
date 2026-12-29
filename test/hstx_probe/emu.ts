// Runs the probe on the emulated RP2350 and prints its RTT output:
//
//   npx tsx test/hstx_probe/emu.ts <build>/p_hstx.hex <build>/p_hstx.elf
//
// The emulator doesn't feed outputs back to the inputs, so the PIO that samples the pins gets them
// from here, 128 cycles late: by then all that the HSTX does in the meantime is known.
import { execFileSync } from 'child_process';
import { RP2350 } from '../../src/rp2350';
import { ConsoleLogger, LogLevel } from '../../src/utils/logging';

const DELAY_CYCLES = 128;
const [hex, elf] = process.argv.slice(2);
const symbol = execFileSync('arm-none-eabi-nm', [elf])
  .toString()
  .split('\n')
  .find((l) => / _SEGGER_RTT$/.test(l))!;
const cb = parseInt(symbol.split(' ')[0], 16);

const chip = new RP2350({ coreArch: 'arm' });
chip.logger = new ConsoleLogger(LogLevel.Error);
chip.loadFirmware(hex);

interface Segment {
  start: number;
  /** Outputs in the halves of a clk_hstx cycle from the start on; the last two go on. */
  halves: number[];
  halfNanos: number;
}
const { hstx } = chip;
let segments: Segment[] = [{ start: 0, halves: [0], halfNanos: 1 }];
function record(count: number) {
  segments.push({
    start: chip.clock.nanos,
    halves: Array.from({ length: count + 2 }, (_, i) => hstx.outputs(i)),
    halfNanos: 5e8 / hstx.clockFrequency,
  });
  if (segments.length > 200) segments = segments.slice(-100);
}
hstx.onShift = () => record(2 * hstx.shiftCount);
// While nothing is shifted, writes to the registers change the pins at once
const writeRegister = hstx.writeUint32.bind(hstx);
hstx.writeUint32 = (offset: number, value: number) => {
  writeRegister(offset, value);
  if (!hstx.enabled) record(0);
};
const reset = hstx.reset.bind(hstx);
hstx.reset = () => {
  reset();
  record(0);
};

let lastNanos = -1;
let sampled = 0;
/** What drives the pins other than the HSTX: a mask and levels per sample. */
const others: [number, number][] = Array(DELAY_CYCLES).fill([0, 0]);
chip.gpioValues = (first: number) => {
  // All the cycles of a step sample at the same clock time
  sampled = chip.clock.nanos === lastNanos ? sampled + 1 : 0;
  lastNanos = chip.clock.nanos;
  const at = chip.clock.nanos + ((sampled - DELAY_CYCLES) * 1e9) / chip.clkSys;
  let i = segments.length - 1;
  while (i > 0 && segments[i].start > at) i--;
  const { start, halves, halfNanos } = segments[i];
  const half = Math.max(Math.floor((at - start) / halfNanos + 1e-6), 0);
  const last = halves.length - 2;
  let pins = halves[Math.min(half < last ? half : last + (half & 1), halves.length - 1)];
  // Without the HSTX, the pins follow the SIO or the pulls
  let mask = 0;
  let levels = 0;
  for (let pin = 12; pin < 20; pin++) {
    const { functionSelect, outputEnable, outputValue, pullupEnabled } = chip.gpio[pin];
    if (functionSelect === 0) continue;
    mask |= 1 << (pin - 12);
    if (outputEnable ? outputValue : pullupEnabled) levels |= 1 << (pin - 12);
  }
  if (chip.pio[0].machinesActive) {
    others.push([mask, levels]);
    [mask, levels] = others.shift()!;
  }
  pins = (pins & ~mask) | levels;
  return first <= 12 ? pins << (12 - first) : pins >>> (first - 12);
};

let out = '';
function drain() {
  const buffer = chip.readUint32(cb + 28);
  const size = chip.readUint32(cb + 32);
  const end = chip.readUint32(cb + 36);
  let read = chip.readUint32(cb + 40);
  // The control block is valid once its ID has been written
  if (chip.readUint32(cb) !== 0x47474553 || !size || end >= size) return;
  let text = '';
  while (read !== end) {
    text += String.fromCharCode(chip.readUint8(buffer + read));
    read = (read + 1) % size;
  }
  chip.writeUint32(cb + 40, read);
  process.stdout.write(text);
  out = (out + text).slice(-200);
}

const limit = Date.now() + 120e3;
while (!out.includes('END_OF_TEST') && Date.now() < limit) {
  for (let i = 0; i < 100000; i++) chip.step();
  drain();
}
