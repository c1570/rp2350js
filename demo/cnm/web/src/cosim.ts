/**
 * Co-simulation of the five cnm64 chips, wired together through a virtual bus on GPIO 2 to 10.
 *
 * Has no Node dependencies: the caller passes the firmware as text and gets everything that
 * leaves the simulation through hooks and return values. The layout of the runner state and the
 * order of a restore are defined in ../../FORMAT.md.
 */
import { CortexM0Core } from '../../../../src/cortex-m0-core';
import { GPIOPinState } from '../../../../src/gpio-pin';
import { RP2040 } from '../../../../src/rp2040';
import { RP2350 } from '../../../../src/rp2350';
import { loadFirmwareFromHex } from '../../../../src/utils/load-firmware';
import { SAVE_STATE_HEADER_WORDS, SaveStateStream } from '../../../../src/utils/save-state';

export interface ChipInfo {
  readonly name: string;
  readonly type: 'rp2040' | 'rp2350';
  readonly entryPc: number;
}

/** The chips in the order used everywhere: hex files, tags, hooks, snapshot parts. */
export const CHIPS: readonly ChipInfo[] = [
  { name: 'MAIN', type: 'rp2350', entryPc: 0x10000036 },
  { name: 'VIC', type: 'rp2350', entryPc: 0x10000036 },
  { name: 'OUTPUT', type: 'rp2040', entryPc: 0x10000000 },
  { name: 'CIA1', type: 'rp2040', entryPc: 0x10000000 },
  { name: 'CIA2', type: 'rp2040', entryPc: 0x10000000 },
];
const NUM_CHIPS = CHIPS.length;
const MAIN = 0;
const VIC = 1;
const OUTPUT = 2;
const CIA1 = 3;
const CIA2 = 4;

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

export const FRAME_WIDTH = 400;
export const FRAME_HEIGHT = 300;

// OUTPUT runs at 295 MHz, the other chips at 400 MHz.
const OUTPUT_CLOCK_RATIO = 295 / 400;

const BUS_LATENCY = 7; // measured at 400MHz
// What a chip puts on the bus, as bit mask (1: low, 2: high), by GPIOPinState.
// TODO implement pullup etc.
const DRIVE_BITS = [0b01, 0b10, 0b00, 0b00, 0b00];

export const BUS_STATE_LABELS = ['p1 ', 'p2a', 'p2b', 'p3 ', 'p4 '];

export const RUNNER_STATE_VERSION = 1;
export const RUNNER_STATE_SIZE = 712;
const TAG_OFFSET = 392;
const TAG_SIZE = 32;

/** The state of the co-simulation outside of the chips. */
export class RunnerState {
  busState = -1;
  clockPinState = 0;
  vicH = 0;
  vicL = 0;
  vicCycleState = -1;
  mainCycleStartOff = 0;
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
  /** GPIOPinState by chip, then bus pin; all start in input pullup mode. */
  readonly pinStateInp = new Int32Array(NUM_CHIPS * NUM_PINS).fill(GPIOPinState.InputPullUp);
  /** Per bus pin, the queue of values on their way to the inputs; see tickBus(). */
  readonly pinStateRes = new Int32Array(NUM_PINS);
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
    i32(0);
    f64(this.busCycleStartAt);
    f64(this.mainCycleStartAt);
    f64(this.vicCycleStartAt);
    f64(this.cycles6510);
    f64(this.mainIdleCycles);
    f64(this.mainIdle2Cycles);
    f64(this.vicIdleCycles);
    f64(this.renderIdleCycles);
    this.mcuCyclesBehind.forEach(f64);
    this.pioCyclesBehind.forEach(f64);
    this.pinStateInp.forEach(i32);
    this.pinStateRes.forEach(i32);
    for (let i = 0; i < NUM_CHIPS * 2; i++) {
      const tag = this.tags[i >> 1][i & 1];
      const length = Math.min(tag.length, TAG_SIZE - 1);
      for (let k = 0; k < length; k++) {
        bytes[TAG_OFFSET + i * TAG_SIZE + k] = tag.charCodeAt(k);
      }
    }
    return bytes;
  }

  /** Overwrites this state. Throws, leaving it as it is, if `bytes` has a different layout. */
  decode(bytes: Uint8Array): void {
    if (bytes.length !== RUNNER_STATE_SIZE) {
      throw new Error(`Runner state has ${bytes.length} instead of ${RUNNER_STATE_SIZE} bytes`);
    }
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
    if (version !== RUNNER_STATE_VERSION) {
      throw new Error(`Runner state has version ${version} instead of ${RUNNER_STATE_VERSION}`);
    }
    this.busState = i32();
    this.clockPinState = i32();
    this.vicH = i32();
    this.vicL = i32();
    this.vicCycleState = i32();
    this.mainCycleStartOff = i32();
    i32();
    this.busCycleStartAt = f64();
    this.mainCycleStartAt = f64();
    this.vicCycleStartAt = f64();
    this.cycles6510 = f64();
    this.mainIdleCycles = f64();
    this.mainIdle2Cycles = f64();
    this.vicIdleCycles = f64();
    this.renderIdleCycles = f64();
    for (let i = 0; i < NUM_CHIPS; i++) this.mcuCyclesBehind[i] = f64();
    for (let i = 0; i < NUM_CHIPS; i++) this.pioCyclesBehind[i] = f64();
    for (let i = 0; i < NUM_CHIPS * NUM_PINS; i++) this.pinStateInp[i] = i32();
    for (let i = 0; i < NUM_PINS; i++) this.pinStateRes[i] = i32();
    for (let i = 0; i < NUM_CHIPS * 2; i++) {
      const start = TAG_OFFSET + i * TAG_SIZE;
      let tag = '';
      for (let k = start; k < start + TAG_SIZE && bytes[k] !== 0; k++) {
        tag += String.fromCharCode(bytes[k]);
      }
      this.tags[i >> 1][i & 1] = tag;
    }
  }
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
}

export interface CosimFirmware {
  /** Intel HEX texts in the order of CHIPS. */
  hex: readonly string[];
  /** Address of the 6510 address variable in MAIN. */
  cpuAddrOffset: number;
  /** Address of the picture (FRAME_WIDTH x FRAME_HEIGHT, RGB332) in OUTPUT. */
  frameBufferOffset: number;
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
function loadChip(chip: RP2040 | RP2350, hex: string, entryPc: number) {
  loadFirmwareFromHex(chip, hex);
  chip.reset();
  chip.core[0].PC = entryPc;
  chip.core[1].PC = entryPc;
  // Loading counts as a flash change. The count is part of a chip's state, which only restores
  // onto a chip with the same count.
  if (chip instanceof RP2040) {
    chip['flashChanges'] = 1;
  } else {
    chip['flashChanges'] = 1;
    chip['logXipState']();
  }
}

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
  readonly chips: readonly (RP2040 | RP2350)[] = [
    this.main,
    this.vic,
    this.output,
    new RP2040(),
    new RP2040(),
  ];
  readonly runner = new RunnerState();

  private readonly cpuAddrOffset: number;
  private readonly frameBufferOffset: number;
  private debugTags = ['', '', '', '']; // the tags in the previous debug line
  private snapshotBuffer: Uint8Array | null = null;
  /** By chip number. */
  private readonly probes: (Probe | null)[] = CHIPS.map(() => null);
  private onTag: ((chip: number, core: number, tag: string) => void) | null = null;
  /** Whether a CIA changed one of its port pins. */
  private portsChanged = true;

  constructor(firmware: CosimFirmware, private readonly hooks: CosimHooks = {}) {
    if (firmware.hex.length !== NUM_CHIPS) {
      throw new Error(`Expected ${NUM_CHIPS} firmware files, got ${firmware.hex.length}`);
    }
    this.cpuAddrOffset = firmware.cpuAddrOffset;
    this.frameBufferOffset = firmware.frameBufferOffset;

    this.chips.forEach((chip, id) => {
      loadChip(chip, firmware.hex[id], CHIPS[id].entryPc);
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
    this.chips.forEach((chip, id) => {
      BUS_GPIO.forEach((gpio, pin) => {
        const index = id * NUM_PINS + pin;
        chip.gpio[gpio].addListener((state) => {
          pinStateInp[index] = state;
        });
      });
    });
    for (const chip of this.chips) {
      for (let i = 11; i < 30; i++) chip.gpio[i].setInputValue(true);
      chip.gpio[0].setInputValue(true);
      chip.gpio[1].setInputValue(true);
    }
    for (const id of [CIA1, CIA2]) {
      for (const gpio of PORT_GPIO) {
        this.chips[id].gpio[gpio].addListener(() => (this.portsChanged = true));
      }
    }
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
    const { chips, main, runner } = this;
    const { mcuCyclesBehind, pioCyclesBehind } = runner;
    const mainTags = runner.tags[MAIN];

    // run MAIN for one step, take note of how many cycles that took...
    const startCycle = main.core0.cycles;
    const consumed = this.stepCores(MAIN);
    pioCyclesBehind[MAIN] += consumed;
    if (mainTags[0].startsWith('*')) runner.mainIdleCycles += consumed;
    if (mainTags[1].startsWith('*')) runner.mainIdle2Cycles += consumed;

    // ...then step the other chips until they caught up.
    for (let id = 1; id < NUM_CHIPS; id++) {
      const cycles = id != OUTPUT ? consumed : consumed * OUTPUT_CLOCK_RATIO;
      mcuCyclesBehind[id] += cycles;
      pioCyclesBehind[id] += cycles;
      while (mcuCyclesBehind[id] > 0) {
        const stepped = this.stepCores(id);
        mcuCyclesBehind[id] -= stepped;
        if (id == VIC) this.trackVicLoop(stepped);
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

      for (let id = 0; id < NUM_CHIPS; id++) {
        if (pioCyclesBehind[id] > 0) {
          pioCyclesBehind[id] -= 1;
          chips[id].stepThings(1);
        }
      }
      this.tickBus();
    }
    if (this.portsChanged) this.tickPorts();

    for (let id = 0; id < NUM_CHIPS; id++) {
      for (let pio = 0; pio <= 1; pio++) {
        if (id == VIC && pio == 0) continue; // ignore VIC gfx pio
        if (id == OUTPUT && pio == 1) continue;
        const { fdebug } = chips[id].pio[pio];
        if (fdebug & 0x0f0f0f00) {
          const error = pioError(fdebug, id == MAIN); // ignore MAIN TX stalls for now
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

  private stepCores(id: number): number {
    const probe = this.probes[id];
    return probe !== null ? this.stepCoresProbed(id, probe) : this.chips[id].stepCores();
  }

  /**
   * stepCores() of a chip, one instruction at a time. Temporary wrappers around the methods of
   * the cores would be simpler, but they leave everything slower after they are removed.
   */
  private stepCoresProbed(id: number, probe: Probe): number {
    const chip = this.chips[id];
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
  }

  /**
   * The port pins of the CIAs are open collector: high unless pulled low. The CIAs read back their
   * own pins, which the KERNAL needs for read-modify-write accesses to a port.
   */
  private tickPorts() {
    this.portsChanged = false;
    for (const id of [CIA1, CIA2]) {
      for (const gpio of PORT_GPIO) {
        const pin = this.chips[id].gpio[gpio];
        pin.setInputValue(pin.value !== GPIOPinState.Low);
      }
    }
  }

  /** Moves the bus on by one cycle: what the chips drive arrives BUS_LATENCY cycles later. */
  private tickBus() {
    const { pinStateInp, pinStateRes } = this.runner;
    // pinStateRes is a pipeline that gets shifted to the right:
    //                         s7s6s5s4s3s2s1
    // queued input (two bits) ^^          ^^ state visible on input pins
    for (let pin = 0; pin < NUM_PINS; pin++) {
      let driven = 0;
      for (let i = pin; i < NUM_CHIPS * NUM_PINS; i += NUM_PINS) {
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
        for (let id = 0; id < NUM_CHIPS; id++) {
          this.chips[id].gpio[BUS_GPIO[pin]].setInputValue(value);
        }
      }
    }
  }

  /**
   * A core is about to execute the instruction at `address`, or did so in the middle of a step. If
   * it is there already, that one doesn't count.
   */
  watchPc(chipId: number, core: number, address: number): Watch {
    const chip = this.chips[chipId];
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
      ` ${pins[0]} ${dataBits} ${hex(parseInt(dataBits, 2), 2)}`
    );
  }

  /**
   * The state of the whole system between two steps: the runner state, then each chip's
   * serialize() output, cut to the size its header gives.
   */
  snapshot(): Uint8Array[] {
    if (!this.snapshotBuffer) {
      this.snapshotBuffer = new Uint8Array(Math.max(...this.chips.map((c) => c.serializeSize(0))));
    }
    const buffer = this.snapshotBuffer;
    const header = new Uint32Array(buffer.buffer, 0, SAVE_STATE_HEADER_WORDS);
    const parts = [this.runner.encode()];
    this.chips.forEach((chip, id) => {
      if (!chip.serialize(buffer, buffer.length, 0)) {
        throw new Error(`Could not serialize ${CHIPS[id].name}`);
      }
      const bodyWords = header[5];
      parts.push(buffer.slice(0, (SAVE_STATE_HEADER_WORDS + bodyWords) * 4));
    });
    return parts;
  }

  /** A chip's SRAM in a snapshot. */
  sramIn(parts: readonly Uint8Array[], chipId: number): Uint8Array {
    const chip = this.chips[chipId];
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
    this.chips.forEach((chip, id) => {
      const part = parts[1 + id];
      // unserialize() reads from the start of the underlying buffer, in whole words
      const whole = part.byteOffset === 0 && part.byteLength === part.buffer.byteLength;
      const data = whole ? part : part.slice();
      if (data.length % 4 !== 0 || !chip.unserialize(data, data.length)) {
        throw new Error(`Snapshot does not fit ${CHIPS[id].name}`);
      }
    });
    // Last, because restoring a chip may call the GPIO listeners.
    this.runner.decode(parts[0]);
    this.resetDebugLine();
  }
}
