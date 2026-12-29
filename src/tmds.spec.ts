import { describe, expect, it } from 'vitest';
import { rotateRight, tmdsBalance, tmdsDecode, tmdsEncode } from './tmds';

function ones(symbol: number) {
  return symbol.toString(2).replace(/0/g, '').length;
}

describe('TMDS', () => {
  it('decodes what it encodes, with any balance', () => {
    for (let value = 0; value < 256; value++) {
      for (let balance = -10; balance <= 10; balance += 2) {
        expect(tmdsDecode(tmdsEncode(value, balance))).toBe(value);
      }
    }
  });

  it('gives the symbols of the DVI specification', () => {
    // Worked out by hand along figure 3-5
    expect(tmdsEncode(0x00, 0)).toBe(0x100);
    expect(tmdsEncode(0x00, -8)).toBe(0x3ff);
    expect(tmdsEncode(0xff, 0)).toBe(0x200);
    expect(tmdsEncode(0xff, -8)).toBe(0x0ff);
    expect(tmdsEncode(0x10, 0)).toBe(0x1f0);
    expect(tmdsEncode(0x55, 0)).toBe(0x133);
  });

  it('has at most five transitions in a symbol', () => {
    for (let value = 0; value < 256; value++) {
      for (const balance of [-2, 0, 2]) {
        const symbol = tmdsEncode(value, balance);
        expect(ones((symbol ^ (symbol >>> 1)) & 0x1ff)).toBeLessThanOrEqual(5);
      }
    }
  });

  it('keeps the balance close to zero', () => {
    let balance = 0;
    let sum = 0;
    let value = 1;
    for (let i = 0; i < 10000; i++) {
      value = (value * 75 + 74) % 65537;
      const symbol = tmdsEncode(value & 0xff, balance);
      balance = tmdsBalance(symbol, balance);
      sum += 2 * ones(symbol) - 10;
      expect(balance).toBe(sum);
      expect(Math.abs(balance)).toBeLessThanOrEqual(10);
    }
  });

  it('rotates', () => {
    expect(rotateRight(0x80000001, 0)).toBe(0x80000001);
    expect(rotateRight(0x80000001, 1)).toBe(0xc0000000);
    expect(rotateRight(0x12345678, 28)).toBe(0x23456781);
  });
});
