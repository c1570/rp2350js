import { IRPChip } from '../rpchip';
import { AlarmCallback, IAlarm } from '../clock/clock';
import { DREQChannel2350 } from './dma_rp2350';
import { BasePeripheral, Peripheral } from './peripheral';
import { SaveStateStream } from '../utils/save-state';

const CSR_OFFSET = 0x00;
const WDATA_OFFSET = 0x04;
const SUM0_OFFSET = 0x08;
const SUM7_OFFSET = 0x24;

const CSR_START_BIT = 1 << 0;
const CSR_WDATA_READY_BIT = 1 << 1;
const CSR_SUM_VALID_BIT = 1 << 2;
const CSR_ERR_WDATA_NOT_READY_BIT = 1 << 4;
const CSR_DMA_SIZE_SHIFT = 8;
const CSR_DMA_SIZE_MASK = 0x3;
const CSR_BSWAP_BIT = 1 << 12;

const DMA_SIZE_32BIT = 2;
const BLOCK_BYTES = 64;
/** Cycles after the last word of a block in which the core takes no data. */
const DIGEST_CYCLES = 57;

// SHA-256 initial hash values (FIPS-180-4 §5.3.3).
const SHA256_IV = [
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
];

// SHA-256 round constants.
const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr(x: number, n: number): number {
  return ((x >>> n) | (x << (32 - n))) >>> 0;
}

function byteswap(w: number): number {
  return (
    (((w >>> 24) & 0xff) |
      ((w >>> 8) & 0xff00) |
      ((w << 8) & 0xff0000) |
      ((w << 24) & 0xff000000)) >>>
    0
  );
}

/** Compress one 64-byte block (FIPS-180-4 §6.2.2). */
function sha256Compress(state: Uint32Array, block: Uint32Array): void {
  const w = new Uint32Array(64);
  for (let i = 0; i < 16; i++) w[i] = block[i];
  for (let i = 16; i < 64; i++) {
    const s0 = (rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3)) >>> 0;
    const s1 = (rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10)) >>> 0;
    w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
  }

  let [a, b, c, d, e, f, g, h] = state;

  for (let i = 0; i < 64; i++) {
    const S1 = (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) >>> 0;
    const ch = ((e & f) ^ (~e & g)) >>> 0;
    const temp1 = (h + S1 + ch + K[i] + w[i]) >>> 0;
    const S0 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) >>> 0;
    const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
    const temp2 = (S0 + maj) >>> 0;
    h = g;
    g = f;
    f = e;
    e = (d + temp1) >>> 0;
    d = c;
    c = b;
    b = a;
    a = (temp1 + temp2) >>> 0;
  }

  state[0] = (state[0] + a) >>> 0;
  state[1] = (state[1] + b) >>> 0;
  state[2] = (state[2] + c) >>> 0;
  state[3] = (state[3] + d) >>> 0;
  state[4] = (state[4] + e) >>> 0;
  state[5] = (state[5] + f) >>> 0;
  state[6] = (state[6] + g) >>> 0;
  state[7] = (state[7] + h) >>> 0;
}

/**
 * RP2350 SHA-256 hardware accelerator.
 * Reference: RP2350 datasheet §12.13.
 * CSR.START resets state; 16 WDATA words compress one block (narrow writes are collected
 * into words, first byte lowest); SUM0-7 hold the 256-bit digest. BSWAP (CSR bit 12,
 * default 1) byte-swaps each word before it enters the message schedule.
 *
 * The core has no FIFO: whenever it is ready for a block, it requests all of that block's DMA
 * transfers at once, counted in units of CSR.DMA_SIZE.
 */
export class RP2350SHA256<ChipType extends IRPChip = IRPChip>
  extends BasePeripheral<ChipType>
  implements Peripheral, AlarmCallback
{
  private state = new Uint32Array(SHA256_IV);
  private wordCount = 0;
  private block = new Uint32Array(16);
  private sumValid = true; // CSR reset has SUM_VLD=1
  private bswap = true; // CSR reset has BSWAP=1
  private ready = true;
  private notReadyError = false;
  private dmaSize = DMA_SIZE_32BIT;
  /** Bytes of narrow writes that do not make up a word yet. */
  private partialWord = 0;
  private partialBytes = 0;
  private readonly digestAlarm: IAlarm;

  constructor(rpchip: ChipType, name: string) {
    super(rpchip, name);
    this.digestAlarm = rpchip.clock.createAlarm(this);
  }

  reset() {
    this.start();
    this.bswap = true;
    this.notReadyError = false;
    this.dmaSize = DMA_SIZE_32BIT;
  }

  /** The DMA transfers that the core asks for in its present state. */
  get requests() {
    return this.ready ? BLOCK_BYTES >>> this.dmaSize : 0;
  }

  private start() {
    for (let i = 0; i < 8; i++) this.state[i] = SHA256_IV[i];
    for (let i = 0; i < 16; i++) this.block[i] = 0;
    this.wordCount = 0;
    this.partialWord = 0;
    this.partialBytes = 0;
    this.sumValid = true;
    this.digestAlarm.cancel();
    this.becomeReady();
  }

  private becomeReady() {
    if (this.ready) return;
    this.ready = true;
    this.rpchip.dma_requestDREQ(DREQChannel2350.DREQ_SHA256, this.requests);
  }

  /** The digest of a block is complete. */
  fire() {
    this.sumValid = true;
    this.becomeReady();
  }

  private pushData(value: number, bytes: number) {
    if (!this.ready) {
      this.notReadyError = true;
      return;
    }
    this.sumValid = false;
    this.partialWord |= value << (this.partialBytes * 8);
    this.partialBytes += bytes;
    if (this.partialBytes < 4) return;
    const word = this.partialWord >>> 0;
    this.partialWord = 0;
    this.partialBytes = 0;
    this.block[this.wordCount] = this.bswap ? byteswap(word) : word;
    this.wordCount++;
    if (this.wordCount === 16) {
      sha256Compress(this.state, this.block);
      this.wordCount = 0;
      this.ready = false;
      this.digestAlarm.schedule((DIGEST_CYCLES * 1e9) / this.rpchip.clkSys);
    }
  }

  writeNarrow(offset: number, value: number, size: number, atomicType: number) {
    if (offset === WDATA_OFFSET) {
      this.pushData(value, size);
    } else {
      super.writeNarrow(offset, value, size, atomicType);
    }
  }

  readUint32(offset: number) {
    if (offset === CSR_OFFSET) {
      let csr = this.dmaSize << CSR_DMA_SIZE_SHIFT;
      if (this.ready) csr |= CSR_WDATA_READY_BIT;
      if (this.notReadyError) csr |= CSR_ERR_WDATA_NOT_READY_BIT;
      if (this.sumValid) csr |= CSR_SUM_VALID_BIT;
      if (this.bswap) csr |= CSR_BSWAP_BIT;
      return csr;
    }
    if (offset >= SUM0_OFFSET && offset <= SUM7_OFFSET && (offset & 3) === 0) {
      return this.state[(offset - SUM0_OFFSET) >>> 2];
    }
    return 0;
  }

  writeUint32(offset: number, value: number) {
    const v = value >>> 0;
    if (offset === CSR_OFFSET) {
      this.bswap = !!(v & CSR_BSWAP_BIT);
      this.dmaSize = (v >>> CSR_DMA_SIZE_SHIFT) & CSR_DMA_SIZE_MASK;
      if (this.rawWriteValue & CSR_ERR_WDATA_NOT_READY_BIT) this.notReadyError = false;
      if (v & CSR_START_BIT) {
        this.start();
      }
    } else if (offset === WDATA_OFFSET) {
      this.pushData(v, 4);
    }
  }

  transferState(s: SaveStateStream) {
    s.u32array(this.state, 8);
    this.wordCount = s.i32(this.wordCount);
    s.u32array(this.block, 16);
    this.sumValid = s.bool(this.sumValid);
    this.bswap = s.bool(this.bswap);
    this.ready = s.bool(this.ready);
    this.notReadyError = s.bool(this.notReadyError);
    this.dmaSize = s.i32(this.dmaSize);
    this.partialWord = s.i32(this.partialWord);
    this.partialBytes = s.i32(this.partialBytes);
  }
}
