/**
 * Reads and writes cnm recordings; FORMAT.md describes the format. Runs in browsers, workers and
 * Node >= 18, so it uses only web APIs.
 */

const MAGIC = 'CNMREC\0\0';
const VERSION = 4;
const OLDEST_VERSION = 2; // without `lineDelays` and `floppyClock`
const FILE_HEADER_SIZE = 16;
const CHUNK_HEADER_SIZE = 8;
const TAIL_SIZE = CHUNK_HEADER_SIZE + 8;
const INDEX_ENTRY_SIZE = 24;
const SNAP_HEADER_SIZE = 48;
const FRAM_HEADER_SIZE = 16;
const AUDI_HEADER_SIZE = 16;
/** Minimum size of the reads that look for chunk headers. */
const READ_AHEAD = 65536;

/** Runner state, then the states of the chips; the one of a missing chip is empty. */
export const PART_COUNT = 8;

/** Samples per second of the sound. */
export const SOUND_RATE = 44100;

export interface RecordingChip {
  name: string;
  type: string;
  /** null to start through the boot ROM. */
  entryPc: number | null;
  hexSize: number;
  hexCrc32: number;
}

export interface RecordingMeta {
  saveStateVersion: number;
  mainHz: number;
  intervalCycles: number;
  cpuAddrOffset: number;
  frameBufferOffset: number;
  c64MemoryOffset: number;
  /** What the runner types when the C64 waits for input. */
  typeText: string;
  /** Cycles that edges on the lines to the drive need; missing in version 2, which had none. */
  lineDelays?: { fall: number; rise: number; inverter: number };
  /** Cycles of the floppy in 400 cycles of MAIN; missing in version 2, which had 400. */
  floppyClock?: number;
  /** By chip number; null for a missing one. Missing ones at the end can be left out. */
  chips: (RecordingChip | null)[];
}

/** What the caller of the writer provides; it computes the size and CRC of the hex files itself. */
export type RecordingWriterMeta = Omit<RecordingMeta, 'chips'> & {
  chips: (Omit<RecordingChip, 'hexSize' | 'hexCrc32'> | null)[];
};

export interface RecordingSymbol {
  address: number;
  /** 0 if unknown. */
  size: number;
  name: string;
}

export interface RecordingEnd {
  mainCycles: number;
  reason: 'finished' | 'interrupted' | 'quit' | 'error';
  message: string;
}

/** Position of a SNAP, FRAM or AUDI chunk in the file. */
export interface RecordingEntry {
  mainCycles: number;
  /** SNAP: bit n set if part n is stored as XOR. 0 for the others. */
  mask: number;
  offset: number;
  /** End of the byte range that holds the chunk; may include padding and skipped chunks. */
  end: number;
}

export interface RecordingSnapshot {
  mainCycles: number;
  /** Runner state, then the chip states. Shared with the reader's cache: don't modify them. */
  parts: Uint8Array[];
}

export interface RecordingFrame {
  mainCycles: number;
  width: number;
  height: number;
  /** RGB332, row by row. */
  pixels: Uint8Array;
}

export interface RecordingSound {
  /** The number of the first sample. Sample n starts n / SOUND_RATE seconds after power-on. */
  first: number;
  samples: Int16Array;
}

/** Random access to the bytes of a file. `read` is only called for ranges inside the file. */
export interface RecordingSource {
  readonly size: number;
  read(offset: number, length: number): Promise<Uint8Array>;
  /** The same bytes without reading them now, if the source can do that. */
  slice?(offset: number, length: number): Blob;
}

export type RecordingSink = (bytes: Uint8Array) => void | Promise<void>;

export function bytesSource(bytes: Uint8Array): RecordingSource {
  return {
    size: bytes.length,
    read: async (offset, length) => bytes.subarray(offset, offset + length),
  };
}

/** For a Blob or File. */
export function blobSource(blob: Blob): RecordingSource {
  return {
    size: blob.size,
    read: async (offset, length) => {
      try {
        return new Uint8Array(await blob.slice(offset, offset + length).arrayBuffer());
      } catch (error) {
        // Browsers refuse to read a file that is not the same as when it was chosen.
        throw new Error("Can't read the recording. If the file has changed, open it again.");
      }
    },
    slice: (offset, length) => blob.slice(offset, offset + length),
  };
}

/** Collects what a writer produces and lets a reader use it at the same time. */
export class MemoryRecording implements RecordingSource {
  readonly pieces: Uint8Array[] = [];
  private readonly offsets: number[] = [];
  size = 0;

  readonly sink: RecordingSink = (bytes) => {
    this.pieces.push(bytes);
    this.offsets.push(this.size);
    this.size += bytes.length;
  };

  async read(offset: number, length: number): Promise<Uint8Array> {
    const result = new Uint8Array(length);
    let low = 0;
    let high = this.offsets.length;
    while (high - low > 1) {
      const middle = (low + high) >>> 1;
      if (this.offsets[middle] <= offset) low = middle;
      else high = middle;
    }
    for (let done = 0; done < length; low++) {
      const start = offset + done - this.offsets[low];
      const part = this.pieces[low].subarray(start, start + length - done);
      result.set(part, done);
      done += part.length;
    }
    return result;
  }
}

/** Index of the last item at or before `mainCycles`, -1 if there is none. */
export function findAtOrBefore(
  items: readonly { mainCycles: number }[],
  mainCycles: number
): number {
  let low = 0;
  let high = items.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (items[middle].mainCycles <= mainCycles) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  return low - 1;
}

const crcTable = new Uint32Array(256).map((_, n) => {
  for (let bit = 0; bit < 8; bit++) {
    n = n & 1 ? (n >>> 1) ^ 0xedb88320 : n >>> 1;
  }
  return n;
});

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = crcTable[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return ~crc >>> 0;
}

function corrupt(what: string): Error {
  return new Error(`Corrupt recording: ${what}`);
}

/** More than any chunk needs. */
const MAX_INFLATED = 64 * 1024 * 1024;

async function deflate(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes as BlobPart]).stream();
  const packed = stream.pipeThrough(new CompressionStream('deflate'));
  return new Uint8Array(await new Response(packed).arrayBuffer());
}

/** A small file can claim to hold gigabytes: gives up beyond `limit`. */
async function inflate(bytes: Uint8Array, what: string, limit = MAX_INFLATED): Promise<Uint8Array> {
  const stream = new Blob([bytes as BlobPart]).stream();
  const reader = stream.pipeThrough(new DecompressionStream('deflate')).getReader();
  const pieces: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read().catch(() => {
      throw corrupt(`cannot decompress ${what}`);
    });
    if (done) return concat(pieces);
    pieces.push(value);
    size += value.length;
    if (size > Math.min(limit, MAX_INFLATED)) {
      void reader.cancel().catch(() => undefined);
      throw corrupt(`${what} is larger than expected`);
    }
  }
}

function encodeText(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function decodeText(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);
}

function parseJson<T>(bytes: Uint8Array, what: string): T {
  try {
    return JSON.parse(decodeText(bytes));
  } catch (error) {
    throw corrupt(`${what} is not valid JSON`);
  }
}

function viewOf(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function asciiAt(bytes: Uint8Array, offset: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(offset, offset + length));
}

function xorInto(target: Uint8Array, other: Uint8Array) {
  let i = 0;
  // Whole words where possible: a snapshot has about 2 MB.
  if (((target.byteOffset | other.byteOffset) & 3) === 0) {
    const words = target.length >>> 2;
    const targetWords = new Uint32Array(target.buffer, target.byteOffset, words);
    const otherWords = new Uint32Array(other.buffer, other.byteOffset, words);
    for (let n = 0; n < words; n++) {
      targetWords[n] ^= otherWords[n];
    }
    i = words * 4;
  }
  for (; i < target.length; i++) {
    target[i] ^= other[i];
  }
}

function concat(pieces: Uint8Array[]): Uint8Array {
  const result = new Uint8Array(pieces.reduce((sum, piece) => sum + piece.length, 0));
  let offset = 0;
  for (const piece of pieces) {
    result.set(piece, offset);
    offset += piece.length;
  }
  return result;
}

/** Splits `bytes` into adjacent views of the given sizes. */
function split(bytes: Uint8Array, sizes: number[]): Uint8Array[] {
  let offset = 0;
  return sizes.map((size) => bytes.subarray(offset, (offset += size)));
}

interface ByteRange {
  offset: number;
  data: Uint8Array;
}

/** Checks ranges and answers reads from data fetched earlier, to keep requests few. */
class CachedSource {
  private head: ByteRange = { offset: 0, data: new Uint8Array(0) };
  private window: ByteRange = this.head;

  constructor(private readonly source: RecordingSource) {}

  get size() {
    return this.source.size;
  }

  async read(offset: number, length: number): Promise<Uint8Array> {
    const cached = this.find(offset, length);
    if (cached) {
      return cached;
    }
    if (offset < 0 || offset + length > this.size) {
      throw corrupt(`bytes ${offset} to ${offset + length} are outside the file`);
    }
    const data = await this.source.read(offset, length);
    if (data.length !== length) {
      throw new Error(`Cannot read recording: got ${data.length} of ${length} bytes at ${offset}`);
    }
    return data;
  }

  /** Like `read`, but fetches at least READ_AHEAD bytes and keeps them until the next such fetch. */
  async readAhead(offset: number, length: number): Promise<Uint8Array> {
    if (!this.find(offset, length)) {
      const fetched = Math.min(Math.max(length, READ_AHEAD), this.size - offset);
      this.window = { offset, data: await this.read(offset, fetched) };
    }
    return this.read(offset, length);
  }

  /** Fetches the start of the file and keeps it. */
  async keepHead(length: number) {
    this.head = { offset: 0, data: await this.read(0, length) };
  }

  private find(offset: number, length: number): Uint8Array | null {
    for (const { offset: start, data } of [this.head, this.window]) {
      if (offset >= start && offset + length <= start + data.length) {
        return data.subarray(offset - start, offset - start + length);
      }
    }
    return null;
  }
}

/** Returns the payload of the chunk at the start of `bytes`. */
function chunkPayload(bytes: Uint8Array, type: string): Uint8Array {
  const found = bytes.length < CHUNK_HEADER_SIZE ? 'nothing' : asciiAt(bytes, 0, 4);
  if (found !== type) {
    throw corrupt(`expected a ${type} chunk, found ${found}`);
  }
  const end = CHUNK_HEADER_SIZE + viewOf(bytes).getUint32(4, true);
  if (end > bytes.length) {
    throw corrupt(`${type} chunk is too long`);
  }
  return bytes.subarray(CHUNK_HEADER_SIZE, end);
}

async function decodeSnapshot(
  payload: Uint8Array,
  previous: RecordingSnapshot | null
): Promise<RecordingSnapshot> {
  if (payload.length < SNAP_HEADER_SIZE) {
    throw corrupt('SNAP chunk is too short');
  }
  const view = viewOf(payload);
  const mainCycles = view.getFloat64(0, true);
  const mask = view.getUint32(8, true);
  const what = `the snapshot at cycle ${mainCycles}`;
  const sizes: number[] = [];
  for (let n = 0; n < PART_COUNT; n++) {
    sizes.push(view.getUint32(16 + 4 * n, true));
  }
  const total = sizes.reduce((sum, size) => sum + size, 0);
  const data = await inflate(payload.subarray(SNAP_HEADER_SIZE), what, total);
  if (data.length !== total || mask >>> PART_COUNT !== 0) {
    throw corrupt(`bad header of ${what}`);
  }
  const parts = split(data, sizes);
  parts.forEach((part, n) => {
    if (mask & (1 << n)) {
      if (!previous || previous.parts[n].length !== part.length) {
        throw corrupt(`${what} doesn't fit the one before it`);
      }
      xorInto(part, previous.parts[n]);
    }
  });
  return { mainCycles, parts };
}

export class RecordingReader {
  /** In time order. */
  readonly snapshots: RecordingEntry[] = [];
  readonly sounds: RecordingEntry[] = [];
  /** In time order. */
  readonly frames: RecordingEntry[] = [];
  meta!: RecordingMeta;
  /** null if the recorder was killed. */
  end: RecordingEnd | null = null;

  private readonly source: CachedSource;
  /** Chunks other than SNAP and FRAM, by type and (if it has one) chip number. */
  private readonly chunks = new Map<string, { offset: number; end: number }>();
  private last: { index: number; snapshot: RecordingSnapshot } | null = null;
  /** Up to here the file has been walked; only for files without an index. */
  private walked = FILE_HEADER_SIZE;

  private constructor(source: RecordingSource) {
    this.source = new CachedSource(source);
  }

  static async open(source: RecordingSource): Promise<RecordingReader> {
    const reader = new RecordingReader(source);
    await reader.readStructure();
    return reader;
  }

  /** Finds the chunks added since the last call, for a recording that is still being written. */
  async refresh() {
    this.walked = await this.walk(this.walked, this.source.size);
  }

  /** Intel HEX text of a chip's firmware. */
  async firmware(chip: number): Promise<string> {
    const expected = this.meta.chips[chip];
    const hex = await this.chipData('FIRM', chip);
    if (!expected || !hex) {
      throw new Error(`Recording has no firmware for chip ${chip}`);
    }
    if (hex.length !== expected.hexSize || crc32(hex) !== expected.hexCrc32) {
      throw corrupt(`firmware of chip ${chip} (${expected.name}) has a wrong size or CRC`);
    }
    return decodeText(hex);
  }

  /** Empty if the recording has no symbols for the chip. */
  async symbols(chip: number): Promise<RecordingSymbol[]> {
    const data = await this.chipData('SYMS', chip);
    const lines = data ? decodeText(data).split('\n') : [];
    return lines
      .filter((line) => line !== '')
      .map((line) => {
        const match = /^([0-9a-f]+) ([0-9a-f]+) (.+)$/i.exec(line);
        if (!match) {
          throw corrupt(`bad symbol line "${line}" for chip ${chip}`);
        }
        return { address: parseInt(match[1], 16), size: parseInt(match[2], 16), name: match[3] };
      });
  }

  /** null if the recording has no listing for the chip. */
  async disassembly(chip: number): Promise<string | null> {
    const data = await this.chipData('DISA', chip);
    return data && decodeText(data);
  }

  /** Index of the snapshot at or before `mainCycles`, -1 if there is none. */
  findSnapshot(mainCycles: number): number {
    return findAtOrBefore(this.snapshots, mainCycles);
  }

  /** How many stored snapshots loadSnapshot() has to decode for this one. */
  snapshotCost(index: number): number {
    let first = index;
    while (first > 0 && first !== this.last?.index && this.snapshots[first].mask !== 0) first--;
    return first === this.last?.index ? index - first : index - first + 1;
  }

  async loadSnapshot(index: number): Promise<RecordingSnapshot> {
    if (!this.snapshots[index]) {
      throw new RangeError(`Recording has no snapshot ${index}`);
    }
    const last = this.last;
    if (last && last.index === index) {
      return last.snapshot;
    }
    let first = index;
    let snapshot: RecordingSnapshot | null = null;
    while (this.snapshots[first].mask !== 0 && !snapshot) {
      if (last && last.index === first - 1) {
        snapshot = last.snapshot;
      } else if (first === 0) {
        throw corrupt('the first snapshot is not a full one');
      } else {
        first--;
      }
    }
    // One read for the whole run of deltas: they are next to each other in the file.
    const start = this.snapshots[first].offset;
    const bytes = await this.source.read(start, this.snapshots[index].end - start);
    for (let i = first; i <= index; i++) {
      const { offset, end } = this.snapshots[i];
      const payload = chunkPayload(bytes.subarray(offset - start, end - start), 'SNAP');
      snapshot = await decodeSnapshot(payload, snapshot);
    }
    this.last = { index, snapshot: snapshot! };
    return snapshot!;
  }

  async loadFrame(index: number): Promise<RecordingFrame> {
    const entry = this.frames[index];
    if (!entry) {
      throw new RangeError(`Recording has no frame ${index}`);
    }
    const payload = await this.readChunk(entry, 'FRAM');
    if (payload.length < FRAM_HEADER_SIZE) {
      throw corrupt('FRAM chunk is too short');
    }
    const view = viewOf(payload);
    const width = view.getUint32(8, true);
    const height = view.getUint32(12, true);
    const pixels = await inflate(
      payload.subarray(FRAM_HEADER_SIZE),
      `frame ${index}`,
      width * height
    );
    if (pixels.length !== width * height) {
      throw corrupt(`frame ${index} doesn't have ${width}x${height} pixels`);
    }
    return { mainCycles: view.getFloat64(0, true), width, height, pixels };
  }

  async loadSound(index: number): Promise<RecordingSound> {
    const entry = this.sounds[index];
    if (!entry) {
      throw new RangeError(`Recording has no sound ${index}`);
    }
    const payload = await this.readChunk(entry, 'AUDI');
    if (payload.length < AUDI_HEADER_SIZE) {
      throw corrupt('AUDI chunk is too short');
    }
    const view = viewOf(payload);
    if (view.getUint32(12, true) !== SOUND_RATE) {
      throw corrupt(`sound ${index} doesn't have ${SOUND_RATE} samples per second`);
    }
    const data = viewOf(await inflate(payload.subarray(AUDI_HEADER_SIZE), `sound ${index}`));
    const samples = new Int16Array(data.byteLength >> 1);
    for (let i = 0; i < samples.length; i++) samples[i] = data.getInt16(2 * i, true);
    return { first: view.getUint32(8, true), samples };
  }

  private async readStructure() {
    const { source } = this;
    if (source.size < FILE_HEADER_SIZE) {
      throw new Error('Not a cnm recording: the file is too short');
    }
    const header = await source.readAhead(0, FILE_HEADER_SIZE);
    if (asciiAt(header, 0, MAGIC.length) !== MAGIC) {
      throw new Error('Not a cnm recording');
    }
    const version = viewOf(header).getUint32(8, true);
    if (version < OLDEST_VERSION || version > VERSION) {
      throw new Error(
        `Recording has format version ${version}, only ${OLDEST_VERSION} to ${VERSION} are supported`
      );
    }

    const indexOffset = await this.findIndex();
    if (indexOffset === null) {
      await this.refresh();
    } else {
      await this.readIndexed(indexOffset);
    }

    const meta = this.chunks.get('META');
    if (!meta) {
      throw corrupt('no META chunk');
    }
    this.meta = parseJson(await this.readChunk(meta, 'META'), 'META');
    if (!this.meta || !Array.isArray(this.meta.chips)) {
      throw corrupt('META has no chips');
    }
    const end = this.chunks.get('ENDR');
    if (end) {
      this.end = parseJson(await this.readChunk(end, 'ENDR'), 'ENDR');
    }
  }

  private async findIndex(): Promise<number | null> {
    const { size } = this.source;
    if (size < FILE_HEADER_SIZE + TAIL_SIZE) {
      return null;
    }
    // The index usually is in the same read.
    const start = Math.max(0, size - READ_AHEAD);
    const tail = (await this.source.readAhead(start, size - start)).subarray(-TAIL_SIZE);
    const view = viewOf(tail);
    return asciiAt(tail, 0, 4) === 'TAIL' && view.getUint32(4, true) === 8
      ? view.getFloat64(8, true)
      : null;
  }

  private async readIndexed(indexOffset: number) {
    const { size } = this.source;
    if (!(indexOffset >= FILE_HEADER_SIZE && indexOffset < size)) {
      throw corrupt('TAIL has a bad offset');
    }
    const payload = await this.readChunk({ offset: indexOffset, end: size }, 'INDX');
    const view = viewOf(payload);
    const count = payload.length < 8 ? -1 : view.getUint32(0, true);
    if (payload.length !== 8 + count * INDEX_ENTRY_SIZE) {
      throw corrupt('INDX has a bad size');
    }
    const offsets: number[] = [];
    for (let i = 0; i < count; i++) {
      offsets.push(view.getFloat64(8 + i * INDEX_ENTRY_SIZE + 16, true));
    }
    offsets.push(indexOffset);
    if (offsets.some((offset, i) => !(offset >= (i ? offsets[i - 1] + 1 : FILE_HEADER_SIZE)))) {
      throw corrupt('INDX has bad offsets');
    }

    await this.source.keepHead(offsets[0]);
    await this.walk(FILE_HEADER_SIZE, offsets[0]);
    for (let i = 0; i < count - 1; i++) {
      const at = 8 + i * INDEX_ENTRY_SIZE;
      this.addEntry(asciiAt(payload, at, 4), {
        mainCycles: view.getFloat64(at + 8, true),
        mask: view.getUint32(at + 4, true),
        offset: offsets[i],
        end: offsets[i + 1],
      });
    }
    // The index doesn't list ENDR, which follows the last entry.
    if (count > 0) {
      await this.walk(offsets[count - 1], indexOffset);
    }
  }

  /** Registers the chunks between two offsets. Returns where the next chunk would start. */
  private async walk(offset: number, limit: number): Promise<number> {
    while (offset + CHUNK_HEADER_SIZE <= limit) {
      // Enough for the chunk header and the time and mask of a SNAP.
      const bytes = await this.source.readAhead(offset, Math.min(20, limit - offset));
      const view = viewOf(bytes);
      const type = asciiAt(bytes, 0, 4);
      const size = view.getUint32(4, true);
      const end = offset + CHUNK_HEADER_SIZE + size;
      if (!/^[ -~]{4}$/.test(type)) {
        throw corrupt(`no chunk at offset ${offset}`);
      }
      if (end > limit) {
        if (limit < this.source.size) {
          throw corrupt(`${type} chunk at offset ${offset} is too long`);
        }
        return offset;
      }
      if (type === 'SNAP' || type === 'FRAM' || type === 'AUDI') {
        // The other two headers have the same size.
        if (size < (type === 'SNAP' ? SNAP_HEADER_SIZE : FRAM_HEADER_SIZE)) {
          throw corrupt(`${type} chunk at offset ${offset} is too short`);
        }
        const mask = type === 'SNAP' ? view.getUint32(16, true) : 0;
        this.addEntry(type, { mainCycles: view.getFloat64(8, true), mask, offset, end });
      } else if (type === 'FIRM' || type === 'SYMS' || type === 'DISA') {
        if (size < 4) {
          throw corrupt(`${type} chunk at offset ${offset} is too short`);
        }
        this.chunks.set(type + view.getUint32(8, true), { offset, end });
      } else {
        this.chunks.set(type, { offset, end });
      }
      offset = end + (-size & 3);
    }
    return offset;
  }

  private addEntry(type: string, entry: RecordingEntry) {
    const lists: Record<string, RecordingEntry[] | undefined> = {
      SNAP: this.snapshots,
      FRAM: this.frames,
      AUDI: this.sounds,
    };
    const list = lists[type];
    if (!list) {
      throw corrupt(`INDX lists a ${type} chunk`);
    }
    if (list.length > 0 && !(entry.mainCycles >= list[list.length - 1].mainCycles)) {
      throw corrupt(`${type} chunk at offset ${entry.offset} is not in time order`);
    }
    list.push(entry);
  }

  private async readChunk(range: { offset: number; end: number }, type: string) {
    return chunkPayload(await this.source.read(range.offset, range.end - range.offset), type);
  }

  private async chipData(type: string, chip: number): Promise<Uint8Array | null> {
    const range = this.chunks.get(type + chip);
    if (!range) {
      return null;
    }
    const payload = await this.readChunk(range, type);
    return inflate(payload.subarray(4), `${type} of chip ${chip}`);
  }
}

/**
 * Builds a recording. The sink gets one whole chunk per call, in file order. Wait for each method to
 * finish before calling the next one. The caller's buffers can be reused afterwards.
 */
export class RecordingWriter {
  private offset = 0;
  private readonly index: { type: string; mask: number; mainCycles: number; offset: number }[] = [];
  private previous: Uint8Array[] | null = null;
  private sinceFull = 0;

  /** Every `fullEvery`-th snapshot is a full one; 1 turns deltas off. */
  constructor(private readonly sink: RecordingSink, private readonly fullEvery = 50) {}

  /** Writes everything up to the firmware. `hexFiles` has the bytes of one file per chip, or null. */
  async start(meta: RecordingWriterMeta, hexFiles: (Uint8Array | null)[]) {
    if (hexFiles.length !== meta.chips.length) {
      throw new Error(`Got ${hexFiles.length} hex files for ${meta.chips.length} chips`);
    }
    const chips = meta.chips.map((chip, n) => {
      const hex = hexFiles[n];
      return chip && hex && { ...chip, hexSize: hex.length, hexCrc32: crc32(hex) };
    });
    const header = new Uint8Array(FILE_HEADER_SIZE);
    header.set(encodeText(MAGIC));
    viewOf(header).setUint32(8, VERSION, true);
    await this.emit(header);
    await this.writeChunk('META', encodeText(JSON.stringify({ ...meta, chips })));
    for (let chip = 0; chip < hexFiles.length; chip++) {
      const hex = hexFiles[chip];
      if (hex) await this.writeChipData('FIRM', chip, hex);
    }
  }

  writeSymbols(chip: number, symbols: RecordingSymbol[]): Promise<void> {
    const lines = symbols.map(
      ({ address, size, name }) => `${address.toString(16)} ${size.toString(16)} ${name}\n`
    );
    return this.writeChipData('SYMS', chip, encodeText(lines.join('')));
  }

  writeDisassembly(chip: number, listing: string): Promise<void> {
    return this.writeChipData('DISA', chip, encodeText(listing));
  }

  /** `parts`: runner state, then the chip states cut to their real size. */
  async writeSnapshot(mainCycles: number, parts: Uint8Array[]) {
    if (parts.length !== PART_COUNT) {
      throw new Error(`A snapshot has ${PART_COUNT} parts, got ${parts.length}`);
    }
    const sizes = parts.map((part) => part.length);
    const data = concat(parts);
    const current = split(data.slice(), sizes);
    const { previous } = this;
    let mask = 0;
    if (previous && this.sinceFull < this.fullEvery) {
      split(data, sizes).forEach((part, n) => {
        if (part.length === previous[n].length) {
          xorInto(part, previous[n]);
          mask |= 1 << n;
        }
      });
    }
    this.sinceFull = mask === 0 ? 1 : this.sinceFull + 1;
    this.previous = current;

    const header = new Uint8Array(SNAP_HEADER_SIZE);
    const view = viewOf(header);
    view.setFloat64(0, mainCycles, true);
    view.setUint32(8, mask, true);
    sizes.forEach((size, n) => view.setUint32(16 + 4 * n, size, true));
    await this.writeIndexed('SNAP', mainCycles, mask, header, data);
  }

  /** `pixels`: RGB332, row by row, already reduced to `width` x `height`. */
  async writeFrame(mainCycles: number, width: number, height: number, pixels: Uint8Array) {
    if (pixels.length !== width * height) {
      throw new Error(`Got ${pixels.length} pixels for a ${width}x${height} frame`);
    }
    const header = new Uint8Array(FRAM_HEADER_SIZE);
    const view = viewOf(header);
    view.setFloat64(0, mainCycles, true);
    view.setUint32(8, width, true);
    view.setUint32(12, height, true);
    await this.writeIndexed('FRAM', mainCycles, 0, header, pixels);
  }

  /** `mainCycles` is when the first of the samples starts. */
  async writeSound(mainCycles: number, { first, samples }: RecordingSound) {
    const header = new Uint8Array(AUDI_HEADER_SIZE);
    const view = viewOf(header);
    view.setFloat64(0, mainCycles, true);
    view.setUint32(8, first, true);
    view.setUint32(12, SOUND_RATE, true);
    const data = new Uint8Array(samples.length * 2);
    const dataView = viewOf(data);
    samples.forEach((value, i) => dataView.setInt16(2 * i, value, true));
    await this.writeIndexed('AUDI', mainCycles, 0, header, data);
  }

  async finish(end: RecordingEnd) {
    await this.writeChunk('ENDR', encodeText(JSON.stringify(end)));

    const indexOffset = this.offset;
    const payload = new Uint8Array(8 + this.index.length * INDEX_ENTRY_SIZE);
    const view = viewOf(payload);
    view.setUint32(0, this.index.length, true);
    this.index.forEach(({ type, mask, mainCycles, offset }, i) => {
      const at = 8 + i * INDEX_ENTRY_SIZE;
      payload.set(encodeText(type), at);
      view.setUint32(at + 4, mask, true);
      view.setFloat64(at + 8, mainCycles, true);
      view.setFloat64(at + 16, offset, true);
    });
    await this.writeChunk('INDX', payload);

    const tail = new Uint8Array(8);
    viewOf(tail).setFloat64(0, indexOffset, true);
    await this.writeChunk('TAIL', tail);
  }

  private async writeChipData(type: string, chip: number, data: Uint8Array) {
    const chipNumber = new Uint8Array(4);
    viewOf(chipNumber).setUint32(0, chip, true);
    await this.writeChunk(type, chipNumber, await deflate(data));
  }

  private async writeIndexed(
    type: string,
    mainCycles: number,
    mask: number,
    header: Uint8Array,
    data: Uint8Array
  ) {
    const compressed = await deflate(data);
    this.index.push({ type, mask, mainCycles, offset: this.offset });
    await this.writeChunk(type, header, compressed);
  }

  private writeChunk(type: string, ...payload: Uint8Array[]): Promise<void> {
    const size = payload.reduce((sum, piece) => sum + piece.length, 0);
    const header = new Uint8Array(CHUNK_HEADER_SIZE);
    header.set(encodeText(type));
    viewOf(header).setUint32(4, size, true);
    return this.emit(concat([header, ...payload, new Uint8Array(-size & 3)]));
  }

  private async emit(bytes: Uint8Array) {
    this.offset += bytes.length;
    await this.sink(bytes);
  }
}
