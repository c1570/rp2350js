// CPU benchmark runner — TS emulator (compiled dist/cjs for speed).
// Runs benchmark firmware on RP2040 / RP2350-ARM / RP2350-RISC-V,
// captures UART output (verifies checksum determinism), measures cycles/sec.
//
// With --pio, the firmware runs four busy PIO state machines instead of the CPU kernels (it
// selects that mode by GPIO 28 being pulled high at startup); see `npm run bench:pio`.
//
// Usage: node test/benchmark/run-bench.js [--pio] [targetCycles] [hexDir]
//   hexDir: directory with the benchmark_*.hex files, default test/benchmark
const path = require('path');
const ROOT = path.resolve(__dirname, '../..');
const { RP2040, RP2350 } = require(path.join(ROOT, 'dist/cjs'));
const { ConsoleLogger, LogLevel } = require(path.join(ROOT, 'dist/cjs/utils/logging'));

const pioMode = process.argv.includes('--pio');
const args = process.argv.slice(2).filter((a) => a !== '--pio');
const targetCycles = parseInt(args[0] || '200000000', 10);
const hexDir = args[1] || 'test/benchmark';
const FW = {
  rp2040: `${hexDir}/benchmark_rp2040.hex`,
  arm: `${hexDir}/benchmark_rp2350_arm.hex`,
  riscv: `${hexDir}/benchmark_rp2350_riscv.hex`,
};
const PIO_MODE_PIN = 28;

function runOne(coreArch) {
  let mcu;
  if (coreArch === 'rp2040') {
    mcu = new RP2040({ loadFirmware: FW.rp2040 });
  } else {
    mcu = new RP2350({ coreArch, loadFirmware: FW[coreArch] });
  }
  mcu.logger = new ConsoleLogger(LogLevel.Error, true);
  mcu.gpio[PIO_MODE_PIN].setInputValue(pioMode);

  const lines = [];
  let buf = '';
  mcu.uart[0].onByte = (v) => {
    buf += String.fromCharCode(v);
    if (buf.endsWith('\n')) {
      const s = buf.trim();
      if (s.startsWith('iter=')) lines.push(s);
      buf = '';
    }
  };

  const t0 = Date.now();
  while (mcu.cycles < targetCycles) {
    mcu.step();
  }
  const elapsedMs = Date.now() - t0;
  const cyclesPerSec = elapsedMs > 0 ? (mcu.cycles / elapsedMs) * 1000 : 0;
  return { lines, cyclesPerSec };
}

const results = {};
const labels = ['rp2040', 'arm', 'riscv'];
for (const label of labels) {
  process.stderr.write(`Running ${label}... `);
  results[label] = runOne(label);
  process.stderr.write(`${results[label].lines.length} prints\n`);
}

process.stdout.write('\n=== TS Emulator Results ===\n\n');
for (const label of labels) {
  const r = results[label];
  process.stdout.write(`${label}: ${Math.round(r.cyclesPerSec).toLocaleString()} cycles/sec\n`);
  for (const line of r.lines.slice(0, 3)) {
    process.stdout.write(`  ${line}\n`);
  }
  if (r.lines.length > 3) process.stdout.write(`  ... (${r.lines.length} total)\n`);
  process.stdout.write('\n');
}

process.stdout.write('---JSON---\n');
process.stdout.write(
  JSON.stringify({
    targetCycles,
    results: Object.fromEntries(
      Object.entries(results).map(([k, v]) => [
        k,
        { lines: v.lines, cyclesPerSec: Math.round(v.cyclesPerSec) },
      ])
    ),
  }) + '\n'
);
