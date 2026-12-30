import { AlarmCallback, IAlarm } from '../clock/clock';
import { IRPChip } from '../rpchip';
import { DREQChannel2350 } from './dma_rp2350';
import { BasePeripheral, Peripheral } from './peripheral';
import { SaveStateStream } from '../utils/save-state';
import { RPIOQSPI } from './io_qspi_rp2350';
import { RP2350XIPCache } from './xip_cache_rp2350';
import { Float64, Int53, Uint32 } from '../utils/types';

const QMI_DIRECT_CSR = 0x00;
const QMI_DIRECT_TX = 0x04;
const QMI_DIRECT_RX = 0x08;
/** M0_TIMING (0x0c) .. ATRANS7 (0x50): the XIP-mode registers, stored as written. */
const QMI_M0_TIMING = 0x0c;
const QMI_M0_RFMT = 0x10;
const QMI_M0_RCMD = 0x14;
const QMI_M1_TIMING = 0x20;
const QMI_M1_RFMT = 0x24;
const QMI_ATRANS7 = 0x50;
const QMI_XIP_REG_COUNT = (QMI_ATRANS7 - QMI_M0_TIMING) / 4 + 1;

// Flash busy times in nanoseconds, measured on a Pico 2 (W25Q32, programmed data, status
// polling through the bootrom). The chip erase took 4.05 s for that 4 MiB part and is scaled
// to the 16 MiB part emulated here. Erasing blank flash is several times faster (4 KiB:
// 1.3 ms); the model always uses the programmed times. The status write is the datasheet
// value.
const FLASH_PAGE_PROGRAM_NANOS = 270_000;
const FLASH_SECTOR_ERASE_NANOS = 36_500_000;
const FLASH_BLOCK32_ERASE_NANOS = 58_000_000;
const FLASH_BLOCK64_ERASE_NANOS = 87_000_000;
const FLASH_CHIP_ERASE_NANOS = 16_200_000_000;
/** Size of the emulated W25Q128 (RDID EF 40 18), which is all of chip.flash. */
const FLASH_CHIP_BYTES = 16 * 1024 * 1024;
const FLASH_WRITE_STATUS_NANOS = 10_000_000;

// Limits for the flash timing warning. The serial clocks are the W25Q32's: 133 MHz (400 MHz / 3
// passes), and 50 MHz for the plain 03h read.
const FLASH_MAX_SCK_HZ = 133_400_000;
const FLASH_MAX_SCK_READ_HZ = 50_000_000;
/** Shortest time from the SCK edge that makes the flash output data to the edge that samples
 * them: 6 ns clock to output in the flash, and an estimate for the pads. A Pico 2 with 6.25 ns
 * read wrong data, one with 12.5 ns didn't. */
const FLASH_MIN_SAMPLE_NANOS = 7;

/** Erase size in bytes of an erase opcode, 0 for any other opcode. */
function flashEraseSize(cmd: number) {
  switch (cmd) {
    case 0x20: // SECTOR_ERASE
      return 0x1000;
    case 0x52: // BLOCK_ERASE_32K
      return 0x8000;
    case 0xd8: // BLOCK_ERASE_64K
      return 0x10000;
    default:
      return 0;
  }
}

const DIRECT_CSR_RESET = 0x01800000;
const DIRECT_CSR_BUSY = 1 << 1;
const DIRECT_CSR_TXEMPTY = 1 << 11;
const DIRECT_CSR_TXFULL = 1 << 10;
const DIRECT_CSR_TXLEVEL_LSB = 12;
const DIRECT_CSR_RXEMPTY = 1 << 16;
const DIRECT_CSR_RXFULL = 1 << 17;
const DIRECT_CSR_RXLEVEL_LSB = 18;
const DIRECT_CSR_EN = 1 << 0;

// Numeric rather than `number | null` / a string union, so the parser state is a plain
// int32 in the C build and can go through SaveStateStream.
const QMI_NO_COMMAND = -1;
/** The frame's opcode is a no-op or unknown: the flash ignores the rest of the frame. */
const QMI_IGNORE_FRAME = -2;

// SFDP (5Ah) as read from a Pico 2's W25Q32: the header at 0x00 and the basic flash
// parameter table at 0x80 (JESD216, 23 DWORDs), with the density DWORD at 0x84 changed
// from 32 to 128 Mbit for the emulated W25Q128. Every other address reads 0xff.
const FLASH_SFDP_HEADER = new Uint8Array([
  0x53, 0x46, 0x44, 0x50, 0x0a, 0x01, 0x00, 0xff, 0x00, 0x08, 0x01, 0x17, 0x80, 0x00, 0x00, 0xff,
]);
const FLASH_SFDP_TABLE_ADDR = 0x80;
const FLASH_SFDP_TABLE = new Uint8Array([
  0xe5, 0x20, 0xf9, 0xff, 0xff, 0xff, 0xff, 0x07, 0x44, 0xeb, 0x08, 0x6b, 0x08, 0x3b, 0x42, 0xbb,
  0xfe, 0xff, 0xff, 0xff, 0xff, 0xff, 0x00, 0x00, 0xff, 0xff, 0x44, 0xeb, 0x0c, 0x20, 0x0f, 0x52,
  0x10, 0xd8, 0x00, 0x00, 0x14, 0x32, 0x01, 0x01, 0x83, 0xe3, 0x14, 0xc2, 0xe9, 0x63, 0x76, 0x33,
  0x7a, 0x75, 0x7a, 0x75, 0xf7, 0xa2, 0xd5, 0x5c, 0x39, 0xf6, 0x6d, 0xff, 0xe9, 0x30, 0xf8, 0x80,
  0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x2c, 0x00, 0x00, 0x00, 0x00, 0x00, 0xf6, 0xf4, 0xff, 0xff,
  0x0f, 0x00, 0x00, 0x00, 0x06, 0x0d, 0x44, 0xbd, 0x27, 0xed, 0x08, 0x0d,
]);

function flashSfdpByte(addr: number) {
  if (addr < 16) {
    return FLASH_SFDP_HEADER[addr];
  }
  const i = addr - FLASH_SFDP_TABLE_ADDR;
  return i >= 0 && i < 92 ? FLASH_SFDP_TABLE[i] : 0xff;
}

/** Entries of the DIRECT_TX and of the DIRECT_RX FIFO. */
const QMI_FIFO_DEPTH = 4;
/** Sys cycles from the write of a record to an idle interface until its first bit. */
const QMI_START_CYCLES = 4;

const TX_DATA_MASK = 0xffff;
const TX_IWIDTH_LSB = 16;
const TX_DWIDTH = 1 << 18;
const TX_NOPUSH = 1 << 20;
const TX_RECORD_MASK = 0x1fffff;

/** What the serial interface does next, at directTime. */
enum DirectPhase {
  /** Nothing: no record to send, or no room for what it would receive. */
  Idle,
  /** Completes the first byte of a 16-bit record. */
  FirstByte,
  /** Takes the record off the TX FIFO, halfway through its last byte. */
  Pop,
  /** Samples the last bit, half a serial clock before the end. */
  Sample,
  /** Completes the record. */
  End,
  /** Nothing any more: BUSY stays set until the chip is reset. */
  Hung,
}

enum QmiReadKind {
  None,
  Status,
  Status2,
  ReadId,
  Sfdp,
}

/** APS6404L JEDEC-style ID: KGD (known good die) 0x5D, EID density code 0x52 = 8MiB. */
const PSRAM_MFID = 0x0d; // AP Memory
const PSRAM_KGD = 0x5d;
const PSRAM_EID = 0x52;

const QMI_CSR_RW_MASK =
  0xc0000000 | // RXDELAY
  0x3fc00000 | // CLKDIV
  0x80 | // AUTO_CS1N
  0x40 | // AUTO_CS0N
  0x08 | // ASSERT_CS1N
  0x04 | // ASSERT_CS0N
  0x01; // EN

/**
 * RP2350 QSPI Memory Interface (QMI).
 * Reference: RP2350 datasheet §12.14.
 *
 * In direct mode, records go from the TX FIFO through the serial interface to the RX FIFO,
 * clocked by CLKDIV (all timing as measured on an RP2350A). The memory-mapped XIP window
 * (0x10000000+) is handled by the chip's flash array directly.
 */
export class RPXIPQMI<ChipType extends IRPChip = IRPChip>
  extends BasePeripheral<ChipType>
  implements Peripheral, AlarmCallback
{
  private directCsr = DIRECT_CSR_RESET;
  private directCsrEn = false;

  // --- Minimal SPI flash model for direct mode ---
  // Tracks chip-select and interprets each CS-framed byte stream as one SPI
  // transaction; bytes clocked with CS high do not reach the flash. Write-type
  // commands (WREN, erase, program, status write) run at CS deassert, as on a
  // W25Q.
  private csActive = false;
  /** Wired by RP2350 after construction; reads the SS pad override that the
   * bootrom bitbangs for chip-select (cts2c: no dynamic peripheral lookup). */
  ioQspi: RPIOQSPI<ChipType> | null = null;
  /** Chip-select is asserted via QMI ASSERT_CS0N or the IO_QSPI SS output
   * override (OUTOVER=LOW), which is how the bootrom bitbangs CS. */
  private csNow(): boolean {
    if ((this.directCsr & 0x04) !== 0) {
      return true;
    }
    return this.ioQspi !== null && ((this.ioQspi.readReg(0x1c) >>> 12) & 0x3) === 0x2;
  }
  private syncCs() {
    const cs = this.csNow();
    if (cs && !this.csActive) {
      this.beginTransaction();
    } else if (!cs && this.csActive) {
      this.endTransaction();
    }
  }
  private cmd = QMI_NO_COMMAND;
  private addrBytes = new Uint8Array(3);
  private addrBytesCount = 0;
  private addr = 0;
  private progBytes = new Uint8Array(256);
  private progBytesCount = 0;
  private readKind = QmiReadKind.None;
  private rdidIdx = 0;
  private readAddr = 0;
  private dummySkip = 0;
  private wel = false;
  /** Bytes clocked in the current CS0 frame. The flash acts on most commands at CS
   * deassert, and only if the frame had the right length. */
  private frameBytes = 0;
  private readonly txFifo = new Uint32Array(QMI_FIFO_DEPTH);
  private txFifoHead = 0;
  /** Includes the record being sent, up to the middle of its last byte. */
  private txFifoCount = 0;
  private readonly rxFifo = new Uint32Array(QMI_FIFO_DEPTH);
  private rxFifoHead = 0;
  private rxFifoCount = 0;
  private directPhase = DirectPhase.Idle;
  /** In sys cycles, see DirectPhase. */
  private directTime: Int53 = 0;
  private readonly directAlarm: IAlarm;
  /** The record being sent, the first byte it received, and the clock divider of its byte. */
  private record = 0;
  private recordFirstByte = 0;
  private recordClkdiv = 0;
  /** Status register 1 bits 7:2 (block protect etc.); WIP and WEL are not stored here. */
  private sr1 = 0;
  /** Status register 2 (bit 1 = QE). Non-volatile on the chip, so a chip reset keeps it.
   * Starts at 0 like a factory W25Q, so the first boot2 run takes its SR-write path. */
  private sr2 = 0;
  /** Data bytes of the WRITE STATUS (01h / 31h) command in flight. */
  private statusWriteBytes = new Uint8Array(2);
  private statusWriteCount = 0;
  /** An AUTO_CS0N frame is open: CS0 stays asserted while BUSY is set. */
  private flashAutoFrameOpen = false;

  /** M0/M1 TIMING, RFMT, RCMD, WFMT, WCMD and ATRANS0..7, index (offset - 0x0c) / 4. */
  private readonly xipRegs = new Uint32Array(QMI_XIP_REG_COUNT);
  /** Wired by RP2350: the cache model that turns M0/M1 timing into miss latency. */
  xipCache: RP2350XIPCache<ChipType> | null = null;
  /** When set, program/erase/status writes keep the flash's WIP bit set for their
   * typical duration instead of completing at once. */
  flashBusyTiming = false;
  private flashBusyUntilNanos: Float64 = 0;

  /** The flash window's read timing changed since checkFlashTiming(). The chip calls that with
   * the next flash read: firmware running from RAM may set up clock and QMI in any order. */
  flashTimingUnchecked = true;
  // The setup of the last warning, which isn't repeated for the same one
  private warnedTiming = 0;
  private warnedClkSys = 0;

  constructor(rpchip: ChipType, name: string) {
    super(rpchip, name);
    this.directAlarm = rpchip.clock.createAlarm(this);
    for (let i = 0; i < 2; i++) {
      const base = i * 5;
      this.xipRegs[base] = 0x40000004; // TIMING
      this.xipRegs[base + 1] = 0x1000; // RFMT
      this.xipRegs[base + 2] = 0xa003; // RCMD
      this.xipRegs[base + 3] = 0x1000; // WFMT
      this.xipRegs[base + 4] = 0xa002; // WCMD
    }
    for (let i = 0; i < 8; i++) {
      this.xipRegs[10 + i] = 0x04000000 | ((i & 3) << 10); // ATRANS: 4 MiB windows, 1:1
    }
  }

  /** Resets direct mode. The flash and the XIP-mode registers stay as they are. */
  reset() {
    this.directAlarm.cancel();
    this.directPhase = DirectPhase.Idle;
    this.txFifoHead = 0;
    this.txFifoCount = 0;
    this.rxFifoHead = 0;
    this.rxFifoCount = 0;
    this.writeDirectCsr(DIRECT_CSR_RESET);
  }

  /** Recomputes the cache model's transfer costs for chip-select `cs`. */
  private timingChanged(cs: number) {
    if (this.xipCache !== null) {
      const base = cs * 5;
      this.xipCache.updateTiming(cs, this.xipRegs[base], this.xipRegs[base + 1]);
    }
  }

  /** Warns if real flash may return wrong data with the current M0 timing and clk_sys. */
  checkFlashTiming() {
    this.flashTimingUnchecked = false;
    const timing = this.xipRegs[0];
    const clkSys = this.rpchip.clkSys;
    if (timing === this.warnedTiming && clkSys === this.warnedClkSys) return;
    const clkdiv = timing & 0xff || 256;
    const rxDelay = (timing >>> 8) & 7;
    const sck: Float64 = clkSys / clkdiv;
    // SCK falls (data out) and rises (data sampled) half a serial clock apart, RXDELAY adds
    // half sys clocks
    const sampleNanos: Float64 = ((clkdiv + rxDelay) * 0.5e9) / clkSys;
    const hasPrefix = (this.xipRegs[1] & 0x1000) !== 0;
    const plainRead = hasPrefix && (this.xipRegs[2] & 0xff) === 0x03;
    const maxSck = plainRead ? FLASH_MAX_SCK_READ_HZ : FLASH_MAX_SCK_HZ;
    let problem = '';
    if (sck > maxSck) {
      problem = plainRead ? 'the 03h read is specified up to 50 MHz' : 'SCK is above 133 MHz';
    } else if (sampleNanos < FLASH_MIN_SAMPLE_NANOS) {
      problem = 'data is sampled too early, needs about 7 ns';
    } else {
      return;
    }
    this.warnedTiming = timing;
    this.warnedClkSys = clkSys;
    const sckMhz = Math.floor(sck / 1e6);
    const samplePicos = Math.floor(sampleNanos * 1000);
    this.warn(
      `Flash read timing too fast for real hardware: ${problem} (SCK ${sckMhz} MHz, sampled ${samplePicos} ps after the SCK edge; CLKDIV ${clkdiv}, RXDELAY ${rxDelay}, clk_sys ${clkSys} Hz)`
    );
  }

  private startFlashBusy(nanos: Float64) {
    if (this.flashBusyTiming) {
      this.flashBusyUntilNanos = this.rpchip.clock.getNanos() + nanos;
    }
  }

  readUint32(offset: number) {
    if (offset === QMI_DIRECT_CSR) {
      return (
        ((this.directCsr & QMI_CSR_RW_MASK) |
          (this.busy ? DIRECT_CSR_BUSY : 0) |
          (this.txFifoCount === QMI_FIFO_DEPTH ? DIRECT_CSR_TXFULL : 0) |
          (this.txFifoCount === 0 ? DIRECT_CSR_TXEMPTY : 0) |
          (this.txFifoCount << DIRECT_CSR_TXLEVEL_LSB) |
          (this.rxFifoCount === 0 ? DIRECT_CSR_RXEMPTY : 0) |
          (this.rxFifoCount === QMI_FIFO_DEPTH ? DIRECT_CSR_RXFULL : 0) |
          (this.rxFifoCount << DIRECT_CSR_RXLEVEL_LSB)) >>>
        0
      );
    }
    if (offset === QMI_DIRECT_RX) {
      return this.readDirectRx();
    }
    if (offset >= QMI_M0_TIMING && offset <= QMI_ATRANS7) {
      return this.xipRegs[(offset - QMI_M0_TIMING) >>> 2];
    }
    return super.readUint32(offset);
  }

  writeUint32(offset: number, value: number) {
    if (offset >= QMI_M0_TIMING && offset <= QMI_ATRANS7) {
      this.xipRegs[(offset - QMI_M0_TIMING) >>> 2] = value;
      if (offset === QMI_M0_TIMING || offset === QMI_M0_RFMT) {
        this.timingChanged(0);
      } else if (offset === QMI_M1_TIMING || offset === QMI_M1_RFMT) {
        this.timingChanged(1);
      }
      if (offset <= QMI_M0_RCMD) this.flashTimingUnchecked = true;
      return;
    }
    if (offset === QMI_DIRECT_CSR) {
      this.writeDirectCsr(value);
      return;
    }
    if (offset === QMI_DIRECT_TX) {
      this.writeDirectTx(value);
      return;
    }
    super.writeUint32(offset, value);
  }

  private writeDirectCsr(value: Uint32) {
    const wasEnabled = this.directCsrEn;
    this.directCsr = value & QMI_CSR_RW_MASK;
    this.directCsrEn = !!(value & DIRECT_CSR_EN);
    if (this.directCsrEn !== wasEnabled && this.xipCache !== null) {
      this.xipCache.setDirectMode(this.directCsrEn);
    }
    // A PSRAM frame follows the chip-select line: an ASSERT_CS1N edge (either
    // way) or leaving CS1 selection ends it, while a CSR write that keeps CS1
    // asserted (e.g. changing CLKDIV) continues it.
    const explicit = this.cs1Explicit();
    if (explicit !== this.cs1WasExplicit || !(explicit || this.cs1Auto())) {
      this.psramFrameOpen = false;
    }
    this.cs1WasExplicit = explicit;
    if (this.flashAutoFrameOpen && !this.cs0Auto()) {
      this.flashAutoFrameOpen = false;
      this.endTransaction();
    }
    this.syncCs();
    if (this.directCsrEn) {
      this.resumeDirect();
    } else if (
      this.directPhase === DirectPhase.FirstByte ||
      this.directPhase === DirectPhase.Pop ||
      this.directPhase === DirectPhase.Sample
    ) {
      if (this.directPhase !== DirectPhase.Sample) this.popTx();
      this.hang('direct mode disabled during a transfer');
    }
  }

  // --- Direct-mode FIFOs and serial interface ---

  /** Pushes a record to the TX FIFO, also while direct mode is off. A full FIFO ignores it. */
  writeDirectTx(value: Uint32) {
    if (this.txFifoCount === QMI_FIFO_DEPTH) return;
    this.txFifo[(this.txFifoHead + this.txFifoCount) % QMI_FIFO_DEPTH] = value & TX_RECORD_MASK;
    this.txFifoCount++;
    this.resumeDirect();
  }

  /** Takes an entry from the RX FIFO; an empty one returns an old entry. */
  readDirectRx(): Uint32 {
    const value = this.rxFifo[this.rxFifoHead];
    if (this.rxFifoCount > 0) {
      this.rxFifoHead = (this.rxFifoHead + 1) % QMI_FIFO_DEPTH;
      this.rxFifoCount--;
      this.resumeDirect();
    }
    return value;
  }

  /** The records a DMA channel can write at once. */
  get txRequests() {
    return QMI_FIFO_DEPTH - this.txFifoCount;
  }

  /** The entries a DMA channel can read at once. */
  get rxRequests() {
    return this.rxFifoCount;
  }

  private get busy(): boolean {
    if (this.directPhase !== DirectPhase.Idle) return true;
    if (!this.directCsrEn) return false;
    return this.txFifoCount > 0 || (this.xipCache !== null && this.xipCache.busyUntil > this.now());
  }

  private now(): Int53 {
    return this.rpchip.core[this.rpchip.currentCore].getCycles();
  }

  /** Starts to send if the interface is idle and nothing holds it back. */
  private resumeDirect() {
    if (this.directPhase !== DirectPhase.Idle) return;
    const now: Int53 = this.now();
    let start: Int53 = now + QMI_START_CYCLES;
    // Direct mode doesn't cut short a memory-mapped transfer
    if (this.xipCache !== null && this.xipCache.busyUntil > start) start = this.xipCache.busyUntil;
    this.startRecord(start);
    this.scheduleDirect(now);
  }

  /** Starts to send the next record, if there is one and room for what it receives. */
  private startRecord(time: Int53): boolean {
    this.directPhase = DirectPhase.Idle;
    // A full RX FIFO holds back records without RX data, too
    if (!this.directCsrEn || this.txFifoCount === 0 || this.rxFifoCount === QMI_FIFO_DEPTH) {
      return false;
    }
    this.record = this.txFifo[this.txFifoHead];
    if (this.record & TX_DWIDTH) {
      this.sampleClkdiv();
      this.directPhase = DirectPhase.FirstByte;
      this.directTime = time + this.byteCycles();
    } else {
      this.startLastByte(time);
    }
    return true;
  }

  private startLastByte(time: Int53) {
    this.sampleClkdiv();
    this.directPhase = DirectPhase.Pop;
    this.directTime = time + (this.byteCycles() >>> 1);
  }

  private sampleClkdiv() {
    this.recordClkdiv = (this.directCsr >>> 22) & 0xff || 256;
  }

  private byteCycles(): number {
    return (8 >>> ((this.record >>> TX_IWIDTH_LSB) & 3)) * this.recordClkdiv;
  }

  /** The serial interface's next step is due. */
  fire() {
    const time: Int53 = this.directTime;
    const halfClock = this.recordClkdiv >>> 1;
    switch (this.directPhase) {
      case DirectPhase.FirstByte:
        this.recordFirstByte = this.spiByte(this.record & 0xff);
        this.startLastByte(time);
        break;
      case DirectPhase.Pop:
        this.popTx();
        if (((this.record >>> TX_IWIDTH_LSB) & 3) === 3) {
          this.hang('invalid IWIDTH');
          break;
        }
        this.directPhase = DirectPhase.Sample;
        this.directTime = time + this.byteCycles() - (this.byteCycles() >>> 1) - halfClock;
        break;
      case DirectPhase.Sample:
        this.sampleLastByte();
        this.directPhase = DirectPhase.End;
        this.directTime = time + halfClock;
        break;
      case DirectPhase.End:
        if (!this.startRecord(time) && this.txFifoCount === 0) this.endAutoFrames();
        break;
    }
    this.scheduleDirect(time);
  }

  private scheduleDirect(now: Int53) {
    if (this.directPhase === DirectPhase.Idle || this.directPhase === DirectPhase.Hung) return;
    this.directAlarm.schedule(((this.directTime - now) * 1e9) / this.rpchip.clkSys);
  }

  private popTx() {
    this.txFifoHead = (this.txFifoHead + 1) % QMI_FIFO_DEPTH;
    this.txFifoCount--;
    this.rpchip.dma_requestDREQ(DREQChannel2350.DREQ_XIP_QMITX, 1);
  }

  private sampleLastByte() {
    const data = this.record & TX_DATA_MASK;
    let received = 0;
    if (this.record & TX_DWIDTH) {
      received = this.recordFirstByte | (this.spiByte(data >>> 8) << 8);
    } else {
      received = this.spiByte(data & 0xff);
    }
    if (this.record & TX_NOPUSH) return;
    this.rxFifo[(this.rxFifoHead + this.rxFifoCount) % QMI_FIFO_DEPTH] = received;
    this.rxFifoCount++;
    this.rpchip.dma_requestDREQ(DREQChannel2350.DREQ_XIP_QMIRX, 1);
  }

  private hang(reason: string) {
    this.warn(`QMI hangs with BUSY set: ${reason}`);
    this.directPhase = DirectPhase.Hung;
    this.directAlarm.cancel();
  }

  /** BUSY goes low, and the chip selects with AUTO_CS0N/AUTO_CS1N go high. */
  private endAutoFrames() {
    if (!this.cs1Explicit()) {
      this.psramFrameOpen = false;
    }
    if (this.flashAutoFrameOpen) {
      this.flashAutoFrameOpen = false;
      this.endTransaction();
    }
  }

  private beginTransaction() {
    this.csActive = true;
    this.beginFrame();
  }

  private beginFrame() {
    this.frameBytes = 0;
    this.cmd = QMI_NO_COMMAND;
    this.readKind = QmiReadKind.None;
  }

  // Fetch-decode caches key off flash contents but XIP writes bypass
  // writeUint*, so erase/program must invalidate explicitly or executing
  // newly programmed code runs stale decodes. RP2040's impl is a no-op.
  private invalidateFlash(base: number, len: number) {
    this.rpchip.invalidateFlashDecode(base, len);
  }

  /** Erases the naturally aligned sector or block around this.addr. */
  private eraseAtAddr(size: number) {
    const base = this.addr & ~(size - 1);
    for (let i = base; i < base + size; i++) {
      this.rpchip.flash[i] = 0xff;
    }
    this.invalidateFlash(base, size);
    this.wel = false;
    this.startFlashBusy(
      size === 0x1000
        ? FLASH_SECTOR_ERASE_NANOS
        : size === 0x8000
        ? FLASH_BLOCK32_ERASE_NANOS
        : FLASH_BLOCK64_ERASE_NANOS
    );
  }

  private eraseChip() {
    for (let i = 0; i < FLASH_CHIP_BYTES; i++) {
      this.rpchip.flash[i] = 0xff;
    }
    this.invalidateFlash(0, FLASH_CHIP_BYTES);
    this.wel = false;
    this.startFlashBusy(FLASH_CHIP_ERASE_NANOS);
  }

  /** CS deassert: the flash runs write-type commands now, and only after a frame of exactly
   * the command's length (opcode, plus 3 address bytes for an erase) with WEL set. */
  private endTransaction() {
    this.csActive = false;
    const n = this.frameBytes;
    const cmd = this.cmd;
    if (cmd === 0x06 && n === 1) {
      this.wel = true;
    } else if (cmd === 0x04 && n === 1) {
      this.wel = false;
    } else if ((cmd === 0xc7 || cmd === 0x60) && n === 1 && this.wel) {
      this.eraseChip();
    } else if (flashEraseSize(cmd) && n === 4 && this.wel) {
      this.eraseAtAddr(flashEraseSize(cmd));
    } else if (cmd === 0x02 && n > 4 && this.wel) {
      // PAGE_PROGRAM: NOR flash clears bits only. Data wraps within the page, and
      // later bytes replace earlier ones at the same position.
      const pageBase = this.addr & ~0xff;
      for (let i = 0; i < 256; i++) {
        this.rpchip.flash[pageBase + i] &= this.progBytes[i];
      }
      this.invalidateFlash(pageBase, 0x100);
      this.wel = false;
      this.startFlashBusy(FLASH_PAGE_PROGRAM_NANOS);
    } else if ((cmd === 0x01 || cmd === 0x31) && this.statusWriteCount > 0 && this.wel) {
      if (cmd === 0x01) {
        this.sr1 = this.statusWriteBytes[0] & 0xfc;
        if (this.statusWriteCount > 1) {
          this.sr2 = this.statusWriteBytes[1];
        }
      } else {
        this.sr2 = this.statusWriteBytes[0];
      }
      this.wel = false;
      this.startFlashBusy(FLASH_WRITE_STATUS_NANOS);
    }
    this.beginFrame();
  }

  private statusByte() {
    const wip =
      this.flashBusyTiming && this.rpchip.clock.getNanos() < this.flashBusyUntilNanos ? 0x01 : 0;
    return this.sr1 | (this.wel ? 0x02 : 0x00) | wip;
  }

  /** CS0 asserted automatically around TX pushes (AUTO_CS0N without ASSERT_CS0N). */
  private cs0Auto(): boolean {
    const csr = this.directCsr;
    return this.directCsrEn && (csr & 0x40) !== 0 && (csr & 0x04) === 0;
  }

  /** CS1 held by ASSERT_CS1N. The flash path is bitbanged by the bootrom, so CS1 is
   * only recognised from the QMI's own ASSERT_CS1N / AUTO_CS1N bits (and only
   * when no CS0 bit is set). */
  private cs1Explicit(): boolean {
    const csr = this.directCsr;
    return this.directCsrEn && (csr & 0x44) === 0 && (csr & 0x08) !== 0;
  }

  /** CS1 asserted automatically around TX pushes (AUTO_CS1N). */
  private cs1Auto(): boolean {
    const csr = this.directCsr;
    return this.directCsrEn && (csr & 0x44) === 0 && (csr & 0x80) !== 0 && (csr & 0x08) === 0;
  }

  // --- APS6404L-style PSRAM model (CS1, direct mode) ---
  // Only the ID read and the mode/reset commands the SDK-style init code
  // uses are modelled; array accesses go through the XIP window instead.
  private psramFrameByte = 0;
  private psramCmd = 0;
  /** A frame is the span in which CS1 stays asserted; the PSRAM resets its command
   * parser when CS1 deasserts. With ASSERT_CS1N that is assert edge to deassert
   * edge. With AUTO_CS1N it is the time BUSY is set, so a run of pushes is one frame. */
  private psramFrameOpen = false;
  private cs1WasExplicit = false;

  private psramByte(byte: number): number {
    const idx = this.psramFrameByte++;
    let reply = 0xff;
    if (idx === 0) {
      this.psramCmd = byte;
    } else if (this.psramCmd === 0x9f) {
      // READ ID: opcode, 3 address bytes, then MFID, KGD, EID.
      if (idx === 4) {
        reply = PSRAM_MFID;
      } else if (idx === 5) {
        reply = PSRAM_KGD;
      } else if (idx === 6) {
        reply = PSRAM_EID;
      }
    }
    return reply;
  }

  /** Clocks a byte out to the selected device; returns the byte clocked in. Widths only
   * affect the pads; for flash contents only the clocked bytes matter. */
  private spiByte(byte: number): number {
    this.syncCs();
    if (this.cs1Explicit() || this.cs1Auto()) {
      if (!this.psramFrameOpen) {
        this.psramFrameByte = 0;
        this.psramFrameOpen = true;
      }
      return this.psramByte(byte);
    }
    this.psramFrameOpen = false;
    if (this.cs0Auto() && !this.flashAutoFrameOpen) {
      this.flashAutoFrameOpen = true;
      this.beginFrame();
    }
    if (this.csActive || this.flashAutoFrameOpen) {
      return this.flashByte(byte);
    }
    // With CS high the flash leaves MISO undriven
    return 0xff;
  }

  /** One byte clocked within a CS0 frame; returns the byte the flash drives back. */
  private flashByte(byte: number) {
    const idx = this.frameBytes++;
    if (idx === 0) {
      this.cmd = byte;
      this.addrBytesCount = 0;
      this.dummySkip = 0;
      this.readKind = QmiReadKind.None;
      switch (byte) {
        case 0x06: // WREN
        case 0x04: // WRDI
        case 0xc7: // CHIP_ERASE
        case 0x60: // CHIP_ERASE (alternative opcode)
        case 0x20: // SECTOR_ERASE
        case 0x52: // BLOCK_ERASE_32K
        case 0xd8: // BLOCK_ERASE_64K
        case 0x02: // PAGE_PROGRAM
        case 0x03: // READ
          break;
        case 0x01: // WRITE STATUS (SR1, optionally SR2)
        case 0x31: // WRITE STATUS 2
          this.statusWriteCount = 0;
          break;
        case 0x0b: // FAST_READ (one dummy byte after address)
          this.dummySkip = 1;
          break;
        case 0x5a: // READ SFDP (one dummy byte after address)
          this.dummySkip = 1;
          this.readKind = QmiReadKind.Sfdp;
          break;
        case 0x05: // RDSR
          this.readKind = QmiReadKind.Status;
          break;
        case 0x35: // RDSR2
          this.readKind = QmiReadKind.Status2;
          break;
        case 0x9f: // RDID (W25Q128 JEDEC ID: EF 40 18, repeating)
          this.readKind = QmiReadKind.ReadId;
          this.rdidIdx = 0;
          break;
        case 0xff: // continuous read mode reset (bootrom flash_exit_xip)
        case 0xf5: // QPI exit (bootrom flash_exit_xip)
          this.cmd = QMI_IGNORE_FRAME;
          break;
        default:
          this.warn(`Unsupported flash command 0x${byte.toString(16)}: frame ignored`);
          this.cmd = QMI_IGNORE_FRAME;
          break;
      }
      return 0xff;
    }
    const cmd = this.cmd;
    if (this.readKind === QmiReadKind.Status) {
      return this.statusByte();
    }
    if (this.readKind === QmiReadKind.Status2) {
      return this.sr2;
    }
    if (this.readKind === QmiReadKind.ReadId) {
      const slot = this.rdidIdx % 3;
      this.rdidIdx++;
      return slot === 0 ? 0xef : slot === 1 ? 0x40 : 0x18;
    }
    if (cmd === 0x01 || cmd === 0x31) {
      if (this.statusWriteCount < (cmd === 0x01 ? 2 : 1)) {
        this.statusWriteBytes[this.statusWriteCount++] = byte;
      }
      return 0xff;
    }
    if (cmd === 0x03 || cmd === 0x0b || cmd === 0x5a) {
      if (this.addrBytesCount < 3) {
        this.addrBytes[this.addrBytesCount++] = byte;
        if (this.addrBytesCount === 3) {
          this.readAddr = (this.addrBytes[0] << 16) | (this.addrBytes[1] << 8) | this.addrBytes[2];
        }
        return 0xff;
      }
      if (this.dummySkip > 0) {
        this.dummySkip--;
        return 0xff;
      }
      const at = this.readAddr;
      this.readAddr = (at + 1) & 0xffffff;
      return cmd === 0x5a ? flashSfdpByte(at) : this.rpchip.flash[at];
    }
    if (cmd === 0x02 || flashEraseSize(cmd)) {
      if (this.addrBytesCount < 3) {
        this.addrBytes[this.addrBytesCount++] = byte;
        if (this.addrBytesCount === 3) {
          this.addr = (this.addrBytes[0] << 16) | (this.addrBytes[1] << 8) | this.addrBytes[2];
          for (let i = 0; i < 256; i++) {
            this.progBytes[i] = 0xff;
          }
          this.progBytesCount = 0;
        }
      } else if (cmd === 0x02) {
        this.progBytes[(this.addr + this.progBytesCount++) & 0xff] = byte;
      }
    }
    return 0xff;
  }

  transferState(s: SaveStateStream) {
    this.directCsr = s.i32(this.directCsr);
    this.directCsrEn = s.bool(this.directCsrEn);
    this.csActive = s.bool(this.csActive);
    this.cmd = s.i32(this.cmd);
    s.u8array(this.addrBytes, 3);
    this.addrBytesCount = s.i32(this.addrBytesCount);
    this.addr = s.i32(this.addr);
    s.u8array(this.progBytes, 256);
    this.progBytesCount = s.i32(this.progBytesCount);
    this.readKind = s.i32(this.readKind) as QmiReadKind;
    this.rdidIdx = s.i32(this.rdidIdx);
    this.readAddr = s.i32(this.readAddr);
    this.dummySkip = s.i32(this.dummySkip);
    this.wel = s.bool(this.wel);
    this.frameBytes = s.i32(this.frameBytes);
    s.u32array(this.txFifo, QMI_FIFO_DEPTH);
    this.txFifoHead = s.i32(this.txFifoHead);
    this.txFifoCount = s.i32(this.txFifoCount);
    s.u32array(this.rxFifo, QMI_FIFO_DEPTH);
    this.rxFifoHead = s.i32(this.rxFifoHead);
    this.rxFifoCount = s.i32(this.rxFifoCount);
    this.directPhase = s.i32(this.directPhase) as DirectPhase;
    this.directTime = s.i53(this.directTime);
    this.record = s.i32(this.record);
    this.recordFirstByte = s.i32(this.recordFirstByte);
    this.recordClkdiv = s.i32(this.recordClkdiv);
    this.sr1 = s.i32(this.sr1);
    this.sr2 = s.i32(this.sr2);
    s.u8array(this.statusWriteBytes, 2);
    this.statusWriteCount = s.i32(this.statusWriteCount);
    this.flashAutoFrameOpen = s.bool(this.flashAutoFrameOpen);
    this.psramFrameByte = s.i32(this.psramFrameByte);
    this.psramCmd = s.i32(this.psramCmd);
    this.psramFrameOpen = s.bool(this.psramFrameOpen);
    this.cs1WasExplicit = s.bool(this.cs1WasExplicit);
    s.u32array(this.xipRegs, QMI_XIP_REG_COUNT);
    this.flashBusyUntilNanos = s.f64(this.flashBusyUntilNanos);
    this.flashTimingUnchecked = true;
  }
}

/** Legacy XIP peripheral (kept for any existing imports). */
export class RPXIP<ChipType extends IRPChip = IRPChip>
  extends BasePeripheral<ChipType>
  implements Peripheral
{
  protected regs = new Uint32Array(1024);

  readUint32(offset: number) {
    super.readUint32(offset);
    return this.regs[offset];
  }

  writeUint32(offset: number, value: number) {
    super.writeUint32(offset, value);
    this.regs[offset] = value;
  }

  transferState(s: SaveStateStream) {
    s.u32array(this.regs, 1024);
  }
}
