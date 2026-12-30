import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { chipOfFile, firmwareFromFiles, parseMap, stripHomePaths } from '../src/firmware-files';
import { SymbolTable, lineMatches } from '../src/chip-view';
import { CHIPS, Cosim, Watch } from '../src/cosim';
import { MoveUnit, Session, SessionView, TimelineInfo } from '../src/session';
import { MemoryRecording, RecordingReader, RecordingWriter, blobSource } from '../src/recording';
import { SAVE_STATE_VERSION } from '../../../../src/utils/save-state';

describe('firmware files', () => {
  it('finds the chip in a file name', () => {
    expect(chipOfFile('cnm64_vic.elf.map')).toBe(1);
    expect(chipOfFile('cnm64_CIA2.hex')).toBe(4);
    expect(chipOfFile('p64ofloppy-1.hex')).toBe(5);
    expect(chipOfFile('cnm64_sid.hex')).toBe(6);
    expect(chipOfFile('remainder.hex')).toBe(-1);
    expect(chipOfFile('sideways.hex')).toBe(-1);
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

  it('cuts home directories out of listings', () => {
    expect(stripHomePaths('/home/someone/build/a.elf:     file format')).toBe(
      'a.elf:     file format'
    );
    expect(stripHomePaths('20000000: 4006 ands r6, r0 // home/x')).toBe(
      '20000000: 4006 ands r6, r0 // home/x'
    );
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

  it('plays snapshots at their time, then runs on', async () => {
    const { session, seen } = open();
    await session.openFirmware(firmwareFromFiles(files()));
    // Recorded in the page: a snapshot every ms
    await runTo(session, seen, 8_100_000);
    const { end } = seen.timeline;
    await session.seek(0);

    const startedAt = performance.now();
    const views: { ms: number; view: SessionView }[] = [];
    const playing = session.play();
    while (seen.timeline.end < end + 100_000) {
      const { view } = seen;
      const ms = performance.now() - startedAt;
      if (view.playing && view !== views[views.length - 1]?.view) views.push({ ms, view });
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    expect(views.length).toBeGreaterThan(0);
    for (const { ms, view } of views) {
      expect(view.running).toBe(true);
      expect(view.cycles).toBeLessThanOrEqual(ms * 400_000);
    }
    await session.pause();
    await playing;
    expect(seen.view.playing).toBe(false);
    expect(seen.view.cycles).toBeGreaterThan(end);

    // Paused at a snapshot: the next steps are there at once, those before it on the way back
    const { cosim } = session.inspect();
    await session.seek(0);
    const again = session.play();
    while (cosim.mainCycles === 0) await new Promise((resolve) => setTimeout(resolve, 1));
    await session.pause();
    await again;
    const { view } = seen;
    expect(view.lines.length).toBe(100);
    expect(view.lines[0].cycles).toBeGreaterThan(view.cycles);
    await session.move('step', -1);
    expect(seen.view.cycles).toBeLessThan(view.cycles);
    expect(seen.view.currentLine).toBeGreaterThan(10);
    expect(seen.view.lines[seen.view.currentLine + 1].cycles).toBe(view.cycles);
    await session.seek(0);
    await session.seek(view.cycles);
    expect(seen.view.chip).toEqual(view.chip);
  }, 60_000);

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

  it('moves on from where the moves before it arrive', async () => {
    const { session, seen } = open();
    await session.openFirmware(firmwareFromFiles(files()));
    await runTo(session, seen, 1_300_000);
    await session.seek(1_000_000);
    const { lines, currentLine } = seen.view;
    const target = lines[currentLine - 3].cycles;

    await session.seek(100_000);
    void session.seek(1_000_000);
    void session.move('step', -1);
    void session.move('step', -1);
    await session.move('step', -1);
    expect(seen.view.cycles).toBe(target);

    // Paused in the middle of the replay, the steps before the position are not known at first
    await session.seek(410_000);
    const { cosim } = session.inspect();
    const step = cosim.step.bind(cosim);
    let pausing: Promise<void> | null = null;
    cosim.step = () => {
      pausing ??= session.pause();
      return step();
    };
    expect((await session.seekTo(790_000)).end).toBe('interrupted');
    await pausing;
    cosim.step = step;
    const { cycles } = seen.view;
    expect(cycles).toBeGreaterThan(0);
    await session.move('step', -1);
    expect(seen.view.cycles).toBeLessThan(cycles);
    expect(seen.view.cycles).toBeGreaterThan(cycles - 1000);
    await session.move('step', 1);
    expect(seen.view.cycles).toBe(cycles);
  }, 30_000);

  it('ends only the command whose signal is aborted', async () => {
    const { session, seen } = open();
    await session.openFirmware(firmwareFromFiles(files()));
    const controller = new AbortController();
    const first = session.moveBy('step', 20_000);
    const second = session.moveBy('step', 5, controller.signal);
    controller.abort();
    expect((await first).end).toBe('reached');
    expect((await second).end).toBe('interrupted');
    expect(seen.view.cycles).toBe((await first).cycles);
    expect(seen.view.running).toBe(false);
  }, 30_000);

  it('stops where the emulator fails, and can go back', async () => {
    const { session, seen } = open();
    await session.openFirmware(firmwareFromFiles(files()));
    await session.moveBy('step', 1000);
    const { cosim } = session.inspect();
    const step = cosim.step.bind(cosim);
    const failsAt = seen.view.cycles + 50;
    cosim.step = () => {
      if (cosim.mainCycles >= failsAt) throw new Error('Unsupported instruction');
      return step();
    };
    // The failure is among the steps shown after the position
    await session.move('step', 1);
    const { cycles, lines, currentLine } = seen.view;
    expect(cosim.mainCycles).toBe(cycles);
    expect(lines.length).toBeLessThan(currentLine + 1 + 100);

    await session.run();
    expect(seen.view.stop).toEqual({ reason: 'error', message: 'Unsupported instruction' });
    expect(seen.view.running).toBe(false);
    await session.move('step', -1);
    expect(seen.view.stop).toBe(null);
    expect(seen.view.cycles).toBeLessThan(failsAt);
  }, 30_000);

  it('saves during a run, and what follows a file without padding', async () => {
    const { session, seen } = open();
    await session.openFirmware(firmwareFromFiles(files()));
    const running = session.run();
    while (seen.timeline.end < 900_000) await new Promise((resolve) => setTimeout(resolve, 20));
    const whole = new Blob(await session.exportRecording());
    await running;

    const { snapshots, frames } = await RecordingReader.open(blobSource(whole));
    const end = Math.max(...[...snapshots, ...frames].map((entry) => entry.end));
    for (const cut of [end, end - 1, end - 2, end - 3]) {
      const { session: second, seen: seen2 } = open();
      try {
        await second.openRecording(blobSource(whole.slice(0, cut)));
      } catch (error) {
        continue;
      }
      await runTo(second, seen2, seen2.timeline.end + 450_000);
      const { session: third, seen: seen3 } = open();
      await third.openRecording(blobSource(new Blob(await second.exportRecording())));
      expect(seen3.timeline.snapshots).toBe(seen2.timeline.snapshots);
    }
  }, 30_000);

  it('opens what was asked for last', async () => {
    const { session, seen } = open();
    const firmware = firmwareFromFiles(files());
    await session.openFirmware(firmware);
    await runTo(session, seen, 900_000);
    const file = blobSource(new Blob(await session.exportRecording()));
    const { opened } = seen.timeline;
    const slow = {
      size: file.size,
      read: async (offset: number, length: number) => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        return file.read(offset, length);
      },
    };
    const first = session.openRecording(slow);
    await session.openFirmware(firmware);
    await first;
    expect(seen.timeline.opened).toBe(opened + 1);
    expect(seen.timeline.end).toBe(0);
  }, 30_000);

  it.skipIf(!fs.existsSync(path.join(cnmDir, 'cnm64_sid.hex')))(
    'keeps the sound of the SID without gaps',
    async () => {
      const { session, seen } = open();
      await session.openFirmware(firmwareFromFiles(files()));
      expect(seen.timeline.hasChip).toEqual([true, true, true, true, true, false, true]);
      await runTo(session, seen, 500_000);
      const { soundEnd } = seen.timeline;
      expect(soundEnd).toBeGreaterThan(450_000);
      // What is run again is not recorded again.
      await session.seek(200_000);
      await session.seek(450_000);
      expect(seen.timeline.soundEnd).toBe(soundEnd);

      const { session: second, seen: seen2 } = open();
      await second.openRecording(blobSource(new Blob(await session.exportRecording())));
      expect(seen2.timeline.soundEnd).toBe(soundEnd);
      await runTo(second, seen2, 1_000_000);
      const bytes = blobSource(new Blob(await second.exportRecording()));
      const reader = await RecordingReader.open(bytes);
      let next = 0;
      for (let i = 0; i < reader.sounds.length; i++) {
        const { first, samples } = await reader.loadSound(i);
        expect(first).toBe(next);
        next += samples.length;
      }
      expect(next).toBeGreaterThan(105);

      // The same as in one go
      await runTo(session, seen, 1_000_000);
      expect(await second.loadSound(0, 105)).toEqual(await session.loadSound(0, 105));
      expect((await session.loadSound(100, 5))[0]).toBe((await session.loadSound(0, 105))[100]);
    },
    30_000
  );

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
    const { hex, cpuAddrOffset, frameBufferOffset, c64MemoryOffset, typeText } = firmware;
    const offsets = { cpuAddrOffset, frameBufferOffset, c64MemoryOffset, typeText };
    const meta = { mainHz: 4e8, intervalCycles: 20_000, ...offsets };
    await writer.start(
      {
        ...meta,
        saveStateVersion: SAVE_STATE_VERSION,
        chips: hex.map((text, id) => text && { ...CHIPS[id] }),
      },
      hex.map((hex) => hex && new TextEncoder().encode(hex))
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

    // To before the first snapshot of this recording: ends at the first one
    await session.seek(starts[2].cycles);
    expect(await session.moveBy('cycle', -3)).toMatchObject({ end: 'reached' });
    await session.seek(starts[at - 100].cycles);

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

    // Not from VIC
    const write = await session.goToPixelWrite(x, y);
    expect(write).toMatchObject({ cycles: expected, storedAt: expected, chipId: 2 });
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
    const run = (watch?: Watch, quiet = true) => {
      while (cosim.mainCycles < 150_000) {
        cosim.step();
        if (watch?.done()) expect(quiet).toBe(false);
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
    cosim.restore(start);
    const parts = run(cosim.watchPixel(200, 150), false);
    expect(parts.every((part, i) => part.equals(plain[i]))).toBe(true);
  }, 30_000);
});

const bootRecording = path.join(os.homedir(), 'cnm_snapshots/boot-1.2s-v3.cnmrec');

describe.skipIf(!fs.existsSync(bootRecording))('Session with the C64 start', () => {
  it('finds the changes of the lines to the drive', async () => {
    const session = new Session({ onView: () => undefined, onTimeline: () => undefined });
    await session.openRecording(blobSource(new Blob([fs.readFileSync(bootRecording)])));
    const { cosim } = session.inspect();
    const go = async (direction: 1 | -1) => {
      const { end, cycles } = await session.goToLineChange(direction);
      return { end, cycles, count: cosim.runner.lineChanges };
    };
    expect(await go(-1)).toEqual({ end: 'limit', cycles: 0, count: 0 });
    const first = await go(1);
    expect(first).toMatchObject({ end: 'reached', count: 1 });
    const second = await go(1);
    expect(second).toMatchObject({ end: 'reached', count: 2 });
    // One step earlier, it had not happened.
    await session.moveBy('step', -1);
    expect(cosim.runner.lineChanges).toBe(1);
    expect(await go(1)).toEqual(second);
    await session.moveBy('step', 5);
    expect(await go(-1)).toEqual(second);
    expect(await go(-1)).toEqual(first);
    expect((await go(-1)).end).toBe('limit');
    expect(cosim.mainCycles).toBe(first.cycles);
  }, 30_000);

  it('finds where VIC output a pixel', async () => {
    const session = new Session({ onView: () => undefined, onTimeline: () => undefined });
    await session.openRecording(blobSource(new Blob([fs.readFileSync(bootRecording)])));
    const { cosim } = session.inspect();

    /** Colours by the 4 bits that VIC sent for them. */
    const colours = new Map<number, number>();
    const check = async (from: number, x: number, y: number) => {
      await session.seek(from);
      const write = await session.goToPixelWrite(x, y);
      if (!write) throw new Error('No write found');
      expect(write.chipId).toBe(1);
      expect(cosim.mainCycles).toBe(write.cycles);
      expect(write.storedAt - write.cycles).toBeGreaterThan(0);
      expect(write.storedAt - write.cycles).toBeLessThan(1000);
      // The word was just put into the FIFO. The PIO sends its low byte first, and OUTPUT shifts
      // in from the right: its last byte has the first pixels, the left one in the upper half.
      const { items } = cosim.vic.pio[1].machines[1].txFIFO;
      const word = items[items.length - 1];
      const group = 3 - ((x & 7) >> 1);
      const bits = (word >>> (group * 8 + (x & 1 ? 0 : 4))) & 15;
      await session.seek(write.storedAt);
      const colour = cosim.readFrameBuffer()[y * 400 + x];
      expect(colours.get(bits) ?? colour).toBe(colour);
      colours.set(bits, colour);
      return write;
    };

    // Below "READY.", in the border, and all pixels of a word with the end of a letter
    await check(399_700_000, 200, 90);
    await check(399_700_000, 20, 90);
    for (let x = 64; x < 72; x++) await check(399_480_000, x, 84);
    expect(colours.size).toBe(2);
    expect(new Set(colours.values()).size).toBe(2);

    // On its way at a snapshot
    const { cycles, storedAt } = await check(399_480_000, 68, 84);
    const { file, live } = session['loaded'] as unknown as {
      file: RecordingReader;
      live: { reader: RecordingReader };
    };
    expect(live.reader.snapshots).toEqual([]);
    await session.seek((cycles + storedAt) / 2);
    const inBetween = { mainCycles: cosim.mainCycles, parts: cosim.snapshot() };
    const after = file.findSnapshot(cycles) + 1;
    file.snapshots.splice(after, 0, { ...file.snapshots[after], mainCycles: inBetween.mainCycles });
    const load = file.loadSnapshot.bind(file);
    file.loadSnapshot = async (index) =>
      index === after ? inBetween : load(index > after ? index - 1 : index);
    await session.seek(storedAt + 2000);
    expect(await session.goToPixelWrite(68, 84)).toMatchObject({ cycles, storedAt, chipId: 1 });
  }, 120_000);
});
