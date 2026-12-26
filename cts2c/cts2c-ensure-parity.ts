#!/usr/bin/env tsx
// cts2c/cts2c-ensure-parity.ts
//
// Ensures the cts2c C transpile of rp2350js produces identical execution to the
// Node/TS original for a given firmware image. Phases:
//   a) Run Node rp2350js for N cycles, compute per-block CRC32s of PC trace
//   b) Run the C harness for the same, compute matching CRC32s
//   c) Compare — if all match, PASS
//   d) If mismatch: bisect with 100-step blocks to find the divergence window
//   e) Dump PC + all registers per step for both Node and C in that window
//   f) With a restoreAtStep: at that step, leave USB/DMA/ADC work in flight, serialize
//      the chip, run on to the target, unserialize and run to the target again. The
//      state's CRC32 must be identical on Node and C (the same bytes for the same
//      state), and the second run must replay the first — on both sides.
//
// Usage: npx tsx cts2c/cts2c-ensure-parity.ts [firmware.hex] [targetCycles] [coreArch] [restoreAtStep]
//        npx tsx cts2c/cts2c-ensure-parity.ts <firmware.hex> peripherals <coreArch>
//   Default: demo/cnm64_main.hex, 50000000 cycles, riscv, no save/restore
//   coreArch: "riscv" or "arm" (both RP2350, default "riscv") or "rp2040" (RP2040 chip)
//   restoreAtStep: a positive multiple of the 1M-step block size
// Environment: CTS2C_XIP_TIMING=1 builds the RP2350 on both sides with the XIP latency
// and flash busy-time models on (RP2350Options.xipTiming / flashBusyTiming).

import { RP2040, RP2350 } from '../src';
import { execSync, spawnSync } from 'child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { cpus, tmpdir } from 'os';
import { join } from 'path';
import { SAVE_STATE_HEADER_WORDS } from '../src/utils/save-state';
import { peripheralScript } from './peripheral-script';

const ROOT = join(import.meta.dirname, '..');
const HARNESS_BIN = join(ROOT, 'build/transpile/rp2350-harness');
const HARNESS_SRC = join(ROOT, 'cts2c/helper-cts2c-ensure-parity.c');

type CoreArch = 'riscv' | 'arm' | 'rp2040';

const XIP_TIMING = process.env.CTS2C_XIP_TIMING === '1';

// ─── CRC32 (same algorithm as perf-bench.ts / main.c) ─────────────────
const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32UpdateU32LE(crc: number, value: number): number {
  crc = crc >>> 0;
  for (let i = 0; i < 4; i++) {
    const b = (value >>> (i * 8)) & 0xff;
    crc = (CRC32_TABLE[(crc ^ b) & 0xff] ^ (crc >>> 8)) >>> 0;
  }
  return crc;
}

function crc32UpdateByte(crc: number, byte: number): number {
  return (CRC32_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8)) >>> 0;
}

function crc32Bytes(bytes: Uint8Array): string {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = crc32UpdateByte(crc, bytes[i]);
  return ((crc ^ 0xffffffff) >>> 0).toString(16).padStart(8, '0');
}

// ─── Types ────────────────────────────────────────────────────────────
interface BlockCrc {
  index: number;
  crc: string;
  steps: number;
  cycles: number;
  // 0 for the first run, 1 for the run after unserialize() (see restoreAtStep).
  phase: number;
}

interface StateCrc {
  step: number;
  ok: boolean;
  size: number;
  totalWords: number;
  bytes: number;
  crc: string;
}

interface SaveRestoreRun {
  /** The state with flash and PSRAM left out, as they are until something writes them. */
  state: StateCrc;
  /** The state with both images in, taken one step later. */
  fullState: StateCrc;
  blocks: BlockCrc[];
  /** The bytes behind `state`; only the Node side has them at hand. */
  stateBytes?: Uint8Array;
}

interface RegDump {
  step: number;
  pc: number;
  regs: number[];
}

// Host-facing output is irrelevant to a PC-trace comparison, and UART bytes /
// GPIO listener logs would flood the console over hundreds of millions of cycles.
const noop = () => undefined;

function silenceHostIO(mcu: RP2040 | RP2350) {
  mcu.uart[0].onByte = noop;
  for (let i = 0; i < mcu.gpio.length; i++) mcu.gpio[i].addListener(noop);
}

function newMcu(hexFile: string, coreArch: CoreArch): RP2040 | RP2350 {
  if (coreArch === 'rp2040') return new RP2040({ loadFirmware: hexFile });
  return new RP2350({
    loadFirmware: hexFile,
    coreArch,
    xipTiming: XIP_TIMING,
    flashBusyTiming: XIP_TIMING,
  });
}

// ─── Node emulator runner ─────────────────────────────────────────────
function runNode(
  hexFile: string,
  cycles: number,
  blockSize: number,
  quietUntil: number,
  coreArch: CoreArch
): BlockCrc[] {
  const mcu = newMcu(hexFile, coreArch);
  silenceHostIO(mcu);

  const results: BlockCrc[] = [];
  let steps = 0;
  let blockCrc = 0xffffffff;
  let blockSteps = 0;
  let blockIndex = 0;

  while (mcu.cycles < cycles) {
    mcu.step();
    steps++;
    blockCrc = crc32UpdateU32LE(blockCrc, mcu.core[0].PC >>> 0);
    blockSteps++;
    if (blockSteps === blockSize) {
      if (steps > quietUntil)
        results.push({
          index: blockIndex,
          crc: ((blockCrc ^ 0xffffffff) >>> 0).toString(16).padStart(8, '0'),
          steps: blockSteps,
          cycles: mcu.cycles,
          phase: 0,
        });
      blockIndex++;
      blockSteps = 0;
      blockCrc = 0xffffffff;
    }
  }
  if (blockSteps > 0 && steps > quietUntil)
    results.push({
      index: blockIndex,
      crc: ((blockCrc ^ 0xffffffff) >>> 0).toString(16).padStart(8, '0'),
      steps: blockSteps,
      cycles: mcu.cycles,
      phase: 0,
    });
  return results;
}

// ─── Node save/restore runner ─────────────────────────────────────────
// Must match rp2350_start_inflight()/rp2040_start_inflight() in cts2c/inflight-work.h.
// Ends with flash (and, on the RP2350, PSRAM) marked written, so the state carries the
// images and every byte of them gets compared.
function startInflight(mcu: RP2350 | RP2040) {
  if (mcu instanceof RP2350) {
    mcu.flash[0x110000] = 0x5a;
    mcu.invalidateFlashDecode(0x100, 4);
    mcu.writeUint32(0x15000000, 0x1234); // an ordinary store into PSRAM
  } else {
    mcu.writeUint32(0x10150000, 0x5a5a5a5a); // 0x150000 bytes into the flash window
  }
  const src = mcu instanceof RP2350 ? 0x20060000 : 0x20030000; // in SRAM on either chip
  const dst = mcu instanceof RP2350 ? 0x20061000 : 0x20038000;
  for (let i = 0; i < 4; i++) mcu.usbDPRAM[0x40 + i] = 0xa0 + i;
  mcu.writeUint32(0x50100008, 0x40); // USB EP1 IN control: buffer at 0x40
  mcu.writeUint32(0x50100088, 4 | (1 << 10)); // EP1 IN buffer control: 4 bytes, available
  const words = [0x11, 0x2233, 0x445566, 0x778899aa];
  for (let i = 0; i < 4; i++) mcu.writeUint32(src + 4 * i, words[i]);
  mcu.writeUint32(0x50000000, src); // DMA ch0 READ_ADDR
  mcu.writeUint32(0x50000004, dst); // WRITE_ADDR
  mcu.writeUint32(0x50000008, 4); // TRANS_COUNT
  // CTRL_TRIG: on the RP2350 TREQ_SEL is bits 17..22 and INCR_WRITE bit 6; on the RP2040
  // bits 15..20 and bit 5.
  mcu.writeUint32(
    0x5000000c,
    mcu instanceof RP2350
      ? 1 | (1 << 6) | (1 << 4) | (0x3f << 17) | (2 << 2)
      : 1 | (1 << 5) | (1 << 4) | (0x3f << 15) | (2 << 2)
  );
  mcu.adc.channelValues[2] = 0x9ab;
  mcu.writeUint32(mcu instanceof RP2350 ? 0x400a0000 : 0x4004c000, 1 | (1 << 2) | (2 << 12));
}

/** Identifies a state buffer by the CRC32 of exactly the bytes it uses. */
function stateOf(data: Uint8Array): StateCrc {
  const totalWords = new Uint32Array(data.buffer, 0, SAVE_STATE_HEADER_WORDS)[5];
  const bytes = (SAVE_STATE_HEADER_WORDS + totalWords) * 4;
  return {
    step: 0,
    ok: true,
    size: data.length,
    totalWords,
    bytes,
    crc: crc32Bytes(data.subarray(0, bytes)),
  };
}

function blockResult(
  index: number,
  phase: number,
  blockCrc: number,
  steps: number,
  cycles: number
): BlockCrc {
  return {
    index,
    crc: ((blockCrc ^ 0xffffffff) >>> 0).toString(16).padStart(8, '0'),
    steps,
    cycles,
    phase,
  };
}

function runNodeSaveRestore(
  hexFile: string,
  cycles: number,
  blockSize: number,
  restoreAt: number,
  coreArch: CoreArch
): SaveRestoreRun {
  const mcu = newMcu(hexFile, coreArch);
  silenceHostIO(mcu);

  const blocks: BlockCrc[] = [];
  let state: StateCrc | undefined;
  let fullState: StateCrc | undefined;
  let stateBytes: Uint8Array | undefined;
  let saved: Uint8Array | undefined;
  let steps = 0;

  // The first run (phase 0) doubles as the reference for the run after the rewind
  // (phase 1). `steps` is reset to the rewind point, so blocks line up between the two.
  for (let phase = 0; ; phase++) {
    let blockCrc = 0xffffffff;
    let blockSteps = 0;
    let blockIndex = Math.floor(steps / blockSize);

    while (mcu.cycles < cycles) {
      mcu.step();
      steps++;
      if (phase === 0 && steps === restoreAt) {
        // First the state as firmware that never writes flash or PSRAM gets it: the
        // in-flight setup marks both images written, which puts them in `saved`.
        const smallSize = mcu.serializeSize();
        const smallSaved = new Uint8Array(smallSize);
        const smallOk = mcu.serialize(smallSaved, smallSize);
        state = { ...stateOf(smallSaved), step: steps, ok: smallOk, size: smallSize };
        stateBytes = smallSaved.subarray(0, state.bytes);

        startInflight(mcu);
        const size = mcu.serializeSize();
        saved = new Uint8Array(size);
        const ok = mcu.serialize(saved, size);
        fullState = { ...stateOf(saved), step: steps, ok, size };
      }
      blockCrc = crc32UpdateU32LE(blockCrc, mcu.core[0].PC >>> 0);
      blockSteps++;
      if (blockSteps === blockSize) {
        blocks.push(blockResult(blockIndex, phase, blockCrc, blockSteps, mcu.cycles));
        blockIndex++;
        blockSteps = 0;
        blockCrc = 0xffffffff;
      }
    }
    if (blockSteps > 0)
      blocks.push(blockResult(blockIndex, phase, blockCrc, blockSteps, mcu.cycles));

    if (phase === 0) {
      if (!state || !saved) {
        throw new Error(
          `restoreAt step ${restoreAt} was never reached: only ${steps} steps fit in ${cycles} ` +
            `cycles. This firmware runs slower than one cycle per step at this setting; ` +
            `raise its cycle count.`
        );
      }
      if (!mcu.unserialize(saved, state.size))
        throw new Error('Node unserialize() refused its own state');
      steps = restoreAt; // the emulator is back there; number its blocks from there too
      continue;
    }
    break;
  }
  return { state: state!, fullState: fullState!, blocks, stateBytes };
}

// ─── Node register dump ──────────────────────────────────────────────
// RISC-V has 32 general registers (x0-x31); ARM (Cortex-M33 or Cortex-M0+) has
// only 16 (r0-r12, sp, lr, pc) — padded to the same 32-wide dump shape with
// zeros so the rest of this file's comparison/print logic doesn't need to know
// which arch it's looking at.
function dumpNodeRegs(
  hexFile: string,
  startStep: number,
  count: number,
  coreArch: CoreArch
): RegDump[] {
  const mcu = newMcu(hexFile, coreArch);
  silenceHostIO(mcu);

  const core = mcu.core[0] as any;
  const endStep = startStep + count;
  const dumps: RegDump[] = [];
  let steps = 0;

  while (mcu.cycles < 60_000_000) {
    mcu.step();
    steps++;
    if (steps >= startStep && steps < endStep) {
      const regs: number[] = new Array(32).fill(0);
      if (coreArch === 'arm') {
        for (let i = 0; i < 16; i++) regs[i] = core.regs.r[i] >>> 0;
      } else if (coreArch === 'rp2040') {
        for (let i = 0; i < 16; i++) regs[i] = core.registers[i] >>> 0;
      } else {
        for (let i = 0; i < 32; i++) regs[i] = core.registerSet.getRegisterU(i) >>> 0;
      }
      dumps.push({ step: steps, pc: core.PC >>> 0, regs });
    }
    if (steps >= endStep) break;
  }
  return dumps;
}

// ─── C harness runner ─────────────────────────────────────────────────
function runHarness(args: string[], env: Record<string, string> = {}): string {
  const result = spawnSync(HARNESS_BIN, args, {
    cwd: ROOT,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    maxBuffer: 100 * 1024 * 1024,
  });
  // A crash (e.g. SIGSEGV) makes the harness produce fewer/zero pc_trace lines than a
  // real run would — without this check, that silently looks like "no mismatch found"
  // to findFirstMismatch (which only ever compares indices both sides actually have),
  // i.e. a genuine crash gets reported as PASS. Found exactly this way: the first arm
  // run of this script crashed the C harness immediately (a real, separate bug) and
  // still printed "PASS: all 1 CRC32 blocks match".
  if (result.signal) {
    throw new Error(
      `C harness (${HARNESS_BIN}) was killed by signal ${
        result.signal
      } — likely a crash, not a clean run. stderr tail:\n${(result.stderr || '')
        .split('\n')
        .slice(-20)
        .join('\n')}`
    );
  }
  if (result.status !== 0) {
    throw new Error(
      `C harness (${HARNESS_BIN}) exited with status ${result.status}. stderr tail:\n${(
        result.stderr || ''
      )
        .split('\n')
        .slice(-20)
        .join('\n')}`
    );
  }
  return result.stderr || '';
}

function parseBlocks(stderr: string): BlockCrc[] {
  const blocks: BlockCrc[] = [];
  for (const line of stderr.split('\n')) {
    const m = line.match(
      /pc_trace (?:phase=(\d+) )?block=(\d+) steps=(\d+) cycles=(\d+) crc32=(0x[0-9a-f]+)/
    );
    if (m) {
      blocks.push({
        index: +m[2],
        crc: m[5].slice(2),
        steps: +m[3],
        cycles: +m[4],
        phase: m[1] ? +m[1] : 0,
      });
    }
  }
  return blocks;
}

function runC(
  hexFile: string,
  cycles: number,
  blockSize: number,
  quietUntil: number,
  coreArch: CoreArch
): BlockCrc[] {
  return parseBlocks(
    runHarness([
      hexFile,
      String(cycles),
      String(blockSize),
      String(quietUntil),
      '0',
      '100',
      coreArch,
    ])
  );
}

// ─── C save/restore runner ─────────────────────────────────────────────
function runCSaveRestore(
  hexFile: string,
  cycles: number,
  blockSize: number,
  restoreAt: number,
  coreArch: CoreArch
): SaveRestoreRun {
  const stderr = runHarness([
    hexFile,
    String(cycles),
    String(blockSize),
    '0',
    '0',
    '100',
    coreArch,
    String(restoreAt),
  ]);
  // Matches `<kind> step=... ok=... size=... total_words=... crc32=0x...` for either state.
  const parse = (kind: string): StateCrc => {
    const m = stderr.match(
      // Anchored to a line start: `state step=` is also the tail of `small_state step=`.
      new RegExp(
        `(?:^|\\n)${kind} step=(\\d+) ok=(\\d) size=(\\d+) total_words=(\\d+) crc32=(0x[0-9a-f]+)`
      )
    );
    if (!m) {
      throw new Error(
        `C harness printed no ${kind} line. stderr tail:\n${stderr
          .split('\n')
          .slice(-5)
          .join('\n')}`
      );
    }
    const totalWords = +m[4];
    return {
      step: +m[1],
      ok: m[2] === '1',
      size: +m[3],
      totalWords,
      bytes: (SAVE_STATE_HEADER_WORDS + totalWords) * 4,
      crc: m[5].slice(2),
    };
  };
  if (!/rewind step=\d+ ok=1/.test(stderr)) {
    throw new Error('C harness failed to unserialize its own state');
  }
  return { state: parse('small_state'), fullState: parse('state'), blocks: parseBlocks(stderr) };
}

// ─── C register dump ─────────────────────────────────────────────────
function dumpCRegs(
  hexFile: string,
  startStep: number,
  count: number,
  coreArch: CoreArch
): RegDump[] {
  const result = spawnSync(
    HARNESS_BIN,
    [hexFile, '60000000', '1', '0', String(startStep), String(count), coreArch],
    { cwd: ROOT, encoding: 'utf8', maxBuffer: 100 * 1024 * 1024 }
  );
  // Same reasoning as runC's identical check: a crash before reaching dumpStart
  // produces zero DUMP lines, which would otherwise look like "no register
  // difference found" instead of a crash.
  if (result.signal) {
    throw new Error(
      `C harness (${HARNESS_BIN}) was killed by signal ${
        result.signal
      } during register dump. stderr tail:\n${(result.stderr || '')
        .split('\n')
        .slice(-20)
        .join('\n')}`
    );
  }
  if (result.status !== 0) {
    throw new Error(
      `C harness (${HARNESS_BIN}) exited with status ${
        result.status
      } during register dump. stderr tail:\n${(result.stderr || '')
        .split('\n')
        .slice(-20)
        .join('\n')}`
    );
  }
  const lines = (result.stderr || '').split('\n');
  const dumps: RegDump[] = [];
  for (const line of lines) {
    if (!line.startsWith('DUMP ')) continue;
    const parts = line.trim().split(' ');
    let step = 0;
    let pc = 0;
    const regs: number[] = new Array(32).fill(0);
    for (const p of parts.slice(1)) {
      const eq = p.indexOf('=');
      const key = p.slice(0, eq);
      const raw = p.slice(eq + 1);
      const val = parseInt(raw, 16);
      if (key === 'step') step = parseInt(raw, 10);
      else if (key === 'pc') pc = val;
      else if (key.startsWith('x')) {
        const idx = parseInt(key.slice(1));
        if (idx >= 0 && idx < 32) regs[idx] = val;
      }
    }
    dumps.push({ step, pc, regs });
  }
  return dumps;
}

// ─── C crash bisection ────────────────────────────────────────────────
// A C-side crash (SIGSEGV/SIGABRT etc., not just a diverging CRC) is a different
// failure mode than phases 1-3 above are built for: those assume the C harness
// runs to completion and just produces different numbers. When it dies outright,
// there's no point re-running the same doomed target-cycle count over and over —
// what's actually useful is finding the EXACT step it dies at, so it can be
// compared against Node at that same point. Reuses the harness's existing
// dump-mode CLI (`dumpStart=N, dumpCount=1`) as a cheap "did execution survive to
// at least step N" probe: a clean exit means yes, a signal/non-zero status means
// it died at or before N. Execution is fully deterministic (no wall-clock or
// randomness in the emulator), so "the harness crashes by step N" is monotonic —
// once corrupted, always corrupted — which is exactly what binary search needs.
// Found necessary via a real run: the ARM m33_blink firmware's C build crashes
// with "Read from invalid memory address" well inside the first 1M-step block,
// while Node runs the same firmware for 5M+ steps with no error at all — a
// genuine divergence, previously reported as a raw uncaught exception with no
// indication of where it actually happened.
function probeCSurvives(hexFile: string, step: number, coreArch: CoreArch): boolean {
  const result = spawnSync(
    HARNESS_BIN,
    [hexFile, '2000000000', '1', '0', String(step), '1', coreArch],
    { cwd: ROOT, encoding: 'utf8', maxBuffer: 100 * 1024 * 1024 }
  );
  return !result.signal && result.status === 0;
}

function findCCrashStep(hexFile: string, coreArch: CoreArch): number {
  let lo = 1;
  let hi = 2_000_000;
  // Expand the upper bound until we actually observe a crash within it — the
  // caller only gets here because SOME run crashed, but that run's target-cycle
  // count may be far beyond where the crash first manifests.
  while (probeCSurvives(hexFile, hi, coreArch)) {
    lo = hi;
    hi *= 2;
    if (hi > 500_000_000)
      throw new Error(
        'findCCrashStep: harness survives up to 500M steps — cannot locate the crash reported earlier'
      );
  }
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (probeCSurvives(hexFile, mid, coreArch)) lo = mid;
    else hi = mid;
  }
  return hi; // first step at which the harness no longer survives
}

// Single-step register-dump equality — PC plus every general register.
function regDumpsEqual(a: RegDump, b: RegDump): boolean {
  if (a.pc !== b.pc) return false;
  for (let i = 0; i < 32; i++) if (a.regs[i] !== b.regs[i]) return false;
  return true;
}

// Binary search for the SMALLEST step at which Node and C first disagree on
// PC/registers, using single-step dump probes on both sides (as opposed to
// findCCrashStep, which only finds where C dies outright — a crash is usually
// a downstream SYMPTOM of an earlier wrong branch/register value, not the root
// cause). Found necessary via a real run: the ARM m33_blink firmware's C build
// crashes at step ~1.29M, but a register dump right before the crash already
// shows Node and C executing completely different code paths (Node parked at
// a steady PC, C bouncing between two unrelated small addresses) — the crash
// step alone is a red herring for root-causing, the actual divergence is much
// earlier. Same monotonic-execution assumption as findCCrashStep: once PC/regs
// genuinely diverge, they don't coincidentally re-converge to bit-identical
// values, so binary search converges on the true first divergence.
function findFirstDivergentStep(
  hexFile: string,
  coreArch: CoreArch,
  upperBound: number
): number | null {
  const matches = (step: number): boolean => {
    const n = dumpNodeRegs(hexFile, step, 1, coreArch)[0];
    const c = dumpCRegs(hexFile, step, 1, coreArch)[0];
    if (!n || !c) return true; // out of range on either side — not a divergence to report here
    return regDumpsEqual(n, c);
  };
  if (upperBound < 1 || matches(upperBound)) return null;
  let lo = 0; // step 0 (pre-first-step reset state) is assumed identical on both sides
  let hi = upperBound;
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (matches(mid)) lo = mid;
    else hi = mid;
  }
  return hi;
}

// ─── Comparison helpers ──────────────────────────────────────────────
function findFirstMismatch(a: BlockCrc[], b: BlockCrc[]): number {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    if (a[i].crc !== b[i].crc) return i;
  }
  return -1;
}

function fmtReg(v: number): string {
  return '0x' + (v >>> 0).toString(16).padStart(8, '0');
}

// ─── Save/restore ──────────────────────────────────────────────────────
// Three things must hold. The state Node serializes and the state C serializes are
// the same bytes. Every block, before and after the rewind, matches between Node and
// C. And on each side the blocks after unserialize() replay the first run's, which is
// what makes rewinding sound at all. (Phase 1 has already compared the first run.)
function firstReplayMismatch(blocks: BlockCrc[], rewindBlock: number): BlockCrc | null {
  const first = blocks.filter((b) => b.phase === 0 && b.index >= rewindBlock);
  const second = blocks.filter((b) => b.phase === 1);
  for (let i = 0; i < Math.min(first.length, second.length); i++) {
    if (first[i].index !== second[i].index || first[i].crc !== second[i].crc) return second[i];
  }
  return null;
}

/**
 * Prints the words in which the two sides' states differ. Most multi-word fields are
 * doubles, so each word also comes with the doubles it could be the low or high half of.
 */
function printStateDifference(node: Uint8Array, c: Uint8Array) {
  const a = new DataView(node.buffer, node.byteOffset, node.byteLength);
  const b = new DataView(c.buffer, c.byteOffset, c.byteLength);
  const length = Math.min(a.byteLength, b.byteLength);
  const differing: number[] = [];
  for (let i = 0; i + 4 <= length; i += 4) {
    if (a.getUint32(i, true) !== b.getUint32(i, true)) differing.push(i);
  }
  const gcc = spawnSync('gcc', ['--version'], { encoding: 'utf8' }).stdout?.split('\n')[0];
  console.log(
    `Node ${process.version}, ${process.arch}, ${cpus()[0]?.model ?? 'unknown CPU'}, ${gcc}`
  );
  console.log(`${differing.length} state words differ, at byte offset (Node / C):`);
  for (const i of differing.slice(0, 20)) {
    const doubles = [i, i - 4]
      .filter((at) => at >= 0 && at + 8 <= length)
      .map((at) => `${a.getFloat64(at, true)} / ${b.getFloat64(at, true)}`);
    console.log(
      `  ${i}: ${fmtReg(a.getUint32(i, true))} / ${fmtReg(b.getUint32(i, true))}` +
        `  as a double's low word ${doubles[0]}, high word ${doubles[1]}`
    );
  }
}

/** Calls `use` with a directory that only exists meanwhile. */
function withTempDir(use: (dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'cts2c-state-'));
  try {
    use(dir);
  } finally {
    rmSync(dir, { recursive: true });
  }
}

function checkSaveRestore(
  hexFile: string,
  cycles: number,
  blockSize: number,
  restoreAt: number,
  coreArch: CoreArch
) {
  console.log('');
  console.log(`[phase 4] save/restore at step ${restoreAt}: Node...`);
  const t0 = Date.now();
  const node = runNodeSaveRestore(hexFile, cycles, blockSize, restoreAt, coreArch);
  console.log(
    `[phase 4] Node done: small state 0x${node.state.crc} (${
      node.state.bytes
    } bytes), full state 0x${node.fullState.crc} (${node.fullState.bytes} bytes), ${
      node.blocks.length
    } blocks, ${Date.now() - t0}ms`
  );

  console.log('[phase 4] save/restore: C...');
  const c = runCSaveRestore(hexFile, cycles, blockSize, restoreAt, coreArch);
  console.log(
    `[phase 4] C done: small state 0x${c.state.crc} (${c.state.bytes} bytes), full state 0x${
      c.fullState.crc
    } (${c.fullState.bytes} bytes), ${c.blocks.length} blocks, ${Date.now() - t0}ms`
  );
  console.log('');

  let failed = false;
  const fail = (message: string) => {
    console.log(`FAIL: ${message}`);
    failed = true;
  };

  const comparisons: [string, StateCrc, StateCrc][] = [
    ['with flash and PSRAM left out', node.state, c.state],
    ['with both images in', node.fullState, c.fullState],
  ];
  for (const [what, a, b] of comparisons) {
    if (a.crc !== b.crc) {
      fail(
        `the state taken at step ${restoreAt}, ${what}, is not the same on both sides:
  Node: 0x${a.crc} (${a.bytes} bytes, ${a.totalWords} words)
  C:    0x${b.crc} (${b.bytes} bytes, ${b.totalWords} words)`
      );
    }
  }
  const rewindBlock = restoreAt / blockSize;
  const common = Math.min(node.blocks.length, c.blocks.length);
  for (let i = 0; i < common; i++) {
    const a = node.blocks[i];
    const b = c.blocks[i];
    if (a.crc !== b.crc || a.index !== b.index || a.phase !== b.phase) {
      fail(
        `${a.phase ? 'after unserialize(), ' : ''}block ${a.index} differs: Node ${a.crc}, C ${
          b.crc
        }`
      );
      break;
    }
  }
  if (node.blocks.length !== c.blocks.length) {
    fail(`Node produced ${node.blocks.length} blocks, C ${c.blocks.length}`);
  }
  const runs: [string, SaveRestoreRun][] = [
    ['Node', node],
    ['C', c],
  ];
  for (const [side, run] of runs) {
    if (!run.blocks.some((b) => b.phase === 1)) {
      fail(`${side}: no block starts after step ${restoreAt}; raise the cycle count`);
    }
    const bad = firstReplayMismatch(run.blocks, rewindBlock);
    if (bad) {
      fail(
        `${side}: block ${bad.index} after unserialize() (${bad.crc}) does not replay the first run`
      );
    }
  }
  const { stateBytes } = node;
  if (node.state.crc !== c.state.crc && stateBytes) {
    withTempDir((dir) => {
      const file = join(dir, 'c.bin');
      const args = [hexFile, cycles, blockSize, 0, 0, 100, coreArch, restoreAt];
      runHarness(args.map(String), { CTS2C_STATE_DUMP: file });
      printStateDifference(stateBytes, readFileSync(file));
    });
  }
  if (failed) process.exit(1);

  const replayed = c.blocks.filter((b) => b.phase === 1).length;
  console.log(
    `PASS: states 0x${c.state.crc} (${c.state.bytes} bytes, images left out) and 0x${c.fullState.crc} (${c.fullState.bytes} bytes) identical on Node and C; ${replayed} blocks after unserialize() match and replay the first run on both sides`
  );
}

// ─── Peripheral script ────────────────────────────────────────────────
// The other phases compare what the first core executes, over some milliseconds. This one
// compares the peripherals, at times and counts that a 32-bit integer can't hold.

/** Plays the script on Node: what the harness prints, and the states. */
function playScript(hexFile: string, coreArch: CoreArch, script: string[]) {
  const mcu = newMcu(hexFile, coreArch);
  silenceHostIO(mcu);
  mcu.uart[1].onByte = noop;
  const output: string[] = [];
  const states: Uint8Array[] = [];
  for (const line of script) {
    const [command, first, second] = line.split(' ');
    if (command === 'w') {
      mcu.writeUint32(parseInt(first, 16), parseInt(second, 16));
    } else if (command === 'r') {
      output.push(`r ${fmtReg(mcu.readUint32(parseInt(first, 16)))}`);
    } else if (command === 'run') {
      for (let i = Number(first); i > 0; i--) mcu.step();
    } else if (command === 'clock') {
      mcu.clock.tick(Number(first) - mcu.clock.nanos);
    } else if (command === 'cycles') {
      for (const core of mcu.core) (core as { cycles: number }).cycles += Number(first);
    } else {
      const state = new Uint8Array(mcu.serializeSize());
      const ok = mcu.serialize(state, state.length);
      states.push(state.subarray(0, stateOf(state).bytes));
      output.push(`state ok=${ok ? 1 : 0} cycles=${mcu.cycles}`);
    }
  }
  return { output, states };
}

function checkPeripherals(hexFile: string, coreArch: CoreArch) {
  const script = peripheralScript(coreArch === 'rp2040' ? 'rp2040' : 'rp2350');
  const node = playScript(hexFile, coreArch, script);
  let failed = false;
  withTempDir((dir) => {
    const file = join(dir, 'script');
    const prefix = join(dir, 'state');
    writeFileSync(file, script.join('\n') + '\n');
    const lines = runHarness(['script', hexFile, coreArch, file, prefix]).split('\n');
    const c = lines.filter((line) => /^(r|state) /.test(line));

    // Script lines that print something, to name the one that differs
    const sources = script
      .map((line, i) => `line ${i + 1}: ${line}`)
      .filter((l) => / (r |state)/.test(l));
    sources.forEach((source, i) => {
      if (node.output[i] === c[i]) return;
      console.log(`FAIL: ${source}: Node ${node.output[i]}, C ${c[i]}`);
      failed = true;
    });
    for (let i = 0; i < node.states.length; i++) {
      const state = readFileSync(`${prefix}${i}`);
      if (state.equals(node.states[i])) continue;
      console.log(`FAIL: state ${i + 1} is not the same on both sides`);
      printStateDifference(node.states[i], state);
      failed = true;
      break; // the later ones only inherit it
    }
  });
  if (failed) process.exit(1);
  const reads = node.output.length - node.states.length;
  console.log(`PASS: peripherals: ${reads} reads and ${node.states.length} states match`);
}

// ─── Main ─────────────────────────────────────────────────────────────
async function main() {
  const hexFile = process.argv[2] || 'demo/cnm64_main.hex';
  const targetCycles = Number(process.argv[3]) || 50_000_000;
  const coreArchArg = process.argv[4] || 'riscv';
  if (coreArchArg !== 'riscv' && coreArchArg !== 'arm' && coreArchArg !== 'rp2040') {
    console.error(`Invalid coreArch "${coreArchArg}" — expected "riscv", "arm", or "rp2040"`);
    process.exit(1);
  }
  const coreArch: CoreArch = coreArchArg;
  const COARSE_BLOCK = 1_000_000;
  const FINE_BLOCK = 100;

  const restoreAtStep = Number(process.argv[5] || 0);
  if (restoreAtStep < 0 || restoreAtStep % COARSE_BLOCK !== 0) {
    console.error(`restoreAtStep must be a positive multiple of ${COARSE_BLOCK} (the block size)`);
    process.exit(1);
  }

  console.log(
    `cts2c-ensure-parity: ${hexFile}, ${targetCycles} cycles, coreArch=${coreArch}` +
      (restoreAtStep ? `, save/restore at step ${restoreAtStep}` : '')
  );
  console.log('');

  // ── Build C harness ──────────────────────────────────────────────
  // The transpile+gcc step dominates a short run (~7s of an ~8s 5M-cycle run, where
  // the comparison itself is under a second), so a caller invoking this script more
  // than once against unchanged sources can build once and skip the rest — see
  // cts2c-parity.spec.ts, which compares both architectures.
  if (process.env.CTS2C_SKIP_BUILD === '1') {
    console.log('[build] skipped (CTS2C_SKIP_BUILD=1)');
  } else {
    console.log('[build] cts2c + gcc...');
    execSync('npm run cts2c:full', { cwd: ROOT, stdio: 'pipe' });
    // JavaScript rounds a product before adding to it. gcc merges the two into one fused
    // operation where the target CPU has it, which changes the last bit of clock times.
    execSync(`gcc -O3 -ffp-contract=off -Wall ${HARNESS_SRC} -o ${HARNESS_BIN} -lm`, {
      cwd: ROOT,
      stdio: 'pipe',
    });
    console.log('[build] done');
  }
  console.log('');

  if (process.argv[3] === 'peripherals') {
    checkPeripherals(hexFile, coreArch);
    return;
  }

  // ── Phase 1: Coarse comparison (1M-step blocks) ──────────────────
  console.log('[phase 1] Node: 1M-step blocks...');
  const t0 = Date.now();
  const nodeBlocks = runNode(hexFile, targetCycles, COARSE_BLOCK, 0, coreArch);
  console.log(`[phase 1] Node done: ${nodeBlocks.length} blocks, ${Date.now() - t0}ms`);

  console.log('[phase 1] C: 1M-step blocks...');
  const t1 = Date.now();
  let cBlocks: BlockCrc[];
  try {
    cBlocks = runC(hexFile, targetCycles, COARSE_BLOCK, 0, coreArch);
  } catch (e) {
    // The C harness died outright (not just a diverging CRC) — bisect for the
    // exact step, then dump + compare both sides right around it. See
    // findCCrashStep's own comment for why this works and why it's worth doing
    // instead of just re-throwing the raw crash.
    console.log('');
    console.log(`[phase 1] C harness crashed: ${(e as Error).message.split('\n')[0]}`);
    console.log('[phase 1] Bisecting for the exact crash step...');
    const crashStep = findCCrashStep(hexFile, coreArch);
    console.log(
      `[phase 1] C harness dies at step ${crashStep} (last confirmed-surviving step: ${
        crashStep - 1
      })`
    );
    console.log(
      '[phase 1] Bisecting for the true first PC/register divergence (may be well before the crash)...'
    );
    const divergeStep = findFirstDivergentStep(hexFile, coreArch, crashStep - 1);
    if (divergeStep !== null) {
      console.log(
        `[phase 1] First divergence at step ${divergeStep} — ${
          crashStep - divergeStep
        } steps before the crash`
      );
    } else {
      console.log(
        '[phase 1] No earlier divergence found — the crash step itself is the first anomaly'
      );
    }
    console.log('');

    // Center the dump window on whichever is more useful: the true divergence
    // point if bisection found one earlier, otherwise the crash itself.
    const centerStep = divergeStep ?? crashStep;
    const dumpStart = Math.max(1, centerStep - Math.floor(FINE_BLOCK / 2));
    const dumpEnd = Math.min(crashStep, dumpStart + FINE_BLOCK);
    console.log(
      `[phase 1] Dumping steps ${dumpStart}..${dumpEnd} (C only survives to ${crashStep - 1})...`
    );
    const nodeDumps = dumpNodeRegs(hexFile, dumpStart, dumpEnd - dumpStart, coreArch);
    const cDumps = dumpCRegs(hexFile, dumpStart, dumpEnd - dumpStart, coreArch);

    console.log('');
    console.log(`  ── NODE (steps ${dumpStart}..${dumpEnd}) ──`);
    const header = `  step     PC          x0..x31`;
    console.log(header);
    for (const d of nodeDumps) {
      const mark = d.step === divergeStep ? '>>' : '  ';
      console.log(
        `${mark} ${String(d.step).padStart(8)} ${fmtReg(d.pc)}  ${d.regs
          .slice(0, 8)
          .map(fmtReg)
          .join(' ')}`
      );
    }
    console.log('');
    console.log(`  ── C (last surviving steps) ──`);
    console.log(header);
    for (const d of cDumps) {
      const mark = d.step === divergeStep ? '>>' : '  ';
      console.log(
        `${mark} ${String(d.step).padStart(8)} ${fmtReg(d.pc)}  ${d.regs
          .slice(0, 8)
          .map(fmtReg)
          .join(' ')}`
      );
    }

    console.log('');
    if (divergeStep !== null) {
      console.log(
        `FAIL: first PC/register divergence at step ${divergeStep} (C harness crashes later, at step ${crashStep}).`
      );
    } else {
      console.log(
        `FAIL: C harness crashes at step ${crashStep} — Node runs past it with no error.`
      );
    }
    process.exit(1);
  }
  console.log(`[phase 1] C done: ${cBlocks.length} blocks, ${Date.now() - t1}ms`);

  const mismatch = findFirstMismatch(nodeBlocks, cBlocks);
  if (mismatch === -1) {
    console.log('');
    console.log(`PASS: all ${nodeBlocks.length} CRC32 blocks match`);
    if (restoreAtStep > 0)
      checkSaveRestore(hexFile, targetCycles, COARSE_BLOCK, restoreAtStep, coreArch);
    return;
  }

  console.log('');
  console.log(`[phase 1] MISMATCH at block ${mismatch}:`);
  console.log(`  Node: ${nodeBlocks[mismatch].crc}`);
  console.log(`  C:    ${cBlocks[mismatch].crc}`);

  // ── Phase 2: Bisect with 100-step blocks ─────────────────────────
  const regionStart = mismatch * COARSE_BLOCK;
  console.log('');
  console.log(
    `[phase 2] Bisecting region starting at step ${regionStart} with ${FINE_BLOCK}-step blocks...`
  );

  console.log('[phase 2] Node: 100-step blocks...');
  const nodeFine = runNode(hexFile, targetCycles, FINE_BLOCK, regionStart, coreArch);

  console.log('[phase 2] C: 100-step blocks...');
  const cFine = runC(hexFile, targetCycles, FINE_BLOCK, regionStart, coreArch);

  const fineMismatch = findFirstMismatch(nodeFine, cFine);
  if (fineMismatch === -1) {
    console.log('[phase 2] No fine mismatch found (unexpected). Aborting.');
    process.exit(1);
  }

  const divergenceStep = regionStart + fineMismatch * FINE_BLOCK;
  console.log(`[phase 2] Divergence at step ${divergenceStep}`);
  console.log(`  Node: ${nodeFine[fineMismatch].crc}`);
  console.log(`  C:    ${cFine[fineMismatch].crc}`);

  // ── Phase 3: Dump PC + registers for the 100-step window ─────────
  console.log('');
  console.log(`[phase 3] Dumping ${FINE_BLOCK}-step window from step ${divergenceStep}...`);
  console.log('');

  const nodeDumps = dumpNodeRegs(hexFile, divergenceStep, FINE_BLOCK, coreArch);
  const cDumps = dumpCRegs(hexFile, divergenceStep, FINE_BLOCK, coreArch);

  // Print side-by-side, stop at first diff
  const len = Math.max(nodeDumps.length, cDumps.length);
  let firstDiff = -1;
  for (let i = 0; i < len; i++) {
    const nd = nodeDumps[i];
    const cd = cDumps[i];
    if (!nd || !cd) {
      firstDiff = i;
      break;
    }
    const pcMatch = nd.pc === cd.pc;
    const regDiff: string[] = [];
    for (let r = 0; r < 32; r++) {
      if (nd.regs[r] !== cd.regs[r]) regDiff.push(`x${r}`);
    }
    if (!pcMatch || regDiff.length > 0) {
      firstDiff = i;
      break;
    }
  }

  if (firstDiff === -1) {
    console.log(
      'No register difference found in window (CRC mismatch may be in a field not dumped).'
    );
    return;
  }

  // Print the last few matching steps + first divergent step
  const showStart = Math.max(0, firstDiff - 3);
  const showEnd = Math.min(len, firstDiff + 4);

  const header = `  step     PC          x0..x31 (differences marked with *)`;
  const sep = '  ' + '-'.repeat(120);
  console.log('  ── NODE ──');
  console.log(header);
  console.log(sep);
  for (let i = showStart; i < showEnd; i++) {
    if (!nodeDumps[i]) break;
    const d = nodeDumps[i];
    const mark = i === firstDiff ? '>>' : '  ';
    const regStrs = d.regs.map((v, r) => {
      const cd = cDumps[i];
      const diff = cd && v !== cd.regs[r] ? '*' : ' ';
      return `${diff}${fmtReg(v)}`;
    });
    console.log(
      `${mark} ${String(d.step).padStart(8)} ${fmtReg(d.pc)}  ${regStrs.slice(0, 8).join(' ')}`
    );
    console.log(`${mark} ${' '.repeat(8)} ${' '.repeat(10)}  ${regStrs.slice(8, 16).join(' ')}`);
    console.log(`${mark} ${' '.repeat(8)} ${' '.repeat(10)}  ${regStrs.slice(16, 24).join(' ')}`);
    console.log(`${mark} ${' '.repeat(8)} ${' '.repeat(10)}  ${regStrs.slice(24, 32).join(' ')}`);
  }

  console.log('');
  console.log('  ── C ──');
  console.log(header);
  console.log(sep);
  for (let i = showStart; i < showEnd; i++) {
    if (!cDumps[i]) break;
    const d = cDumps[i];
    const mark = i === firstDiff ? '>>' : '  ';
    const regStrs = d.regs.map((v, r) => {
      const nd = nodeDumps[i];
      const diff = nd && v !== nd.regs[r] ? '*' : ' ';
      return `${diff}${fmtReg(v)}`;
    });
    console.log(
      `${mark} ${String(d.step).padStart(8)} ${fmtReg(d.pc)}  ${regStrs.slice(0, 8).join(' ')}`
    );
    console.log(`${mark} ${' '.repeat(8)} ${' '.repeat(10)}  ${regStrs.slice(8, 16).join(' ')}`);
    console.log(`${mark} ${' '.repeat(8)} ${' '.repeat(10)}  ${regStrs.slice(16, 24).join(' ')}`);
    console.log(`${mark} ${' '.repeat(8)} ${' '.repeat(10)}  ${regStrs.slice(24, 32).join(' ')}`);
  }

  // Summary
  if (firstDiff >= 0 && nodeDumps[firstDiff] && cDumps[firstDiff]) {
    const nd = nodeDumps[firstDiff];
    const cd = cDumps[firstDiff];
    console.log('');
    console.log(`FAIL: first divergence at step ${nd.step}`);
    if (nd.pc !== cd.pc) console.log(`  PC:  Node=${fmtReg(nd.pc)}  C=${fmtReg(cd.pc)}`);
    for (let r = 0; r < 32; r++) {
      if (nd.regs[r] !== cd.regs[r])
        console.log(
          `  x${String(r).padStart(2)}: Node=${fmtReg(nd.regs[r])}  C=${fmtReg(cd.regs[r])}`
        );
    }
  }

  process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
