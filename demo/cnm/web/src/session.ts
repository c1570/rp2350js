/**
 * The debugger behind the page: a timeline of snapshots, a position on it, and the chips at that
 * position. Works on a recording, on firmware alone (the timeline then grows while it runs), and
 * past the end of a recording. Has no DOM dependencies, so it runs in a worker and under Node.
 */
import { Disassembly, parseDisassembly } from '../../../web/src/disasm-cpu';
import { SAVE_STATE_VERSION } from '../../../../src/utils/save-state';
import { ConsoleLogger, LogLevel } from '../../../../src/utils/logging';
import { ChipView, SymbolTable, chipView } from './chip-view';
import { CHIPS, Cosim, CosimStop, FRAME_HEIGHT, FRAME_WIDTH } from './cosim';
import { FirmwareSet } from './firmware-files';
import {
  MemoryRecording,
  RecordingFrame,
  RecordingReader,
  RecordingSnapshot,
  RecordingSource,
  RecordingSymbol,
  RecordingWriter,
  findAtOrBefore,
} from './recording';

const MAIN_HZ = 400_000_000;
const INTERVAL_CYCLES = 400_000;
/** Debug lines kept before the position, and generated after it. */
const LINES_BEFORE = 200;
const LINES_AFTER = 100;
/** Main cycles that hold at least LINES_BEFORE steps in ordinary code. */
const LINES_LEAD = 1200;
/** Time to work before letting other messages in. */
const SLICE_MS = 40;
const RUN_VIEW_MS = 300;

export interface DebugLine {
  /** Position after the step this line shows. */
  cycles: number;
  text: string;
}

export interface SessionView {
  cycles: number;
  running: boolean;
  /** Set where the firmware can't go on. */
  stop: CosimStop | null;
  chipId: number;
  chip: ChipView;
  cycles6510: number;
  addr6510: number;
  vicH: number;
  vicL: number;
  lines: DebugLine[];
  /** Index of the line for the current position, -1 at power-on. */
  currentLine: number;
  /** FRAME_WIDTH x FRAME_HEIGHT, RGB332. */
  picture: Uint8Array;
}

export interface TimelineInfo {
  mainHz: number;
  /** The end of what has been recorded or run so far. */
  end: number;
  snapshots: number;
  frames: number[];
  /** Why the recording ended, if it did because of the firmware. */
  endMessage: string;
  hasListing: boolean[];
}

export type MoveUnit = 'step' | 'cycle6510' | 'frame';

export interface SessionEvents {
  onView(view: SessionView): void;
  onTimeline(timeline: TimelineInfo): void;
}

/** Lets pending messages in; setTimeout would add 4 ms each time. */
function yieldToMessages(): Promise<void> {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      port1.close();
      resolve();
    };
    port2.postMessage(null);
  });
}

interface Loaded {
  firmware: FirmwareSet;
  cosim: Cosim;
  /** The opened file; its snapshots come before the ones in `live`. */
  file: RecordingReader | null;
  fileSource: RecordingSource | null;
  /** What this session recorded itself. */
  live: { memory: MemoryRecording; writer: RecordingWriter; reader: RecordingReader };
  symbols: SymbolTable[];
  listings: (Disassembly | null)[];
}

export class Session {
  private loaded: Loaded | null = null;
  private chipId = 0;
  private running = false;
  private stop: CosimStop | null = null;
  /** The end of the timeline. */
  private covered = 0;
  private lines: DebugLine[] = [];
  /** Goes up with every command that moves the position; older ones then give up. */
  private generation = 0;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly events: SessionEvents) {}

  // --- opening ------------------------------------------------------------

  async openRecording(source: RecordingSource): Promise<void> {
    const file = await RecordingReader.open(source);
    const { meta } = file;
    if (file.snapshots.length && meta.saveStateVersion !== SAVE_STATE_VERSION) {
      throw new Error(
        `The recording has save states of version ${meta.saveStateVersion}, this page needs ` +
          `version ${SAVE_STATE_VERSION}. Record it again.`
      );
    }
    const ids = CHIPS.map((_, id) => id);
    await this.load(
      {
        hex: await Promise.all(ids.map((id) => file.firmware(id))),
        cpuAddrOffset: meta.cpuAddrOffset,
        frameBufferOffset: meta.frameBufferOffset,
        symbols: await Promise.all(ids.map((id) => file.symbols(id))),
        disassembly: await Promise.all(ids.map((id) => file.disassembly(id))),
      },
      file.snapshots.length ? file : null,
      source
    );
  }

  openFirmware(firmware: FirmwareSet): Promise<void> {
    return this.load(firmware, null, null);
  }

  private load(
    firmware: FirmwareSet,
    file: RecordingReader | null,
    source: RecordingSource | null
  ) {
    return this.command(async () => {
      const cosim = new Cosim(firmware);
      for (const chip of cosim.chips) chip.logger = new ConsoleLogger(LogLevel.Error, false);
      const memory = new MemoryRecording();
      const writer = new RecordingWriter(memory.sink);
      const encoder = new TextEncoder();
      await writer.start(
        {
          saveStateVersion: SAVE_STATE_VERSION,
          mainHz: MAIN_HZ,
          intervalCycles: INTERVAL_CYCLES,
          cpuAddrOffset: firmware.cpuAddrOffset,
          frameBufferOffset: firmware.frameBufferOffset,
          chips: CHIPS.map((chip) => ({ ...chip })),
        },
        firmware.hex.map((hex) => encoder.encode(hex))
      );
      for (let id = 0; id < CHIPS.length; id++) {
        const listing = firmware.disassembly[id];
        await writer.writeSymbols(id, firmware.symbols[id]);
        if (listing !== null) await writer.writeDisassembly(id, listing);
      }
      const reader = await RecordingReader.open(memory);
      this.loaded = {
        firmware,
        cosim,
        file,
        fileSource: source,
        live: { memory, writer, reader },
        symbols: firmware.symbols.map((s: RecordingSymbol[]) => new SymbolTable(s)),
        listings: firmware.disassembly.map((text) =>
          text === null ? null : parseDisassembly(text)
        ),
      };
      this.lines = [];
      this.stop = null;
      this.covered = 0;
      if (file) {
        const last = file.snapshots[file.snapshots.length - 1].mainCycles;
        this.covered = file.end ? file.end.mainCycles : last;
      } else {
        await this.record();
      }
      this.sendTimeline();
      await this.sendView();
    });
  }

  /** Adds an objdump listing for a chip. */
  setListing(chipId: number, text: string): Promise<void> {
    return this.command(async () => {
      this.get().listings[chipId] = parseDisassembly(text);
      this.sendTimeline();
      await this.sendView();
    });
  }

  // --- commands -------------------------------------------------------------

  selectChip(chipId: number): Promise<void> {
    this.chipId = chipId;
    // A run in progress shows the chip with its next view.
    return this.running ? Promise.resolve() : this.enqueue(() => this.sendView());
  }

  /** Goes to the first step at or after `cycles`, at most to the end of the timeline. */
  seek(cycles: number): Promise<void> {
    return this.command((alive) => this.goTo(Math.min(cycles, this.covered), alive));
  }

  move(unit: MoveUnit, direction: 1 | -1): Promise<void> {
    return this.command(async (alive) => {
      const { cosim } = this.get();
      const { runner } = cosim;
      if (unit === 'step') {
        if (direction > 0) return this.advance(cosim.mainCycles + 1, alive);
        const previous = this.lines[this.lines.length - 2];
        return this.goTo(previous ? previous.cycles : 0, alive);
      }
      if (unit === 'cycle6510') {
        const before = runner.cycles6510;
        if (direction > 0) return this.advance(Infinity, alive, () => runner.cycles6510 > before);
        const start = runner.mainCycleStartAt;
        if (cosim.mainCycles > start) return this.goTo(start, alive);
        // At the start of a cycle: the step before it still knows when its cycle began.
        await this.goTo(this.lines[this.lines.length - 2]?.cycles ?? 0, alive);
        if (alive()) await this.goTo(Math.min(runner.mainCycleStartAt, cosim.mainCycles), alive);
        return;
      }
      const frames = this.frameCycles();
      const at = findAtOrBefore(
        frames.map((mainCycles) => ({ mainCycles })),
        direction > 0 ? cosim.mainCycles : cosim.mainCycles - 1
      );
      if (direction < 0) return this.goTo(frames[at] ?? 0, alive);
      if (at + 1 < frames.length) return this.goTo(frames[at + 1], alive);
      const line = runner.vicL;
      return this.advance(Infinity, alive, () => runner.vicL === 0 && line !== 0);
    });
  }

  /** Runs on, extending the timeline at its end, until pause() or another command. */
  run(): Promise<void> {
    return this.command(async (alive) => {
      this.running = true;
      try {
        await this.advance(Infinity, alive);
      } finally {
        this.running = false;
      }
    });
  }

  pause(): Promise<void> {
    return this.command(async () => undefined);
  }

  // --- data -------------------------------------------------------------------

  loadFrame(index: number): Promise<RecordingFrame> {
    const { file, live } = this.get();
    const inFile = file ? file.frames.length : 0;
    return file && index < inFile ? file.loadFrame(index) : live.reader.loadFrame(index - inFile);
  }

  /** The timeline so far as a recording. */
  exportRecording(): Promise<BlobPart[]> {
    return this.enqueue(async () => {
      const { file, fileSource, live } = this.get();
      const { snapshots, frames } = live.reader;
      const pieces = live.memory.pieces as BlobPart[];
      const first = Math.min(...[snapshots, frames].map((list) => list[0]?.offset ?? Infinity));
      if (!file || !fileSource) return pieces;
      // Without its index the file is still valid, and more chunks can follow.
      const end = Math.max(...[file.snapshots, file.frames].map((l) => l[l.length - 1]?.end ?? 0));
      const head = (await fileSource.read(0, (end + 3) & ~3)) as BlobPart;
      return first === Infinity
        ? [head]
        : [head, new Uint8Array(await live.memory.read(first, live.memory.size - first))];
    });
  }

  // --- implementation -----------------------------------------------------------

  private get(): Loaded {
    if (!this.loaded) throw new Error('No firmware loaded');
    return this.loaded;
  }

  private enqueue<T>(action: () => Promise<T>): Promise<T> {
    const result = this.queue.then(action);
    this.queue = result.catch(() => undefined);
    return result;
  }

  /** Ends whatever moves the position now, then runs `action` and shows the result. */
  private command(action: (alive: () => boolean) => Promise<void>): Promise<void> {
    const generation = ++this.generation;
    const alive = () => generation === this.generation;
    return this.enqueue(async () => {
      if (!alive()) return;
      await action(alive);
      if (this.loaded && alive()) await this.sendView();
    });
  }

  private snapshotCount(): number {
    const { file, live } = this.get();
    return (file ? file.snapshots.length : 0) + live.reader.snapshots.length;
  }

  private lastSnapshotCycles(): number {
    const { file, live } = this.get();
    const list = live.reader.snapshots.length || !file ? live.reader.snapshots : file.snapshots;
    return list.length ? list[list.length - 1].mainCycles : -1;
  }

  private frameCycles(): number[] {
    const { file, live } = this.get();
    return [...(file ? file.frames : []), ...live.reader.frames].map((f) => f.mainCycles);
  }

  private async snapshotBefore(cycles: number): Promise<RecordingSnapshot> {
    const { file, live } = this.get();
    const index = live.reader.findSnapshot(cycles);
    if (index >= 0) return live.reader.loadSnapshot(index);
    if (!file) throw new Error('The timeline has no snapshots');
    return file.loadSnapshot(Math.max(0, file.findSnapshot(cycles)));
  }

  /** Stores a snapshot of the current position at the end of the timeline. */
  private async record() {
    const { cosim, live } = this.get();
    await live.writer.writeSnapshot(cosim.mainCycles, cosim.snapshot());
    await live.reader.refresh();
  }

  private async goTo(target: number, alive: () => boolean) {
    const { cosim } = this.get();
    const now = cosim.mainCycles;
    if (target === now) return;
    // The debug list needs the steps before the target too.
    const from = Math.max(0, target - LINES_LEAD);
    if (target < now || from > now) {
      const snapshot = await this.snapshotBefore(from);
      if (target < now || snapshot.mainCycles > now) {
        cosim.restore(snapshot.parts);
        this.lines = [];
        this.stop = null;
      }
    }
    await this.advance(target, alive);
  }

  /** Steps until `target` or `done`; records whatever lies past the end of the timeline. */
  private async advance(target: number, alive: () => boolean, done?: () => boolean) {
    const { cosim, live } = this.get();
    const { runner } = cosim;
    const wantLines = target === Infinity ? 0 : target - LINES_LEAD;
    let nextSnapshot =
      (Math.floor(this.lastSnapshotCycles() / INTERVAL_CYCLES) + 1) * INTERVAL_CYCLES;
    let sliceEnd = performance.now() + SLICE_MS;
    let nextView = performance.now() + RUN_VIEW_MS;
    let steps = 0;
    while (cosim.mainCycles < target && !this.stop) {
      if (cosim.mainCycles >= nextSnapshot) {
        await this.record();
        nextSnapshot = (Math.floor(cosim.mainCycles / INTERVAL_CYCLES) + 1) * INTERVAL_CYCLES;
      }
      const line = runner.vicL;
      const stop = cosim.step();
      const now = cosim.mainCycles;
      if (now >= wantLines) this.keepLine();
      if (now > this.covered) {
        this.covered = now;
        if (runner.vicL === 0 && line !== 0 && !stop) await this.recordFrame();
      }
      if (stop) this.stop = stop;
      if (done && done()) break;
      if ((++steps & 63) === 0 && performance.now() > sliceEnd) {
        await yieldToMessages();
        if (!alive()) break;
        if (this.running && performance.now() > nextView) {
          this.sendTimeline();
          await this.sendView();
          nextView = performance.now() + RUN_VIEW_MS;
        }
        sliceEnd = performance.now() + SLICE_MS;
      }
    }
    await live.reader.refresh();
    this.sendTimeline();
  }

  private async recordFrame() {
    const { cosim, live } = this.get();
    const full = cosim.readFrameBuffer();
    const width = FRAME_WIDTH / 2;
    const height = FRAME_HEIGHT / 2;
    const pixels = new Uint8Array(width * height);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) pixels[y * width + x] = full[y * 2 * FRAME_WIDTH + x * 2];
    }
    await live.writer.writeFrame(cosim.mainCycles, width, height, pixels);
  }

  private keepLine() {
    const { cosim } = this.get();
    this.lines.push({ cycles: cosim.mainCycles, text: cosim.debugLine() });
    if (this.lines.length > LINES_BEFORE * 4) this.lines = this.lines.slice(-LINES_BEFORE);
  }

  private sendTimeline() {
    const { file, listings } = this.get();
    const end = file && file.end;
    this.events.onTimeline({
      mainHz: MAIN_HZ,
      end: this.covered,
      snapshots: this.snapshotCount(),
      frames: this.frameCycles(),
      endMessage: this.stop?.message ?? (end && end.reason === 'error' ? end.message : ''),
      hasListing: listings.map((listing) => listing !== null),
    });
  }

  private async sendView() {
    const { cosim, symbols, listings } = this.get();
    const { runner } = cosim;
    const before = this.lines.slice(-LINES_BEFORE);
    const view: SessionView = {
      cycles: cosim.mainCycles,
      running: this.running,
      stop: this.stop,
      chipId: this.chipId,
      chip: chipView(
        cosim.chips[this.chipId],
        runner.tags[this.chipId],
        symbols[this.chipId],
        listings[this.chipId]
      ),
      cycles6510: runner.cycles6510,
      addr6510: cosim.addr6510,
      vicH: runner.vicH,
      vicL: runner.vicL,
      lines: before,
      currentLine: before.length - 1,
      picture: cosim.readFrameBuffer(),
    };
    if (!this.running && !this.stop) view.lines = [...before, ...this.linesAhead()];
    this.events.onView(view);
  }

  /** What happens next, without leaving the position. */
  private linesAhead(): DebugLine[] {
    const { cosim } = this.get();
    const here = cosim.snapshot();
    const lines: DebugLine[] = [];
    for (let i = 0; i < LINES_AFTER; i++) {
      const stop = cosim.step();
      lines.push({ cycles: cosim.mainCycles, text: cosim.debugLine() });
      if (stop) break;
    }
    cosim.restore(here);
    return lines;
  }
}
