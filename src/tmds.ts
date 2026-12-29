import { Uint32 } from './utils/types';

/** Number of ones among the low 8 bits. */
function onesInByte(value: number): number {
  const pairs = (value & 0x55) + ((value >>> 1) & 0x55);
  const nibbles = (pairs & 0x33) + ((pairs >>> 2) & 0x33);
  return (nibbles & 0xf) + (nibbles >>> 4);
}

/**
 * Encodes a byte as a 10-bit TMDS symbol (DVI 1.0, figure 3-5); bit 0 goes out first.
 * `balance` is the running surplus of ones in the lane, see tmdsBalance().
 */
export function tmdsEncode(value: number, balance: number): number {
  const ones = onesInByte(value);
  const xnor = ones > 4 || (ones === 4 && !(value & 1));
  let data = value ^ (value << 1);
  data ^= data << 2;
  data ^= data << 4;
  // A chain of XNORs differs from the chain of XORs in every other bit
  data = (xnor ? data ^ 0xaa : data) & 0xff;
  const surplus = 2 * onesInByte(data) - 8;
  const invert = balance === 0 || surplus === 0 ? xnor : balance > 0 === surplus > 0;
  return (invert ? data ^ 0xff : data) | (xnor ? 0 : 0x100) | (invert ? 0x200 : 0);
}

/** The running balance after `symbol`. */
export function tmdsBalance(symbol: number, balance: number): number {
  return (
    balance + 2 * (onesInByte(symbol & 0xff) + ((symbol >>> 8) & 1) + ((symbol >>> 9) & 1)) - 10
  );
}

/** The byte that a data symbol stands for. */
export function tmdsDecode(symbol: number): number {
  const data = symbol & 0x200 ? symbol ^ 0xff : symbol;
  return (data ^ (data << 1) ^ (symbol & 0x100 ? 0 : 0xfe)) & 0xff;
}

export function rotateRight(value: Uint32, bits: number): Uint32 {
  return bits ? ((value >>> bits) | (value << (32 - bits))) >>> 0 : value;
}
