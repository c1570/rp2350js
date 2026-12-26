import { describe, expect, it } from 'vitest';
import { decodePioInsn, insnFormat } from '../src/disasm-pio';

const plain = { sideEn: false, sideCount: 0 };
const words = (text: string) => text.split(/\s+/).join(' ');

describe('decodePioInsn', () => {
  // What pioasm prints for these encodings
  it.each([
    [0x0043, 'jmp x--, 3'],
    [0x0743, 'jmp x--, 3 [7]'],
    [0x20a2, 'wait 1 pin, 2'],
    [0x20d1, 'wait 1 irq, 1 rel'],
    [0x20c9, 'wait 1 irq prev, 1'],
    [0x4060, 'in null, 32'],
    [0x4080, 'reserved'],
    [0x60a8, 'out pc, 8'],
    [0x60e0, 'out exec, 32'],
    [0x80e0, 'pull ifempty block'],
    [0x8099, 'mov osr, rxfifo[1]'],
    [0xa029, 'mov x, ~x'],
    [0xa042, 'nop'],
    [0xa06b, 'mov pindirs, ~null'],
    [0xc032, 'irq wait 2 rel'],
    [0xc05a, 'irq next clear 2'],
    [0xe081, 'set pindirs, 1'],
  ])('decodes %i', (insn, text) => {
    expect(words(decodePioInsn(insn, plain))).toBe(text);
  });

  it('splits the delay/side-set field', () => {
    const nop = (field: number) => 0xa042 | (field << 8);
    const decode = (field: number, sideEn: boolean, sideCount: number) =>
      words(decodePioInsn(nop(field), { sideEn, sideCount }));
    expect(decode(0b10_011, false, 2)).toBe('nop side 2 [3]');
    expect(decode(0b00_000, false, 2)).toBe('nop side 0');
    // Optional side-set: the top bit enables it and isn't part of the value
    expect(decode(0b11_011, true, 2)).toBe('nop side 1 [3]');
    expect(decode(0b01_011, true, 2)).toBe('nop [3]');
  });

  it('takes the format from the state machine registers', () => {
    expect(insnFormat({ execCtrl: 1 << 30, sidesetCount: 2 })).toEqual({
      sideEn: true,
      sideCount: 2,
    });
    expect(insnFormat({ execCtrl: 0x1f << 12, sidesetCount: 0 })).toEqual(plain);
  });
});
