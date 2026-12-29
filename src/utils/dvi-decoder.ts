import { FUNCTION_HSTX, GPIOPin } from '../gpio-pin';
import { HSTX_FIRST_GPIO, HSTX_OUTPUTS } from '../peripherals/hstx_rp2350';
import { RP2350 } from '../rp2350';
import { tmdsDecode, tmdsEncode } from '../tmds';

/** Which GPIOs carry the DVI signals. The negative half of each pair is optional, and only checked. */
export interface DviPins {
  /** D0+ (blue and the syncs), D1+ (green), D2+ (red) */
  data: [number, number, number];
  clock: number;
  dataNegative?: [number, number, number];
  clockNegative?: number;
}

/** The Pico DVI Sock, which the pico-examples use. */
export const PICO_DVI_SOCK: DviPins = {
  data: [12, 18, 16],
  clock: 14,
  dataNegative: [13, 19, 17],
  clockNegative: 15,
};

export interface DviFrame {
  width: number;
  height: number;
  /** Three bytes (red, green, blue) per pixel. */
  rgb: Uint8Array;
  /** Pixel clocks per line, including the blanking. */
  totalWidth: number;
  /** Lines per frame, including the blanking; like the rates, 0 if the previous frame wasn't seen. */
  totalHeight: number;
  /** Hz */
  pixelClock: number;
  refreshRate: number;
  hsyncPositive: boolean;
  vsyncPositive: boolean;
  /** What a monitor may not like: */
  problems: {
    /** Symbols that no encoder makes, or lanes that disagree on what is a pixel. */
    invalidSymbols: number;
    /** Lines whose width isn't the frame's. */
    unevenLines: number;
    /** Bits in which the two halves of a pair were equal. */
    pairErrors: number;
    /** Times when the transmitter had no data and the clock stopped. */
    stalls: number;
  };
}

/** They carry two bits per lane (HSYNC and VSYNC on lane 0) while no pixels go out. */
const TMDS_CONTROL_SYMBOLS = [0x354, 0x0ab, 0x154, 0x2ab];
const CONTROL_RUN_TO_LOCK = 12;
const MAX_WIDTH = 8192;

/** Per symbol: 0 to 3 for control symbols, DATA for valid pixels, otherwise INVALID. */
const DATA = 4;
const INVALID = 5;
const symbolKind = new Uint8Array(1024).fill(INVALID);
for (let value = 0; value < 256; value++) {
  for (const balance of [-2, 0, 2]) symbolKind[tmdsEncode(value, balance)] = DATA;
}
TMDS_CONTROL_SYMBOLS.forEach((symbol, i) => (symbolKind[symbol] = i));
const symbolValue = Uint8Array.from({ length: 1024 }, (_, symbol) => tmdsDecode(symbol));

const noProblems = () => ({ invalidSymbols: 0, unevenLines: 0, pairErrors: 0, stalls: 0 });

/**
 * Makes pictures of the signals on the pins of a DVI connector, given as samples of the GPIO levels.
 * Nothing about the video mode has to be known: the clock pair tells the length of a bit, the
 * control symbols where symbols start, and the blanking the size.
 */
export class DviDecoder {
  onFrame?: (frame: DviFrame) => void;

  private readonly pairs: [number, number][] = [];

  // Bit clock
  private samplesPerBit = 1;
  private clockLevel = 1;
  private sinceClockEdge = 0;
  private lastClockPeriod = 0;

  // The latest 10 bits per lane, and where the symbols start
  private readonly lanes = [0, 0, 0];
  private bitPhase = 0;
  private locked = false;
  private readonly controlRuns = new Uint8Array(10);

  // Picture
  private syncs = -1;
  private hsyncPositive = false;
  private symbols = 0;
  private lineStart = 0;
  private totalWidth = 0;
  private line = new Uint8Array(3 * MAX_WIDTH);
  private lineWidth = 0;
  private lines: Uint8Array[] = [];
  private frameComplete = false;
  private lastFrameEnd = -1;
  private lastFrameNanos = 0;
  private problems = noProblems();

  constructor(private readonly pins: DviPins) {
    pins.dataNegative?.forEach((pin, lane) => this.pairs.push([pins.data[lane], pin]));
    if (pins.clockNegative !== undefined) this.pairs.push([pins.clock, pins.clockNegative]);
  }

  /** Takes the levels of GPIO 0 to 31. Samples have to be a whole fraction of a bit apart. */
  addSample(levels: number, nanos: number) {
    for (const [positive, negative] of this.pairs) {
      if (!(((levels >>> positive) ^ (levels >>> negative)) & 1)) this.problems.pairErrors++;
    }
    const clock = (levels >>> this.pins.clock) & 1;
    this.sinceClockEdge++;
    if (clock && !this.clockLevel) {
      // A clock period has 10 bits
      if (this.sinceClockEdge === this.lastClockPeriod && this.lastClockPeriod % 10 === 0) {
        this.samplesPerBit = this.lastClockPeriod / 10;
      }
      this.lastClockPeriod = this.sinceClockEdge;
      this.sinceClockEdge = 0;
    }
    this.clockLevel = clock;
    if ((this.sinceClockEdge + 1) % this.samplesPerBit === 0) this.addBits(levels, nanos);
  }

  /** The transmitter stopped for a while. */
  addStall() {
    this.problems.stalls++;
  }

  private addBits(levels: number, nanos: number) {
    const { lanes, controlRuns } = this;
    const { data } = this.pins;
    for (let i = 0; i < 3; i++) {
      lanes[i] = (lanes[i] >>> 1) | (((levels >>> data[i]) & 1) << 9);
    }
    this.bitPhase = this.bitPhase === 9 ? 0 : this.bitPhase + 1;
    if (this.locked) {
      if (this.bitPhase === 0) this.addSymbols(lanes[0], lanes[1], lanes[2], nanos);
      return;
    }
    const control =
      symbolKind[lanes[0]] < DATA && symbolKind[lanes[1]] < DATA && symbolKind[lanes[2]] < DATA;
    const run = control ? controlRuns[this.bitPhase] + 1 : 0;
    controlRuns[this.bitPhase] = run;
    if (run === CONTROL_RUN_TO_LOCK) {
      this.locked = true;
      this.bitPhase = 0;
    }
  }

  private unlock() {
    this.locked = false;
    this.controlRuns.fill(0);
    this.syncs = -1;
    this.lineWidth = 0;
    this.lines = [];
    this.frameComplete = false;
    this.lastFrameEnd = -1;
    this.problems = noProblems();
  }

  private addSymbols(blue: number, green: number, red: number, nanos: number) {
    this.symbols++;
    const kind = symbolKind[blue];
    const controls = +(kind < DATA) + +(symbolKind[green] < DATA) + +(symbolKind[red] < DATA);
    if (controls === 3) {
      if (this.lineWidth) this.endLine();
      if (kind !== this.syncs) this.changeSyncs(kind, nanos);
      return;
    }
    if (
      controls ||
      kind === INVALID ||
      symbolKind[green] === INVALID ||
      symbolKind[red] === INVALID
    )
      this.problems.invalidSymbols++;
    if (this.lineWidth === 0) {
      if (this.lines.length) this.totalWidth = this.symbols - this.lineStart;
      this.lineStart = this.symbols;
      this.hsyncPositive = !(this.syncs & 1);
    }
    if (this.lineWidth === MAX_WIDTH) {
      this.unlock();
      return;
    }
    const at = 3 * this.lineWidth;
    this.line[at] = symbolValue[red];
    this.line[at + 1] = symbolValue[green];
    this.line[at + 2] = symbolValue[blue];
    this.lineWidth++;
  }

  private endLine() {
    this.lines.push(this.line.slice(0, 3 * this.lineWidth));
    this.lineWidth = 0;
  }

  private changeSyncs(syncs: number, nanos: number) {
    const vsyncChanged = this.syncs >= 0 && (syncs ^ this.syncs) & 2;
    // The first change of VSYNC after the last line starts the pulse, whatever its polarity is
    if (vsyncChanged) {
      if (this.lines.length) {
        if (this.frameComplete) this.endFrame(syncs, nanos);
        this.lastFrameEnd = this.symbols;
        this.lastFrameNanos = nanos;
        this.lines = [];
        this.problems = noProblems();
      }
      this.frameComplete = true;
    }
    this.syncs = syncs;
  }

  private endFrame(syncs: number, nanos: number) {
    const { lines, totalWidth, problems } = this;
    const width = Math.max(...lines.map((line) => line.length)) / 3;
    const rgb = new Uint8Array(3 * width * lines.length);
    lines.forEach((line, y) => rgb.set(line, 3 * width * y));
    problems.unevenLines = lines.filter((line) => line.length !== 3 * width).length;
    const symbols = this.lastFrameEnd >= 0 ? this.symbols - this.lastFrameEnd : 0;
    const seconds = (nanos - this.lastFrameNanos) / 1e9;
    this.onFrame?.({
      width,
      height: lines.length,
      rgb,
      totalWidth,
      totalHeight: totalWidth ? symbols / totalWidth : 0,
      pixelClock: symbols / seconds,
      refreshRate: symbols ? 1 / seconds : 0,
      hsyncPositive: this.hsyncPositive,
      vsyncPositive: !!(syncs & 2),
      problems,
    });
  }
}

/**
 * Decodes what an RP2350 sends through its HSTX pins, as set up by the firmware: GPIO functions,
 * overrides and the crossbar count. Returns the decoder; its onFrame gets the pictures.
 */
export function captureDvi(chip: RP2350, pins: DviPins = PICO_DVI_SOCK): DviDecoder {
  const { hstx } = chip;
  const decoder = new DviDecoder(pins);
  const gpios = chip.gpio.slice(HSTX_FIRST_GPIO, HSTX_FIRST_GPIO + HSTX_OUTPUTS);
  let end = Infinity;
  hstx.onShift = () => {
    const halfCycleNanos = 5e8 / hstx.clockFrequency;
    const start = chip.clock.getNanos();
    if (start > end + halfCycleNanos / 2) decoder.addStall();
    const samples = 2 * hstx.shiftCount;
    end = start + samples * halfCycleNanos;
    const { driven, inverted, high } = pinSettings(gpios);
    for (let i = 0; i < samples; i++) {
      const levels = ((hstx.outputs(i) ^ inverted) & driven) | high;
      decoder.addSample(levels << HSTX_FIRST_GPIO, start + i * halfCycleNanos);
    }
  };
  return decoder;
}

/** Which of the HSTX's outputs get to the pins, and how; the others stay at one level. */
function pinSettings(gpios: GPIOPin[]) {
  let driven = 0;
  let inverted = 0;
  let high = 0;
  gpios.forEach((pin, i) => {
    const override = pin.outputOverride;
    if (pin.functionSelect === FUNCTION_HSTX && pin.outputEnable && override < 2) {
      driven |= 1 << i;
      if (override === 1) inverted |= 1 << i;
    } else if (pin.outputEnable && pin.outputValue) {
      high |= 1 << i;
    }
  });
  return { driven, inverted, high };
}
