/**
 * What an agent can do with the debugger page, and how it gets there:
 *
 *   agent <-- MCP, stdio --> ../../mcp-server.ts <-- WebSocket --> page <--> worker (session)
 *
 * The helper only passes calls on; the tools run in the page, on the same position the user sees.
 */

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
    additionalProperties: false;
  };
}

/** Helper to page. */
export interface ToolCall {
  id: number;
  tool: string;
  args: Record<string, unknown>;
}

/** Helper to page: nobody waits for this call any more. */
export interface ToolCancel {
  cancel: number;
}

/** Page to helper, one for each call. */
export type ToolReply =
  | { id: number; ok: true; text: string; /** base64 */ png?: string }
  | { id: number; ok: false; error: string };

const chip = {
  type: 'string',
  enum: ['MAIN', 'VIC', 'OUTPUT', 'CIA1', 'CIA2', 'FLOPPY', 'SID'],
  description:
    'MAIN, VIC and FLOPPY are RP2350 (RISC-V), the others RP2040 (Cortex-M0+). FLOPPY is the ' +
    'p64oFloppy disk drive on the IEC lines of CIA2; not every recording has it, or SID.',
};
const core = { type: 'integer', enum: [0, 1], default: 0 };
const address = {
  type: ['string', 'integer'],
  description: 'A number, hex like "0x20001234", or a symbol name, optionally with "+0x10".',
};
const size = { type: 'integer', enum: [1, 2, 4], default: 4, description: 'Bytes.' };
const maxCycles = {
  type: 'integer',
  minimum: 1,
  default: 8_000_000,
  description:
    'Give up after this many MAIN cycles. About 1 to 2 million cycles run per second; a video ' +
    'frame has 8 million.',
};

function tool(
  name: string,
  description: string,
  properties: Record<string, unknown> = {},
  required: string[] = []
): ToolDefinition {
  return {
    name,
    description,
    inputSchema: { type: 'object', properties, required, additionalProperties: false },
  };
}

export const TOOLS: ToolDefinition[] = [
  tool(
    'status',
    'Position, timeline, C64 state (6510 address, raster line and cycle), the last trace tag of every ' +
      'core, and why the recording ended. Positions are cycles of MAIN core 0 at 400 MHz. The ' +
      'position is shared: the user sees every move, and can move too. Also shows the IEC lines and ' +
      'which chips pull them low.'
  ),
  tool(
    'seek',
    'Go to a position on the timeline: the first MAIN instruction boundary at or after it.',
    { cycle: { type: 'integer', minimum: 0 } },
    ['cycle']
  ),
  tool(
    'step',
    'Move by MAIN instructions, C64 bus cycles (about 406 MAIN cycles), raster lines (63 bus ' +
      'cycles) or video frames. Bus cycles go on while VIC DMA pauses the 6510. The other chips ' +
      'follow along.',
    {
      unit: { type: 'string', enum: ['step', 'cycle', 'line', 'frame'], default: 'step' },
      count: {
        type: 'integer',
        minimum: -1000,
        maximum: 1000,
        default: 1,
        description: 'Negative to go back.',
      },
    }
  ),
  tool(
    'run_until_pc',
    'Run forward until a core is about to execute the instruction at an address. Stops at the end ' +
      'of the MAIN instruction in which that happens, so the core can be a few instructions further.',
    { chip, core, address, max_cycles: maxCycles },
    ['chip', 'address']
  ),
  tool(
    'run_until_6510_address',
    'Run forward until the 6510 has this address on its bus. VIC DMA can pause the 6510 for 40 ' +
      'cycles and more; the address stays the same meanwhile. To get to a point in time, use ' +
      'run_until_raster.',
    {
      address: { type: ['string', 'integer'], description: 'Like "0xe5cd" or "$e5cd".' },
      max_cycles: maxCycles,
    },
    ['address']
  ),
  tool(
    'run_until_raster',
    'Run forward to the start of a raster position, whatever the 6510 does. If the position is ' +
      'there already, go to the next frame.',
    {
      line: { type: 'integer', minimum: 0, maximum: 311 },
      cycle: { type: 'integer', minimum: 0, maximum: 62, default: 0 },
      max_cycles: maxCycles,
    },
    ['line']
  ),
  tool(
    'run_until_tag',
    'Run forward until a core reports a trace tag that starts with the given text. Tags are ' +
      'markers in the firmware, shown by status and trace.',
    { chip, core, tag: { type: 'string', minLength: 1 }, max_cycles: maxCycles },
    ['chip', 'tag']
  ),
  tool(
    'find_memory_change',
    "Find when a value in a chip's SRAM changes next (or changed last), and go to the first " +
      'position with the new value. Compares snapshots, then replays the interval with the change. ' +
      'A value that changes and returns within one interval (1 ms) is missed.',
    {
      chip,
      address,
      size,
      direction: { type: 'string', enum: ['forward', 'backward'], default: 'forward' },
    },
    ['chip', 'address']
  ),
  tool(
    'find_iec_change',
    'Go to the next or the previous change of a line between the C64 and the disk drive (ATN, CLK, ' +
      'DATA, RESET). Finds every change, however short.',
    {
      direction: { type: 'string', enum: ['forward', 'backward'], default: 'forward' },
      max_cycles: { ...maxCycles, description: 'How far to go forward. ' + maxCycles.description },
    }
  ),
  tool(
    'read_chip',
    'Registers, program counter with symbol and code (if a listing is loaded) of both cores, the ' +
      'enabled PIO state machines with their program, and the bus pins. Also selects the chip in ' +
      'the page.',
    { chip },
    ['chip']
  ),
  tool(
    'read_memory',
    'Hex dump of SRAM or flash of a chip.',
    { chip, address, length: { type: 'integer', minimum: 1, maximum: 4096, default: 64 } },
    ['chip', 'address']
  ),
  tool(
    'find_symbol',
    'Functions and variables of a chip whose name contains the text, with address and size.',
    { chip, text: { type: 'string', minLength: 1 } },
    ['chip', 'text']
  ),
  tool(
    'trace',
    'One line per MAIN instruction around the position: cycle, bus phase, program counter and ' +
      'trace tag of the MAIN and VIC cores, PIO program counters, bus pins. The current line is ' +
      'marked with ">". "..." and "~~" mean unchanged from the line before.',
    {
      before: { type: 'integer', minimum: 0, maximum: 200, default: 20 },
      after: { type: 'integer', minimum: 0, maximum: 100, default: 20 },
    }
  ),
  tool(
    'find_pixel_write',
    'Find the last time a pixel of the picture (see screenshot) was written, with the same colour ' +
      'or another, and go back to where VIC output it: the instruction that hands 8 pixels to the ' +
      'PIO, which sends them to OUTPUT. If OUTPUT made the picture itself, goes to its write.',
    {
      x: { type: 'integer', minimum: 0, maximum: 399 },
      y: { type: 'integer', minimum: 0, maximum: 299 },
    },
    ['x', 'y']
  ),
  tool('screenshot', 'The C64 picture at the position (400x300). Lines below the beam are older.'),
];
