import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { chipOfFile, firmwareFromFiles, parseMap } from '../src/firmware-files';
import { SymbolTable, lineMatches } from '../src/chip-view';
import { CHIPS, Cosim } from '../src/cosim';
import { MoveUnit, Session, SessionView, TimelineInfo } from '../src/session';
import { MemoryRecording, RecordingWriter, blobSource } from '../src/recording';
import { SAVE_STATE_VERSION } from '../../../../src/utils/save-state';

describe('firmware files', () => {
  it('finds the chip in a file name', () => {
    expect(chipOfFile('cnm64_vic.elf.map')).toBe(1);
    expect(chipOfFile('cnm64_CIA2.hex')).toBe(4);
    expect(chipOfFile('remainder.hex')).toBe(-1);
  });

  it('reads symbols from a linker map', () => {
    const map = [
      ' .text.dropped  0x20000000  0x10 a.o',
      'Linker script and memory map',
      ' .text.startup.main',
      '                0x20000100       0x40 main.c.o',
      '                0x20000100                main',
      ' .bss.addr      0x20001000        0x2 main.c.o',
      ' .debug_info    0x00000000       0x99 main.c.o',
    ].join('\n');
    expect(parseMap(map)).toEqual([
      { address: 0x20000100, size: 0x40, name: 'main' },
      { address: 0x20000100, size: 0, name: 'main' },
      { address: 0x20001000, size: 2, name: 'addr' },
    ]);
  });

  it('says which files are missing', () => {
    expect(() => firmwareFromFiles([{ name: 'cnm64_main.hex', text: '' }])).toThrow(/VIC \(.hex\)/);
  });

  it('notices a listing for other firmware', () => {
    const line = '2000ca1c: 00c36333  or t1,t1,a2';
    expect(lineMatches(line, 0x2000ca1c, 0x6333)).toBe(true);
    expect(lineMatches(line, 0x2000ca1c, 0x4802)).toBe(false);
    expect(lineMatches(line, 0x2000ca1e, 0x00c3)).toBe(false);
    expect(lineMatches(line, 0x2000ca1c, -1)).toBe(true);
  });

  it('names addresses', () => {
    const table = new SymbolTable([
      { address: 0x100, size: 0x10, name: 'f' },
      { address: 0x200, size: 0, name: 'g' },
    ]);
    expect(table.describe(0x100)).toBe('f');
    expect(table.describe(0x104)).toBe('f+0x4');
    expect(table.describe(0x110)).toBe('');
    expect(table.describe(0x208)).toBe('g+0x8');
    expect(table.describe(0)).toBe('');
  });
});

// The firmware is not part of the repository.
const cnmDir = path.join(__dirname, '../../../../../cnm');

describe.skipIf(!fs.existsSync(cnmDir))('Session with the cnm firmware', () => {
  const files = () =>
    fs
      .readdirSync(cnmDir)
      .filter((name) => /\.(hex|map)$/.test(name))
      .map((name) => ({ name, text: fs.readFileSync(path.join(cnmDir, name), 'utf-8') }));

  function open() {
    const seen: { view: SessionView; timeline: TimelineInfo } = {} as never;
    const session = new Session({
      onView: (view) => (seen.view = view),
      onTimeline: (timeline) => (seen.timeline = timeline),
    });
    return { session, seen };
  }

  /** Runs until the timeline has reached `cycles`. */
  async function runTo(session: Session, seen: { timeline: TimelineInfo }, cycles: number) {
    const running = session.run();
    while (seen.timeline.end < cycles) await new Promise((resolve) => setTimeout(resolve, 20));
    await session.pause();
    await running;
  }

  it('records while running, and returns to the same state', async () => {
    const { session, seen } = open();
    await session.openFirmware(firmwareFromFiles(files()));
    expect(seen.view.cycles).toBe(0);
    await runTo(session, seen, 1_300_000);
    expect(seen.timeline.snapshots).toBeGreaterThanOrEqual(4);
    expect(seen.view.running).toBe(false);

    await session.selectChip(1);
    await session.seek(900_000);
    const { view } = seen;
    expect(view.cycles).toBeGreaterThanOrEqual(900_000);
    expect(view.cycles).toBeLessThan(900_100);
    expect(view.lines[view.currentLine].cycles).toBe(view.cycles);
    expect(view.lines.length).toBe(view.currentLine + 1 + 100);

    // Forward and back again, through the lines shown before
    const next = view.lines[view.currentLine + 1].cycles;
    await session.move('step', 1);
    expect(seen.view.cycles).toBe(next);
    await session.move('step', -1);
    expect(seen.view.cycles).toBe(view.cycles);
    expect(seen.view.chip).toEqual(view.chip);
    const plain = (v: SessionView) => v.lines.slice(v.currentLine + 2).map((line) => line.text);
    expect(plain(seen.view)).toEqual(plain(view));

    // The recording continues where it ends, in a new session too
    const { session: second, seen: seen2 } = open();
    await second.openRecording(blobSource(new Blob(await session.exportRecording())));
    await second.selectChip(1);
    await second.seek(900_000);
    expect(seen2.view.chip).toEqual(view.chip);
    const { end, snapshots } = seen2.timeline;
    await runTo(second, seen2, end + 500_000);
    expect(seen2.timeline.snapshots).toBeGreaterThan(snapshots);
    const { session: third, seen: seen3 } = open();
    await third.openRecording(blobSource(new Blob(await second.exportRecording())));
    expect(seen3.timeline.snapshots).toBe(seen2.timeline.snapshots);
    await third.seek(1e9);
    await second.seek(seen3.view.cycles);
    await second.selectChip(0);
    expect(seen3.view.chip).toEqual(seen2.view.chip);
  }, 30_000);

  it('gives up a command when the next one comes', async () => {
    const { session, seen } = open();
    await session.openFirmware(firmwareFromFiles(files()));
    const running = session.run();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await session.seek(0);
    await running;
    expect(seen.view.cycles).toBe(0);
    expect(seen.view.running).toBe(false);
  }, 30_000);

  /** The firmware takes a while to start the C64: let its waiting loop count as bus cycles. */
  async function fastC64(cycles: number) {
    const firmware = firmwareFromFiles(files());
    const cosim = new Cosim(firmware);
    const { runner } = cosim;
    while (cosim.mainCycles < 1_000_000) cosim.step();
    runner.mainCycleStartOff = cosim.main.core0.PC;
    runner.mainCycleStartAt = cosim.mainCycles;
    runner.vicL = 310;
    const memory = new MemoryRecording();
    const writer = new RecordingWriter(memory.sink);
    const { cpuAddrOffset, frameBufferOffset } = firmware;
    const meta = { mainHz: 4e8, intervalCycles: 20_000, cpuAddrOffset, frameBufferOffset };
    await writer.start(
      { ...meta, saveStateVersion: SAVE_STATE_VERSION, chips: CHIPS.map((c) => ({ ...c })) },
      firmware.hex.map((hex) => new TextEncoder().encode(hex))
    );
    const starts: { cycles: number; vicL: number; vicH: number }[] = [];
    const end = cosim.mainCycles + cycles;
    for (let next = 0; cosim.mainCycles < end; ) {
      if (cosim.mainCycles >= next) {
        await writer.writeSnapshot(cosim.mainCycles, cosim.snapshot());
        next = cosim.mainCycles + 20_000;
      }
      const before = runner.cycles6510;
      cosim.step();
      const { vicL, vicH } = runner;
      if (runner.cycles6510 !== before) starts.push({ cycles: cosim.mainCycles, vicL, vicH });
    }
    const opened = open();
    await opened.session.openRecording(memory);
    return { ...opened, starts };
  }

  it('moves by bus cycles and raster lines', async () => {
    const { session, seen, starts } = await fastC64(60_000);
    const lines = starts.filter(({ vicH }) => vicH === 0);
    expect(lines.slice(0, 3).map(({ vicL }) => vicL)).toEqual([311, 0, 1]);
    const check = async (unit: MoveUnit, count: number, target: { cycles: number }) => {
      await session.moveBy(unit, count);
      expect(seen.view.cycles).toBe(target.cycles);
    };
    await session.seek(lines[0].cycles);
    await check('line', 1, lines[1]); // from line 311 to 0
    expect(seen.view.vicL).toBe(0);
    await check('line', -1, lines[0]);
    await check('line', 20, lines[20]);
    await check('line', -15, lines[5]);
    await check('step', 1, { cycles: seen.view.lines[seen.view.currentLine + 1].cycles });
    await check('line', -1, lines[5]);

    const at = starts.indexOf(lines[5]);
    await check('cycle', 10, starts[at + 10]);
    await check('line', -1, lines[5]);
    await check('cycle', -100, starts[at - 100]);
    await session.moveBy('step', 300);
    expect(seen.view.cycles).toBeGreaterThan(starts[at - 100].cycles);
    await check('step', -300, starts[at - 100]);

    const { vicL, vicH } = starts[at + 30];
    const raster = () =>
      session.runUntil(
        (cosim) =>
          cosim.watchArrival(() => cosim.runner.vicL === vicL && cosim.runner.vicH === vicH),
        1e6
      );
    expect(await raster()).toEqual({ end: 'reached', cycles: starts[at + 30].cycles });
    // Already there: on to the next frame, past the end of the recording
    const { end } = seen.timeline;
    expect(await raster()).toMatchObject({ end: 'reached' });
    expect(seen.view.cycles).toBeGreaterThan(end);
    expect(seen.view.cycles6510).toBe(at + 31 + 312 * 63);
    expect(seen.timeline.end).toBe(seen.view.cycles);

    await session.moveBy('frame', 2);
    expect([seen.view.vicL, seen.view.vicH]).toEqual([0, 0]);
    const { cycles6510 } = seen.view;
    await session.move('frame', 1);
    expect(seen.view.cycles6510).toBe(cycles6510 + 312 * 63);
  }, 30_000);

  it('finds the write of a pixel', async () => {
    const { session, seen } = open();
    const firmware = firmwareFromFiles(files());
    await session.openFirmware(firmware);
    await runTo(session, seen, 900_000);
    const end = seen.view.cycles;

    // The start-up code clears the frame buffer.
    const [x, y] = [201, 150];
    const pixel = firmware.frameBufferOffset + y * 400 + x;
    const cosim = new Cosim(firmware);
    const { output } = cosim;
    let now = false;
    for (const bits of [8, 16, 32] as const) {
      const name = `writeUint${bits}` as const;
      const write = output[name].bind(output);
      output[name] = (address, value) => {
        if (address <= pixel && pixel < address + bits / 8) now = true;
        write(address, value);
      };
    }
    let expected = -1;
    while (cosim.mainCycles < end) {
      now = false;
      cosim.step();
      if (now) expected = cosim.mainCycles;
    }

    expect((await session.goToPixelWrite(x, y))?.cycles).toBe(expected);
    expect(seen.view.cycles).toBe(expected);
    await session.seek(100_000); // before the first write
    const { cycles } = seen.view;
    expect(await session.goToPixelWrite(x, y)).toBe(null);
    expect(seen.view.cycles).toBe(cycles);
  }, 30_000);

  it('runs the same with a watch', async () => {
    const cosim = new Cosim(firmwareFromFiles(files()));
    while (cosim.mainCycles < 100_000) cosim.step();
    const start = cosim.snapshot();
    const run = (watch?: ReturnType<Cosim['watchPc']>) => {
      while (cosim.mainCycles < 150_000) {
        cosim.step();
        if (watch) expect(watch.done()).toBe(false);
      }
      watch?.remove();
      return cosim.snapshot().map((part) => Buffer.from(part));
    };
    const plain = run();
    for (const chip of [0, 1, 2]) {
      for (const core of [0, 1]) {
        cosim.restore(start);
        const parts = run(cosim.watchPc(chip, core, 2));
        expect(parts.every((part, i) => part.equals(plain[i]))).toBe(true);
      }
    }
  }, 30_000);
});
