import type { RP2350 } from '../rp2350';
import { decodeWord } from './decode';
import { Int53, Int53Array, Uint32 } from '../utils/types';

// Local copies of rp2350.ts's memory map (fixed by the silicon, so they cannot
// drift). Imported they would be property accesses in the range tests below,
// which getDecodeEntry runs once per instruction: measured +37% under Node.
const FLASH_START_ADDRESS = 0x10000000;
const RAM_START_ADDRESS = 0x20000000;
const FLASH_SIZE = 16 * 1024 * 1024;
const PSRAM_SIZE = 8 * 1024 * 1024;

function decodeUncached(chip: RP2350, address: Uint32): Int53 {
  const inst = chip.readUint16(address);
  if ((inst & 3) !== 3) return decodeWord(inst);
  return decodeWord((inst | (chip.readUint16(address + 2) << 16)) >>> 0);
}

function decodeAndCache(chip: RP2350, cache: Int53Array, idx: number, address: Uint32): Int53 {
  const packed = decodeUncached(chip, address);
  cache[idx] = packed;
  return packed;
}

// Decodes straight from a flash/PSRAM image. getDecodeEntry() has already run the
// fetch through the XIP timing model, and whether a decode was cached must not cause
// a second access there: the decode caches are not part of a save state.
function decodeXipAndCache(
  halfwords: Uint16Array,
  mask: number,
  cache: Int53Array,
  idx: number
): Int53 {
  const inst = halfwords[idx];
  const packed: Int53 =
    (inst & 3) !== 3
      ? decodeWord(inst)
      : decodeWord((inst | (halfwords[(idx + 1) & mask] << 16)) >>> 0);
  cache[idx] = packed;
  return packed;
}

export function getDecodeEntry(chip: RP2350, address: Uint32): Int53 {
  if (address >= RAM_START_ADDRESS && address < RAM_START_ADDRESS + chip.sram.length) {
    const idx = (address - RAM_START_ADDRESS) >>> 1;
    const packed = chip.sramDecode[idx];
    return packed !== 0 ? packed : decodeAndCache(chip, chip.sramDecode, idx, address);
  }
  if (address >= FLASH_START_ADDRESS && address < RAM_START_ADDRESS) {
    if (chip.xipTiming) chip.xipFetch(address);
    // CS1 (PSRAM) window: bits [25:24] == 1, excluding the 0x18.. maintenance alias.
    if ((address & 0x03000000) === 0x01000000 && (address & 0x0c000000) !== 0x08000000) {
      const pidx = (address & (PSRAM_SIZE - 1)) >>> 1;
      const ppacked = chip.psramDecode[pidx];
      return ppacked !== 0
        ? ppacked
        : decodeXipAndCache(chip.psram16, (PSRAM_SIZE >>> 1) - 1, chip.psramDecode, pidx);
    }
    const idx = (address & (FLASH_SIZE - 1)) >>> 1;
    const packed = chip.flashDecode[idx];
    if (packed !== 0) return packed;
    if (chip.xipQmi.flashTimingUnchecked) chip.xipQmi.checkFlashTiming();
    return decodeXipAndCache(chip.flash16, (FLASH_SIZE >>> 1) - 1, chip.flashDecode, idx);
  }
  return decodeUncached(chip, address);
}
