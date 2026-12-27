import { describe, expect, test } from 'vitest';
import { parseDisassembly } from '../src/disasm-cpu';

const LISTING = [
  '20000230 <main>:',
  '20000230:\t4006      \tands\tr6, r0',
  '20000232:\t6859      \tldr\tr1, [r3, #4]',
  '20000234:\ta7c58593          \taddi\ta1,a1,-1412 # 20006cb4 <__bss_start__>',
  '20000238:\te760      \tb.n\t20000230 <main>',
].join('\n');

describe('parseDisassembly', () => {
  test('keeps all operands and the comment, in aligned columns', () => {
    expect(parseDisassembly(LISTING).lines).toEqual([
      '20000230 <main>:',
      '20000230: 4006      ands  r6, r0',
      '20000232: 6859      ldr   r1, [r3, #4]',
      '20000234: a7c58593  addi  a1,a1,-1412 # 20006cb4 <__bss_start__>',
      '20000238: e760      b.n   20000230 <main>',
    ]);
  });

  test('finds the line of the instruction at or before an address', () => {
    const listing = parseDisassembly(LISTING);
    expect(listing.lineIndexForPc(0x20000232)).toBe(2);
    expect(listing.lineIndexForPc(0x20000236)).toBe(3);
    expect(listing.lineIndexForPc(0x1fffffff)).toBe(-1);
  });
});
