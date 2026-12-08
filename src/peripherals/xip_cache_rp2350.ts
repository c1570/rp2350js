import { IRPChip } from '../rpchip';
import { BasePeripheral, Peripheral } from './peripheral';
import { SaveStateStream } from '../utils/save-state';
import { Int53, Uint32 } from '../utils/types';

// XIP_CTRL registers (RP2350 datasheet §4.4.5)
const XIP_CTRL = 0x00;
const XIP_STAT = 0x08;
const XIP_CTR_HIT = 0x0c;
const XIP_CTR_ACC = 0x10;
const XIP_STREAM_ADDR = 0x14;
const XIP_STREAM_CTR = 0x18;

const CTRL_RESET = 0x83;
const CTRL_RW_MASK = 0xfff;
const CTRL_EN_SECURE = 1 << 0;
const STAT_FIFO_EMPTY = 1 << 1;

// Cache geometry: 16 KiB, two ways of 1024 sets, 8-byte lines.
const SETS = 1024;
const WAYS = 2;
const LINE_SHIFT = 3;
/** Tag entry: the line address (XIP offset bits 25:3) plus state bits. 0 = invalid. */
const TAG_KEY_MASK = 0x7fffff;
const TAG_VALID = 1 << 23;
const TAG_DIRTY = 1 << 24;
const TAG_PINNED = 1 << 25;
const TAG_MATCH_MASK = TAG_KEY_MASK | TAG_VALID;

// XIP address decode: bits 27:26 pick the alias, bit 24 the chip-select.
const ALIAS_MASK = 0x0c000000;
const ALIAS_CACHED = 0x00000000;
const CS1_BIT = 0x01000000;

/** Fixed cost in sys cycles of starting a QMI transfer (one that does not chain onto the
 * previous one), on top of the serial clocks: bus handshake, QMI arbitration and the
 * cache refill path. A calibration constant, fitted to an RP2350A running the test/xip_timing
 * firmware. */
const TRANSFER_OVERHEAD_CYCLES = 10;
/** Cost in sys cycles added to every data transfer, chained or not, for the data path
 * back to the core. Instruction fetches overlap it with execution. Fitted likewise. */
const DATA_TRANSFER_CYCLES = 2;

const LINE_BYTES = 8;

function saturate32(count: Int53): Uint32 {
  return count > 0xffffffff ? 0xffffffff : count >>> 0;
}
const WORD_BYTES = 4;

/**
 * RP2350 XIP cache and its XIP_CTRL registers (datasheet §4.4.1, §4.4.5).
 *
 * The cache is modelled at the tag level only: data always comes from the chip's
 * flash/PSRAM arrays, and the model decides whether an access hits and, if not, how
 * many sys cycles the QMI transfer takes. The transfer cost follows the QMI's M0/M1
 * TIMING and RFMT registers (handed in via updateTiming), including chained
 * sequential transfers within the COOLDOWN window.
 */
export class RP2350XIPCache<ChipType extends IRPChip = IRPChip>
  extends BasePeripheral<ChipType>
  implements Peripheral
{
  private ctrl = CTRL_RESET;
  // CTR_HIT and CTR_ACC are these plus fastHits, saturated to 32 bits when read.
  private ctrHit: Int53 = 0;
  private ctrAcc: Int53 = 0;
  /** Hits taken by lookup()'s same-line fast path; they count as hits and accesses. */
  private fastHits: Int53 = 0;
  /** Per core, the line (address >>> 3) of its last cached hit or fill, or -1. A tag
   * change resets both, so a repeat access to this line is known to hit. */
  private readonly lastLine = new Int32Array(2);
  /** Per core, the word (address >>> 2) its last instruction fetch read, or -1: the
   * fetch unit reads 32 bits at a time, so the rest of that word costs no access. */
  private readonly lastFetchWord = new Int32Array(2);
  private streamAddr = 0;
  private streamCtr = 0;

  /** Tag memory, index way * SETS + set. Survives chip reset, like the silicon. */
  private readonly tags = new Int32Array(SETS * WAYS);
  /** Random replacement source. */
  private lfsr = 0xace1;

  // Per chip-select (0 = flash, 1 = PSRAM) transfer costs in sys cycles, derived from
  // the QMI timing registers by updateTiming().
  private readonly headerCycles = new Int32Array(2);
  private readonly cyclesPerByte = new Int32Array(2);
  private readonly cooldownCycles = new Int32Array(2);
  private readonly pagebreakMask = new Int32Array(2);

  // The QMI's last transfer, for chaining and for serialising both cores' misses.
  private qmiBusyUntil: Int53 = 0;
  private chainUntil: Int53 = 0;
  private chainNextAddr = -1;

  constructor(rpchip: ChipType, name: string) {
    super(rpchip, name);
    this.forgetLastLines();
    this.lastFetchWord[0] = -1;
    this.lastFetchWord[1] = -1;
    // QMI reset values: serial 03h read, CLKDIV 4, COOLDOWN 1
    this.updateTiming(0, 0x40000004, 0x1000);
    this.updateTiming(1, 0x40000004, 0x1000);
  }

  readUint32(offset: number) {
    switch (offset) {
      case XIP_CTRL:
        return this.ctrl;
      case XIP_STAT:
        return STAT_FIFO_EMPTY;
      case XIP_CTR_HIT:
        return saturate32(this.ctrHit + this.fastHits);
      case XIP_CTR_ACC:
        return saturate32(this.ctrAcc + this.fastHits);
      case XIP_STREAM_ADDR:
        return this.streamAddr >>> 0;
      case XIP_STREAM_CTR:
        return this.streamCtr;
    }
    return super.readUint32(offset);
  }

  writeUint32(offset: number, value: number) {
    switch (offset) {
      case XIP_CTRL:
        this.ctrl = value & CTRL_RW_MASK;
        this.forgetLastLines();
        return;
      case XIP_CTR_HIT:
        this.ctrHit = -this.fastHits;
        return;
      case XIP_CTR_ACC:
        this.ctrAcc = -this.fastHits;
        return;
      case XIP_STREAM_ADDR:
        this.streamAddr = value & 0xfffffffc;
        return;
      case XIP_STREAM_CTR:
        this.streamCtr = value & 0x3fffff;
        return;
    }
    super.writeUint32(offset, value);
  }

  /**
   * Recomputes the transfer costs of one chip-select from its QMI M0/M1 TIMING and
   * RFMT registers.
   */
  updateTiming(cs: number, timing: Uint32, rfmt: Uint32) {
    const clkdiv = timing & 0xff || 256;
    const dtr = (rfmt >>> 28) & 1;
    const prefixBits = (rfmt >>> 12) & 1 ? 8 : 0;
    const suffixBits = ((rfmt >>> 14) & 3) === 2 ? 8 : 0;
    const dummyBits = ((rfmt >>> 16) & 7) * 4;
    // Width code 0/1/2 = single/dual/quad: bits per clock is 1 << code
    const prefixClocks = prefixBits >>> ((rfmt >>> 0) & 3);
    const addrClocks = (24 >>> ((rfmt >>> 2) & 3)) >>> dtr;
    const suffixClocks = (suffixBits >>> ((rfmt >>> 4) & 3)) >>> dtr;
    const dummyClocks = dummyBits >>> ((rfmt >>> 6) & 3);
    const dataWidth = (rfmt >>> 8) & 3;
    const selectSetup = (timing >>> 25) & 1;
    const selectHold = (timing >>> 23) & 3;
    const rxDelay = (timing >>> 8) & 7; // half sys cycles
    this.headerCycles[cs] =
      (prefixClocks + addrClocks + suffixClocks + dummyClocks) * clkdiv +
      selectSetup +
      selectHold +
      ((rxDelay + 1) >>> 1) +
      TRANSFER_OVERHEAD_CYCLES;
    // Serial clocks per data byte: 8 single, 4 dual, 2 quad (halved again in DTR)
    this.cyclesPerByte[cs] = ((8 >>> dataWidth) >>> dtr || 1) * clkdiv;
    this.cooldownCycles[cs] = ((timing >>> 30) & 3) * 64;
    const pagebreak = (timing >>> 28) & 3;
    // 0 = none, 1 = 256 B, 2 = 4 KiB, 3 = 64 KiB pages
    this.pagebreakMask[cs] =
      pagebreak === 0 ? 0 : pagebreak === 1 ? ~0xff : pagebreak === 2 ? ~0xfff : ~0xffff;
  }

  /**
   * Looks an XIP access up in the cache. Counts it (cached accesses only, like the
   * silicon), and returns true when it is served from cached data at no extra cost.
   * False means the caller must call miss(). An instruction fetch of the word the
   * core fetched last is already in its fetch buffer.
   */
  lookup(address: Uint32, core: number, fetch: boolean): boolean {
    if (fetch) {
      const word = address >>> 2;
      if (word === this.lastFetchWord[core]) return true;
      this.lastFetchWord[core] = word;
    }
    const line = address >>> LINE_SHIFT;
    if (line === this.lastLine[core]) {
      this.fastHits++;
      return true;
    }
    if ((address & ALIAS_MASK) !== ALIAS_CACHED || !(this.ctrl & CTRL_EN_SECURE)) {
      return false;
    }
    this.ctrAcc++;
    const key = (line & TAG_KEY_MASK) | TAG_VALID;
    const set = line & (SETS - 1);
    const tags = this.tags;
    if ((tags[set] & TAG_MATCH_MASK) === key || (tags[set + SETS] & TAG_MATCH_MASK) === key) {
      this.ctrHit++;
      this.lastLine[core] = line;
      return true;
    }
    return false;
  }

  /**
   * The cheap part of lookup() for an instruction fetch: true when the fetch reads the
   * same word or the same line as the core's previous cached access, which hits without
   * touching the tags. Leaves all state unchanged when it returns false.
   */
  fetchRepeat(address: Uint32, core: number): boolean {
    const word = address >>> 2;
    if (word === this.lastFetchWord[core]) return true;
    if (address >>> LINE_SHIFT === this.lastLine[core]) {
      this.lastFetchWord[core] = word;
      this.fastHits++;
      return true;
    }
    return false;
  }

  private forgetLastLines() {
    this.lastLine[0] = -1;
    this.lastLine[1] = -1;
  }

  /**
   * Services an access that lookup() did not hit: allocates a line for a cacheable
   * access (unless the victim is pinned), and returns the sys cycles from `now` until
   * the QMI has delivered the data.
   */
  miss(address: Uint32, now: Int53, write: boolean, core: number, fetch: boolean): number {
    let bytes = WORD_BYTES;
    if ((address & ALIAS_MASK) === ALIAS_CACHED && this.ctrl & CTRL_EN_SECURE) {
      const set = (address >>> LINE_SHIFT) & (SETS - 1);
      const tags = this.tags;
      // An invalid way is taken first; otherwise a single random pick, and a pinned
      // victim demotes the access to uncached.
      let way = 0;
      if (tags[set] & TAG_VALID) {
        if (!(tags[set + SETS] & TAG_VALID)) {
          way = 1;
        } else {
          way = this.nextRandomBit();
        }
      }
      const index = way * SETS + set;
      if (!(tags[index] & TAG_PINNED)) {
        tags[index] =
          ((address >>> LINE_SHIFT) & TAG_KEY_MASK) | TAG_VALID | (write ? TAG_DIRTY : 0);
        bytes = LINE_BYTES;
        // The victim may be the other core's last line
        this.forgetLastLines();
        this.lastLine[core] = address >>> LINE_SHIFT;
      }
    }
    return this.transfer(address & ~(bytes - 1), bytes, now, fetch);
  }

  private nextRandomBit(): number {
    const bit = this.lfsr & 1;
    this.lfsr = (this.lfsr >>> 1) ^ (-bit & 0xb400);
    return bit;
  }

  /** One QMI read of `bytes` at `address`; returns the stall in sys cycles from `now`. */
  private transfer(address: Uint32, bytes: number, now: Int53, fetch: boolean): number {
    const cs = address & CS1_BIT ? 1 : 0;
    const offset = address & 0x00ffffff;
    const chainAddr = offset | (cs << 24);
    const start: Int53 = now > this.qmiBusyUntil ? now : this.qmiBusyUntil;
    let cost = bytes * this.cyclesPerByte[cs] + (fetch ? 0 : DATA_TRANSFER_CYCLES);
    const pagebreak = this.pagebreakMask[cs];
    const chained =
      chainAddr === this.chainNextAddr &&
      start <= this.chainUntil &&
      (pagebreak === 0 || (offset & pagebreak) === ((offset - 1) & pagebreak));
    if (!chained) {
      cost += this.headerCycles[cs];
    }
    const end: Int53 = start + cost;
    this.qmiBusyUntil = end;
    this.chainUntil = end + this.cooldownCycles[cs];
    this.chainNextAddr = chainAddr + bytes;
    return end - now;
  }

  /**
   * A write to the cache maintenance alias (0x18000000..0x1bffffff): addr[2:0]
   * selects the operation (datasheet §4.4.1.1).
   */
  maintenance(address: Uint32) {
    this.forgetLastLines();
    const op = address & 7;
    const tags = this.tags;
    const setWayIndex = ((address >>> 13) & 1) * SETS + ((address >>> LINE_SHIFT) & (SETS - 1));
    switch (op) {
      case 0: // invalidate by set/way
        tags[setWayIndex] = 0;
        break;
      case 1: // clean by set/way
        tags[setWayIndex] &= ~TAG_DIRTY;
        break;
      case 2: // invalidate by address
      case 3: // clean by address
      case 7: {
        // pin: an implicit invalidate by address, then pins the set/way slot
        const key = ((address >>> LINE_SHIFT) & TAG_KEY_MASK) | TAG_VALID;
        const set = (address >>> LINE_SHIFT) & (SETS - 1);
        for (let way = 0; way < WAYS; way++) {
          const index = way * SETS + set;
          if ((tags[index] & TAG_MATCH_MASK) === key) {
            tags[index] = op === 3 ? tags[index] & ~TAG_DIRTY : 0;
          }
        }
        if (op === 7) {
          tags[setWayIndex] = key | TAG_PINNED;
        }
        break;
      }
    }
  }

  transferState(s: SaveStateStream) {
    this.ctrl = s.i32(this.ctrl);
    this.ctrHit = s.i53(this.ctrHit);
    this.ctrAcc = s.i53(this.ctrAcc);
    this.fastHits = s.i53(this.fastHits);
    s.i32array(this.lastLine, 2);
    s.i32array(this.lastFetchWord, 2);
    this.streamAddr = s.i32(this.streamAddr);
    this.streamCtr = s.i32(this.streamCtr);
    s.i32array(this.tags, SETS * WAYS);
    this.lfsr = s.i32(this.lfsr);
    s.i32array(this.headerCycles, 2);
    s.i32array(this.cyclesPerByte, 2);
    s.i32array(this.cooldownCycles, 2);
    s.i32array(this.pagebreakMask, 2);
    this.qmiBusyUntil = s.i53(this.qmiBusyUntil);
    this.chainUntil = s.i53(this.chainUntil);
    this.chainNextAddr = s.i32(this.chainNextAddr);
  }
}
