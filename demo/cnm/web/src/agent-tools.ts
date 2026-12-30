/** The tools of agent-protocol.ts, on a session. Results are text for a language model. */
import { TOOLS } from './agent-protocol';
import { CodeLine, CoreView, MachineView, SymbolTable, chipView } from './chip-view';
import {
  BUS_STATE_LABELS,
  CHIPS,
  Cosim,
  FRAME_HEIGHT,
  FRAME_WIDTH,
  isOnBus,
  Watch,
  peek,
} from './cosim';
import { InterruptedError, MoveUnit, Movement, PIXEL_SEARCH_FRAMES, Session } from './session';

export interface ToolResult {
  text: string;
  /** RGB332, row by row. */
  picture?: { width: number; height: number; pixels: Uint8Array };
}

const MAX_SYMBOLS = 50;
const BYTES_PER_LINE = 16;
const SRAM_START = 0x20000000;

const hex = (value: number, digits = 1) => `0x${(value >>> 0).toString(16).padStart(digits, '0')}`;
const hex32 = (value: number) => hex(value, 8);

// --- arguments ----------------------------------------------------------------

type Args = Record<string, unknown>;

interface PropertySchema {
  type: string | string[];
  enum?: unknown[];
  minimum?: number;
  maximum?: number;
  minLength?: number;
  default?: unknown;
}

function problem(value: unknown, schema: PropertySchema): string {
  const types = [schema.type].flat();
  const fits = types.some((type) =>
    type === 'integer' ? Number.isSafeInteger(value) : typeof value === type
  );
  const names = types.map((type) => (type === 'integer' ? 'an integer' : `a ${type}`));
  if (schema.enum) {
    return schema.enum.includes(value) ? '' : `must be one of ${schema.enum.join(', ')}`;
  }
  if (!fits) return `must be ${names.join(' or ')}`;
  const { minimum = -Infinity, maximum = Infinity, minLength = 0 } = schema;
  if (typeof value === 'number' && (value < minimum || value > maximum)) {
    if (maximum === Infinity) return `must be at least ${minimum}`;
    return `must be between ${minimum} and ${maximum}`;
  }
  if (typeof value === 'string' && value.length < minLength) return 'must not be empty';
  return '';
}

/** The arguments with defaults filled in. Throws if they don't fit the tool's schema. */
export function checkArguments(tool: string, args: Args): Args {
  const definition = TOOLS.find(({ name }) => name === tool);
  if (!definition) {
    throw new Error(`Unknown tool "${tool}". There are: ${TOOLS.map((t) => t.name).join(', ')}`);
  }
  const { required = [] } = definition.inputSchema;
  const properties = definition.inputSchema.properties as Record<string, PropertySchema>;
  const names = Object.keys(properties);
  for (const name of Object.keys(args)) {
    if (!names.includes(name)) {
      const allowed = names.length ? `Allowed: ${names.join(', ')}` : 'It has none';
      throw new Error(`${tool} has no argument "${name}". ${allowed}`);
    }
  }
  const result: Args = {};
  for (const name of names) {
    const value = args[name] ?? properties[name].default;
    if (value === undefined) {
      if (required.includes(name)) throw new Error(`${tool} needs the argument "${name}"`);
      continue;
    }
    const wrong = problem(value, properties[name]);
    if (wrong) throw new Error(`"${name}" ${wrong}, got ${JSON.stringify(value)}`);
    result[name] = value;
  }
  return result;
}

function parseNumber(text: string): number | null {
  return /^(0x[0-9a-f]+|\d+)$/i.test(text) ? Number(text) : null;
}

/** A number, "0x...", a symbol or symbol+offset. */
export function parseAddress(value: unknown, symbols: SymbolTable, chip: string): number {
  const text = String(value).trim();
  let address = parseNumber(text);
  if (address === null) {
    // The whole text first: C++ names can have a "+" in them.
    const sum = /^(.+?)\s*\+\s*(0x[0-9a-f]+|\d+)$/i.exec(text);
    const whole = symbols.addressesOf(text);
    const found = whole.length || !sum ? whole : symbols.addressesOf(sum[1]);
    const name = whole.length || !sum ? text : sum[1];
    if (found.length > 1) {
      throw new Error(
        `"${name}" is ambiguous in ${chip}: ${found.map(hex32).join(', ')}. Give one of these ` +
          'addresses'
      );
    }
    if (!found.length) {
      const similar = symbols.search(name).slice(0, 5);
      throw new Error(
        `${chip} has no symbol "${name}"` +
          (similar.length ? `. Similar: ${similar.map((s) => s.name).join(', ')}` : '') +
          '. An address is a number, hex like "0x20001234", or a symbol, optionally with "+0x10"'
      );
    }
    address = found[0] + (whole.length || !sum ? 0 : Number(sum[2]));
  }
  if (!(address >= 0 && address <= 0xffffffff)) {
    throw new Error(`The address ${text} is outside of 0x0 to 0xffffffff`);
  }
  return address;
}

export function parse6510Address(value: unknown): number {
  const text = String(value).trim();
  const address = parseNumber(text.replace(/^\$(?=[0-9a-f]+$)/i, '0x'));
  if (address === null || address > 0xffff) {
    throw new Error(
      `"address" must be 0 to 0xffff, as a number or like "0xe5cd" or "$e5cd", got "${text}"`
    );
  }
  return address;
}

// --- texts --------------------------------------------------------------------

const codeText = (code: CodeLine[]) =>
  code.map(({ text, current }) => `  ${current ? '>' : ' '} ${text}`);

function coreText(core: CoreView, id: number): string[] {
  const { pc, cycles, waiting, tag, symbol, registers, code, wrongListing } = core;
  const lines = [
    `core ${id}: pc ${hex32(pc)}${symbol && ` ${symbol}`}, ` +
      `${waiting ? 'waiting' : 'executing'}, tag "${tag}", ${cycles} cycles on this core`,
  ];
  const values = registers.map(({ name, value }) => `${name}=${hex32(value)}`);
  for (let i = 0; i < values.length; i += 8) lines.push(`    ${values.slice(i, i + 8).join(' ')}`);
  if (wrongListing) lines.push('    (the loaded listing is for other firmware)');
  return [...lines, ...codeText(code)];
}

function machineText(m: MachineView): string[] {
  const fifo = (items: number[], size: number) =>
    `${items.length}/${size}${items.length ? ` [${items.map((v) => hex(v)).join(' ')}]` : ''}`;
  return [
    `PIO ${m.pio} SM ${m.machine}: pc ${m.pc}${m.stalled ? ', stalled' : ''}, delay ${m.delay}, ` +
      `clock divider ${m.clockDivider}, x=${hex(m.x)} y=${hex(m.y)} ` +
      `isr=${hex(m.isr)} (${m.isrCount} bits) osr=${hex(m.osr)} (${m.osrCount} bits shifted out) ` +
      `rx ${fifo(m.rx, m.rxSize)} tx ${fifo(m.tx, m.txSize)}`,
    ...codeText(m.code),
  ];
}

function dump(bytes: Uint8Array, address: number): string[] {
  const lines: string[] = [];
  for (let i = 0; i < bytes.length; i += BYTES_PER_LINE) {
    const row = Array.from(bytes.subarray(i, i + BYTES_PER_LINE));
    const digits = row.map((v) => v.toString(16).padStart(2, '0')).join(' ');
    const chars = row.map((v) => (v >= 0x20 && v < 0x7f ? String.fromCharCode(v) : '.')).join('');
    lines.push(`${hex32(address + i)}: ${digits.padEnd(BYTES_PER_LINE * 3 - 1)}  ${chars}`);
  }
  return lines;
}

// --- tools --------------------------------------------------------------------

export class AgentTools {
  constructor(private readonly session: Session) {}

  /** The signal ends the call early. */
  async call(tool: string, args: Args, signal?: AbortSignal): Promise<ToolResult> {
    const checked = checkArguments(tool, args);
    if (tool === 'screenshot') return this.screenshot();
    return { text: await this.run(tool, checked, signal) };
  }

  private async run(tool: string, args: Args, signal?: AbortSignal): Promise<string> {
    const { session } = this;
    // Every tool needs the firmware; this also says so if there is none.
    const { cosim, symbols, timeline } = this.inspect();
    const chip = CHIPS.findIndex(({ name }) => name === args.chip);
    const chipName = CHIPS[chip]?.name;
    const core = args.core as number;
    const maxCycles = args.max_cycles as number;
    if (chipName && !cosim.chips[chip])
      throw new Error(`There is no ${chipName} in this recording`);
    const address = () => parseAddress(args.address, symbols[chip], chipName);
    const named = (at: number) => `${hex32(at)} ${symbols[chip].describe(at)}`.trim();

    switch (tool) {
      case 'status':
        return this.status();
      case 'seek': {
        const cycle = args.cycle as number;
        const movement = await session.seekTo(cycle, signal);
        const beyond = cycle > timeline.end;
        return this.after(
          movement,
          beyond
            ? 'That is past the end of the timeline, went to its end. step and run_until_* go on.'
            : ''
        );
      }
      case 'step':
        return this.after(
          await session.moveBy(args.unit as MoveUnit, args.count as number, signal)
        );
      case 'run_until_pc': {
        // An odd address is how pointers to Thumb code look.
        const at = address() & ~1;
        return this.runUntil(
          (c) => c.watchPc(chip, core, at >>> 0),
          maxCycles,
          `${chipName} core ${core} at ${named(at)}`,
          signal
        );
      }
      case 'run_until_6510_address': {
        const at = parse6510Address(args.address);
        return this.runUntil(
          (c) => c.watchArrival(() => c.addr6510 === at),
          maxCycles,
          `6510 address ${hex(at, 4)}`,
          signal
        );
      }
      case 'run_until_raster': {
        const { line, cycle } = args;
        return this.runUntil(
          (c) => c.watchArrival(() => c.runner.vicL === line && c.runner.vicH === cycle),
          maxCycles,
          `raster line ${line} cycle ${cycle}`,
          signal
        );
      }
      case 'run_until_tag': {
        const tag = args.tag as string;
        return this.runUntil(
          (c) => c.watchTag(chip, core, tag),
          maxCycles,
          `${chipName} core ${core} trace tag "${tag}"`,
          signal
        );
      }
      case 'find_memory_change':
        return this.findChange(
          chip,
          address(),
          args.size as number,
          args.direction as never,
          signal
        );
      case 'find_iec_change': {
        const direction = args.direction === 'backward' ? -1 : 1;
        const movement = await session.goToLineChange(direction, maxCycles, signal);
        const none = direction > 0 ? `within ${maxCycles} cycles` : 'before this position';
        const note = movement.end === 'reached' ? this.iec() : `No change ${none}`;
        return this.after(movement, note);
      }
      case 'read_chip': {
        await session.selectChip(chip);
        return this.chip(chip);
      }
      case 'read_memory': {
        const from = address();
        const length = args.length as number;
        const bytes = peek(cosim.chip(chip), from, length);
        if (!bytes.length) throw new Error(this.noMemory(cosim, chip, from, 'SRAM or flash'));
        const lines = [`${chipName} ${named(from)}, ${this.position()}`, ...dump(bytes, from)];
        if (bytes.length < length) lines.push('(the memory ends here)');
        return lines.join('\n');
      }
      case 'find_symbol': {
        const found = symbols[chip].search(args.text as string);
        if (!found.length) return `${chipName} has no symbol with "${args.text}" in its name.`;
        const lines = found
          .slice(0, MAX_SYMBOLS)
          .map(
            (s) => `${hex32(s.address)} ${s.size ? `${s.size} bytes` : 'size unknown'} ${s.name}`
          );
        if (found.length > MAX_SYMBOLS) lines.push(`and ${found.length - MAX_SYMBOLS} more`);
        return lines.join('\n');
      }
      case 'find_pixel_write':
        return this.findPixelWrite(args.x as number, args.y as number, signal);
      case 'trace':
        return this.trace(args.before as number, args.after as number);
      default:
        throw new Error(`The tool "${tool}" is not implemented`);
    }
  }

  private inspect() {
    try {
      return this.session.inspect();
    } catch (error) {
      throw new Error(
        'Nothing is loaded in the page. The user has to open a recording or the firmware files first'
      );
    }
  }

  private at(cycles: number): string {
    const { mainHz } = this.inspect().timeline;
    return `cycle ${cycles} (${((cycles / mainHz) * 1000).toFixed(6)} ms)`;
  }

  private position(): string {
    const { cosim, running } = this.inspect();
    return `at ${this.at(cosim.mainCycles)}${running ? ', still running' : ''}`;
  }

  /** Where a movement ended; throws if it didn't get to end by itself. */
  private after({ end, cycles }: Movement, note = ''): string {
    if (end === 'interrupted') {
      throw new InterruptedError(cycles);
    }
    const { cosim, stop } = this.inspect();
    const { runner } = cosim;
    const lines = note ? [note] : [];
    if (stop) lines.push(`The firmware can't go on from here: ${stop.message}`);
    lines.push(
      `Now at ${this.at(cycles)}, raster line ${runner.vicL} cycle ${runner.vicH}, ` +
        `6510 address ${hex(cosim.addr6510, 4)}`
    );
    return lines.join('\n');
  }

  private async runUntil(
    watch: (cosim: Cosim) => Watch,
    maxCycles: number,
    what: string,
    signal?: AbortSignal
  ) {
    const movement = await this.session.runUntil(watch, maxCycles, signal);
    const notes: Record<string, string> = {
      reached: `Reached: ${what}`,
      limit: `Not reached within ${maxCycles} cycles: ${what}`,
      stopped: `Not reached: ${what}`,
    };
    return this.after(movement, notes[movement.end]);
  }

  private noMemory(cosim: Cosim, chip: number, address: number, what: string): string {
    const end = SRAM_START + cosim.chip(chip).sram.length - 1;
    const flash = what === 'SRAM' ? '' : ', flash from 0x10000000 to 0x10ffffff';
    return (
      `${hex32(address)} is not in the ${what} of ${CHIPS[chip].name}: ` +
      `SRAM goes from ${hex32(SRAM_START)} to ${hex32(end)}${flash}`
    );
  }

  private async findChange(
    chip: number,
    address: number,
    size: number,
    direction: 'forward' | 'backward',
    signal?: AbortSignal
  ): Promise<string> {
    const { cosim, symbols } = this.inspect();
    const table = symbols[chip];
    const offset = address - SRAM_START;
    if (offset < 0 || offset + size > cosim.chip(chip).sram.length) {
      throw new Error(this.noMemory(cosim, chip, address, 'SRAM'));
    }
    const what = `${CHIPS[chip].name} ${hex32(address)} ${table.describe(address)}`.trim();
    const { change, ...movement } = await this.session.findChange(
      chip,
      offset,
      size,
      direction,
      signal
    );
    if (!change) {
      return this.after(
        movement,
        direction === 'forward'
          ? `No change of ${what} up to the end of the timeline`
          : `No earlier change of ${what} on the timeline`
      );
    }
    const pc = (value: number) => `${hex32(value)} ${table.describe(value)}`.trim();
    const value = (v: number) => hex(v, size * 2);
    const cores = change.pcsBefore.map(
      (before, core) => `core ${core}: pc ${pc(before)} -> ${pc(change.pcsAfter[core])}`
    );
    const note = [
      `${what} changed from ${value(change.before)} to ${value(change.after)} (${size} bytes)`,
      'Program counters before and after the step with the change:',
      ...cores,
    ];
    if (direction === 'backward')
      note.push('For the change before this one, step back once first.');
    return this.after(movement, note.join('\n'));
  }

  private async findPixelWrite(x: number, y: number, signal?: AbortSignal): Promise<string> {
    const write = await this.session.goToPixelWrite(x, y, signal);
    if (!write) {
      return (
        `OUTPUT did not write pixel (${x}, ${y}) in the last ${PIXEL_SEARCH_FRAMES} video frames. ` +
        `The position is unchanged: ${this.position()}`
      );
    }
    const { cycles, chipId, core, pc, symbol, storedAt } = write;
    return this.after(
      { end: 'reached', cycles },
      `${CHIPS[chipId].name} core ${core} output pixel (${x}, ${y}) with the instruction at ` +
        `${hex32(pc)} ${symbol}`.trimEnd() +
        `\nOUTPUT wrote it to its frame buffer at ${this.at(storedAt)}`
    );
  }

  private iec(): string {
    const lines = this.inspect().cosim.lineStates();
    const text = lines.map(
      ({ label, level, pulledBy }) =>
        `${label} ${level ? 'high' : `low (by ${pulledBy.join(' and ')})`}`
    );
    return `IEC lines: ${text.join(', ')}`;
  }

  private status(): string {
    const { cosim, running, stop, chipId, timeline } = this.inspect();
    const { runner, mainCycles } = cosim;
    const list = (names: string[]) => names.join(', ') || 'none';
    const lines = [
      `position: ${this.at(mainCycles)}, ${running ? 'running' : 'paused'}`,
      `timeline: 0 to ${this.at(timeline.end)}, ${timeline.snapshots} snapshots, ` +
        `${timeline.frames.length} video frames`,
    ];
    if (stop) lines.push(`stopped: the firmware can't go on: ${stop.message}`);
    else if (timeline.endMessage) lines.push(`the recording ended with: ${timeline.endMessage}`);
    const phase = BUS_STATE_LABELS[runner.busState]?.trim() ?? 'none yet';
    lines.push(
      `C64: 6510 address ${hex(cosim.addr6510, 4)}, raster line ${runner.vicL} cycle ` +
        `${runner.vicH}, bus cycle ${runner.cycles6510} since power-on, bus phase ${phase}`,
      this.iec(),
      `selected chip: ${CHIPS[chipId].name}`,
      'last trace tags:',
      ...CHIPS.flatMap(({ name }, id) => {
        if (!cosim.chips[id]) return [];
        const [tag0, tag1] = runner.tags[id];
        return `  ${name} core 0 "${tag0}", core 1 "${tag1}"`;
      }),
      `chips with a listing: ${list(
        CHIPS.filter((_, id) => timeline.hasListing[id]).map(({ name }) => name)
      )}`
    );
    return lines.join('\n');
  }

  private chip(id: number): string {
    const { cosim, symbols, listings } = this.inspect();
    const { name, type } = CHIPS[id];
    const onBus = isOnBus(id);
    const view = chipView(cosim.chip(id), cosim.runner.tags[id], symbols[id], listings[id], onBus);
    const level = (value: boolean | null) => (value === null ? '-' : value ? '1' : '0');
    return [
      `${name} (${type}) ${this.position()}`,
      ...view.cores.flatMap(coreText),
      ...view.machines.flatMap(machineText),
      ...(view.machines.length ? [] : ['no PIO state machine is enabled']),
      onBus
        ? 'bus pins, input/driven output ("-": not driven): ' +
          view.bus
            .map((p) => `${p.label} (GPIO ${p.gpio}) ${level(p.input)}/${level(p.output)}`)
            .join(', ')
        : this.iec(),
    ].join('\n');
  }

  private trace(before: number, after: number): string {
    const { view, running } = this.inspect();
    if (!view) throw new Error('There is no trace yet');
    const { lines, currentLine } = view;
    const start = Math.max(0, currentLine - before);
    const shown = lines.slice(start, currentLine + 1 + after);
    const result = [`Trace around ${this.at(view.cycles)}${running ? ', still running' : ''}`];
    if (shown.length) {
      const [main0, main1, vic0, vic1, ...pcs] = shown[0].tags;
      result.push(
        `Tags in the first line: MAIN core 0 "${main0}", core 1 "${main1}", VIC core 0 "${vic0}", ` +
          `core 1 "${vic1}"; PIO program counters: M_PIO ${pcs[0]}, V_PIO ${pcs[1]}, ` +
          `V_OUT ${pcs[2]}, O_INP ${pcs[3]}`,
        'Position | cycles since the start of the bus cycle / since its first phase | phase | ...'
      );
    }
    shown.forEach(({ cycles, text }, i) => {
      result.push(`${start + i === currentLine ? '>' : ' '} ${cycles} | ${text.trimEnd()}`);
    });
    if (currentLine < 0) result.push('(no steps before this position)');
    if (view.stop) result.push(`(the firmware can't go on: ${view.stop.message})`);
    else if (running && after) result.push('(lines after the position only while paused)');
    return result.join('\n');
  }

  private screenshot(): ToolResult {
    const { cosim } = this.inspect();
    const { vicL, vicH } = cosim.runner;
    return {
      text: `C64 picture ${this.position()}, the beam is at raster line ${vicL} cycle ${vicH}`,
      picture: { width: FRAME_WIDTH, height: FRAME_HEIGHT, pixels: cosim.readFrameBuffer() },
    };
  }
}
