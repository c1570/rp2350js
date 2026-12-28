/** Builds what the debugger needs from loose firmware files: hex, linker map and listing. */
import { CHIPS, FLOPPY } from './cosim';
import { RecordingSymbol } from './recording';

export interface FirmwareSet {
  /** Intel HEX texts, in the order of CHIPS; without the floppy if there is none. */
  hex: string[];
  cpuAddrOffset: number;
  frameBufferOffset: number;
  c64MemoryOffset: number;
  typeText: string;
  symbols: RecordingSymbol[][];
  /** null for a chip without a listing. */
  disassembly: (string | null)[];
}

const isAddress = (a: number) => a >= 0x10000000 && a < 0x30000000;

/**
 * Symbols from a GNU ld map. Global symbols have a line of their own; static functions and
 * variables only show up through the name of their section (-ffunction-sections).
 */
export function parseMap(map: string): RecordingSymbol[] {
  const symbols: RecordingSymbol[] = [];
  let section = '';
  // The memory map follows the list of discarded sections.
  const start = Math.max(0, map.indexOf('Linker script and memory map'));
  for (const line of map.slice(start).split('\n')) {
    const symbol = /^\s+0x([0-9a-f]+)\s+([A-Za-z_]\S*)\s*$/.exec(line);
    if (symbol) {
      const address = parseInt(symbol[1], 16);
      if (isAddress(address)) symbols.push({ address, size: 0, name: symbol[2] });
      continue;
    }
    const named = /^ (\.\S+)(.*)$/.exec(line);
    if (named) section = named[1];
    const range = /^\s+0x([0-9a-f]+)\s+0x([0-9a-f]+)/.exec(named ? named[2] : line);
    if (section && range) {
      const name = section.replace(/^\.[^.]*\.?/, '').replace(/^startup\./, '');
      const address = parseInt(range[1], 16);
      const size = parseInt(range[2], 16);
      if (name && size && isAddress(address)) symbols.push({ address, size, name });
      section = '';
    }
  }
  return symbols;
}

function findVariable(symbols: RecordingSymbol[], name: string, chip: string): number {
  const symbol = symbols.find((s) => s.name === name && s.size > 0);
  if (!symbol) throw new Error(`No variable "${name}" in the map file of ${chip}`);
  return symbol.address;
}

/**
 * The chip a file belongs to, by names like cnm64_vic.elf.map or p64ofloppy.hex; -1 if there is
 * none.
 */
export function chipOfFile(fileName: string): number {
  const lower = fileName.toLowerCase();
  return CHIPS.findIndex(({ name }, id) => {
    const word = id === FLOPPY ? 'p64ofloppy' : name.toLowerCase();
    return new RegExp(`(^|[^a-z0-9])${word}([^a-z0-9]|$)`).test(lower);
  });
}

/** objdump prints where the firmware was built; recordings only keep the file names. */
export function stripHomePaths(text: string): string {
  return text.replace(/\/(?:home|Users|root)\/[^ \t\r\n:"'()<>,;]*/g, (path) =>
    path.slice(path.lastIndexOf('/') + 1)
  );
}

export function firmwareFromFiles(files: { name: string; text: string }[]): FirmwareSet {
  const byKind = (ending: RegExp) =>
    CHIPS.map(
      (_, id) => files.find((f) => ending.test(f.name) && chipOfFile(f.name) === id)?.text ?? null
    );
  const hex = byKind(/\.hex$/i);
  const maps = byKind(/\.map$/i);
  const missing = CHIPS.filter((_, id) => id !== FLOPPY && hex[id] === null).map(
    (chip) => `${chip.name} (.hex)`
  );
  for (const id of [0, 2]) if (maps[id] === null) missing.push(`${CHIPS[id].name} (.map)`);
  if (missing.length) throw new Error(`Missing firmware files: ${missing.join(', ')}`);
  const count = hex[FLOPPY] === null ? FLOPPY : CHIPS.length;
  const symbols = maps.slice(0, count).map((map) => (map === null ? [] : parseMap(map)));
  return {
    hex: hex.slice(0, count) as string[],
    cpuAddrOffset: findVariable(symbols[0], 'addr', CHIPS[0].name),
    frameBufferOffset: findVariable(symbols[2], 'frame_buffer', CHIPS[2].name),
    c64MemoryOffset: findVariable(symbols[0], 'mem', CHIPS[0].name),
    typeText: '',
    symbols,
    disassembly: byKind(/\.dis$/i)
      .slice(0, count)
      .map((text) => text && stripHomePaths(text)),
  };
}
