/**
 * The debugger behind the page: a timeline of snapshots, a position on it, and the chips at that
 * position. Works on a recording, on firmware alone (the timeline then grows while it runs), and
 * past the end of a recording. Has no DOM dependencies, so it runs in a worker and under Node.
 */
import { Disassembly, parseDisassembly } from '../../../web/src/disasm-cpu';
import { SAVE_STATE_VERSION } from '../../../../src/utils/save-state';
import { ConsoleLogger, LogLevel } from '../../../../src/utils/logging';
import { ChipView, SymbolTable, chipView } from './chip-view';
import {
  CHIPS,
  Cosim,
  CosimStop,
  FLOPPY_CLOCK,
  FRAME_HEIGHT,
  FRAME_WIDTH,
  LineState,
  MAIN_HZ,
  NO_LINE_DELAYS,
  isOnBus,
  Watch,
  lineChangesIn,
} from './cosim';
import { FirmwareSet } from './firmware-files';
import {
  MemoryRecording,
  RecordingFrame,
  RecordingReader,
  RecordingSnapshot,
  RecordingSource,
  RecordingSymbol,
  RecordingWriter,
  SOUND_RATE,
  findAtOrBefore,
} from './recording';

const INTERVAL_CYCLES = 400_000;
/** Debug lines kept before the position, and generated after it. */
const LINES_BEFORE = 200;
const LINES_AFTER = 100;
const VIC = 1;
const OUTPUT = 2;
/** Main cycles that a pixel takes from VIC to the frame buffer, at most. */
const PIXEL_TRAVEL = 4000;
/** Main cycles that hold at least LINES_BEFORE steps in ordinary code. */
const LINES_LEAD = 1200;
/** Time to work before letting other messages in. */
const SLICE_MS = 40;
const RUN_VIEW_MS = 300;
/** Time between looks at the clock while playing. */
const PLAY_WAIT_MS = 5;
/** Snapshots to decode for one view while playing. More would take longer than they last. */
const PLAY_DECODES = 4;
const BUS_CYCLES_PER_LINE = 63;
const LINES_PER_FRAME = 312;
/** How far back to look for the write of a pixel. */
export const PIXEL_SEARCH_FRAMES = 2;
/** Main cycles, about. */
const BUS_CYCLE = 406;

/** Samples in a chunk of sound, at most: a tenth of a second. */
const SOUND_CHUNK = SOUND_RATE / 10;

export interface DebugLine {
  /** Position after the step this line shows. */
  cycles: number;
  text: string;
  /** What "..." and "~~" in the text stand for: the tags of MAIN and VIC, then the PIO PCs. */
  tags: readonly string[];
}

export interface SessionView {
  cycles: number;
  running: boolean;
  /** Running because of play(). */
  playing: boolean;
  /** Set where the firmware can't go on. */
  stop: CosimStop | null;
  chipId: number;
  chip: ChipView;
  cycles6510: number;
  addr6510: number;
  vicH: number;
  vicL: number;
  /** The lines to the drive. */
  iec: LineState[];
  lines: DebugLine[];
  /** Index of the line for the current position, -1 at power-on. */
  currentLine: number;
  /** FRAME_WIDTH x FRAME_HEIGHT, RGB332. */
  picture: Uint8Array;
}

export interface TimelineInfo {
  /** Counts what has been opened; frame numbers belong to one of these. */
  opened: number;
  mainHz: number;
  /** The end of what has been recorded or run so far. */
  end: number;
  snapshots: number;
  frames: number[];
  /** End of the recorded sound, in cycles of MAIN; 0 if there is none. */
  soundEnd: number;
  /** Why the recording ended, if it did because of the firmware. */
  endMessage: string;
  /** By chip number: whether it is there, and whether it has a listing. */
  hasChip: boolean[];
  hasListing: boolean[];
}

/** `cycle` is a C64 bus cycle; they go on while VIC DMA pauses the 6510. */
export type MoveUnit = 'step' | 'cycle' | 'line' | 'frame';

/** `limit`: ran as far as allowed. `stopped`: the firmware can't go on. */
export type MoveEnd = 'reached' | 'limit' | 'stopped' | 'interrupted';

export interface Movement {
  end: MoveEnd;
  /** The position at that time. */
  cycles: number;
}

export interface MemoryChange {
  before: number;
  after: number;
  /** Program counters of both cores before the step with the change, and after it. */
  pcsBefore: number[];
  pcsAfter: number[];
}

/** The instruction that output a pixel. */
export interface PixelWrite {
  cycles: number;
  /** VIC, or OUTPUT for a picture it made itself. */
  chipId: number;
  core: number;
  pc: number;
  symbol: string;
  /** The raster position at that time. */
  vicL: number;
  vicH: number;
  /** When OUTPUT wrote the pixel to its frame buffer. */
  storedAt: number;
}

/** A movement that another command ended. */
export class InterruptedError extends Error {
  constructor(readonly cycles: number) {
    super(
      'Interrupted: another command (of the user, or another call) took over the position. This ' +
        `one got to cycle ${cycles}`
    );
  }
}

/**
 * What a command does to the position. `run` goes on until something ends it, so any newer command
 * does. `move` and `run` start from the position: they wait for a `seek` or `move` to arrive.
 */
type CommandKind = 'open' | 'seek' | 'move' | 'run' | 'note';

function interrupts(newer: CommandKind, older: CommandKind): boolean {
  if (newer === 'open') return true;
  if (newer === 'seek') return older !== 'open' && older !== 'note';
  return older === 'run';
}

interface Command {
  kind: CommandKind;
  interrupted: boolean;
}

/** The SRAM value at an offset, little-endian. */
function valueAt(sram: Uint8Array, offset: number, size: number): number {
  let value = 0;
  for (let i = size - 1; i >= 0; i--) value = value * 256 + sram[offset + i];
  return value;
}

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
  private playing = false;
  /** Sound that is not in the timeline yet, and the number of the first sample after it. */
  private sound: number[] = [];
  private soundNext = 0;
  private lookingAhead = false;
  private stop: CosimStop | null = null;
  /** The end of the timeline. */
  private covered = 0;
  private lines: DebugLine[] = [];
  /** Waiting or in progress. */
  private commands = new Set<Command>();
  /** Goes up with every attempt to open something; older ones then give up. */
  private openings = 0;
  private opened = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private sliceEnd = 0;
  private nextView = 0;
  private view: SessionView | null = null;

  constructor(private readonly events: SessionEvents) {}

  // --- opening ------------------------------------------------------------

  async openRecording(source: RecordingSource): Promise<void> {
    const opening = ++this.openings;
    const file = await RecordingReader.open(source);
    const { meta } = file;
    if (file.snapshots.length && meta.saveStateVersion !== SAVE_STATE_VERSION) {
      throw new Error(
        `The recording has save states of version ${meta.saveStateVersion}, this page needs ` +
          `version ${SAVE_STATE_VERSION}. Record it again.`
      );
    }
    const ids = CHIPS.map((_, id) => id);
    const firmware: FirmwareSet = {
      hex: await Promise.all(ids.map((id) => (meta.chips[id] ? file.firmware(id) : null))),
      cpuAddrOffset: meta.cpuAddrOffset,
      frameBufferOffset: meta.frameBufferOffset,
      c64MemoryOffset: meta.c64MemoryOffset,
      typeText: meta.typeText,
      lineDelays: meta.lineDelays ?? NO_LINE_DELAYS,
      floppyClock: meta.floppyClock ?? FLOPPY_CLOCK,
      symbols: await Promise.all(ids.map((id) => file.symbols(id))),
      disassembly: await Promise.all(ids.map((id) => file.disassembly(id))),
    };
    if (opening !== this.openings) return;
    await this.load(firmware, file.snapshots.length ? file : null, source);
  }

  openFirmware(firmware: FirmwareSet): Promise<void> {
    this.openings++;
    return this.load(firmware, null, null);
  }

  private async load(
    firmware: FirmwareSet,
    file: RecordingReader | null,
    source: RecordingSource | null
  ): Promise<void> {
    await this.command('open', async () => {
      const cosim = new Cosim(firmware, {
        onSound: (index, value) => this.keepSound(index, value),
      });
      for (const chip of cosim.chips) {
        if (chip) chip.logger = new ConsoleLogger(LogLevel.Error, false);
      }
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
          c64MemoryOffset: firmware.c64MemoryOffset,
          typeText: firmware.typeText,
          lineDelays: firmware.lineDelays,
          floppyClock: firmware.floppyClock,
          chips: cosim.chips.map((chip, id) => chip && { ...CHIPS[id] }),
        },
        firmware.hex.map((hex) => (hex === null ? null : encoder.encode(hex)))
      );
      for (let id = 0; id < cosim.chips.length; id++) {
        if (!cosim.chips[id]) continue;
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
      this.opened++;
      if (!cosim.chips[this.chipId]) this.chipId = 0;
      this.lines = [];
      this.stop = null;
      this.covered = 0;
      this.sound = [];
      this.soundNext = 0;
      if (file) {
        if (file.sounds.length) {
          const { first, samples } = await file.loadSound(file.sounds.length - 1);
          this.soundNext = first + samples.length;
        }
        const last = file.snapshots[file.snapshots.length - 1].mainCycles;
        this.covered = file.end ? file.end.mainCycles : last;
      } else {
        await this.record();
      }
      this.sendTimeline();
      return 'reached';
    });
  }

  /** Adds an objdump listing for a chip. */
  async setListing(chipId: number, text: string): Promise<void> {
    await this.command('note', async () => {
      this.get().cosim.chip(chipId); // has to be there
      this.get().listings[chipId] = parseDisassembly(text);
      this.sendTimeline();
      return 'reached';
    });
  }

  // --- commands -------------------------------------------------------------
  // An aborted signal ends the command it was given to, and no other.

  selectChip(chipId: number): Promise<void> {
    this.chipId = chipId;
    // A run in progress shows the chip with its next view.
    return this.running ? Promise.resolve() : this.enqueue(() => this.sendView());
  }

  /** Goes to the first step at or after `cycles`, at most to the end of the timeline. */
  async seek(cycles: number): Promise<void> {
    await this.seekTo(cycles);
  }

  async move(unit: MoveUnit, direction: 1 | -1): Promise<void> {
    await this.moveBy(unit, direction);
  }

  /** Runs on, extending the timeline at its end, until pause() or another command. */
  async run(): Promise<void> {
    await this.command('run', (alive) => this.advance(Infinity, alive));
  }

  /**
   * Goes on in real time as far as there are snapshots, leaving out those it has no time for. At
   * the end of the timeline it can only run on, much slower.
   */
  async play(): Promise<void> {
    await this.command('run', (alive) => this.playOn(alive));
  }

  async pause(): Promise<void> {
    await this.command('seek', async () => 'reached');
  }

  seekTo(cycles: number, signal?: AbortSignal): Promise<Movement> {
    const go = (alive: () => boolean) => this.goTo(Math.min(cycles, this.covered), alive);
    return this.command('seek', go, signal);
  }

  /** Like `count` calls of move(), backward if it is negative. */
  moveBy(unit: MoveUnit, count: number, signal?: AbortSignal): Promise<Movement> {
    const go = async (alive: () => boolean): Promise<MoveEnd> => {
      if (count === 0) return 'reached';
      if (unit === 'step') return this.moveSteps(count, alive);
      if (unit === 'frame') return this.moveFrames(count, alive);
      const { runner } = this.get().cosim;
      const size = unit === 'line' ? BUS_CYCLES_PER_LINE : 1;
      const from = runner.cycles6510 - (unit === 'line' ? runner.vicH : 0);
      if (count > 0) return this.advance(Infinity, alive, this.busCycle(from + count * size));
      const inside =
        from < runner.cycles6510 || this.get().cosim.mainCycles > runner.mainCycleStartAt;
      return this.goBackToBusCycle(from + (count + (inside ? 1 : 0)) * size, alive);
    };
    return this.command('move', go, signal);
  }

  /** Runs until the event, for at most `maxCycles`; may extend the timeline. */
  runUntil(
    watch: (cosim: Cosim) => Watch,
    maxCycles: number,
    signal?: AbortSignal
  ): Promise<Movement> {
    const go = async (alive: () => boolean) => {
      const { cosim } = this.get();
      const active = watch(cosim);
      try {
        return await this.advance(cosim.mainCycles + maxCycles, alive, active.done, true);
      } finally {
        active.remove();
      }
    };
    return this.command('run', go, signal);
  }

  /**
   * Goes to the first step with the next (or, backward, the latest) value at an SRAM offset.
   * Without a change, forward ends at the end of the timeline, and backward stays where it is.
   */
  async findChange(
    chipId: number,
    offset: number,
    size: number,
    direction: 'forward' | 'backward',
    signal?: AbortSignal
  ): Promise<Movement & { change: MemoryChange | null }> {
    let change: MemoryChange | null = null;
    const go = async (alive: () => boolean): Promise<MoveEnd> => {
      const { cosim } = this.get();
      const chip = cosim.chip(chipId);
      const value = valueAt(chip.sram, offset, size);
      const differs = (parts: Uint8Array[]) =>
        valueAt(cosim.sramIn(parts, chipId), offset, size) !== value;
      const interval = await (direction === 'forward'
        ? this.nextInterval(differs, alive)
        : this.previousInterval(differs, alive));
      if (!alive()) return 'interrupted';
      if (!interval) return 'limit';
      let end = await this.goTo(interval.start, alive);
      if (end !== 'reached') return end;

      let last = valueAt(chip.sram, offset, size);
      let pc0 = chip.core0.PC;
      let pc1 = chip.core1.PC;
      let changedAt = -1;
      const watch = () => {
        const now = valueAt(chip.sram, offset, size);
        const changed = now !== last;
        if (changed) {
          change = {
            before: last,
            after: now,
            pcsBefore: [pc0 >>> 0, pc1 >>> 0],
            pcsAfter: [chip.core0.PC >>> 0, chip.core1.PC >>> 0],
          };
          changedAt = cosim.mainCycles;
          last = now;
        }
        pc0 = chip.core0.PC;
        pc1 = chip.core1.PC;
        return changed && direction === 'forward';
      };
      end = await this.advance(interval.end, alive, watch, true);
      if (direction === 'backward' && changedAt >= 0 && alive()) {
        end = await this.goTo(changedAt, alive);
      }
      if (interval.changed && changedAt < 0 && end !== 'interrupted') {
        throw new Error(
          `The snapshots differ between cycles ${interval.start} and ${interval.end}, but the ` +
            'value did not change when running that interval again'
        );
      }
      return end;
    };
    const movement = await this.command('run', go, signal);
    return { ...movement, change: movement.end === 'reached' ? change : null };
  }

  /**
   * Goes to where VIC output the pixel that OUTPUT wrote last to its frame buffer, at or before the
   * position. Null if there is no write within PIXEL_SEARCH_FRAMES; the position then stays.
   */
  async goToPixelWrite(x: number, y: number, signal?: AbortSignal): Promise<PixelWrite | null> {
    let write: PixelWrite | null = null;
    const go = async (alive: () => boolean): Promise<MoveEnd> => {
      const { cosim, symbols } = this.get();
      const { runner } = cosim;
      const here = cosim.mainCycles;
      const snapshots = this.allSnapshots();
      const frames = PIXEL_SEARCH_FRAMES * LINES_PER_FRAME * BUS_CYCLES_PER_LINE * BUS_CYCLE;
      const loaded: RecordingSnapshot[] = [];
      let until = here;
      for (let i = findAtOrBefore(snapshots, here - 1); i >= 0 && until > here - frames; i--) {
        if (!loaded.length) {
          // Going back one by one would read most of them again and again.
          for (const { reader, index } of snapshots.slice(Math.max(0, i - 9), i + 1)) {
            loaded.push(await reader.loadSnapshot(index));
          }
        }
        const start = snapshots[i].mainCycles;
        this.restore(loaded.pop() as RecordingSnapshot);
        const watch = cosim.watchPixel(x, y);
        let found = false;
        const noteWrite = () => {
          if (watch.done()) found = true;
          return false;
        };
        let moved: MoveEnd;
        try {
          moved = await this.advance(until, alive, noteWrite);
        } finally {
          watch.remove();
        }
        if (moved === 'interrupted') return moved;
        const { stored, sent } = watch;
        if (found && !sent && i > 0 && stored.cycles - start < PIXEL_TRAVEL) {
          // The pixel may have been on its way at the snapshot: see where it comes from.
          until = stored.cycles;
          continue;
        }
        if (found) {
          const { cycles, core, pc } = sent ?? stored;
          const chipId = sent ? VIC : OUTPUT;
          const end = await this.goTo(cycles, alive);
          const { vicL, vicH } = runner;
          const symbol = symbols[chipId].describe(pc);
          write = { cycles, chipId, core, pc, symbol, vicL, vicH, storedAt: stored.cycles };
          return end;
        }
        until = start;
      }
      return this.goTo(here, alive);
    };
    const { end, cycles } = await this.command('run', go, signal);
    if (end === 'interrupted') throw new InterruptedError(cycles);
    return write;
  }

  /**
   * Goes to the step in which a line to the drive changed, the next or the latest before the
   * position. Forward may extend the timeline, by at most `maxCycles` from the position on.
   * Backward stays where it is if there was none.
   */
  goToLineChange(direction: 1 | -1, maxCycles = Infinity, signal?: AbortSignal): Promise<Movement> {
    const go = async (alive: () => boolean): Promise<MoveEnd> => {
      const { cosim } = this.get();
      const here = cosim.mainCycles;
      const count = cosim.runner.lineChanges;
      if (direction > 0) return this.toLineChange(count + 1, here + maxCycles, alive);
      // The latest one may be the reason for being here.
      for (const wanted of [count, count - 1]) {
        if (wanted < 1) break;
        const end = await this.toLineChange(wanted, here, alive);
        if (end !== 'reached' || cosim.mainCycles < here) return end;
      }
      const end = await this.goTo(here, alive);
      return end === 'reached' ? 'limit' : end;
    };
    return this.command('run', go, signal);
  }

  // --- data -------------------------------------------------------------------

  /** What there is to look at, also while something moves the position. Not to be changed. */
  inspect() {
    const { cosim, symbols, listings } = this.get();
    const { running, stop, chipId, view } = this;
    return { cosim, symbols, listings, running, stop, chipId, view, timeline: this.timeline() };
  }

  loadFrame(index: number): Promise<RecordingFrame> {
    const { file, live } = this.get();
    const inFile = file ? file.frames.length : 0;
    return file && index < inFile ? file.loadFrame(index) : live.reader.loadFrame(index - inFile);
  }

  /** Samples of the recorded sound from number `first` on; 0 where there is none. */
  async loadSound(first: number, count: number): Promise<Int16Array> {
    const { file, live } = this.get();
    const result = new Int16Array(count);
    const start = (first / SOUND_RATE) * MAIN_HZ;
    const end = ((first + count) / SOUND_RATE) * MAIN_HZ;
    for (const reader of [file, live.reader]) {
      if (!reader) continue;
      const { sounds } = reader;
      let i = Math.max(0, findAtOrBefore(sounds, start) - 1);
      for (; i < sounds.length && sounds[i].mainCycles < end; i++) {
        const { first: from, samples } = await reader.loadSound(i);
        const skip = Math.max(0, first - from);
        const at = Math.max(0, from - first);
        if (skip < samples.length && at < count) {
          result.set(samples.subarray(skip, skip + count - at), at);
        }
      }
    }
    return result;
  }

  /** The timeline so far as a recording. Ends a run, which would keep it waiting. */
  async exportRecording(): Promise<BlobPart[]> {
    let result: BlobPart[] = [];
    await this.command('note', async () => {
      const { file, fileSource, live } = this.get();
      const { snapshots, frames, sounds } = live.reader;
      const pieces = live.memory.pieces as BlobPart[];
      if (!file || !fileSource) {
        result = pieces.slice();
        return 'reached';
      }
      const first = Math.min(
        ...[snapshots, frames, sounds].map((list) => list[0]?.offset ?? Infinity)
      );
      // Without its index the file is still valid, and more chunks can follow.
      const end = Math.max(
        ...[file.snapshots, file.frames, file.sounds].map((l) => l[l.length - 1]?.end ?? 0)
      );
      const head = fileSource.slice?.(0, end) ?? ((await fileSource.read(0, end)) as BlobPart);
      const padding = new Uint8Array((4 - (end % 4)) % 4);
      result = [head, padding];
      if (first !== Infinity) {
        result.push(new Uint8Array(await live.memory.read(first, live.memory.size - first)));
      }
      return 'reached';
    });
    return result;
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

  /** Ends the commands that `kind` interrupts, waits for the others, and shows the result. */
  private command(
    kind: CommandKind,
    action: (alive: () => boolean) => Promise<MoveEnd>,
    signal?: AbortSignal
  ): Promise<Movement> {
    for (const older of this.commands) {
      if (interrupts(kind, older.kind)) older.interrupted = true;
    }
    const command: Command = { kind, interrupted: false };
    this.commands.add(command);
    const alive = () => !command.interrupted && !signal?.aborted;
    return this.enqueue(async () => {
      this.nextView = performance.now() + RUN_VIEW_MS;
      this.running = kind === 'seek' || kind === 'move' || kind === 'run';
      try {
        const end = alive() ? await action(alive) : 'interrupted';
        return { end, cycles: this.loaded ? this.loaded.cosim.mainCycles : 0 };
      } finally {
        this.running = false;
        this.commands.delete(command);
        // The command that interrupted this one shows its own result.
        if (this.loaded && !command.interrupted) await this.sendView();
      }
    });
  }

  /** Lets messages in. Returns whether to go on. */
  private async breathe(alive: () => boolean): Promise<boolean> {
    await yieldToMessages();
    if (!alive()) return false;
    if (this.running && performance.now() > this.nextView) {
      this.sendTimeline();
      await this.sendView();
      this.nextView = performance.now() + RUN_VIEW_MS;
    }
    this.sliceEnd = performance.now() + SLICE_MS;
    return true;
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

  private async goTo(target: number, alive: () => boolean): Promise<MoveEnd> {
    const now = this.get().cosim.mainCycles;
    if (target === now) return 'reached';
    // The debug list needs the steps before the target too.
    const from = Math.max(0, target - LINES_LEAD);
    if (target < now || from > now) {
      if (from > now) this.lines = []; // there would be a gap
      const snapshot = await this.snapshotBefore(from);
      if (target < now || snapshot.mainCycles > now) {
        this.restore(snapshot);
      }
    }
    const end = await this.advance(target, alive);
    return end === 'limit' ? 'reached' : end;
  }

  private async playOn(alive: () => boolean): Promise<MoveEnd> {
    const { cosim } = this.get();
    const snapshots = this.allSnapshots();
    const last = snapshots.length - 1;
    const start = cosim.mainCycles;
    const startedAt = performance.now();
    this.playing = true;
    try {
      while (cosim.mainCycles < snapshots[last].mainCycles) {
        const now = start + ((performance.now() - startedAt) / 1000) * MAIN_HZ;
        const due = findAtOrBefore(snapshots, now);
        let next = due;
        const tooSlow = ({ reader, index }: (typeof snapshots)[0]) =>
          reader.snapshotCost(index) > PLAY_DECODES;
        while (next > 0 && next < last && tooSlow(snapshots[next])) next--;
        if (next >= 0 && snapshots[next].mainCycles > cosim.mainCycles) {
          this.restore(await snapshots[next].reader.loadSnapshot(snapshots[next].index));
          await this.sendView();
          await yieldToMessages();
        } else {
          await new Promise((resolve) => setTimeout(resolve, PLAY_WAIT_MS));
        }
        if (!alive()) return 'interrupted';
      }
      return await this.advance(Infinity, alive);
    } finally {
      this.playing = false;
    }
  }

  /** Collects the steps before the position again, after a movement that did not keep them. */
  private async replayLines(alive: () => boolean): Promise<MoveEnd> {
    const here = this.get().cosim.mainCycles;
    for (let lead = LINES_LEAD; ; lead *= 8) {
      const from = Math.max(0, here - lead);
      this.restore(await this.snapshotBefore(from));
      let end = await this.advance(from, alive);
      if (end !== 'interrupted') end = await this.advance(here, alive, undefined, true);
      if (end === 'interrupted') return end;
      if (this.lines.length > 1 || from === 0) return 'reached';
    }
  }

  private restore(snapshot: RecordingSnapshot) {
    this.get().cosim.restore(snapshot.parts);
    this.lines = [];
    this.stop = null;
  }

  /** To the change with this number, counted from power-on. */
  private async toLineChange(count: number, limit: number, alive: () => boolean): Promise<MoveEnd> {
    const { cosim } = this.get();
    const { runner } = cosim;
    const snapshots = this.allSnapshots();
    let before: RecordingSnapshot | null = null;
    let low = 0;
    let high = snapshots.length;
    while (low < high) {
      if (!(await this.breathe(alive))) return 'interrupted';
      const middle = (low + high) >>> 1;
      const { reader, index } = snapshots[middle];
      const snapshot = await reader.loadSnapshot(index);
      if (lineChangesIn(snapshot.parts) < count) {
        before = snapshot;
        low = middle + 1;
      } else {
        high = middle;
      }
    }
    if (before && (before.mainCycles > cosim.mainCycles || runner.lineChanges >= count)) {
      this.restore(before);
    }
    return this.advance(limit, alive, () => runner.lineChanges >= count, true);
  }

  private busCycle(count: number): () => boolean {
    const { runner } = this.get().cosim;
    return () => runner.cycles6510 >= count;
  }

  /** To the start of the current or an earlier bus cycle, counted from power-on. */
  private async goBackToBusCycle(count: number, alive: () => boolean): Promise<MoveEnd> {
    const { cosim } = this.get();
    const { runner } = cosim;
    if (count < 0) return this.goTo(0, alive);
    if (count < runner.cycles6510) {
      // Cycles have slightly different lengths: aim a bit before it, then look for it.
      const wanted = Math.max(1, count);
      const near = runner.mainCycleStartAt - (runner.cycles6510 - wanted) * BUS_CYCLE;
      for (let margin = 2000; ; margin *= 8) {
        const end = await this.goTo(Math.max(0, near - margin), alive);
        if (end !== 'reached') return end;
        if (runner.cycles6510 < wanted || near <= margin) break;
      }
      const end = await this.advance(Infinity, alive, this.busCycle(wanted));
      if (end !== 'reached' || count > 0) return end;
      // The first cycle has no count to look for, but the step before the second knows its start.
      const back = await this.moveSteps(-1, alive);
      if (back !== 'reached') return back;
    }
    return this.goTo(Math.min(runner.mainCycleStartAt, cosim.mainCycles), alive);
  }

  private async moveSteps(count: number, alive: () => boolean): Promise<MoveEnd> {
    if (count > 0) return this.advance(Infinity, alive, () => --count === 0);
    while (count < 0 && this.get().cosim.mainCycles > 0) {
      if (this.lines.length < 2) {
        const end = await this.replayLines(alive);
        if (end !== 'reached') return end;
      }
      const last = this.lines.length - 1;
      const back = Math.min(-count, last);
      if (back <= 0) return this.goTo(0, alive);
      const end = await this.goTo(this.lines[last - back].cycles, alive);
      if (end !== 'reached') return end;
      count += back;
    }
    return 'reached';
  }

  private async moveFrames(count: number, alive: () => boolean): Promise<MoveEnd> {
    const { cosim } = this.get();
    const { runner } = cosim;
    const frames = this.frameCycles();
    const at = findAtOrBefore(
      frames.map((mainCycles) => ({ mainCycles })),
      count > 0 ? cosim.mainCycles : cosim.mainCycles - 1
    );
    if (count < 0) return this.goTo(frames[at + count + 1] ?? 0, alive);
    if (at + count < frames.length) return this.goTo(frames[at + count], alive);
    let left = at + count - (frames.length - 1);
    if (at < frames.length - 1) {
      const end = await this.goTo(frames[frames.length - 1], alive);
      if (end !== 'reached') return end;
    }
    const start = cosim.watchArrival(() => runner.vicL === 0);
    return this.advance(Infinity, alive, () => start.done() && --left === 0);
  }

  /** The first part of the timeline after the position in which a value changes. */
  private async nextInterval(differs: (parts: Uint8Array[]) => boolean, alive: () => boolean) {
    let start = this.get().cosim.mainCycles;
    for (const { reader, index, mainCycles } of this.allSnapshots()) {
      if (mainCycles <= start) continue;
      if (performance.now() > this.sliceEnd && !(await this.breathe(alive))) return null;
      const { parts } = await reader.loadSnapshot(index);
      if (differs(parts)) return { start, end: mainCycles, changed: true };
      start = mainCycles;
    }
    // There is no snapshot at the end to compare with.
    return { start, end: this.covered, changed: false };
  }

  /** The last part of the timeline before the position in which a value changes. */
  private async previousInterval(differs: (parts: Uint8Array[]) => boolean, alive: () => boolean) {
    const snapshots = this.allSnapshots();
    let end = this.get().cosim.mainCycles;
    for (let next = findAtOrBefore(snapshots, end) + 1; next > 0; ) {
      // Most snapshots only store what is different from the one before: read them in that order.
      let first = next - 1;
      while (first > 0 && snapshots[first].mask !== 0) first--;
      let found = -1;
      for (let i = first; i < next; i++) {
        if (performance.now() > this.sliceEnd && !(await this.breathe(alive))) return null;
        const { parts } = await snapshots[i].reader.loadSnapshot(snapshots[i].index);
        if (differs(parts)) found = i;
      }
      if (found >= 0) {
        if (found + 1 < next) end = snapshots[found + 1].mainCycles;
        return { start: snapshots[found].mainCycles, end, changed: true };
      }
      end = snapshots[first].mainCycles;
      next = first;
    }
    return null;
  }

  private allSnapshots() {
    const { file, live } = this.get();
    return [...(file ? [file] : []), live.reader].flatMap((reader) =>
      reader.snapshots.map(({ mainCycles, mask }, index) => ({ reader, index, mainCycles, mask }))
    );
  }

  /** Steps until `target` or `done`; records whatever lies past the end of the timeline. */
  private async advance(
    target: number,
    alive: () => boolean,
    done?: () => boolean,
    keepAllLines = target === Infinity
  ): Promise<MoveEnd> {
    const { cosim, live } = this.get();
    const { runner } = cosim;
    const wantLines = keepAllLines ? 0 : target - LINES_LEAD;
    let nextSnapshot =
      (Math.floor(this.lastSnapshotCycles() / INTERVAL_CYCLES) + 1) * INTERVAL_CYCLES;
    this.sliceEnd = performance.now() + SLICE_MS;
    let end: MoveEnd = 'limit';
    let steps = 0;
    while (cosim.mainCycles < target && !this.stop) {
      if (cosim.mainCycles >= nextSnapshot) {
        await this.record();
        nextSnapshot = (Math.floor(cosim.mainCycles / INTERVAL_CYCLES) + 1) * INTERVAL_CYCLES;
      }
      const line = runner.vicL;
      const before = cosim.mainCycles;
      const stop = this.step();
      const now = cosim.mainCycles;
      // A step that failed may not have got anywhere.
      if (now >= wantLines && now > before) this.keepLine();
      if (now > this.covered) {
        this.covered = now;
        if (runner.vicL === 0 && line !== 0 && !stop) await this.recordFrame();
        if (this.sound.length >= SOUND_CHUNK) await this.recordSound();
      }
      if (stop) this.stop = stop;
      if (done && done()) {
        end = 'reached';
        break;
      }
      if ((++steps & 63) === 0 && performance.now() > this.sliceEnd) {
        if (!(await this.breathe(alive))) {
          end = 'interrupted';
          break;
        }
      }
    }
    if (end === 'limit' && this.stop) end = 'stopped';
    await this.recordSound();
    await live.reader.refresh();
    this.sendTimeline();
    return end;
  }

  /** What the emulator can't handle stops the timeline there, like an error of the firmware. */
  private step(): CosimStop | null {
    try {
      return this.get().cosim.step();
    } catch (error) {
      return { reason: 'error', message: error instanceof Error ? error.message : String(error) };
    }
  }

  /** Takes the samples past the end of the timeline, except when only looking ahead. */
  private keepSound(index: number, value: number) {
    if (this.lookingAhead || index < this.soundNext) return;
    this.sound.push(value);
    this.soundNext = index + 1;
  }

  private async recordSound() {
    const { sound: samples } = this;
    if (!samples.length) return;
    this.sound = [];
    const first = this.soundNext - samples.length;
    const mainCycles = (first / SOUND_RATE) * MAIN_HZ;
    await this.get().live.writer.writeSound(mainCycles, {
      first,
      samples: Int16Array.from(samples),
    });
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

  private debugLine(): DebugLine {
    const { cosim } = this.get();
    const text = cosim.debugLine();
    return { cycles: cosim.mainCycles, text, tags: cosim.lastDebugTags };
  }

  private keepLine() {
    this.lines.push(this.debugLine());
    if (this.lines.length > LINES_BEFORE * 4) this.lines = this.lines.slice(-LINES_BEFORE);
  }

  private sendTimeline() {
    this.events.onTimeline(this.timeline());
  }

  private timeline(): TimelineInfo {
    const { cosim, file, listings } = this.get();
    const end = file && file.end;
    return {
      opened: this.opened,
      mainHz: MAIN_HZ,
      end: this.covered,
      snapshots: this.snapshotCount(),
      frames: this.frameCycles(),
      soundEnd: ((this.soundNext - this.sound.length) / SOUND_RATE) * MAIN_HZ,
      endMessage: end && end.reason === 'error' ? end.message : '',
      hasChip: cosim.chips.map((chip) => chip !== null),
      hasListing: listings.map((listing) => listing !== null),
    };
  }

  private async sendView() {
    const { cosim, symbols, listings } = this.get();
    const { runner } = cosim;
    const before = this.lines.slice(-LINES_BEFORE);
    const view: SessionView = {
      cycles: cosim.mainCycles,
      running: this.running,
      playing: this.playing,
      stop: this.stop,
      chipId: this.chipId,
      chip: chipView(
        cosim.chip(this.chipId),
        runner.tags[this.chipId],
        symbols[this.chipId],
        listings[this.chipId],
        isOnBus(this.chipId)
      ),
      cycles6510: runner.cycles6510,
      addr6510: cosim.addr6510,
      vicH: runner.vicH,
      vicL: runner.vicL,
      iec: cosim.lineStates(),
      lines: before,
      currentLine: before.length - 1,
      picture: cosim.readFrameBuffer(),
    };
    if (!this.running && !this.stop) view.lines = [...before, ...this.linesAhead()];
    this.view = view;
    this.events.onView(view);
  }

  /** What happens next, without leaving the position. */
  private linesAhead(): DebugLine[] {
    const { cosim } = this.get();
    const here = cosim.snapshot();
    const lines: DebugLine[] = [];
    this.lookingAhead = true;
    for (let i = 0; i < LINES_AFTER; i++) {
      const before = cosim.mainCycles;
      const stop = this.step();
      if (cosim.mainCycles > before) lines.push(this.debugLine());
      if (stop) break;
    }
    this.lookingAhead = false;
    cosim.restore(here);
    return lines;
  }
}
