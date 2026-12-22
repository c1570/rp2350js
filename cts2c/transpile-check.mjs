#!/usr/bin/env node
// Transpile (subsets of) src/ to C via cts2c.js, compile with gcc, summarize results.
//
// Usage:
//   node cts2c/transpile-check.mjs [full] [--gcc-args "-O3 -Wall"]
//   node cts2c/transpile-check.mjs --files src/a.ts src/b.ts
//
// Mode:
//   full  — every .ts file under src/, excluding *.spec.ts, *.d.ts, gdb/, mcp/, rp2-emu-cli/,
//           emulator-controller.ts and pio-gpio-dump.ts (MCP/rp2_emu-CLI/GDB-monitor-only
//           debug/string-formatting surface — not part of the emulator core) and
//           simulator.ts (an RP2040-based demo/debug harness — unused anywhere in src/).
//           Everything else — rp2040.ts and the RP2040-only peripherals included — is
//           transpiled: both chips are in scope (see FULL_EXCLUDE below, and the cts2c
//           README's Scope section).
//
// Output goes to build/transpile/full.{c,o,manifest.txt,gcc.log} so runs are reproducible
// and diffable across commits.

import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, basename } from 'node:path';
import { monomorphizeChipClasses } from './monomorphize-chip-classes.mjs';

const ROOT = join(import.meta.dirname, '..');
const SRC = join(ROOT, 'src');
const OUT_DIR = join(ROOT, 'build', 'transpile');

function findTsFiles(dir, exclude) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    const rel = relative(ROOT, full);
    if (exclude.some((ex) => rel.includes(ex))) continue;
    if (entry.isDirectory()) {
      out.push(...findTsFiles(full, exclude));
    } else if (
      entry.name.endsWith('.ts') &&
      !entry.name.endsWith('.spec.ts') &&
      !entry.name.endsWith('.d.ts')
    ) {
      out.push(full);
    }
  }
  return out;
}

function parseArgs(argv) {
  let files = null;
  let gccArgs = ['-O3', '-Wall'];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === 'full') continue;
    else if (a === '--files') {
      files = [];
      while (argv[i + 1] && !argv[i + 1].startsWith('--')) files.push(argv[++i]);
    } else if (a === '--gcc-args') gccArgs = argv[++i].split(' ');
  }
  return { files, gccArgs };
}

const { files: explicitFiles, gccArgs } = parseArgs(process.argv.slice(2));

const FULL_EXCLUDE = [
  'src/gdb/',
  'src/mcp/',
  'src/rp2-emu-cli/',
  'src/utils/emulator-controller.ts',
  'src/utils/pio-gpio-dump.ts',
  'src/simulator.ts',
  // Host-side emulated peripheral for the USB host port (like a test fixture); the
  // controller reaches it only through the IUSBDevice interface.
  'src/usb/msc-device.ts',
];

let inputFiles;
let label;
if (explicitFiles) {
  inputFiles = explicitFiles.map((f) => (f.startsWith('/') ? f : join(ROOT, f)));
  label = 'custom';
} else {
  inputFiles = findTsFiles(SRC, FULL_EXCLUDE).sort();
  label = 'full';
}

mkdirSync(OUT_DIR, { recursive: true });

// Class-level ChipType monomorphization (see monomorphize-chip-classes.mjs's own
// header comment): RPUART/RPI2C/RPPWM/RPADC/RPSPI/RPTimer/RPWatchdog and their nested
// helpers are constructed by both rp2040.ts and rp2350.ts, but cts2c's class emission
// unconditionally resolves ChipType to RP2350 — so `this.rpchip.<field>` inside any of
// them would read RP2350's field offsets out of memory that might actually be laid out
// as RP2040. Appends an RP2040__-mangled clone of each affected class before cts2c.js
// sees them; the original declaration is untouched and keeps representing RP2350.
//
// Passed to cts2c.js as `--shadow-dir`, not as substituted file paths: cts2c.js's own
// type-collection pass (collectTypes/preRegisterTypes) always rediscovers every file by
// walking src/ directly from disk, independent of the CLI file list, so a class defined
// only under a path outside src/ would never be discovered at all. --shadow-dir instead
// redirects what CONTENT is read for a given (still real, still src/-rooted) path.
const monoDir = join(OUT_DIR, 'mono');
mkdirSync(monoDir, { recursive: true });
const monomorphized = monomorphizeChipClasses(inputFiles);
if (monomorphized.size > 0) {
  console.log(`── monomorphizing ${monomorphized.size} chip-shared peripheral file(s) ──`);
  for (const [origPath, content] of monomorphized) {
    writeFileSync(join(monoDir, basename(origPath)), content);
  }
}
// .h, not .c: every emitted function is `static`, so consumers #include it, not link it.
const cFile = join(OUT_DIR, 'rp2350js-c.h');
const oFile = join(OUT_DIR, `${label}.o`);
const manifestFile = join(OUT_DIR, `${label}.manifest.txt`);
const gccLogFile = join(OUT_DIR, `${label}.gcc.log`);
const todoLogFile = join(OUT_DIR, `${label}.todo.log`);

writeFileSync(manifestFile, inputFiles.map((f) => relative(ROOT, f)).join('\n') + '\n');

console.log(`── cts2c: transpiling ${inputFiles.length} file(s) [${label}] ──`);
let cts2cOk = true;
try {
  execFileSync(
    'node',
    [
      join(ROOT, 'cts2c', 'cts2c.js'),
      ...inputFiles,
      '-o',
      cFile,
      ...(monomorphized.size > 0 ? ['--shadow-dir', monoDir] : []),
    ],
    {
      cwd: ROOT,
      stdio: 'inherit',
    }
  );
} catch (e) {
  cts2cOk = false;
  console.error(`cts2c.js failed: ${e.message}`);
}

if (!cts2cOk) process.exit(1);

// cts2c.js embeds "/* TODO: ... */" markers in the generated C wherever it had to stub
// something out (untyped fields, unsupported dispatch, unhandled node types, etc). Some
// of these compile clean but are silently wrong (e.g. `(0) /* TODO: .length */`), so gcc's
// error count alone understates how much is unhandled — surface them separately.
const cSource = readFileSync(cFile, 'utf8');
const cLines = cSource.split('\n');
// cts2c.js appends " [src/foo.ts:123: <original line>]" to each TODO comment when it
// can resolve source location — pull that out separately from the TODO's own text.
const SOURCE_LOC_RE = /\s*\[([^\[\]]+?):(\d+): (.*)\]$/;
const todoHits = [];
cLines.forEach((line, i) => {
  const m = line.match(/\/\* TODO:.*?\*\//g);
  if (m) {
    for (const hit of m) {
      const inner = hit.replace(/^\/\*\s*/, '').replace(/\s*\*\/$/, '');
      const locMatch = inner.match(SOURCE_LOC_RE);
      const bodyText = locMatch ? inner.slice(0, locMatch.index).trim() : inner.trim();
      const source = locMatch
        ? { file: locMatch[1], line: Number(locMatch[2]), text: locMatch[3] }
        : null;
      todoHits.push({ cLine: i + 1, text: hit, bodyText, source });
    }
  }
});
writeFileSync(
  todoLogFile,
  todoHits
    .map((h) =>
      h.source
        ? `${relative(ROOT, cFile)}:${h.cLine}: ${h.bodyText}  <-  ${h.source.file}:${
            h.source.line
          }: ${h.source.text}`
        : `${relative(ROOT, cFile)}:${h.cLine}: ${h.text}`
    )
    .join('\n') + (todoHits.length ? '\n' : '')
);

// Known cts2c.js TODO shapes, most-specific first, mapped to a human label.
// (Keep in sync with the `/* TODO: ... */` emit sites in cts2c.js if new ones are added.)
const TODO_PATTERNS = [
  [/^\.[\w$]+\s*=$/, 'uninitialized struct field (ctor param had no resolvable type)'],
  [/^2D array /, 'unsupported 2D array declaration'],
  [/^stubbed: uses unsupported JS$/, 'method body stubbed (unsupported JS construct)'],
  [/^stubbed$/, 'function/method body stubbed (no implementation emitted)'],
  [/^dynamic case /, 'switch case with non-constant expression'],
  [/^\.length$/, '.length on untyped/unresolved value'],
  [/^this\.length$/, 'this.length on untyped self'],
  [/^iface\.[\w$]+\[idx\]$/, 'interface field array-index access (unresolved)'],
  [/^iface\.[\w$]+\.[\w$]+\[idx\]$/, 'interface nested field array-index access (unresolved)'],
  [/^iface\.[\w$]+$/, 'interface field/method access (unresolved dispatch)'],
  [/^chained /, 'stub propagated through chained property access'],
  [/^iface assign$/, 'assignment through unresolved interface field'],
  [/^super\(\)$/, 'super() constructor call'],
  [/^Math\.\w+$/, 'unsupported Math.* method'],
  [/^console\.\w+$/, 'console.* call'],
  [/^log$/, 'logging call'],
  [/^String\.fromCharCode$/, 'String.fromCharCode'],
  [/^\.set\(\)$/, 'TypedArray .set()'],
  [/^(subarray|slice)$/, 'TypedArray .subarray()/.slice()'],
  [/^indexOf$/, 'Array/String .indexOf()'],
  [/^push$/, 'Array .push()'],
  [/^dispatch \w+$/, 'unresolved method dispatch by name'],
  [/^new \w+\(\)$/, 'unsupported constructor call (new X())'],
  [/^array literal$/, 'array literal expression'],
  [/^template$/, 'template literal expression'],
  [/^not implemented$/, 'vtable slot with no implementation'],
];

function classifyTodo(bodyText) {
  const inner = bodyText.replace(/^TODO:\s*/, '').trim();
  for (const [re, label] of TODO_PATTERNS) {
    if (re.test(inner)) return label;
  }
  return `other: ${inner}`;
}

function summarizeTodos(hits) {
  const counts = new Map();
  for (const { bodyText } of hits) {
    const key = classifyTodo(bodyText);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]);
}
const todoGroups = summarizeTodos(todoHits);

console.log(`── gcc ${gccArgs.join(' ')} -x c -c ${relative(ROOT, cFile)} ──`);
// -x c: gcc would treat a .h input as a header and emit a precompiled header, not an object.
const gcc = spawnSync('gcc', [...gccArgs, '-x', 'c', '-c', cFile, '-o', oFile], {
  encoding: 'utf8',
});
const gccOutput = (gcc.stdout || '') + (gcc.stderr || '');
writeFileSync(gccLogFile, gccOutput);

const errorLines = gccOutput.split('\n').filter((l) => / error: /.test(l));
const warningLines = gccOutput.split('\n').filter((l) => / warning: /.test(l));

function summarizeByMessage(lines, re) {
  const counts = new Map();
  for (const line of lines) {
    const m = line.match(re);
    if (!m) continue;
    const key = m[1].replace(/['`][^'`]*['`]/g, '<x>').trim();
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]);
}

const errorGroups = summarizeByMessage(errorLines, / error: (.+)$/);
const warningGroups = summarizeByMessage(warningLines, / warning: (.+?)(?:\s*\[-W|$)/);

console.log('');
console.log(`═══ Summary [${label}] ═══`);
console.log(`Files transpiled : ${inputFiles.length}`);
console.log(
  `C output         : ${relative(ROOT, cFile)} (${
    gcc.status === null ? 'n/a' : 'compiled attempt'
  })`
);
console.log(`Errors           : ${errorLines.length}`);
console.log(`Warnings         : ${warningLines.length}`);
console.log(
  `TODO stubs       : ${todoHits.length} (semantic gaps cts2c couldn't translate — may compile clean)`
);

if (todoGroups.length) {
  console.log('');
  console.log('Top TODO categories (from generated C, not gcc):');
  for (const [msg, count] of todoGroups.slice(0, 15)) {
    console.log(`  ${String(count).padStart(4)}  ${msg}`);
  }
}

if (errorGroups.length) {
  console.log('');
  console.log('Top error categories:');
  for (const [msg, count] of errorGroups.slice(0, 15)) {
    console.log(`  ${String(count).padStart(4)}  ${msg}`);
  }
}

if (warningGroups.length) {
  console.log('');
  console.log('Top warning categories:');
  for (const [msg, count] of warningGroups.slice(0, 10)) {
    console.log(`  ${String(count).padStart(4)}  ${msg}`);
  }
}

console.log('');
console.log(`Manifest : ${relative(ROOT, manifestFile)}`);
console.log(`gcc log  : ${relative(ROOT, gccLogFile)}`);
console.log(`TODO log : ${relative(ROOT, todoLogFile)}`);

process.exit(errorLines.length > 0 ? 1 : 0);
