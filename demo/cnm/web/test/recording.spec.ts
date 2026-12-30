import { deflateSync, inflateSync } from 'zlib';
import { describe, expect, it } from 'vitest';
import {
  blobSource,
  bytesSource,
  crc32,
  RecordingReader,
  RecordingSource,
  RecordingWriter,
  RecordingWriterMeta,
} from '../src/recording';

const names = ['MAIN', 'VIC', 'OUTPUT', 'CIA1', 'CIA2'];
const meta: RecordingWriterMeta = {
  saveStateVersion: 15,
  mainHz: 400000000,
  intervalCycles: 1000,
  cpuAddrOffset: 0x20000000,
  frameBufferOffset: 0x20000000,
  c64MemoryOffset: 0x20000000,
  typeText: 'LIST\r',
  chips: names.map((name, n) => ({ name, type: n < 2 ? 'rp2350' : 'rp2040', entryPc: 0x10000100 })),
};
const hexText = (chip: number) => `:0${chip}000001FF\r\n:00000001FF\r\n`;
const latin1 = (text: string) => new Uint8Array(Buffer.from(text, 'latin1'));

function concat(...pieces: (Uint8Array | number[])[]): Uint8Array {
  return new Uint8Array(Buffer.concat(pieces.map((piece) => Buffer.from(piece))));
}

function u32(value: number): Uint8Array {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value, true);
  return bytes;
}

function f64(value: number): Uint8Array {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setFloat64(0, value, true);
  return bytes;
}

function chunk(type: string, ...payload: (Uint8Array | number[])[]): Uint8Array {
  const data = concat(...payload);
  return concat(latin1(type), u32(data.length), data, new Uint8Array(-data.length & 3));
}

/** Eight parts that differ a little per snapshot; part 3 grows by one byte in snapshot 2. */
function makeParts(n: number): Uint8Array[] {
  return [712, 400, 300, n < 2 ? 40 : 41, 0, 64, 8, 16].map((size, part) => {
    const bytes = new Uint8Array(size).map((_, i) => i * 7 + part);
    bytes[(n * 13) % (size || 1)] = 200 + n;
    return bytes;
  });
}

const makePixels = (n: number) => new Uint8Array(12).map((_, i) => i * n);

interface Built {
  bytes: Uint8Array;
  pieces: Uint8Array[];
}

/** Snapshots at 0, 1000, ...; a frame follows snapshots 1, 3, ... */
async function build({ snapshots = 7, fullEvery = 3, finish = true } = {}): Promise<Built> {
  const pieces: Uint8Array[] = [];
  const writer = new RecordingWriter((bytes) => void pieces.push(bytes), fullEvery);
  await writer.start(
    meta,
    names.map((_, n) => latin1(hexText(n)))
  );
  await writer.writeSymbols(0, [
    { address: 0x10000100, size: 0x20, name: 'main' },
    { address: 0x20000000, size: 0, name: 'operator new(unsigned int)' },
  ]);
  await writer.writeDisassembly(1, '10000100 <main>:\n');
  for (let n = 0; n < snapshots; n++) {
    await writer.writeSnapshot(n * 1000, makeParts(n));
    if (n % 2) {
      await writer.writeFrame(n * 1000, 4, 3, makePixels(n));
    }
  }
  if (finish) {
    await writer.finish({ mainCycles: 6500, reason: 'finished', message: '' });
  }
  return { bytes: concat(...pieces), pieces };
}

function countingSource(bytes: Uint8Array) {
  const reads: [number, number][] = [];
  const inner = bytesSource(bytes);
  const source: RecordingSource = {
    size: inner.size,
    read: (offset, length) => {
      reads.push([offset, length]);
      return inner.read(offset, length);
    },
  };
  return { source, reads };
}

const open = (bytes: Uint8Array) => RecordingReader.open(bytesSource(bytes));

async function expectSnapshot(reader: RecordingReader, n: number) {
  const snapshot = await reader.loadSnapshot(n);
  expect(snapshot.mainCycles).toBe(n * 1000);
  expect(snapshot.parts).toEqual(makeParts(n));
}

async function expectAllContent(reader: RecordingReader) {
  expect(reader.snapshots.map((entry) => entry.mainCycles)).toEqual([
    0, 1000, 2000, 3000, 4000, 5000, 6000,
  ]);
  expect(reader.frames.map((entry) => entry.mainCycles)).toEqual([1000, 3000, 5000]);
  for (const n of [0, 1, 2, 3, 4, 5, 6, 5, 2, 6, 6, 0]) {
    await expectSnapshot(reader, n);
  }
  expect(await reader.loadFrame(1)).toEqual({
    mainCycles: 3000,
    width: 4,
    height: 3,
    pixels: makePixels(3),
  });
}

describe('cnm recording', () => {
  it('computes the usual CRC-32', () => {
    expect(crc32(latin1('123456789'))).toBe(0xcbf43926);
  });

  it('round trips', async () => {
    const { bytes } = await build();
    for (const source of [bytesSource(bytes), blobSource(new Blob([bytes as BlobPart]))]) {
      const reader = await RecordingReader.open(source);
      expect(reader.meta).toEqual({
        ...meta,
        chips: meta.chips.map((chip, n) => ({
          ...chip,
          hexSize: hexText(n).length,
          hexCrc32: crc32(latin1(hexText(n))),
        })),
      });
      for (let chip = 0; chip < 5; chip++) {
        expect(await reader.firmware(chip)).toBe(hexText(chip));
      }
      expect(await reader.symbols(0)).toEqual([
        { address: 0x10000100, size: 0x20, name: 'main' },
        { address: 0x20000000, size: 0, name: 'operator new(unsigned int)' },
      ]);
      expect(await reader.symbols(1)).toEqual([]);
      expect(await reader.disassembly(1)).toBe('10000100 <main>:\n');
      expect(await reader.disassembly(0)).toBeNull();
      expect(reader.end).toEqual({ mainCycles: 6500, reason: 'finished', message: '' });
      await expectAllContent(reader);
      await expect(reader.firmware(5)).rejects.toThrow('no firmware for chip 5');
      await expect(reader.loadSnapshot(7)).rejects.toThrow(RangeError);
      await expect(reader.loadFrame(-1)).rejects.toThrow(RangeError);
    }
  });

  it('writes full snapshots at the set distance and whole parts when their size changes', async () => {
    const { bytes } = await build();
    const reader = await open(bytes);
    // Part 3 changes its size in snapshot 2.
    expect(reader.snapshots.map((entry) => entry.mask)).toEqual([0, 255, 247, 0, 255, 255, 0]);
    const full = await open((await build({ fullEvery: 1 })).bytes);
    expect(full.snapshots.every((entry) => entry.mask === 0)).toBe(true);
  });

  it('copies the caller buffers', async () => {
    const pieces: Uint8Array[] = [];
    const writer = new RecordingWriter((bytes) => void pieces.push(bytes));
    await writer.start({ ...meta, chips: [] }, []);
    const parts = makeParts(0);
    for (let n = 0; n < 2; n++) {
      parts.forEach((part, i) => part.set(makeParts(n)[i]));
      await writer.writeSnapshot(n * 1000, parts);
    }
    await expectSnapshot(await open(concat(...pieces)), 1);
  });

  it('finds the snapshot at or before a time', async () => {
    const reader = await open((await build()).bytes);
    expect([-1, 0, 999, 1000, 1001, 6000, 1e12].map((t) => reader.findSnapshot(t))).toEqual([
      -1, 0, 0, 1, 1, 6, 6,
    ]);
  });

  it('works without ENDR, INDX and TAIL', async () => {
    const reader = await open((await build({ finish: false })).bytes);
    expect(reader.end).toBeNull();
    await expectAllContent(reader);
  });

  it('reads the same entries with and without the index', async () => {
    const { bytes } = await build();
    const indexed = await open(bytes);
    const walked = await open(bytes.subarray(0, -16));
    const summary = (reader: RecordingReader) =>
      [...reader.snapshots, ...reader.frames].map(({ mainCycles, mask, offset }) => [
        mainCycles,
        mask,
        offset,
      ]);
    expect(summary(indexed)).toEqual(summary(walked));
    expect(walked.end).toEqual(indexed.end);
  });

  it('keeps everything before the cut in a truncated file', async () => {
    const { bytes, pieces } = await build();
    const chunkEnds: { type: string; start: number; end: number }[] = [];
    let start = 0;
    for (const piece of pieces) {
      const type = Buffer.from(piece.subarray(0, 4)).toString('latin1');
      const size = start ? 8 + new DataView(piece.buffer, piece.byteOffset).getUint32(4, true) : 16;
      chunkEnds.push({ type, start, end: start + size });
      start += piece.length;
    }
    const metaEnd = chunkEnds[1].end;
    for (let size = 0; size < bytes.length; size++) {
      const truncated = open(bytes.subarray(0, size));
      if (size < metaEnd) {
        await expect(truncated).rejects.toThrow(size < 16 ? 'Not a cnm recording' : 'no META');
        continue;
      }
      const reader = await truncated;
      const whole = chunkEnds.filter(({ end }) => end <= size);
      const count = (type: string) => whole.filter((c) => c.type === type).length;
      expect(reader.snapshots.length).toBe(count('SNAP'));
      expect(reader.frames.length).toBe(count('FRAM'));
      expect(reader.end !== null).toBe(count('ENDR') === 1);
      const next = chunkEnds[whole.length];
      if (next && size === next.start + 9 && reader.snapshots.length) {
        await expectSnapshot(reader, reader.snapshots.length - 1);
      }
    }
    const noFirmware = await open(bytes.subarray(0, metaEnd + 20));
    await expect(noFirmware.firmware(0)).rejects.toThrow('no firmware for chip 0');
  });

  it('reads a file that only has firmware', async () => {
    for (const finish of [true, false]) {
      const reader = await open((await build({ snapshots: 0, finish })).bytes);
      expect(await reader.firmware(4)).toBe(hexText(4));
      expect(reader.snapshots).toEqual([]);
      expect(reader.frames).toEqual([]);
      expect(reader.findSnapshot(1000)).toBe(-1);
      expect(reader.end !== null).toBe(finish);
    }
  });

  it('needs few reads when there is an index', async () => {
    const pieces: Uint8Array[] = [];
    const writer = new RecordingWriter((bytes) => void pieces.push(bytes), 10);
    await writer.start({ ...meta, chips: [] }, []);
    let seed = 1;
    const noise = () => new Uint8Array(20000).map(() => (seed = (seed * 48271) % 2147483647));
    for (let n = 0; n < 40; n++) {
      await writer.writeSnapshot(n, [noise(), ...Array(7).fill(new Uint8Array(0))]);
    }
    await writer.finish({ mainCycles: 40, reason: 'quit', message: '' });
    const { source, reads } = countingSource(concat(...pieces));
    const reader = await RecordingReader.open(source);
    expect(reader.snapshots.length).toBe(40);
    expect(reader.end?.reason).toBe('quit');
    expect(reads.length).toBeLessThanOrEqual(3);

    reads.length = 0;
    await reader.loadSnapshot(18);
    expect(reads.length).toBe(1);
    await reader.loadSnapshot(19);
    expect(reads.length).toBe(2);
    expect(reads[1][1]).toBeLessThan(21000);
    await reader.loadSnapshot(19);
    expect(reads.length).toBe(2);
  });

  describe('byte layout', () => {
    const emptyMeta = { ...meta, chips: [] };

    it('of the header, ENDR, INDX and TAIL', async () => {
      const pieces: Uint8Array[] = [];
      const writer = new RecordingWriter((bytes) => void pieces.push(bytes));
      await writer.start(emptyMeta, []);
      await writer.writeFrame(1.5, 2, 1, new Uint8Array([0xe0, 0x03]));
      await writer.finish({ mainCycles: 2, reason: 'quit', message: 'x' });
      const [header, metaChunk, frame, endr, indx, tail] = pieces;
      expect([...header]).toEqual([
        0x43, 0x4e, 0x4d, 0x52, 0x45, 0x43, 0, 0, 4, 0, 0, 0, 0, 0, 0, 0,
      ]);

      const json = JSON.stringify(emptyMeta);
      expect(metaChunk).toEqual(chunk('META', latin1(json)));

      expect([...frame.subarray(0, 4)]).toEqual([0x46, 0x52, 0x41, 0x4d]);
      expect([...frame.subarray(8, 24)]).toEqual([
        0, 0, 0, 0, 0, 0, 0xf8, 0x3f, 2, 0, 0, 0, 1, 0, 0, 0,
      ]);
      const frameSize = new DataView(frame.buffer).getUint32(4, true);
      expect(frame.length).toBe(Math.ceil((8 + frameSize) / 4) * 4);
      expect([...inflateSync(frame.subarray(24, 8 + frameSize))]).toEqual([0xe0, 0x03]);

      // 46 bytes of JSON, so 2 bytes of padding.
      const endJson = '{"mainCycles":2,"reason":"quit","message":"x"}';
      expect(endr).toEqual(
        concat([0x45, 0x4e, 0x44, 0x52, endJson.length, 0, 0, 0], latin1(endJson), [0, 0])
      );

      const frameOffset = header.length + metaChunk.length;
      expect(indx).toEqual(
        concat(
          [0x49, 0x4e, 0x44, 0x58, 32, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0],
          [0x46, 0x52, 0x41, 0x4d, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xf8, 0x3f],
          f64(frameOffset)
        )
      );
      expect(tail).toEqual(
        concat([0x54, 0x41, 0x49, 0x4c, 8, 0, 0, 0], f64(frameOffset + frame.length + endr.length))
      );
    });

    it('of SNAP', async () => {
      const pieces: Uint8Array[] = [];
      const writer = new RecordingWriter((bytes) => void pieces.push(bytes));
      await writer.start(emptyMeta, []);
      const empty = new Uint8Array(0);
      await writer.writeSnapshot(1, [new Uint8Array([1, 2]), ...Array(7).fill(empty)]);
      await writer.writeSnapshot(2, [
        new Uint8Array([1, 3]),
        new Uint8Array([9]),
        ...Array(6).fill(empty),
      ]);
      const [first, second] = pieces.slice(2);
      const sizes = (a: number, b: number) => [a, 0, 0, 0, b, ...Array(27).fill(0)];
      expect([...first.subarray(8, 56)]).toEqual([
        ...[0, 0, 0, 0, 0, 0, 0xf0, 0x3f, 0, 0, 0, 0, 0, 0, 0, 0],
        ...sizes(2, 0),
      ]);
      expect([...inflateSync(first.subarray(56))]).toEqual([1, 2]);
      expect([...second.subarray(8, 56)]).toEqual([
        ...[0, 0, 0, 0, 0, 0, 0, 0x40, 0b11111101, 0, 0, 0, 0, 0, 0, 0],
        ...sizes(2, 1),
      ]);
      expect([...inflateSync(second.subarray(56))]).toEqual([0, 1, 9]);
    });

    it('is read from hand-written bytes', async () => {
      const metaJson = '{"chips":[{"name":"MAIN","hexSize":3,"hexCrc32":891568578}]}';
      const snap = (time: number, mask: number, data: number[]) =>
        chunk(
          'SNAP',
          f64(time),
          u32(mask),
          u32(0),
          u32(data.length),
          new Uint8Array(28),
          deflateSync(new Uint8Array(data))
        );
      const reader = await open(
        concat(
          latin1('CNMREC\0\0'),
          [2, 0, 0, 0, 0, 0, 0, 0],
          chunk('META', latin1(metaJson)),
          // "abc" in a stored deflate block
          chunk(
            'FIRM',
            [0, 0, 0, 0, 0x78, 0x01, 1, 3, 0, 0xfc, 0xff, 0x61, 0x62, 0x63],
            [0x02, 0x4d, 0x01, 0x27]
          ),
          snap(5, 0, [1, 2, 3]),
          snap(6, 1, [0, 0, 7])
        )
      );
      expect(await reader.firmware(0)).toBe('abc');
      expect([...(await reader.loadSnapshot(1)).parts[0]]).toEqual([1, 2, 4]);
    });
  });

  it('skips unknown chunks', async () => {
    const { pieces } = await build({ finish: false });
    const unknown = chunk('XYZW', [1, 2, 3, 4, 5]);
    await expectAllContent(
      await open(concat(pieces[0], ...pieces.slice(1).map((piece) => concat(unknown, piece))))
    );
  });

  it('stores sound', async () => {
    const pieces: Uint8Array[] = [];
    const writer = new RecordingWriter((bytes) => void pieces.push(bytes));
    await writer.start({ ...meta, chips: [] }, []);
    const samples = Int16Array.from([0, -32768, 32767, -2]);
    await writer.writeSnapshot(0, makeParts(0));
    await writer.writeSound(9070.3, { first: 1, samples });
    const unfinished = concat(...pieces);
    await writer.finish({ mainCycles: 5, reason: 'finished', message: '' });
    for (const bytes of [unfinished, concat(...pieces)]) {
      const reader = await open(bytes);
      expect(reader.sounds.map(({ mainCycles }) => mainCycles)).toEqual([9070.3]);
      expect(await reader.loadSound(0)).toEqual({ first: 1, samples });
      expect(reader.snapshots.length).toBe(1);
    }
  });

  it('accepts version 2', async () => {
    const { bytes } = await build({ snapshots: 0 });
    const old = bytes.slice();
    old[8] = 2;
    expect((await open(old)).meta).toEqual((await open(bytes)).meta);
  });

  describe('rejects', () => {
    it('other files and versions', async () => {
      const { bytes } = await build({ snapshots: 0 });
      await expect(open(latin1('something else entirely'))).rejects.toThrow('Not a cnm recording');
      const other = bytes.slice();
      other[8] = 1;
      await expect(open(other)).rejects.toThrow('format version 1');
    });

    it('firmware with a wrong CRC', async () => {
      const { pieces } = await build({ finish: false });
      const firm = chunk('FIRM', u32(1), deflateSync(latin1(hexText(1).replace('1', '2'))));
      const reader = await open(concat(...pieces.slice(0, 3), firm, ...pieces.slice(4)));
      await expect(reader.firmware(1)).rejects.toThrow('chip 1 (VIC) has a wrong size or CRC');
      expect(await reader.firmware(0)).toBe(hexText(0));
    });

    it('damaged compressed data', async () => {
      const { bytes } = await build();
      const { offset, end } = (await open(bytes)).snapshots[1];
      const damaged = bytes.slice();
      damaged.fill(0xff, offset + 60, end - 4);
      const reader = await open(damaged);
      await expect(reader.loadSnapshot(2)).rejects.toThrow('Corrupt recording');
      await expectSnapshot(reader, 0);
      await expectSnapshot(reader, 3);
    });

    it('data that unpacks to more than it should', async () => {
      const { pieces } = await build({ finish: false });
      const symbols = chunk('SYMS', u32(0), deflateSync(new Uint8Array(65 * 1024 * 1024)));
      const reader = await open(concat(...pieces.slice(0, 7), symbols));
      await expect(reader.symbols(0)).rejects.toThrow('SYMS of chip 0 is larger than expected');
    });

    it('a delta without a full snapshot, garbage and a bad index offset', async () => {
      const { bytes, pieces } = await build();
      const isSnap = (piece: Uint8Array) => piece[0] === 0x53 && piece[1] === 0x4e;
      const firstSnap = pieces.findIndex(isSnap);
      const noFull = await open(
        concat(...pieces.slice(0, firstSnap), ...pieces.slice(firstSnap + 1, -3))
      );
      await expect(noFull.loadSnapshot(0)).rejects.toThrow('not a full one');
      await expect(open(concat(...pieces.slice(0, 5), new Uint8Array(64)))).rejects.toThrow(
        'no chunk at offset'
      );
      for (const offset of [0, 24, NaN, 1e15]) {
        const bad = concat(bytes.subarray(0, -8), f64(offset));
        await expect(open(bad)).rejects.toThrow('Corrupt recording');
      }
    });
  });
});
