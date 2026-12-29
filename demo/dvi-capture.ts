/**
 * Runs RP2350 firmware that sends DVI through the HSTX, and saves the pictures as PNG files.
 *
 *   npx tsx demo/dvi-capture.ts <firmware.hex|uf2> [--frames 1] [--out dvi] [--riscv]
 *                               [--pins D0+,D1+,D2+,CK+]     GPIOs, default 12,18,16,14 (Pico DVI Sock)
 *                               [--max-ms 1000]              emulated time to wait for the pictures
 */
import * as fs from 'fs';
import { parseArgs } from 'util';
import { deflateSync } from 'zlib';
import { RP2350 } from '../src/rp2350';
import { captureDvi, DviFrame, DviPins, PICO_DVI_SOCK } from '../src/utils/dvi-decoder';
import { ConsoleLogger, LogLevel } from '../src/utils/logging';

const { values: options, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    frames: { type: 'string', default: '1' },
    out: { type: 'string', default: 'dvi' },
    pins: { type: 'string' },
    riscv: { type: 'boolean', default: false },
    'max-ms': { type: 'string', default: '1000' },
  },
});
if (positionals.length !== 1) {
  console.error(
    'usage: dvi-capture.ts <firmware> [--frames n] [--out prefix] [--pins d0,d1,d2,ck] [--riscv]'
  );
  process.exit(2);
}

function crc32(data: Uint8Array): number {
  let crc = ~0;
  for (const byte of data) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return ~crc >>> 0;
}

function png({ width, height, rgb }: DviFrame): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const result = Buffer.alloc(body.length + 8);
    result.writeUInt32BE(data.length, 0);
    body.copy(result, 4);
    result.writeUInt32BE(crc32(body), body.length + 4);
    return result;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8); // 8 bits per channel, RGB
  const lines = Buffer.alloc((3 * width + 1) * height); // each starts with filter type 0
  for (let y = 0; y < height; y++) {
    lines.set(rgb.subarray(3 * width * y, 3 * width * (y + 1)), (3 * width + 1) * y + 1);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(lines)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

let pins: DviPins = PICO_DVI_SOCK;
if (options.pins) {
  const [d0, d1, d2, clock] = options.pins.split(',').map(Number);
  pins = { data: [d0, d1, d2], clock };
}

const chip = new RP2350({ coreArch: options.riscv ? 'riscv' : 'arm' });
chip.logger = new ConsoleLogger(LogLevel.Error);
chip.loadFirmware(positionals[0]);
chip.uart[0].onByte = (value: number) => process.stdout.write(Uint8Array.of(value));

const wanted = Number(options.frames);
let frames = 0;
captureDvi(chip, pins).onFrame = (frame) => {
  if (frames === wanted) return;
  const name = `${options.out}${String(frames++).padStart(3, '0')}.png`;
  fs.writeFileSync(name, png(frame));
  const { width, height, totalWidth, totalHeight, problems } = frame;
  const timing = totalHeight
    ? ` of ${totalWidth}x${totalHeight}, ${(frame.pixelClock / 1e6).toFixed(3)} MHz, ` +
      `${frame.refreshRate.toFixed(2)} Hz`
    : '';
  const syncs = `hsync ${frame.hsyncPositive ? '+' : '-'} vsync ${frame.vsyncPositive ? '+' : '-'}`;
  const found = Object.entries(problems).filter(([, count]) => count);
  console.log(
    `${name}: ${width}x${height}${timing}, ${syncs}` +
      (found.length ? `, ${found.map(([what, count]) => `${what}: ${count}`).join(', ')}` : '')
  );
};

const limit = Number(options['max-ms']) * 1e6;
while (frames < wanted && chip.clock.nanos < limit) {
  for (let i = 0; i < 1000; i++) chip.step();
}
if (frames < wanted) {
  console.error(`${frames} of ${wanted} pictures after ${options['max-ms']} ms`);
  process.exit(1);
}
