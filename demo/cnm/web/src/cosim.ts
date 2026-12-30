/**
 * Co-simulation of the cnm64 chips, wired together through a virtual bus on GPIO 2 to 10, and of the
 * p64oFloppy disk drive, which is connected to the IEC lines of CIA2 instead.
 *
 * Has no Node dependencies: the caller passes the firmware as text and gets everything that
 * leaves the simulation through hooks and return values. The layout of the runner state and the
 * order of a restore are defined in ../../FORMAT.md.
 */
import { CortexM0Core } from '../../../../src/cortex-m0-core';
import { GPIOPinState } from '../../../../src/gpio-pin';
import { RP2040 } from '../../../../src/rp2040';
import { RP2350 } from '../../../../src/rp2350';
import { SoundSampler } from './sound';
import { loadFirmwareFromHex } from '../../../../src/utils/load-firmware';
import {
  SAVE_STATE_FLAG_FLASH_WRITTEN,
  SAVE_STATE_HEADER_WORDS,
  SaveStateStream,
} from '../../../../src/utils/save-state';

export interface ChipInfo {
  readonly name: string;
  readonly type: 'rp2040' | 'rp2350';
  /** Null to start through the boot ROM. */
  readonly entryPc: number | null;
}

/**
 * The chips in the order used everywhere: hex files, tags, hooks, snapshot parts. FLOPPY and SID are
 * optional.
 */
export const CHIPS: readonly ChipInfo[] = [
  { name: 'MAIN', type: 'rp2350', entryPc: 0x10000036 },
  { name: 'VIC', type: 'rp2350', entryPc: 0x10000036 },
  { name: 'OUTPUT', type: 'rp2040', entryPc: 0x10000000 },
  { name: 'CIA1', type: 'rp2040', entryPc: 0x10000000 },
  { name: 'CIA2', type: 'rp2040', entryPc: 0x10000000 },
  { name: 'FLOPPY', type: 'rp2350', entryPc: null },
  { name: 'SID', type: 'rp2040', entryPc: 0x10000000 },
];
const NUM_CHIPS = CHIPS.length;
const MAIN = 0;
const VIC = 1;
const OUTPUT = 2;
const CIA1 = 3;
const CIA2 = 4;
export const FLOPPY = 5;
export const SID = 6;
export const isOptional = (id: number) => id === FLOPPY || id === SID;
/** The chips on the bus. The optional one comes last. */
const BUS_CHIPS = [MAIN, VIC, OUTPUT, CIA1, CIA2, SID];
export const isOnBus = (id: number) => BUS_CHIPS.includes(id);

/** GPIO numbers of the bus pins: clock, then d0 to d7. */
export const BUS_GPIO: readonly number[] = [2, 3, 4, 5, 6, 7, 8, 9, 10];
export const BUS_LABELS: readonly string[] = [
  'clock',
  'd0',
  'd1',
  'd2',
  'd3',
  'd4',
  'd5',
  'd6',
  'd7',
];
const NUM_PINS = BUS_GPIO.length;
const CLOCK_GPIO = BUS_GPIO[0];

/** GPIO numbers of a CIA's port pins, PA0 to PA7, then PB0 to PB7. */
const PORT_GPIO = [11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 26, 27, 28, 0];

/** The lines between the C64 and the drive, in the order of LINE_GPIO and RunnerState.lines. */
export const LINE_LABELS: readonly string[] = ['ATN', 'CLK', 'DATA', 'RESET'];
const NUM_LINES = LINE_LABELS.length;
/** GPIO numbers of the lines on the floppy. */
const LINE_GPIO = [2, 3, 4, 5];
/** Port pins of CIA2 that pull ATN, CLK and DATA low through an inverter (74LS06). */
const LINE_OUT = [3, 4, 5];
/** Port pins of CIA2 that read CLK and DATA. */
const CLK_IN = 6;
const DATA_IN = 7;
/** MAIN pulls RESET low with this pin. */
const RESET_GPIO = 18;

/** How many cycles edges need from a chip's output to the inputs on the line. */
export interface LineDelays {
  fall: number;
  /** More than `fall`, because only a pullup (1k to 5V) makes the line go high. */
  rise: number;
  /** What the inverter behind CIA2 adds to both. */
  inverter: number;
}
export const LINE_DELAYS: LineDelays = { fall: 8, rise: 20, inverter: 5 };
/** The lines and the floppy's clock as they were before recordings had settings for them. */
export const NO_LINE_DELAYS: LineDelays = { fall: 0, rise: 0, inverter: 0 };
export const FLOPPY_CLOCK = 400;

// Addresses in the C64's memory, for typing
const KEY_COUNT = 0xc6;
const CURSOR_OFF = 0xcc; // 0 while the C64 waits for input
const KEY_BUFFER = 0x277;
const KEY_BUFFER_SIZE = 10;
const BASIC_VECTOR = 0x302; // set when BASIC starts; the memory is all zeros before
/** Main cycles that the C64 has to wait for input before the next keys: one blink or so. */
const TYPING_PAUSE = 16_000_000;

/** The clock of MAIN. */
export const MAIN_HZ = 400_000_000;
/** The SID outputs sound as PWM on GPIO 13, which is channel B of this slice. */
const SOUND_SLICE = 6;

export const FRAME_WIDTH = 400;
export const FRAME_HEIGHT = 300;

// OUTPUT runs at 295 MHz, the other chips at 400 MHz.
const OUTPUT_CLOCK_RATIO = 295 / 400;

const BUS_LATENCY = 7; // measured at 400MHz
// What a chip puts on the bus, as bit mask (1: low, 2: high), by GPIOPinState.
// TODO implement pullup etc.
const DRIVE_BITS = [0b01, 0b10, 0b00, 0b00, 0b00];

export const BUS_STATE_LABELS = ['p1 ', 'p2a', 'p2b', 'p3 ', 'p4 '];

export const RUNNER_STATE_VERSION = 4;
export const RUNNER_STATE_SIZE = 976;
/** Sizes of the older versions, which end earlier: 3 has no SID, 2 also no line delays. */
const OLD_STATE_SIZES: Record<number, number> = { 2: 808, 3: 856 };
/** The chips and the ones on the bus that the part before the SID covers. */
const CHIPS_BEFORE_SID = 6;
const BUS_CHIPS_BEFORE_SID = 5;
const LINE_CHANGES_OFFSET = 28;
const TAG_OFFSET = 424;
const SID_TAG_OFFSET = 912;
const TAG_SIZE = 32;

/** Where a trace tag is in the runner state. */
const tagOffset = (chip: number, core: number) =>
  (chip === SID ? SID_TAG_OFFSET : TAG_OFFSET + chip * 2 * TAG_SIZE) + core * TAG_SIZE;

/** The state of the co-simulation outside of the chips. */
export class RunnerState {
  busState = -1;
  clockPinState = 0;
  vicH = 0;
  vicL = 0;
  vicCycleState = -1;
  mainCycleStartOff = 0;
  /** How often a line to the drive has changed. */
  lineChanges = 0;
  busCycleStartAt = 0;
  mainCycleStartAt = 0;
  vicCycleStartAt = 0;
  cycles6510 = 0;
  mainIdleCycles = 0;
  mainIdle2Cycles = 0;
  vicIdleCycles = 0;
  renderIdleCycles = 0;
  // Cycles each chip still has to catch up with MAIN, for its cores and for its PIOs. They
  // carry over between steps: the chips would shift against each other otherwise.
  readonly mcuCyclesBehind = new Float64Array(NUM_CHIPS);
  readonly pioCyclesBehind = new Float64Array(NUM_CHIPS);
  /** GPIOPinState by position in BUS_CHIPS, then bus pin; all start in input pullup mode. */
  readonly pinStateInp = new Int32Array(BUS_CHIPS.length * NUM_PINS).fill(GPIOPinState.InputPullUp);
  /** Per bus pin, the queue of values on their way to the inputs; see tickBus(). */
  readonly pinStateRes = new Int32Array(NUM_PINS);
  /** The levels of the port pins of CIA1 and CIA2, one bit each in the order of PORT_GPIO. */
  readonly ports = new Int32Array(2).fill((1 << PORT_GPIO.length) - 1);
  /** The levels of the lines to the drive, one bit each. */
  lines = (1 << NUM_LINES) - 1;
  /**
   * Who pulls the lines low: first the C64 (MAIN or CIA2) for each line, then the floppy. Bit n is
   * for n cycles ago.
   */
  readonly linePulls = new Int32Array(2 * NUM_LINES);
  /** Cycles since the last pull arrived at each line, up to the time it needs to rise. */
  readonly lineReleased = new Int32Array(NUM_LINES);
  /** Characters typed so far. */
  typed = 0;
  /** Since when the C64 has been waiting for input, -1 if it doesn't. */
  waitingSince = -1;
  /** The last trace tag by chip and core. */
  readonly tags: string[][] = CHIPS.map(() => ['', '']);

  encode(): Uint8Array {
    const bytes = new Uint8Array(RUNNER_STATE_SIZE);
    const view = new DataView(bytes.buffer);
    let pos = 0;
    const i32 = (v: number) => {
      view.setInt32(pos, v, true);
      pos += 4;
    };
    const f64 = (v: number) => {
      view.setFloat64(pos, v, true);
      pos += 8;
    };
    i32(RUNNER_STATE_VERSION);
    i32(this.busState);
    i32(this.clockPinState);
    i32(this.vicH);
    i32(this.vicL);
    i32(this.vicCycleState);
    i32(this.mainCycleStartOff);
    i32(this.lineChanges);
    f64(this.busCycleStartAt);
    f64(this.mainCycleStartAt);
    f64(this.vicCycleStartAt);
    f64(this.cycles6510);
    f64(this.mainIdleCycles);
    f64(this.mainIdle2Cycles);
    f64(this.vicIdleCycles);
    f64(this.renderIdleCycles);
    this.mcuCyclesBehind.subarray(0, CHIPS_BEFORE_SID).forEach(f64);
    this.pioCyclesBehind.subarray(0, BUS_CHIPS_BEFORE_SID).forEach(f64);
    this.pinStateInp.subarray(0, BUS_CHIPS_BEFORE_SID * NUM_PINS).forEach(i32);
    this.pinStateRes.forEach(i32);
    this.ports.forEach(i32);
    i32(this.lines);
    i32(this.typed);
    f64(this.waitingSince);
    for (let i = 0; i < NUM_CHIPS * 2; i++) {
      const tag = this.tags[i >> 1][i & 1];
      const length = Math.min(tag.length, TAG_SIZE - 1);
      for (let k = 0; k < length; k++) {
        bytes[tagOffset(i >> 1, i & 1) + k] = tag.charCodeAt(k);
      }
    }
    pos = OLD_STATE_SIZES[2];
    this.linePulls.forEach(i32);
    this.lineReleased.forEach(i32);
    f64(this.mcuCyclesBehind[SID]);
    f64(this.pioCyclesBehind[SID]);
    this.pinStateInp.subarray(BUS_CHIPS_BEFORE_SID * NUM_PINS).forEach(i32);
    return bytes;
  }

  /** Overwrites this state. Throws, leaving it as it is, if `bytes` has a different layout. */
  decode(bytes: Uint8Array): void {
    const old = Object.keys(OLD_STATE_SIZES).find((v) => OLD_STATE_SIZES[+v] === bytes.length);
    if (bytes.length !== RUNNER_STATE_SIZE && !old) {
      throw new Error(`Runner state has ${bytes.length} instead of ${RUNNER_STATE_SIZE} bytes`);
    }
    const expected = old ? +old : RUNNER_STATE_VERSION;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let pos = 0;
    const i32 = () => {
      pos += 4;
      return view.getInt32(pos - 4, true);
    };
    const f64 = () => {
      pos += 8;
      return view.getFloat64(pos - 8, true);
    };
    const version = i32();
    if (version !== expected) {
      throw new Error(`Runner state has version ${version} instead of ${expected}`);
    }
    this.busState = i32();
    this.clockPinState = i32();
    this.vicH = i32();
    this.vicL = i32();
    this.vicCycleState = i32();
    this.mainCycleStartOff = i32();
    this.lineChanges = i32();
    this.busCycleStartAt = f64();
    this.mainCycleStartAt = f64();
    this.vicCycleStartAt = f64();
    this.cycles6510 = f64();
    this.mainIdleCycles = f64();
    this.mainIdle2Cycles = f64();
    this.vicIdleCycles = f64();
    this.renderIdleCycles = f64();
    for (let i = 0; i < CHIPS_BEFORE_SID; i++) this.mcuCyclesBehind[i] = f64();
    for (let i = 0; i < BUS_CHIPS_BEFORE_SID; i++) this.pioCyclesBehind[i] = f64();
    for (let i = 0; i < BUS_CHIPS_BEFORE_SID * NUM_PINS; i++) this.pinStateInp[i] = i32();
    for (let i = 0; i < NUM_PINS; i++) this.pinStateRes[i] = i32();
    for (let i = 0; i < this.ports.length; i++) this.ports[i] = i32();
    this.lines = i32();
    this.typed = i32();
    this.waitingSince = f64();
    for (let i = 0; i < NUM_CHIPS * 2; i++) {
      const start = tagOffset(i >> 1, i & 1);
      let tag = '';
      for (
        let k = start;
        k < start + TAG_SIZE && bytes[k]; // past the end without SID
        k++
      ) {
        tag += String.fromCharCode(bytes[k]);
      }
      this.tags[i >> 1][i & 1] = tag;
    }
    if (version === 2) {
      // had no delays: nothing is on its way, and the chips' pins give the rest
      this.linePulls.fill(0);
      this.lineReleased.fill(1);
    } else {
      pos = OLD_STATE_SIZES[2];
      for (let i = 0; i < this.linePulls.length; i++) this.linePulls[i] = i32();
      for (let i = 0; i < NUM_LINES; i++) this.lineReleased[i] = i32();
    }
    const sidPins = this.pinStateInp.subarray(BUS_CHIPS_BEFORE_SID * NUM_PINS);
    if (version < 4) {
      this.mcuCyclesBehind[SID] = this.pioCyclesBehind[SID] = 0;
      sidPins.fill(GPIOPinState.InputPullUp);
    } else {
      this.mcuCyclesBehind[SID] = f64();
      this.pioCyclesBehind[SID] = f64();
      for (let i = 0; i < NUM_PINS; i++) sidPins[i] = i32();
    }
  }
}

/** RunnerState.lineChanges in a snapshot. */
export function lineChangesIn([runner]: readonly Uint8Array[]): number {
  return new DataView(runner.buffer, runner.byteOffset).getInt32(LINE_CHANGES_OFFSET, true);
}

/** A line between the C64 and the drive. */
export interface LineState {
  label: string;
  level: boolean;
  /** The chips that pull it low. */
  pulledBy: string[];
}

/** One 6510 cycle in MAIN, or one tick in VIC. */
export interface LoopStats {
  startCycle: number;
  duration: number;
  /** Idle cycles of core 0 and core 1. */
  idle: number;
  idle2: number;
  vic_h: number;
  vic_l: number;
  /** The address on the 6510 bus; 0 for VIC. */
  addr6510: number;
  cycle6510: number;
}

export interface CosimHooks {
  onUartByte?(chip: number, value: number): void;
  /** A trace tag starting with `!`; `cycles` is the count of the core that ran into it. */
  onEventTag?(chip: number, core: number, tag: string, cycles: number): void;
  onMainLoop?(stats: LoopStats): void;
  onVicLoop?(stats: LoopStats): void;
  /** A sample of the SID's output, signed 16 bit; see SoundSampler. */
  onSound?(index: number, value: number): void;
}

export interface CosimFirmware {
  /** Intel HEX texts in the order of CHIPS; null or left out for an optional chip that is missing. */
  hex: readonly (string | null)[];
  /** Address of the 6510 address variable in MAIN. */
  cpuAddrOffset: number;
  /** Address of the picture (FRAME_WIDTH x FRAME_HEIGHT, RGB332) in OUTPUT. */
  frameBufferOffset: number;
  /** Address of the C64's memory in MAIN. Only needed for typing. */
  c64MemoryOffset?: number;
  /** What to type once the C64 waits for input: PETSCII, `\r` for Return. */
  typeText?: string;
  /** LINE_DELAYS if missing. */
  lineDelays?: LineDelays;
  /** Cycles of the floppy in 400 cycles of MAIN; FLOPPY_CLOCK if missing. */
  floppyClock?: number;
}

/** Why the simulation can't go on: a PIO error, or the firmware's `_quit` tag. */
export interface CosimStop {
  readonly reason: 'error' | 'quit';
  readonly message: string;
}

/** SRAM or flash from an address on, up to its end, without side effects; empty elsewhere. */
export function peek(chip: RP2040 | RP2350, address: number, length: number): Uint8Array {
  const offset = address & 0xffffff;
  const region = address >>> 24;
  const memory = region === 0x20 ? chip.sram : region === 0x10 ? chip.flash : null;
  return memory ? memory.subarray(offset, offset + length) : new Uint8Array(0);
}

/** The 16 bits at an address in SRAM or flash; -1 elsewhere. */
export function peek16(chip: RP2040 | RP2350, address: number): number {
  const bytes = peek(chip, address, 2);
  return bytes.length === 2 ? bytes[0] | (bytes[1] << 8) : -1;
}

/** Looks out for an event while the simulation runs. */
export interface Watch {
  /** To be called after every step: whether the event happened in it. */
  done(): boolean;
  /** Has to be called in the end. There can only be one watch at a time. */
  remove(): void;
}

/** An instruction that did something with a pixel. */
export interface PixelAccess {
  /** The position after the step it was executed in. */
  cycles: number;
  core: number;
  pc: number;
}

/** The latest write of a pixel to the frame buffer. */
export interface PixelWatch extends Watch {
  stored: PixelAccess;
  /**
   * Where VIC handed over the pixel to its PIO, which sends it to OUTPUT. Null if OUTPUT made it
   * itself, or if that was before the watch started.
   */
  sent: PixelAccess | null;
}

/** Sees every instruction of a chip right before, and right after it is executed. */
interface Probe {
  before?(core: number, pc: number): void;
  after?(core: number, pc: number): void;
}

/**
 * Cycles of OUTPUT in which it stores the pixels of a word from VIC. The next word comes after
 * about 300.
 */
const STORE_CYCLES = 300;

/**
 * Whether an instruction is a store that covers `address`. Leaves out the ones relative to the
 * stack pointer.
 */
function storesTo(registers: Uint32Array, opcode: number, address: number): boolean {
  const base = registers[(opcode >> 3) & 7];
  const offset = (opcode >> 6) & 31;
  let start: number;
  let size: number;
  switch (opcode >> 11) {
    case 0b01010: // STR, STRH, STRB, LDRSB with a register as offset
      start = base + registers[offset & 7];
      size = [4, 2, 1, 0][(opcode >> 9) & 3];
      break;
    case 0b01100: // STR
      start = base + offset * 4;
      size = 4;
      break;
    case 0b01110: // STRB
      start = base + offset;
      size = 1;
      break;
    case 0b10000: // STRH
      start = base + offset * 2;
      size = 2;
      break;
    case 0b11000: // STM
      start = registers[(opcode >> 8) & 7];
      size = 0;
      for (let list = opcode & 0xff; list; list >>= 1) size += (list & 1) * 4;
      break;
    default:
      return false;
  }
  start = start >>> 0;
  return start <= address && address < start + size;
}

/** Measures where the SRAM is in a serialized state. */
class SramFinder extends SaveStateStream {
  at = -1;

  constructor(private readonly sram32: Uint32Array) {
    super(true, true);
  }

  u32array(a: Uint32Array, len: number) {
    if (a === this.sram32) this.at = this.pos;
    super.u32array(a, len);
  }
}

/** What RP2040/RP2350.loadFirmware() does with an entry PC, for a firmware text. */
function loadChip(chip: RP2040 | RP2350, hex: string, entryPc: number | null) {
  loadFirmwareFromHex(chip, hex);
  chip.reset();
  if (entryPc !== null) {
    chip.core[0].PC = entryPc;
    chip.core[1].PC = entryPc;
  }
  // Loading counts as a flash change. The count is part of a chip's state, which only restores
  // onto a chip with the same count.
  if (chip instanceof RP2040) {
    chip['flashChanges'] = 1;
  } else {
    chip['flashChanges'] = 1;
    chip['logXipState']();
  }
}

const isLow = (chip: RP2040 | RP2350, gpio: number) => chip.gpio[gpio].value === GPIOPinState.Low;

type Chip = RP2040 | RP2350;

/** The PIO error in an FDEBUG value, or an empty string. */
function pioError(fdebug: number, ignoreTxStall: boolean): string {
  if (!ignoreTxStall && fdebug & 0x0f000000) return `TX STALL: ${(fdebug >> 24) & 15}`;
  if (fdebug & 0x000f0000) return `TX OVERFLOW: ${(fdebug >> 16) & 15}`;
  if (fdebug & 0x00000f00) return `RX UNDERFLOW: ${(fdebug >> 8) & 15}`;
  return '';
}

export class Cosim {
  readonly main = new RP2350();
  readonly vic = new RP2350();
  readonly output = new RP2040();
  readonly floppy: RP2350 | null;
  /** In the order of CHIPS; null for an optional one without firmware. */
  readonly chips: readonly (Chip | null)[];
  readonly runner = new RunnerState();

  /** The slice that outputs the sound, and what takes samples of it if somebody wants them. */
  private readonly soundSlice: RP2040['pwm']['channels'][0] | null = null;
  private readonly sound: SoundSampler | null = null;
  /** The numbers of the chips on the bus that are there, and these chips. */
  private readonly busIds: readonly number[];
  private readonly busChips: readonly Chip[];
  private readonly cia1 = new RP2040();
  private readonly cia2 = new RP2040();
  private readonly cpuAddrOffset: number;
  private readonly frameBufferOffset: number;
  private debugTags = ['', '', '', '']; // the tags in the previous debug line
  private snapshotBuffer: Uint8Array | null = null;
  /** By chip number. */
  private readonly probes: (Probe | null)[] = CHIPS.map(() => null);
  private onTag: ((chip: number, core: number, tag: string) => void) | null = null;
  /** Whether a chip changed one of its pins that tickLines() looks at. */
  private linesChanged = true;
  /** Whether edges are on their way on the lines. */
  private linesBusy = false;
  private readonly lineDelays: LineDelays;
  private readonly floppyClock: number;

  constructor(private readonly firmware: CosimFirmware, private readonly hooks: CosimHooks = {}) {
    const { hex } = firmware;
    const missing = CHIPS.filter((_, id) => !isOptional(id) && !hex[id]);
    if (missing.length || hex.length > NUM_CHIPS) {
      const names = missing.map(({ name }) => name).join(', ') || 'none';
      throw new Error(`Got ${hex.length} firmware files, missing: ${names}`);
    }
    if (firmware.typeText && firmware.c64MemoryOffset === undefined) {
      throw new Error("Can't type without the address of the C64's memory");
    }
    const { fall, rise, inverter } = (this.lineDelays = firmware.lineDelays ?? LINE_DELAYS);
    if (!(fall >= 0 && rise >= fall && inverter >= 0 && fall + inverter <= 31)) {
      throw new Error(`Bad line delays: ${fall}, ${rise}, ${inverter}`);
    }
    this.runner.lineReleased.fill(rise - fall + 1);
    this.floppyClock = firmware.floppyClock ?? FLOPPY_CLOCK;
    if (!(this.floppyClock >= 1)) throw new Error(`Bad floppy clock: ${this.floppyClock}`);
    this.floppy = hex[FLOPPY] ? new RP2350() : null;
    this.chips = [
      this.main,
      this.vic,
      this.output,
      this.cia1,
      this.cia2,
      this.floppy,
      hex[SID] ? new RP2040() : null,
    ];
    const sid = this.chips[SID];
    const { onSound } = hooks;
    if (sid && onSound) {
      this.soundSlice = (sid as RP2040).pwm.channels[SOUND_SLICE];
      this.sound = new SoundSampler(MAIN_HZ, onSound);
    }
    this.busIds = BUS_CHIPS.filter((id) => this.chips[id]);
    this.busChips = this.busIds.map((id) => this.chips[id]!);
    this.cpuAddrOffset = firmware.cpuAddrOffset;
    this.frameBufferOffset = firmware.frameBufferOffset;

    this.eachChip((chip, id) => {
      loadChip(chip, hex[id]!, CHIPS[id].entryPc);
      if (chip instanceof RP2040) chip.core1.waiting = true;
      chip.uart[0].onByte = (value) => this.hooks.onUartByte?.(id, value);
      const tags = this.runner.tags[id];
      chip.onTrace = (core, _pc, tag) => {
        tags[core] = tag;
        if (this.onTag) this.onTag(id, core, tag);
        if (tag.startsWith('!')) {
          this.hooks.onEventTag?.(id, core, tag, core == 0 ? chip.core0.cycles : chip.core1.cycles);
        }
      };
    });

    const { pinStateInp } = this.runner;
    this.busChips.forEach((chip, position) => {
      BUS_GPIO.forEach((gpio, pin) => {
        const index = position * NUM_PINS + pin;
        chip.gpio[gpio].addListener((state) => {
          pinStateInp[index] = state;
        });
      });
    });
    this.eachChip((chip) => {
      for (let i = 11; i < 30; i++) chip.gpio[i].setInputValue(true);
      chip.gpio[0].setInputValue(true);
      chip.gpio[1].setInputValue(true);
    });
    if (this.floppy) for (const gpio of BUS_GPIO) this.floppy.gpio[gpio].setInputValue(true);

    const watchLines = (chip: RP2040 | RP2350, gpios: readonly number[]) => {
      for (const gpio of gpios) chip.gpio[gpio].addListener(() => (this.linesChanged = true));
    };
    watchLines(this.main, [RESET_GPIO]);
    watchLines(this.cia1, PORT_GPIO);
    watchLines(this.cia2, PORT_GPIO);
    if (this.floppy) watchLines(this.floppy, LINE_GPIO);
  }

  /** Throws if the chip is missing. */
  chip(id: number): Chip {
    const chip = this.chips[id];
    if (!chip) throw new Error(`There is no ${CHIPS[id]?.name ?? id} here`);
    return chip;
  }

  /** Calls `visit` for the chips that are there. */
  private eachChip(visit: (chip: Chip, id: number) => void) {
    this.chips.forEach((chip, id) => chip && visit(chip, id));
  }

  /** The cycle counter of MAIN's core 0, the time base of the simulation. */
  get mainCycles(): number {
    return this.main.core0.cycles;
  }

  /** The address the 6510 currently has on its bus. */
  get addr6510(): number {
    return this.main.readUint16(this.cpuAddrOffset);
  }

  /** Copies the picture in OUTPUT's memory, one RGB332 byte per pixel. */
  readFrameBuffer(target = new Uint8Array(FRAME_WIDTH * FRAME_HEIGHT)): Uint8Array {
    for (let i = 0; i < FRAME_WIDTH * FRAME_HEIGHT; i++) {
      target[i] = this.output.readUint8(this.frameBufferOffset + i);
    }
    return target;
  }

  /**
   * Runs one instruction on MAIN's core 0 and lets everything else catch up. Returns null, or why
   * the simulation has to stop.
   */
  step(): CosimStop | null {
    const { busChips, busIds, main, runner } = this;
    const { mcuCyclesBehind, pioCyclesBehind } = runner;
    const mainTags = runner.tags[MAIN];

    // run MAIN for one step, take note of how many cycles that took...
    const startCycle = main.core0.cycles;
    const consumed = this.stepCores(MAIN);
    pioCyclesBehind[MAIN] += consumed;
    if (mainTags[0].startsWith('*')) runner.mainIdleCycles += consumed;
    if (mainTags[1].startsWith('*')) runner.mainIdle2Cycles += consumed;

    // ...then step the other chips until they caught up.
    for (let i = 1; i < busIds.length; i++) {
      const id = busIds[i];
      const cycles = id != OUTPUT ? consumed : consumed * OUTPUT_CLOCK_RATIO;
      mcuCyclesBehind[id] += cycles;
      pioCyclesBehind[id] += cycles;
      while (mcuCyclesBehind[id] > 0) {
        const stepped = this.stepCores(id);
        mcuCyclesBehind[id] -= stepped;
        if (id == VIC) this.trackVicLoop(stepped);
      }
    }
    if (this.sound) this.sound.add(startCycle, startCycle + consumed, this.soundDuty());
    if (this.floppy) {
      // Nothing on the IEC lines needs its PIOs to be closer to the ones of the other chips.
      mcuCyclesBehind[FLOPPY] += consumed * (this.floppyClock / 400);
      while (mcuCyclesBehind[FLOPPY] > 0) {
        const stepped = this.stepCores(FLOPPY);
        mcuCyclesBehind[FLOPPY] -= stepped;
        this.floppy.stepThings(stepped);
      }
    }

    // now, let PIOs catch up - done separately from the cores to reduce jitter
    const clockPin = this.output.gpio[CLOCK_GPIO];
    for (let i = 0; i < consumed; i++) {
      // follow the bus state for the debug line
      const clockPinState = clockPin.inputValue ? 1 : 0;
      if (clockPinState != runner.clockPinState) {
        if (clockPinState == 1) {
          runner.busState = (runner.busState + 1) % 5;
          if (runner.busState == 0) runner.busCycleStartAt = startCycle + i;
        }
        runner.clockPinState = clockPinState;
      }

      for (let k = 0; k < busIds.length; k++) {
        const id = busIds[k];
        if (pioCyclesBehind[id] > 0) {
          pioCyclesBehind[id] -= 1;
          busChips[k].stepThings(1);
        }
      }
      this.tickBus();
    }
    if (this.linesChanged || this.linesBusy) this.tickLines(consumed);

    for (let i = 0; i < busIds.length; i++) {
      const id = busIds[i];
      for (let pio = 0; pio <= 1; pio++) {
        if (id == VIC && pio == 0) continue; // ignore VIC gfx pio
        if (id == OUTPUT && pio == 1) continue;
        const { fdebug } = busChips[i].pio[pio];
        if (fdebug & 0x0f0f0f00) {
          // ignore MAIN TX stalls for now, and SID's: its audio output may run dry
          const error = pioError(fdebug, id == MAIN || id == SID);
          if (error) {
            return { reason: 'error', message: `${CHIPS[id].name} PIO ${pio} ${error}` };
          }
        }
      }
    }

    const { PC } = main.core0;
    if (runner.mainCycleStartOff == 0 && mainTags[0] == 'cycle start') {
      runner.mainCycleStartOff = PC;
      runner.mainCycleStartAt = main.core0.cycles;
    } else if (PC == runner.mainCycleStartOff) {
      this.finishMainLoop();
    } else if (mainTags[0] == '_quit') {
      return { reason: 'quit', message: 'Debug encountered _quit' };
    }
    return null;
  }

  /** Duty cycle of the SID's sound output, 0 to 1. */
  private soundDuty(): number {
    const { csr, cc, top } = this.soundSlice!;
    return csr & 1 ? Math.min(1, (cc >>> 16) / (top + 1)) : 0;
  }

  private stepCores(id: number): number {
    const probe = this.probes[id];
    return probe !== null ? this.stepCoresProbed(id, probe) : this.chips[id]!.stepCores();
  }

  /**
   * stepCores() of a chip, one instruction at a time. Temporary wrappers around the methods of
   * the cores would be simpler, but they leave everything slower after they are removed.
   */
  private stepCoresProbed(id: number, probe: Probe): number {
    const chip = this.chips[id]!;
    const { core0, core1 } = chip;
    const start = core0.cycles;
    chip.currentCore = 0;
    this.executeProbed(probe, core0, 0);
    chip.currentCore = 1;
    // Looks for interrupts before the first instruction, without executing one.
    core1.executeInstructionsUpTo(-1);
    if (core1.waiting) core1.executeInstructionsUpTo(core0.cycles);
    while (core1.cycles < core0.cycles) this.executeProbed(probe, core1, 1);
    return core0.cycles - start;
  }

  private executeProbed(probe: Probe, cpu: RP2040['core0'] | RP2350['core0'], core: number) {
    // An interrupt has to be taken first, to know what is executed. executeInstruction() must not
    // look for another one then, and has to leave the flag as it is without a probe.
    let updated = false;
    if (cpu.interruptsUpdated) {
      if (!(cpu instanceof CortexM0Core)) cpu.checkForInterrupts();
      else if (!cpu.waiting) cpu.checkForInterrupts();
      updated = cpu.interruptsUpdated && !cpu.waiting;
      if (updated) cpu.interruptsUpdated = false;
    }
    const dividing = !(cpu instanceof CortexM0Core) && cpu['divStall'] > 0;
    const pc = cpu.PC >>> 0;
    const executes = !cpu.waiting && !dividing;
    if (executes) probe.before?.(core, pc);
    cpu.executeInstruction();
    if (executes) probe.after?.(core, pc);
    if (updated) cpu.interruptsUpdated = true;
  }

  private trackVicLoop(cycles: number) {
    const { runner } = this;
    const tags = runner.tags[VIC];
    if (tags[0].startsWith('*')) runner.vicIdleCycles += cycles;
    if (tags[1].startsWith('*')) runner.renderIdleCycles += cycles;
    if (runner.vicCycleState != 0 && tags[0] == '^vic tick') {
      runner.vicCycleState = 0;
      runner.vicCycleStartAt = this.vic.core0.cycles;
    } else if (runner.vicCycleState != 1 && tags[0] == '$vic tick') {
      runner.vicCycleState = 1;
      this.hooks.onVicLoop?.({
        startCycle: runner.vicCycleStartAt,
        duration: this.vic.core0.cycles - runner.vicCycleStartAt,
        idle: runner.vicIdleCycles,
        idle2: runner.renderIdleCycles,
        vic_h: runner.vicH,
        vic_l: runner.vicL,
        addr6510: 0,
        cycle6510: runner.cycles6510,
      });
      runner.vicIdleCycles = 0;
      runner.renderIdleCycles = 0;
    }
  }

  private finishMainLoop() {
    const { runner } = this;
    const { cycles } = this.main.core0;
    this.hooks.onMainLoop?.({
      startCycle: runner.mainCycleStartAt,
      duration: cycles - runner.mainCycleStartAt,
      idle: runner.mainIdleCycles,
      idle2: runner.mainIdle2Cycles,
      vic_h: runner.vicH,
      vic_l: runner.vicL,
      addr6510: this.addr6510,
      cycle6510: runner.cycles6510,
    });
    runner.cycles6510++;
    runner.mainIdleCycles = 0;
    runner.mainIdle2Cycles = 0;
    runner.vicH++;
    if (runner.vicH > 62) {
      runner.vicH = 0;
      runner.vicL++;
      if (runner.vicL >= 312) runner.vicL = 0;
    }
    runner.mainCycleStartAt = cycles;
    if (this.firmware.typeText) this.type(this.firmware.typeText);
  }

  /** Puts the next characters into the C64's keyboard buffer when it waits for input. */
  private type(text: string) {
    const { main, runner } = this;
    const memory = this.firmware.c64MemoryOffset!;
    if (runner.typed >= text.length) return;
    const waiting =
      main.readUint8(memory + CURSOR_OFF) === 0 &&
      main.readUint8(memory + KEY_COUNT) === 0 &&
      main.readUint16(memory + BASIC_VECTOR) !== 0;
    if (!waiting) {
      runner.waitingSince = -1;
    } else if (runner.waitingSince < 0) {
      runner.waitingSince = this.mainCycles;
    } else if (this.mainCycles - runner.waitingSince >= TYPING_PAUSE) {
      let count = 0;
      let last = '';
      // Up to the end of the line: the C64 is busy with it then.
      while (count < KEY_BUFFER_SIZE && runner.typed < text.length && last !== '\r') {
        last = text[runner.typed++];
        main.writeUint8(memory + KEY_BUFFER + count++, last.charCodeAt(0));
      }
      main.writeUint8(memory + KEY_COUNT, count);
      runner.waitingSince = -1;
    }
  }

  /** The lines to the drive, in the order of LINE_LABELS. */
  lineStates(): LineState[] {
    const { cia2, main, floppy, runner } = this;
    return LINE_LABELS.map((label, i) => {
      const pulledBy: string[] = [];
      if (i === LINE_OUT.length) {
        if (isLow(main, RESET_GPIO)) pulledBy.push(CHIPS[MAIN].name);
      } else if (!isLow(cia2, PORT_GPIO[LINE_OUT[i]])) {
        pulledBy.push(CHIPS[CIA2].name);
      }
      if (floppy && isLow(floppy, LINE_GPIO[i])) pulledBy.push(CHIPS[FLOPPY].name);
      return { label, level: !!((runner.lines >> i) & 1), pulledBy };
    });
  }

  /**
   * Passes on what the chips drive on their pins that are not on the bus. All of these are open
   * collector: high unless somebody pulls them low. Chips also read back their own pins.
   * `cycles` have passed since the last call; if it was longer ago, no edges were on their way.
   */
  private tickLines(cycles: number) {
    const { cia1, cia2, main, floppy, runner } = this;
    const { fall, rise, inverter } = this.lineDelays;
    this.linesChanged = false;
    this.linesBusy = false;
    const portPins = (cia: RP2040) => {
      let levels = 0;
      PORT_GPIO.forEach((gpio, i) => (levels |= isLow(cia, gpio) ? 0 : 1 << i));
      return levels;
    };

    let port = portPins(cia2);
    let lines = 0;
    for (let i = 0; i < NUM_LINES; i++) {
      const reset = i === LINE_OUT.length;
      const pulls = [
        reset ? isLow(main, RESET_GPIO) : !!((port >> LINE_OUT[i]) & 1),
        !!floppy && isLow(floppy, LINE_GPIO[i]),
      ];
      let arrived = 0;
      pulls.forEach((pull, from) => {
        const index = from * NUM_LINES + i;
        const before = runner.linePulls[index];
        const held = -(before & 1); // the level at the end of the last call lasted until now
        let now = cycles < 32 ? (before << cycles) | (held & ((1 << cycles) - 1)) : held;
        now = (now & ~1) | (pull ? 1 : 0);
        runner.linePulls[index] = now;
        if (now !== 0 && now !== -1) this.linesBusy = true;
        arrived |= now >>> (fall + (from === 0 && !reset ? inverter : 0));
      });
      const lastPull = 31 - Math.clz32(arrived & -arrived); // the lowest bit
      let released = arrived ? lastPull : runner.lineReleased[i] + cycles;
      if (released > rise - fall) {
        released = rise - fall + 1;
        lines |= 1 << i;
      } else if (!(arrived & 1)) {
        this.linesBusy = true;
      }
      runner.lineReleased[i] = released;
    }
    if (!(lines & 0b010)) port &= ~(1 << CLK_IN);
    if (!(lines & 0b100)) port &= ~(1 << DATA_IN);

    [portPins(cia1), port].forEach((levels, i) => {
      const changed = levels ^ runner.ports[i];
      runner.ports[i] = levels;
      PORT_GPIO.forEach((gpio, pin) => {
        if ((changed >> pin) & 1) {
          (i ? cia2 : cia1).gpio[gpio].setInputValue(!!((levels >> pin) & 1));
        }
      });
    });
    const changed = lines ^ runner.lines;
    runner.lines = lines;
    LINE_GPIO.forEach((gpio, i) => {
      if ((changed >> i) & 1) floppy?.gpio[gpio].setInputValue(!!((lines >> i) & 1));
    });
    if (changed) runner.lineChanges++;
    if (changed & 0b1000) main.gpio[RESET_GPIO].setInputValue(!!(lines & 0b1000));
  }

  /** Moves the bus on by one cycle: what the chips drive arrives BUS_LATENCY cycles later. */
  private tickBus() {
    const { pinStateInp, pinStateRes } = this.runner;
    const { busChips } = this;
    const inputs = busChips.length * NUM_PINS;
    // pinStateRes is a pipeline that gets shifted to the right:
    //                         s7s6s5s4s3s2s1
    // queued input (two bits) ^^          ^^ state visible on input pins
    for (let pin = 0; pin < NUM_PINS; pin++) {
      let driven = 0;
      for (let i = pin; i < inputs; i += NUM_PINS) {
        driven |= DRIVE_BITS[pinStateInp[i]];
      }

      const queue = pinStateRes[pin];
      // in case all are inputs, just keep state (TODO pullup after some time or similar)
      if (driven == 0b00) driven = (queue >> (BUS_LATENCY * 2)) & 0b11;

      const shifted = (queue | (driven << ((BUS_LATENCY + 1) * 2))) >> 2;
      pinStateRes[pin] = shifted;
      const visible = shifted & 0b11;
      if ((queue & 0b11) != visible) {
        const value = (visible & 0b01) == 0; // any single Low will pull down bus
        for (let i = 0; i < busChips.length; i++) {
          busChips[i].gpio[BUS_GPIO[pin]].setInputValue(value);
        }
      }
    }
  }

  /**
   * A core is about to execute the instruction at `address`, or did so in the middle of a step. If
   * it is there already, that one doesn't count.
   */
  watchPc(chipId: number, core: number, address: number): Watch {
    const chip = this.chip(chipId);
    const cpu = core ? chip.core1 : chip.core0;
    let current = cpu.PC >>> 0 === address;
    let hit = false;
    this.probes[chipId] = {
      before: (executing, pc) => {
        if (executing !== core || pc !== address) return;
        if (current) current = false;
        else hit = true;
      },
    };
    return {
      done: () => hit || (!current && cpu.PC >>> 0 === address),
      remove: () => (this.probes[chipId] = null),
    };
  }

  /** A core reports a trace tag that starts with `text`. */
  watchTag(chipId: number, core: number, text: string): Watch {
    let hit = false;
    this.onTag = (chip, from, tag) => {
      if (chip === chipId && from === core && tag.startsWith(text)) hit = true;
    };
    return { done: () => hit, remove: () => (this.onTag = null) };
  }

  /**
   * A core of OUTPUT writes a pixel of the picture, with whatever value. Follows the words with the
   * pixels from VIC to there: a core of VIC puts them into a FIFO, the PIOs move them over the bus
   * into a FIFO of OUTPUT, and a core of OUTPUT takes them from there.
   */
  watchPixel(x: number, y: number): PixelWatch {
    const { output, vic } = this;
    const address = this.frameBufferOffset + y * FRAME_WIDTH + x;
    // The firmware's setup of a PIO replaces its FIFOs, so these must not be kept.
    const sender = vic.pio[1].machines[1];
    const receiver = output.pio[1].machines[0];

    /** Words that VIC put into its FIFO, up to the ones that have left it. */
    let queued: PixelAccess[] = [];
    /** Origins of the words in OUTPUT's FIFO. */
    const arrived: (PixelAccess | null)[] = new Array(receiver.rxFIFO.itemCount).fill(null);
    /** The latest word each core of OUTPUT has taken. */
    const taken = output.core.map(() => ({ from: null as PixelAccess | null, at: -Infinity }));
    let inStep: PixelAccess[] = [];
    let hit = false;

    const watch: PixelWatch = {
      stored: { cycles: 0, core: 0, pc: 0 },
      sent: null,
      done: () => {
        for (const access of inStep) access.cycles = this.mainCycles;
        inStep = [];
        if (receiver.rxFIFO.itemCount > arrived.length) {
          const leftAt = queued.length - sender.txFIFO.itemCount - 1;
          arrived.push(queued[leftAt] ?? null);
          queued = queued.slice(Math.max(0, leftAt));
        }
        const result = hit;
        hit = false;
        return result;
      },
      remove: () => (this.probes[VIC] = this.probes[OUTPUT] = null),
    };

    let before = 0;
    this.probes[VIC] = {
      before: () => (before = sender.txFIFO.itemCount),
      after: (core, pc) => {
        if (sender.txFIFO.itemCount === before) return;
        const access = { cycles: 0, core, pc };
        queued.push(access);
        inStep.push(access);
      },
    };
    this.probes[OUTPUT] = {
      before: (core, pc) => {
        const { registers, cycles } = output.core[core];
        if (!storesTo(registers, peek16(output, pc), address)) return;
        hit = true;
        const { from, at } = taken[core];
        watch.sent = cycles - at < STORE_CYCLES ? from : null;
        watch.stored = { cycles: 0, core, pc };
        inStep.push(watch.stored);
      },
      after: (core) => {
        if (receiver.rxFIFO.itemCount === arrived.length) return;
        taken[core] = { from: arrived.shift() ?? null, at: output.core[core].cycles };
      },
    };
    return watch;
  }

  /** `there` becomes true, after it was false. */
  watchArrival(there: () => boolean): Watch {
    let before = there();
    return {
      done: () => {
        const now = there();
        const arrived = now && !before;
        before = now;
        return arrived;
      },
      remove: () => undefined,
    };
  }

  /** The tags and PIO program counters that the last debug line stands for. */
  get lastDebugTags(): readonly string[] {
    return this.debugTags;
  }

  /** Makes the next debug line show all tags, also those that didn't change. */
  resetDebugLine() {
    this.debugTags = ['', '', '', ''];
  }

  /** The state of the system in one line. Tags that are as in the previous line are shortened. */
  debugLine(): string {
    const { main, vic, output, runner } = this;
    const { busState, tags } = runner;
    const colLen = 18;
    const hex = (value: number, digits: number) => value.toString(16).padStart(digits, '0');

    const machines = [
      { pio: main.pio[0], machine: 0 },
      { pio: vic.pio[1], machine: 0 },
      { pio: vic.pio[1], machine: 1 },
      { pio: output.pio[1], machine: 0 },
    ];
    const pcs = machines.map(({ pio, machine }) => pio.machines[machine].pc);
    const previous = this.debugTags;
    const current = [...tags[MAIN], ...tags[VIC], ...pcs.map((pc) => pc.toString())];
    this.debugTags = current;
    const columns = current.map((tag, i) => {
      if (i < 4) return (tag == previous[i] ? '...' : tag).padEnd(colLen);
      if (tag == previous[i]) return '~~ ';
      const opcode = machines[i - 4].pio.instructions[pcs[i - 4]] & 0b1110000011100000;
      let annotation = ' ';
      if (opcode == 0b0100000000000000) annotation = 'i'; // IN PINS
      else if (opcode == 0b0110000000000000) annotation = 'o'; // OUT PINS
      else if (opcode == 0b0110000010000000) annotation = 'd'; // OUT PINDIRS
      return tag.padStart(2, '0') + annotation;
    });

    const { cycles } = main.core0;
    const cycleTag = (
      cycles == runner.mainCycleStartAt ? `${cycles}` : `+${cycles - runner.mainCycleStartAt}`
    ).padStart(10, ' ');
    const busTag = (cycles - runner.busCycleStartAt).toString().padStart(3, ' ');
    const busLabel = busState >= 0 ? BUS_STATE_LABELS[busState] : '---';

    const pins = BUS_GPIO.map((gpio) => (output.gpio[gpio].inputValue ? 1 : 0));
    const dataBits = pins.slice(1).reverse().join('');
    const { rxFIFO, txFIFO } = vic.pio[1].machines[0];

    return (
      `${cycleTag} / ${busTag} | ${busLabel}` +
      ` | M ${hex(main.core0.PC, 8)}/${columns[0]} ${hex(main.core1.PC, 8)}/${columns[1]}` +
      ` | V ${hex(vic.core0.PC, 8)}/${columns[2]} ${hex(vic.core1.PC, 8)}/${columns[3]}` +
      ` | M_PIO@${columns[4]} V_PIO@${columns[5]}/r${rxFIFO.itemCount}/t${txFIFO.itemCount}` +
      ` V_OUT@${columns[6]} O_INP@${columns[7]}` +
      ` | V_H_COUNT@${runner.vicH.toString().padStart(2, '0')} 6510@${hex(this.addr6510, 4)}` +
      ` ${pins[0]} ${dataBits} ${hex(parseInt(dataBits, 2), 2)}` +
      ` | IEC@${LINE_LABELS.map((_, i) => (runner.lines >> i) & 1).join('')}`
    );
  }

  /**
   * The state of the whole system between two steps: the runner state, then each chip's
   * serialize() output, cut to the size its header gives. The part of a missing chip is empty.
   */
  snapshot(): Uint8Array[] {
    if (!this.snapshotBuffer) {
      this.snapshotBuffer = new Uint8Array(
        Math.max(...this.chips.map((c) => (c ? c.serializeSize(0) : 0)))
      );
    }
    const buffer = this.snapshotBuffer;
    const header = new Uint32Array(buffer.buffer, 0, SAVE_STATE_HEADER_WORDS);
    const parts = [this.runner.encode()];
    this.chips.forEach((chip, id) => {
      if (!chip) return parts.push(new Uint8Array(0));
      if (!chip.serialize(buffer, buffer.length, 0)) {
        throw new Error(`Could not serialize ${CHIPS[id].name}`);
      }
      const bodyWords = header[5];
      return parts.push(buffer.slice(0, (SAVE_STATE_HEADER_WORDS + bodyWords) * 4));
    });
    return parts;
  }

  /** A chip's SRAM in a snapshot. */
  sramIn(parts: readonly Uint8Array[], chipId: number): Uint8Array {
    const chip = this.chip(chipId);
    const part = parts[1 + chipId];
    const finder = new SramFinder(chip.sram32);
    finder.flags = new DataView(part.buffer, part.byteOffset).getUint32(8, true);
    chip.transferState(finder);
    // Sections of variable size come before the memory images, so only the distance from the end
    // is the same in all states.
    const start = part.length - (finder.pos - finder.at) * 4;
    return part.subarray(start, start + chip.sram.length);
  }

  /**
   * Continues from a snapshot taken with the same firmware. Throws if a part doesn't fit; the
   * chips before that part are then restored already, so the instance should be dropped.
   */
  restore(parts: readonly Uint8Array[]): void {
    if (parts.length !== 1 + NUM_CHIPS) {
      throw new Error(`Expected ${1 + NUM_CHIPS} snapshot parts, got ${parts.length}`);
    }
    this.eachChip((chip, id) => {
      const part = parts[1 + id];
      if (id === FLOPPY) this.undoFlashWrites(part);
      // unserialize() reads from the start of the underlying buffer, in whole words
      const whole = part.byteOffset === 0 && part.byteLength === part.buffer.byteLength;
      const data = whole ? part : part.slice();
      if (data.length % 4 !== 0 || !chip.unserialize(data, data.length)) {
        throw new Error(`Snapshot does not fit ${CHIPS[id].name}`);
      }
    });
    // Last, because restoring a chip may call the GPIO listeners.
    this.runner.decode(parts[0]);
    this.sound?.reset();
    this.linesChanged = true; // finds out whether edges are on their way
    this.resetDebugLine();
  }

  /**
   * The drive can write to its flash. A state only holds the flash if that was written before, so
   * one from before the first write needs the firmware as it was loaded.
   */
  private undoFlashWrites(part: Uint8Array) {
    const { floppy } = this;
    if (!floppy || !floppy['flashWritten'] || part.length < SAVE_STATE_HEADER_WORDS * 4) return;
    const flags = new DataView(part.buffer, part.byteOffset).getUint32(8, true);
    if (flags & SAVE_STATE_FLAG_FLASH_WRITTEN) return;
    floppy.flash.fill(0xff);
    loadFirmwareFromHex(floppy, this.firmware.hex[FLOPPY]!);
    floppy.invalidateDecodeCache();
    floppy['flashWritten'] = false;
    floppy['flashChanges'] = 1;
  }
}
