import { IRPChip } from '../rpchip';
import { BasePeripheral, Peripheral } from './peripheral';
import { SaveStateStream } from '../utils/save-state';
import { RPIOQSPI } from './io_qspi_rp2350';
import { RP2350XIPCache } from './xip_cache_rp2350';
import { Float64 } from '../utils/types';

const QMI_DIRECT_CSR = 0x00;
const QMI_DIRECT_TX = 0x04;
const QMI_DIRECT_RX = 0x08;
/** M0_TIMING (0x0c) .. ATRANS7 (0x50): the XIP-mode registers, stored as written. */
const QMI_M0_TIMING = 0x0c;
const QMI_M0_RFMT = 0x10;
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
const DIRECT_CSR_RXEMPTY = 1 << 16;
const DIRECT_CSR_RXFULL = 1 << 17;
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

/** Depth of the DIRECT_TX FIFO, which holds records written while direct mode is off. */
const QMI_TX_FIFO_DEPTH = 4;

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
 * Models the direct-mode CSR/TX/RX FIFOs as always-empty/never-busy
 * so the bootrom's polling loops complete. The memory-mapped XIP
 * window (0x10000000+) is handled by the chip's flash array directly.
 */
export class RPXIPQMI<ChipType extends IRPChip = IRPChip>
  extends BasePeripheral<ChipType>
  implements Peripheral
{
  private directCsr = DIRECT_CSR_RESET;
  private directCsrEn = false;

  // --- Minimal SPI flash model for direct mode ---
  // Tracks chip-select and interprets each CS-framed byte stream as one SPI
  // transaction; bytes clocked with CS high do not reach the flash. Write-type
  // commands (WREN, erase, program, status write) run at CS deassert, as on a
  // W25Q. Transfers complete synchronously, so BUSY is never set.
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
  /** DIRECT_TX records written while direct mode is off. The bootrom queues a command
   * this way and then asserts CS and enables direct mode in one CSR write. */
  private txFifo = new Uint32Array(QMI_TX_FIFO_DEPTH);
  private txFifoCount = 0;
  /** Status register 1 bits 7:2 (block protect etc.); WIP and WEL are not stored here. */
  private sr1 = 0;
  /** Status register 2 (bit 1 = QE). Non-volatile on the chip, so a chip reset keeps it.
   * Starts at 0 like a factory W25Q, so the first boot2 run takes its SR-write path. */
  private sr2 = 0;
  /** Data bytes of the WRITE STATUS (01h / 31h) command in flight. */
  private statusWriteBytes = new Uint8Array(2);
  private statusWriteCount = 0;
  /** An AUTO_CS0N frame is open: CS0 asserted by the pushes since the CPU last saw
   * the drained FIFO (the same model as AUTO_CS1N for PSRAM). */
  private flashAutoFrameOpen = false;
  private rxFifo = new Uint8Array(32);
  private rxFifoHead = 0;
  private rxFifoCount = 0;

  /** M0/M1 TIMING, RFMT, RCMD, WFMT, WCMD and ATRANS0..7, index (offset - 0x0c) / 4. */
  private readonly xipRegs = new Uint32Array(QMI_XIP_REG_COUNT);
  /** Wired by RP2350: the cache model that turns M0/M1 timing into miss latency. */
  xipCache: RP2350XIPCache<ChipType> | null = null;
  /** When set, program/erase/status writes keep the flash's WIP bit set for their
   * typical duration instead of completing at once. */
  flashBusyTiming = false;
  /** When set, each direct-mode TX record stalls the CPU for its serial clock time. */
  directTiming = false;
  private flashBusyUntilNanos: Float64 = 0;

  constructor(rpchip: ChipType, name: string) {
    super(rpchip, name);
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

  /** Recomputes the cache model's transfer costs for chip-select `cs`. */
  private timingChanged(cs: number) {
    if (this.xipCache !== null) {
      const base = cs * 5;
      this.xipCache.updateTiming(cs, this.xipRegs[base], this.xipRegs[base + 1]);
    }
  }

  /** Sys cycles one direct-mode TX record keeps the serial bus busy. */
  directTransferCycles(value: number): number {
    const clkdiv = (this.directCsr >>> 22) & 0xff || 256;
    const bits = value & 0x40000 ? 16 : 8;
    const width = (value >>> 16) & 3;
    return (bits >>> width) * clkdiv;
  }

  private startFlashBusy(nanos: Float64) {
    if (this.flashBusyTiming) {
      this.flashBusyUntilNanos = this.rpchip.clock.getNanos() + nanos;
    }
  }

  readUint32(offset: number) {
    if (offset === QMI_DIRECT_CSR) {
      // BUSY is never set (we complete transfers synchronously); TX FIFO is
      // always empty (we consume pushes immediately). RX status is live.
      // Seeing the TX FIFO drained is what makes AUTO_CS1N drop chip-select.
      if (!this.cs1Explicit()) {
        this.psramFrameOpen = false;
      }
      if (this.flashAutoFrameOpen) {
        this.flashAutoFrameOpen = false;
        this.endTransaction();
      }
      const rxEmpty = this.rxFifoCount === 0;
      return (
        ((this.directCsr & QMI_CSR_RW_MASK) |
          (this.directCsrEn ? DIRECT_CSR_EN : 0) |
          DIRECT_CSR_TXEMPTY |
          (rxEmpty ? DIRECT_CSR_RXEMPTY : 0) |
          ((this.rxFifoCount & 0x7) << 18)) >>>
        0
      );
    }
    if (offset === QMI_DIRECT_RX) {
      // RX FIFO pop; empty reads return 0 (undefined on real h/w).
      if (this.rxFifoCount > 0) {
        const byte = this.rxFifo[this.rxFifoHead];
        this.rxFifoHead = (this.rxFifoHead + 1) & 31;
        this.rxFifoCount--;
        return byte;
      }
      return 0;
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
      return;
    }
    if (offset === QMI_DIRECT_CSR) {
      this.directCsr = value & QMI_CSR_RW_MASK;
      this.directCsrEn = !!(value & DIRECT_CSR_EN);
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
        for (let i = 0; i < this.txFifoCount; i++) {
          this.clockTxRecord(this.txFifo[i]);
        }
        this.txFifoCount = 0;
      }
      return;
    }
    if (offset === QMI_DIRECT_TX) {
      if (!this.directCsrEn) {
        if (this.txFifoCount < QMI_TX_FIFO_DEPTH) {
          this.txFifo[this.txFifoCount++] = value;
        }
        return;
      }
      this.clockTxRecord(value);
      return;
    }
    super.writeUint32(offset, value);
  }

  /** DIRECT_TX record: NOPUSH/OE/DWIDTH/IWIDTH/DATA. Widths only affect the pads; for
   * flash contents only the clocked bytes matter. */
  private clockTxRecord(value: number) {
    const wide = !!(value & 0x40000);
    const nopush = !!(value & 0x100000);
    if (this.directTiming) {
      this.rpchip.chargeXipStall(this.directTransferCycles(value));
    }
    const data = value & 0xffff;
    this.spiByte(data & 0xff, nopush);
    if (wide) {
      this.spiByte((data >>> 8) & 0xff, nopush);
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

  private pushRx(byte: number) {
    if (this.rxFifoCount < 32) {
      this.rxFifo[(this.rxFifoHead + this.rxFifoCount) & 31] = byte & 0xff;
      this.rxFifoCount++;
    }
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
   * edge. With AUTO_CS1N hardware drops CS when the TX FIFO drains, modelled as
   * the CPU observing the drained FIFO (a DIRECT_CSR read), so a run of pushes
   * is one frame. */
  private psramFrameOpen = false;
  private cs1WasExplicit = false;

  private psramByte(byte: number, nopush: boolean) {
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
    if (!nopush) {
      this.pushRx(reply);
    }
  }

  private spiByte(byte: number, nopush: boolean) {
    this.syncCs();
    if (this.cs1Explicit() || this.cs1Auto()) {
      if (!this.psramFrameOpen) {
        this.psramFrameByte = 0;
        this.psramFrameOpen = true;
      }
      this.psramByte(byte, nopush);
      return;
    }
    this.psramFrameOpen = false;
    if (this.cs0Auto() && !this.flashAutoFrameOpen) {
      this.flashAutoFrameOpen = true;
      this.beginFrame();
    }
    let reply = 0xff;
    if (this.csActive || this.flashAutoFrameOpen) {
      reply = this.flashByte(byte);
    }
    // Every pushed record shifts in one RX byte, chip-select or not; with CS high the
    // flash leaves MISO undriven.
    if (!nopush) {
      this.pushRx(reply);
    }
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
    s.u32array(this.txFifo, QMI_TX_FIFO_DEPTH);
    this.txFifoCount = s.i32(this.txFifoCount);
    this.sr1 = s.i32(this.sr1);
    this.sr2 = s.i32(this.sr2);
    s.u8array(this.statusWriteBytes, 2);
    this.statusWriteCount = s.i32(this.statusWriteCount);
    this.flashAutoFrameOpen = s.bool(this.flashAutoFrameOpen);
    s.u8array(this.rxFifo, 32);
    this.rxFifoHead = s.i32(this.rxFifoHead);
    this.rxFifoCount = s.i32(this.rxFifoCount);
    this.psramFrameByte = s.i32(this.psramFrameByte);
    this.psramCmd = s.i32(this.psramCmd);
    this.psramFrameOpen = s.bool(this.psramFrameOpen);
    this.cs1WasExplicit = s.bool(this.cs1WasExplicit);
    s.u32array(this.xipRegs, QMI_XIP_REG_COUNT);
    this.flashBusyUntilNanos = s.f64(this.flashBusyUntilNanos);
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
