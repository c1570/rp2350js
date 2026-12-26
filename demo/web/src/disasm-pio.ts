/**
 * PIO instruction disassembler (RP2350 encodings, the RP2040 has a subset), in pioasm syntax.
 *
 * Layout: [15:13] opcode, [12:8] delay/side-set, [7:0] arguments.
 */

/** How a state machine splits the delay/side-set field. */
export interface InsnFormat {
  /** EXECCTRL SIDE_EN: the top bit of the field tells whether the instruction does a side-set. */
  sideEn: boolean;
  /** PINCTRL SIDESET_COUNT: bits used for side-set, including the enable bit. */
  sideCount: number;
}

const RESERVED = 'reserved';

// prettier-ignore
const JMP_COND = ['', '!x, ', 'x--, ', '!y, ', 'y--, ', 'x != y, ', 'pin, ', '!osre, '];
const SOURCES = ['pins', 'x', 'y', 'null', '', 'status', 'isr', 'osr'];
const OUT_DST = ['pins', 'x', 'y', 'null', 'pindirs', 'pc', 'isr', 'exec'];
const MOV_DST = ['pins', 'x', 'y', 'pindirs', 'exec', 'pc', 'isr', 'osr'];
const MOV_OP = ['', '~', '::'];
const SET_DST = ['pins', 'x', 'y', '', 'pindirs', '', '', ''];

const IRQ_PREV = 1;
const IRQ_REL = 2;
const IRQ_NEXT = 3;

/** Mnemonic and operands, or null for a reserved encoding. */
function decodeOperation(insn: number): [string, string] | null {
  const kind = (insn >>> 5) & 0b111;
  const arg = insn & 0x1f;
  const irqMode = arg >>> 3;
  const irqBlock = irqMode === IRQ_PREV ? 'prev' : irqMode === IRQ_NEXT ? 'next' : '';
  const irqNumber = `${arg & 7}${irqMode === IRQ_REL ? ' rel' : ''}`;

  switch ((insn >>> 13) & 0b111) {
    case 0b000:
      return ['jmp', `${JMP_COND[kind]}${arg}`];
    case 0b001: {
      const polarity = kind >>> 2;
      switch (kind & 0b11) {
        case 0b00:
          return ['wait', `${polarity} gpio, ${arg}`];
        case 0b01:
          return ['wait', `${polarity} pin, ${arg}`];
        case 0b10:
          return ['wait', `${polarity} irq${irqBlock && ` ${irqBlock}`}, ${irqNumber}`];
        default:
          return arg > 3 ? null : ['wait', `${polarity} jmppin${arg ? ` + ${arg}` : ''}`];
      }
    }
    case 0b010:
      return SOURCES[kind] ? ['in', `${SOURCES[kind]}, ${arg || 32}`] : null;
    case 0b011:
      return ['out', `${OUT_DST[kind]}, ${arg || 32}`];
    case 0b100: {
      const pull = (kind & 0b100) !== 0;
      if (arg) {
        if (kind & 0b11 || !(arg & 0x10)) return null;
        const entry = `rxfifo[${arg & 0b1000 ? arg & 0b11 : 'y'}]`;
        return ['mov', pull ? `osr, ${entry}` : `${entry}, isr`];
      }
      const condition = kind & 0b010 ? (pull ? 'ifempty ' : 'iffull ') : '';
      return [pull ? 'pull' : 'push', `${condition}${kind & 0b001 ? 'block' : 'noblock'}`];
    }
    case 0b101: {
      const source = SOURCES[arg & 0b111];
      const operation = arg >>> 3;
      if (!source || operation === 3) return null;
      const target = MOV_DST[kind];
      if (!operation && target === source && (target === 'x' || target === 'y')) return ['nop', ''];
      return ['mov', `${target}, ${MOV_OP[operation]}${source}`];
    }
    case 0b110: {
      if (kind & 0b100) return null;
      const mode = kind & 0b010 ? 'clear' : kind & 0b001 ? 'wait' : 'nowait';
      return ['irq', `${irqBlock && `${irqBlock} `}${mode} ${irqNumber}`];
    }
    default:
      return SET_DST[kind] ? ['set', `${SET_DST[kind]}, ${arg}`] : null;
  }
}

export function decodePioInsn(insn: number, { sideEn, sideCount }: InsnFormat): string {
  const operation = decodeOperation(insn);
  if (!operation) return RESERVED;
  const field = (insn >>> 8) & 0x1f;
  const delayBits = 5 - sideCount;
  const delay = field & ((1 << delayBits) - 1);
  const hasSide = sideCount > 0 && (!sideEn || (field & 0x10) !== 0);
  const side = (sideEn ? field & 0x0f : field) >>> delayBits;
  const columns = [
    operation[0].padEnd(7),
    operation[1].padEnd(16),
    (hasSide ? `side ${side}` : '').padEnd(7),
    delay ? `[${delay}]` : '',
  ];
  return columns.join('').trimEnd();
}

/** The format a state machine currently has. */
export function insnFormat(sm: { execCtrl: number; sidesetCount: number }): InsnFormat {
  return { sideEn: (sm.execCtrl & (1 << 30)) !== 0, sideCount: sm.sidesetCount };
}

/** Returns hex + decoded text lines for all 32 instruction memory slots. */
export function disassemblePioMemory(instructions: Uint32Array, fmt: InsnFormat): string[] {
  const lines: string[] = [];
  for (let i = 0; i < 32; i++) {
    const insn = instructions[i];
    lines.push(
      `${i.toString().padStart(2)}: ${insn.toString(16).padStart(4, '0')}  ${
        insn === 0 ? '— (empty)' : decodePioInsn(insn, fmt)
      }`
    );
  }
  return lines;
}
