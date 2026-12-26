import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { chipOfFile, firmwareFromFiles, parseMap } from '../src/firmware-files';
import { SymbolTable, lineMatches } from '../src/chip-view';
import { Session, SessionView, TimelineInfo } from '../src/session';
import { blobSource } from '../src/recording';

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
});
