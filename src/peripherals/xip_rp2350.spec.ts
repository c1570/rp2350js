import { describe, expect, it } from 'vitest';
import { RP2040 } from '../rp2040';
import { RP2350 } from '../rp2350';

// QMI direct-mode flash model (bootrom flash_range_erase/program path).
// CS is bitbanged through the IO_QSPI SS pad OUTOVER field, exactly like the
// bootrom: OUTOVER=2 (drive low) asserts, OUTOVER=3 (drive high) deasserts.

const QMI = 0x400d0000;
const QMI_TX = QMI + 0x04;
const QMI_RX = QMI + 0x08;
const SS_CTRL = 0x40030000 + 0x1c; // GPIO_QSPI_SS_CTRL
const NOPUSH = 0x100000; // QMI_DIRECT_TX_NOPUSH (bit 20)

function setup() {
  const chip = new RP2350();
  const cs = (on: boolean) => {
    chip.writeUint32(SS_CTRL, 0x1f | ((on ? 2 : 3) << 12));
    chip.writeUint32(QMI, 0x01); // direct mode on; the model samples CS lazily on QMI writes
  };
  const tx = (b: number) => chip.writeUint32(QMI_TX, b);
  /** One CS frame of NOPUSH records. */
  const frame = (bytes: number[]) => {
    cs(true);
    for (const b of bytes) tx(b | NOPUSH);
    cs(false);
  };
  const wren = () => frame([0x06]);
  const status = () => {
    cs(true);
    tx(0x05 | NOPUSH);
    tx(0x00);
    cs(false);
    return chip.readUint32(QMI_RX);
  };
  return { chip, cs, tx, frame, wren, status };
}

describe('RP2350 QMI direct-mode flash model', () => {
  it('SECTOR_ERASE fills the 4KiB sector with 0xff and only that sector', () => {
    const { chip, cs, tx, wren } = setup();
    chip.flash.fill(0x00, 0x3f000, 0x42000);
    wren();
    cs(true);
    tx(0x20); // SECTOR_ERASE
    tx(0x04);
    tx(0x00);
    tx(0x00); // addr 0x040000
    cs(false);
    expect(chip.flash.slice(0x40000, 0x41000).every((b) => b === 0xff)).toBe(true);
    expect(chip.flash[0x3f000]).toBe(0x00); // previous sector untouched
    expect(chip.flash[0x41000]).toBe(0x00); // next sector untouched
  });

  it.each([
    [0x52, 0x8000],
    [0xd8, 0x10000],
  ])('block erase %s fills its aligned block with 0xff and only that block', (cmd, size) => {
    const { chip, cs, tx, wren } = setup();
    chip.flash.fill(0x00, 0x30000, 0x60000);
    wren();
    cs(true);
    tx(cmd);
    tx(0x04);
    tx(0x12);
    tx(0x34); // addr 0x041234, inside the block at 0x040000
    cs(false);
    expect(chip.flash.subarray(0x40000, 0x40000 + size).every((b) => b === 0xff)).toBe(true);
    expect(chip.flash[0x3ffff]).toBe(0x00); // previous block untouched
    expect(chip.flash[0x40000 + size]).toBe(0x00); // next block untouched
  });

  it.each([0xc7, 0x60])('chip erase %s fills all of flash with 0xff', (cmd) => {
    const { chip, frame, wren } = setup();
    chip.flash.fill(0x00);
    wren();
    frame([cmd]);
    expect(chip.flash.every((b) => b === 0xff)).toBe(true);
  });

  it('PAGE_PROGRAM ANDs into erased flash (NOR), READ clocks bytes back', () => {
    const { chip, cs, tx, wren } = setup();
    chip.flash.fill(0xff, 0x40010, 0x40020);
    wren();
    cs(true);
    tx(0x02); // PAGE_PROGRAM
    tx(0x04);
    tx(0x00);
    tx(0x10); // addr 0x040010
    tx(0x0f);
    tx(0xf0); // data
    cs(false);
    expect(chip.flash[0x40010]).toBe(0x0f); // 0xff & 0x0f
    expect(chip.flash[0x40011]).toBe(0xf0);
    while (((chip.readUint32(QMI) >>> 16) & 1) === 0) {
      chip.readUint32(QMI_RX); // drain programming dummies (RXEMPTY = bit 16)
    }
    cs(true);
    tx(0x03); // READ
    tx(0x04);
    tx(0x00);
    tx(0x10); // addr
    tx(0x00);
    tx(0x00); // two data clocks
    cs(false);
    // Every pushed clock shifts in one RX byte: opcode + 3 address + 2 data
    expect((chip.readUint32(QMI) >>> 18) & 7).toBe(6); // CSR RXLEVEL
    for (let i = 0; i < 4; i++) expect(chip.readUint32(QMI_RX)).toBe(0xff); // opcode + address
    expect(chip.readUint32(QMI_RX)).toBe(0x0f);
    expect(chip.readUint32(QMI_RX)).toBe(0xf0);
  });

  it('RDSR reports WEL after WREN (WIP always 0 — synchronous model)', () => {
    const { wren, status } = setup();
    wren();
    expect(status()).toBe(0x02); // WEL=1, WIP=0
  });

  // The rest of this block follows a Pico 2's W25Q32 (hardware-checked).
  it('takes WREN only in a frame of its own', () => {
    const { chip, cs, tx, status } = setup();
    cs(true);
    tx(0x06 | NOPUSH); // WREN
    tx(0x05 | NOPUSH); // RDSR in the same frame
    tx(0x00);
    cs(false);
    chip.readUint32(QMI_RX); // the in-frame clock: the flash does not answer it
    expect(status()).toBe(0x00);
  });

  it('ignores erase and program without WREN', () => {
    const { chip, frame } = setup();
    chip.flash.fill(0x00, 0x40000, 0x41000);
    chip.flash.fill(0xff, 0x41000, 0x41100);
    frame([0x20, 0x04, 0x00, 0x00]);
    frame([0x02, 0x04, 0x10, 0x00, 0x12]);
    frame([0xc7]);
    expect(chip.flash[0x40000]).toBe(0x00);
    expect(chip.flash[0x41000]).toBe(0xff);
  });

  it('ignores an erase frame with a byte after the address, and keeps WEL', () => {
    const { chip, frame, wren, status } = setup();
    chip.flash.fill(0x00, 0x40000, 0x41000);
    wren();
    frame([0x20, 0x04, 0x00, 0x00, 0x00]);
    expect(chip.flash[0x40000]).toBe(0x00);
    expect(status()).toBe(0x02);
  });

  it('programs a partial page at CS deassert, wrapping within the page', () => {
    const { chip, frame, wren } = setup();
    chip.flash.fill(0xff, 0x40000, 0x40100);
    wren();
    frame([0x02, 0x04, 0x00, 0xff, 0x12, 0x34]);
    expect(chip.flash[0x400ff]).toBe(0x12);
    expect(chip.flash[0x40000]).toBe(0x34);
    expect(chip.flash[0x40100]).toBe(0xff);
  });

  it('ignores the rest of a frame after an unknown opcode, with a warning', () => {
    const { chip, cs, tx, status } = setup();
    const warnings: string[] = [];
    chip.logger.warn = (_name: string, msg: string) => warnings.push(msg);
    cs(true);
    tx(0x4b | NOPUSH); // read unique ID: not modelled
    tx(0x06 | NOPUSH);
    cs(false);
    expect(status()).toBe(0x00);
    expect(warnings).toEqual(['Unsupported flash command 0x4b: frame ignored']);
  });

  it('runs a command queued while direct mode is off once CS and EN go on together', () => {
    // The bootrom queues opcode and address, then sets ASSERT_CS0N | EN in one write.
    const { chip } = setup();
    chip.writeUint32(QMI, 0);
    chip.writeUint32(QMI_TX, 0x9f | NOPUSH);
    chip.writeUint32(QMI, 0x05);
    for (let i = 0; i < 3; i++) chip.writeUint32(QMI_TX, 0);
    chip.writeUint32(QMI, 0);
    expect([0, 1, 2].map(() => chip.readUint32(QMI_RX))).toEqual([0xef, 0x40, 0x18]);
  });

  it('ignores bytes clocked with CS high', () => {
    const { chip, frame, wren, status } = setup();
    chip.flash.fill(0x00, 0x40000, 0x41000);
    wren();
    chip.writeUint32(QMI, 0x01); // EN, no chip select
    for (const b of [0x20, 0x04, 0x00, 0x00]) chip.writeUint32(QMI_TX, b | NOPUSH);
    frame([0x05]); // a frame of its own: the flash saw no erase
    expect(chip.flash[0x40000]).toBe(0x00);
    expect(status()).toBe(0x02);
  });

  it('answers READ SFDP with the W25Q header and a 128 Mbit density', () => {
    const { chip, cs, tx } = setup();
    const sfdp = (addr: number, n: number) => {
      cs(true);
      for (const b of [0x5a, 0, 0, addr, 0]) tx(b | NOPUSH); // opcode, address, dummy
      for (let i = 0; i < n; i++) tx(0);
      cs(false);
      return Array.from({ length: n }, () => chip.readUint32(QMI_RX));
    };
    expect(sfdp(0x00, 4)).toEqual([0x53, 0x46, 0x44, 0x50]); // "SFDP"
    expect(sfdp(0x84, 4)).toEqual([0xff, 0xff, 0xff, 0x07]); // 2^27 bits - 1
    expect(sfdp(0x40, 2)).toEqual([0xff, 0xff]);
  });

  // boot2 (boot2_w25q080) runs its status-register cycle in direct mode with
  // AUTO_CS0N: each run of pushes is one frame, ended when the CPU polls the CSR.
  const AUTO_CS0N = 0x41; // AUTO_CS0N | EN

  function autoFrame(chip: RP2350, bytes: number[]) {
    for (const b of bytes) chip.writeUint32(QMI_TX, b);
    chip.readUint32(QMI); // wait_qmi_ready: the drained FIFO ends the frame
    return bytes.map(() => chip.readUint32(QMI_RX));
  }

  it('AUTO_CS0N: runs boot2 status-register cycle without touching flash', () => {
    const { chip } = setup();
    const flashBefore = chip.flash.slice();
    chip.writeUint32(QMI, AUTO_CS0N);
    expect(autoFrame(chip, [0x35, 0x35])[1]).toBe(0x00); // SR2: QE clear
    autoFrame(chip, [0x06]); // WREN
    autoFrame(chip, [0x01, 0x00, 0x02]); // WRITE STATUS: SR1=00, SR2=02
    expect(autoFrame(chip, [0x05, 0x05])[1]).toBe(0x00); // WIP=0, WEL cleared
    expect(autoFrame(chip, [0x35, 0x35])[1]).toBe(0x02); // QE now set
    expect(chip.flash).toEqual(flashBefore);
  });

  it('WRITE STATUS without WREN leaves the status registers unchanged', () => {
    const { chip } = setup();
    chip.writeUint32(QMI, AUTO_CS0N);
    autoFrame(chip, [0x01, 0x00, 0x02]);
    expect(autoFrame(chip, [0x35, 0x35])[1]).toBe(0x00);
  });

  it('WEL clears when a page program completes', () => {
    const { chip, cs, tx } = setup();
    cs(true);
    tx(0x06 | NOPUSH); // WREN
    cs(false);
    cs(true);
    for (const b of [0x02, 0x04, 0x00, 0x10, 0x0f]) tx(b | NOPUSH); // PAGE_PROGRAM 1 byte
    cs(false);
    cs(true);
    tx(0x05 | NOPUSH); // RDSR
    tx(0x00);
    cs(false);
    expect(chip.readUint32(QMI_RX)).toBe(0x00); // WEL=0
  });
});

describe('PADS_QSPI', () => {
  // Pad registers on both chips: SCLK 0x04, SD0..SD3 0x08..0x14, SS 0x18
  const pads = [
    [0x04, 'SCLK'],
    [0x08, 'SD0'],
    [0x0c, 'SD1'],
    [0x10, 'SD2'],
    [0x14, 'SD3'],
    [0x18, 'SS'],
  ] as const;

  it.each([
    ['RP2040', () => new RP2040(), 0x40020000],
    ['RP2350', () => new RP2350(), 0x40040000],
  ])('%s maps each pad register to its own QSPI pin', (_, newChip, padsQspi) => {
    const chip = newChip();
    pads.forEach(([offset], i) => chip.writeUint32(padsQspi + offset, 0x80 | i));
    for (const [offset, name] of pads) {
      const pin = chip.qspi[chip.qspi.findIndex((p) => p.name === name)];
      expect(pin.padValue, name).toBe(chip.readUint32(padsQspi + offset));
      expect(pin.padValue & 0x7, name).toBe(pads.findIndex(([o]) => o === offset));
    }
  });
});

describe('RP2350 PSRAM (QMI CS1 + XIP window 0x11000000)', () => {
  const ASSERT_CS1N = 0x08;
  const EN = 0x01;

  it('answers the APS6404L READ ID sequence (KGD 0x5d, EID 0x52)', () => {
    const chip = new RP2350();
    const rx: number[] = [];
    chip.writeUint32(QMI, EN | ASSERT_CS1N);
    chip.writeUint32(QMI_TX, 0x9f);
    for (let i = 0; i < 6; i++) chip.writeUint32(QMI_TX, 0xff);
    for (let i = 0; i < 7; i++) rx.push(chip.readUint32(QMI_RX));
    chip.writeUint32(QMI, EN);
    expect(rx[4]).toBe(0x0d); // MFID
    expect(rx[5]).toBe(0x5d);
    expect(rx[6]).toBe(0x52);
  });

  const AUTO_CS1N = 0x80;

  function readId(chip: RP2350, pushes: number) {
    chip.writeUint32(QMI_TX, 0x9f);
    for (let i = 1; i < pushes; i++) chip.writeUint32(QMI_TX, 0xff);
    const rx: number[] = [];
    for (let i = 0; i < pushes; i++) rx.push(chip.readUint32(QMI_RX));
    return rx;
  }

  it('a CSR write that keeps ASSERT_CS1N set (e.g. CLKDIV change) does not restart the frame', () => {
    const chip = new RP2350();
    chip.writeUint32(QMI, EN | ASSERT_CS1N);
    chip.writeUint32(QMI_TX, 0x9f);
    for (let i = 0; i < 3; i++) chip.writeUint32(QMI_TX, 0xff);
    chip.writeUint32(QMI, EN | ASSERT_CS1N | (30 << 22));
    for (let i = 0; i < 3; i++) chip.writeUint32(QMI_TX, 0xff);
    const rx: number[] = [];
    for (let i = 0; i < 7; i++) rx.push(chip.readUint32(QMI_RX));
    expect(rx.slice(4)).toEqual([0x0d, 0x5d, 0x52]);
  });

  it('deasserting and reasserting ASSERT_CS1N starts a fresh frame', () => {
    const chip = new RP2350();
    chip.writeUint32(QMI, EN | ASSERT_CS1N);
    expect(readId(chip, 7)[5]).toBe(0x5d);
    chip.writeUint32(QMI, EN);
    chip.writeUint32(QMI, EN | ASSERT_CS1N);
    expect(readId(chip, 7)[5]).toBe(0x5d);
  });

  it('AUTO_CS1N: pushes back-to-back form one frame, observing the drained FIFO ends it', () => {
    const chip = new RP2350();
    chip.writeUint32(QMI, EN | AUTO_CS1N);
    expect(readId(chip, 7).slice(4)).toEqual([0x0d, 0x5d, 0x52]);
    chip.readUint32(QMI); // software waits for !BUSY: CS1 deasserts
    expect(readId(chip, 7).slice(4)).toEqual([0x0d, 0x5d, 0x52]);
  });

  it('maps 8MiB of read/write memory at 0x11000000, separate from flash', () => {
    const chip = new RP2350();
    chip.flash[0] = 0x11;
    chip.writeUint32(0x11000000, 0xdeadbeef);
    chip.writeUint16(0x11000104, 0x1234);
    chip.writeUint8(0x117fffff, 0x5a);
    expect(chip.readUint32(0x11000000)).toBe(0xdeadbeef);
    expect(chip.readUint16(0x11000104)).toBe(0x1234);
    expect(chip.readUint8(0x117fffff)).toBe(0x5a);
    expect(chip.readUint8(0x10000000)).toBe(0x11); // flash untouched
    expect(chip.readUint32(0x15000000)).toBe(0xdeadbeef); // uncached alias
    expect(chip.readUint32(0x1d000000)).toBe(0xdeadbeef); // uncached + untranslated alias
    chip.writeUint32(0x1d000008, 0xcafef00d);
    expect(chip.readUint32(0x11000008)).toBe(0xcafef00d);
  });

  it('cache-maintenance writes (0x18000000 alias) never touch PSRAM', () => {
    const chip = new RP2350();
    chip.writeUint32(0x11000000, 0x12345678);
    chip.writeUint8(0x19000000, 0); // xip_cache_clean_range() style op on the CS1 window
    chip.writeUint32(0x19000000, 0);
    expect(chip.readUint32(0x11000000)).toBe(0x12345678);
  });

  it('executes code written to PSRAM (decode cache is invalidated on writes)', () => {
    const chip = new RP2350();
    const cpu = chip.core0;
    chip.writeUint32(0x11000000, 0x00100093); // addi x1, x0, 1
    cpu.pc = 0x11000000;
    cpu.executeInstruction();
    expect(cpu.getRegisterU(1)).toBe(1);
    chip.writeUint32(0x11000000, 0x00200093); // addi x1, x0, 2
    cpu.pc = 0x11000000;
    cpu.executeInstruction();
    expect(cpu.getRegisterU(1)).toBe(2);
  });
});
