// Runs a kernels image on the emulated Hazard3 cores and prints the same table as run.py:
//
//   npx tsx test/benchmark/riscv_hardware/emu.ts <build>/kernels_scratch.hex
import { RP2350 } from '../../../src/rp2350';

const RESULTS = 0x2007f100;
const DONE = 0x600dbeef;

const chip = new RP2350({ loadFirmware: process.argv[2], coreArch: 'riscv' });
chip.logger.warn = () => {};
chip.logger.info = () => {};
const word = (i: number) => chip.readUint32(RESULTS + i * 4) >>> 0;
const deadline = Date.now() + 60_000;
while (word(31) !== DONE) {
  if (Date.now() > deadline) throw new Error('no result within 60 s');
  for (let i = 0; i < 100_000; i++) chip.step();
}

const row = (name: string, value: string) => console.log(name.padEnd(28) + value);
['arith', 'bitops', 'hash', 'sort'].forEach((name, i) => row(name, (word(i) / 200).toFixed(2)));
row('total', ((word(0) + word(1) + word(2) + word(3)) / 200).toFixed(2));
row('checksums', [4, 5, 6, 7].map((i) => word(i).toString(16).padStart(8, '0')).join(' '));
[
  '100 loads SRAM',
  '100 stores SRAM',
  '100 loads USB RAM',
  '100 stores USB RAM',
  '100 loads USB regs',
  '100 stores USB regs',
  '10 loops, exit aligned',
  '10 loops, exit halfway',
  '10 loops, target aligned',
  '10 loops, target halfway',
].forEach((name, i) => row(name, `${word(8 + i)}`));
