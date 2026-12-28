/** Plain-data views of one chip, for display. */
import { Disassembly } from '../../../web/src/disasm-cpu';
import { decodePioInsn, insnFormat } from '../../../web/src/disasm-pio';
import { RP2040 } from '../../../../src/rp2040';
import { RP2350 } from '../../../../src/rp2350';
import { BUS_GPIO, BUS_LABELS, peek16 } from './cosim';
import { RecordingSymbol } from './recording';

const CODE_LINES = 8; // before and after the current one

export interface CodeLine {
  text: string;
  current: boolean;
}

export interface CoreView {
  pc: number;
  cycles: number;
  /** Sleeping (wfi, wfe), or not started. */
  waiting: boolean;
  tag: string;
  /** Like `render_line+0x12`. */
  symbol: string;
  registers: { name: string; value: number }[];
  /** Empty without a listing, or if it doesn't match. */
  code: CodeLine[];
  /** The listing has something else at this address than the chip: it is for other firmware. */
  wrongListing: boolean;
}

export interface MachineView {
  pio: number;
  machine: number;
  pc: number;
  stalled: boolean;
  delay: number;
  clockDivider: number;
  x: number;
  y: number;
  isr: number;
  isrCount: number;
  osr: number;
  osrCount: number;
  rx: number[];
  rxSize: number;
  tx: number[];
  txSize: number;
  /** The program between the wrap addresses, or all of it if the machine left them. */
  code: CodeLine[];
}

export interface ChipView {
  cores: CoreView[];
  machines: MachineView[];
  /** Empty for a chip that is not on the bus. */
  bus: { label: string; gpio: number; input: boolean; output: boolean | null }[];
}

// prettier-ignore
const RISCV_NAMES = ['zero', 'ra', 'sp', 'gp', 'tp', 't0', 't1', 't2', 's0', 's1', 'a0', 'a1', 'a2',
  'a3', 'a4', 'a5', 'a6', 'a7', 's2', 's3', 's4', 's5', 's6', 's7', 's8', 's9', 's10', 's11', 't3',
  't4', 't5', 't6'];

/** Names the function or variable an address belongs to. */
export class SymbolTable {
  private readonly symbols: RecordingSymbol[];

  constructor(symbols: readonly RecordingSymbol[]) {
    // At the same address, the entry with a size comes last and wins.
    this.symbols = [...symbols].sort((a, b) => a.address - b.address || a.size - b.size);
  }

  /** All different addresses of a name; static functions and variables can share one. */
  addressesOf(name: string): number[] {
    return [...new Set(this.symbols.filter((s) => s.name === name).map((s) => s.address))];
  }

  /** The symbols whose name contains `text`, in any case; by address, without duplicates. */
  search(text: string): RecordingSymbol[] {
    const wanted = text.toLowerCase();
    // The entry without a size comes first and is the one to drop.
    return this.symbols.filter(
      ({ name, address }, i, all) =>
        name.toLowerCase().includes(wanted) &&
        !all.some((s, k) => k > i && s.address === address && s.name === name)
    );
  }

  describe(address: number): string {
    const { symbols } = this;
    let low = 0;
    let high = symbols.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (symbols[middle].address <= address) low = middle + 1;
      else high = middle;
    }
    const symbol = symbols[low - 1];
    if (!symbol) return '';
    const offset = address - symbol.address;
    // Past its end, the code belongs to something the map doesn't name.
    if (offset >= (symbol.size || 0x1000)) return '';
    return offset ? `${symbol.name}+0x${offset.toString(16)}` : symbol.name;
  }
}

/** Whether a listing line (`20000100: 4501  li a0,0`) is what the chip has at `pc`. */
export function lineMatches(line: string, pc: number, memory: number): boolean {
  const match = /^\s*([0-9a-f]+):\s*([0-9a-f]+)/i.exec(line);
  if (!match || parseInt(match[1], 16) !== pc) return false;
  return memory < 0 || (parseInt(match[2], 16) & 0xffff) === memory;
}

function coreView(
  chip: RP2040 | RP2350,
  core: number,
  tag: string,
  symbols: SymbolTable,
  listing: Disassembly | null
): CoreView {
  let waiting: boolean;
  let registers: { name: string; value: number }[];
  if (chip instanceof RP2350) {
    const cpu = core ? chip.core1 : chip.core0;
    waiting = cpu.waiting;
    registers = RISCV_NAMES.slice(1).map((name, i) => ({ name, value: cpu.getRegisterU(i + 1) }));
  } else {
    const cpu = core ? chip.core1 : chip.core0;
    waiting = cpu.waiting;
    registers = Array.from(cpu.registers.subarray(0, 15), (value, i) => ({
      name: ['sp', 'lr'][i - 13] ?? `r${i}`,
      value,
    }));
  }
  const { cycles, PC } = core ? chip.core1 : chip.core0;
  const pc = PC >>> 0;
  const code: CodeLine[] = [];
  const at = listing ? listing.lineIndexForPc(pc) : -1;
  const wrongListing =
    !!listing && at >= 0 && !lineMatches(listing.lines[at], pc, peek16(chip, pc));
  if (listing && at >= 0 && !wrongListing) {
    const last = Math.min(listing.lines.length - 1, at + CODE_LINES);
    for (let i = Math.max(0, at - CODE_LINES); i <= last; i++) {
      code.push({ text: listing.lines[i], current: i === at });
    }
  }
  return { pc, cycles, waiting, tag, symbol: symbols.describe(pc), registers, code, wrongListing };
}

function machineViews(chip: RP2040 | RP2350): MachineView[] {
  const views: MachineView[] = [];
  for (let pio = 0; pio < chip.pio.length; pio++) {
    const { instructions, machines } = chip.pio[pio];
    for (let machine = 0; machine < machines.length; machine++) {
      const sm = machines[machine];
      if (!sm.enabled) continue;
      const format = insnFormat(sm);
      const inside = sm.pc >= sm.wrapBottom && sm.pc <= sm.wrapTop;
      const code: CodeLine[] = [];
      for (let i = inside ? sm.wrapBottom : 0; i <= (inside ? sm.wrapTop : 31); i++) {
        const text = `${i.toString().padStart(2)}: ${decodePioInsn(instructions[i], format)}`;
        code.push({ text, current: i === sm.pc });
      }
      views.push({
        pio,
        machine,
        pc: sm.pc,
        stalled: sm.waiting,
        delay: sm.remainingDelay,
        clockDivider: sm.clockDiv / 256,
        x: sm.x >>> 0,
        y: sm.y >>> 0,
        isr: sm.inputShiftReg >>> 0,
        isrCount: sm.inputShiftCount,
        osr: sm.outputShiftReg >>> 0,
        osrCount: sm.outputShiftCount,
        rx: sm.rxFIFO.items,
        rxSize: sm.rxFIFO.capacity,
        tx: sm.txFIFO.items,
        txSize: sm.txFIFO.capacity,
        code,
      });
    }
  }
  return views;
}

export function chipView(
  chip: RP2040 | RP2350,
  tags: readonly string[],
  symbols: SymbolTable,
  listing: Disassembly | null,
  onBus: boolean
): ChipView {
  return {
    cores: [0, 1].map((core) => coreView(chip, core, tags[core], symbols, listing)),
    machines: machineViews(chip),
    bus: (onBus ? BUS_GPIO : []).map((gpio, i) => {
      const pin = chip.gpio[gpio];
      return {
        label: BUS_LABELS[i],
        gpio,
        input: !!pin.inputValue,
        output: pin.outputEnable ? !!pin.outputValue : null,
      };
    }),
  };
}
