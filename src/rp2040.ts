import { IRPChip } from './rpchip';
import { Uint32, Float64 } from './utils/types';
import { SimulationClock } from './clock/simulation-clock';
import { CortexM0Core } from './cortex-m0-core';
import { GPIOPin, FUNCTION_PWM, FUNCTION_SIO, FUNCTION_PIO0, FUNCTION_PIO1 } from './gpio-pin';
import { IRQ } from './irq';
import { RPADC } from './peripherals/adc';
import { RPBUSCTRL } from './peripherals/busctrl';
import { RPClocks } from './peripherals/clocks';
import { DREQChannel, RPDMA } from './peripherals/dma';
import { RPI2C } from './peripherals/i2c';
import { RPIO } from './peripherals/io';
import { RPPADS } from './peripherals/pads';
import { Peripheral, UnimplementedPeripheral } from './peripherals/peripheral';
import { RPPIO, StateMachine, WaitType } from './peripherals/pio';
import { RPPLL } from './peripherals/pll';
import { RPPPB } from './peripherals/ppb';
import { RPPWM } from './peripherals/pwm';
import { RPReset } from './peripherals/reset';
import { RP2040RTC } from './peripherals/rtc';
import { RPSPI } from './peripherals/spi';
import { RPSSI } from './peripherals/ssi';
import { RP2040SysCfg } from './peripherals/syscfg';
import { RP2040SysInfo } from './peripherals/sysinfo';
import { RPTBMAN } from './peripherals/tbman';
import { RPTimer } from './peripherals/timer';
import { RPUART } from './peripherals/uart';
import { RP2040VregAndChipReset } from './peripherals/vreg_rp2040';
import { RPUSBController } from './peripherals/usb';
import { RPSIO } from './sio';
import { RPWatchdog } from './peripherals/watchdog';
import { ClockListener } from './rpchip';
import { ConsoleLogger, Logger, LogLevel } from './utils/logging';
import { bootromB1 } from './bootroms';
import { loadFirmware, LoadFirmwareOptions, LoadFirmwareResult } from './utils/load-firmware';
import {
  SaveStateStream,
  SAVE_STATE_ARCH_ARM,
  SAVE_STATE_CHIP_RP2040,
  SAVE_STATE_FLAG_FLASH,
  SAVE_STATE_FLAG_FLASH_WRITTEN,
  SAVE_STATE_HEADER_WORDS,
  SAVE_STATE_OMIT_FLASH,
  SERIALIZATION_QUIRK_ENDIAN_DEPENDENT,
  SERIALIZATION_QUIRK_SINGLE_SESSION,
  readSaveStateHeader,
  writeSaveStateHeader,
} from './utils/save-state';

export const FLASH_START_ADDRESS = 0x10000000;
export const FLASH_END_ADDRESS = 0x14000000;
export const RAM_START_ADDRESS = 0x20000000;
export const APB_START_ADDRESS = 0x40000000;
export const DPRAM_START_ADDRESS = 0x50100000;
export const SIO_START_ADDRESS = 0xd0000000;

const LOG_NAME = 'RP2040';

const KB = 1024;
const MB = 1024 * KB;
const MHz = 1_000_000;

// Used by transferState(). The `sram` and `flash` initializers keep the equivalent
// literals on purpose: cts2c expands `this.sram.length` to the initializer expression
// verbatim, and a named const there becomes an undeclared C identifier.
const SRAM_SIZE = 264 * KB;
const FLASH_SIZE = 16 * MB;

// Block numbers in the RESETS registers
const RESETS_ADC = 1 << 0;
const RESETS_DMA = 1 << 2;
const RESETS_I2C0 = 1 << 3;
const RESETS_I2C1 = 1 << 4;
const RESETS_PIO0 = 1 << 10;
const RESETS_PIO1 = 1 << 11;
const RESETS_SPI0 = 1 << 16;
const RESETS_SPI1 = 1 << 17;
const RESETS_UART0 = 1 << 22;
const RESETS_UART1 = 1 << 23;
const RESETS_USBCTRL = 1 << 24;

/** Constructor options for {@link RP2040}. */
export interface RP2040Options {
  /** Path to a HEX/UF2 firmware image to load after initial reset. */
  loadFirmware?: string;
}

export class RP2040 implements IRPChip {
  readonly bootrom = new Uint32Array(4 * KB);
  readonly sram = new Uint8Array(264 * KB);
  readonly sramView = new DataView(this.sram.buffer);
  readonly sram32 = new Uint32Array(this.sram.buffer);
  readonly flash = new Uint8Array(16 * MB);
  readonly flash16 = new Uint16Array(this.flash.buffer);
  readonly flash32 = new Uint32Array(this.flash.buffer);
  readonly flashView = new DataView(this.flash.buffer);

  // Whether anything has written flash through the emulator, and how often (wrapping,
  // like the int32 the C build holds). A save state carries the flash image only once
  // it has been written; see serialize().
  private flashWritten = false;
  private flashChanges = 0;

  /** RP2040 has no fetch-decode cache, so flash invalidation is a no-op. */
  // eslint-disable-next-line @typescript-eslint/no-empty-function
  invalidateFlashDecode(address: number, len: number) {}
  readXipWord(offset: number): number {
    return this.flash32[(offset & (this.flash.length - 1)) >>> 2];
  }
  /** RP2040 does not model QMI timing. */
  takeXipStall() {
    return 0;
  }

  // eslint-disable-next-line @typescript-eslint/no-empty-function, @typescript-eslint/no-unused-vars
  chargeXipStall(cycles: number) {}
  readonly usbDPRAM = new Uint8Array(4 * KB);
  readonly usbDPRAMView = new DataView(this.usbDPRAM.buffer);

  readonly identifier = 'rp2040';

  readonly core: [CortexM0Core, CortexM0Core] = [
    new CortexM0Core(this, 'CortexM0Core0', 0),
    new CortexM0Core(this, 'CortexM0Core1', 1),
  ];
  // Explicit return types: without one, cts2c's inference doesn't see through the
  // `[CortexM0Core, CortexM0Core]` tuple-typed `core` field's indexing and falls back
  // to int32_t (matches the pattern rp2350.ts's riscvCore0/armCore0 already use).
  get core0(): CortexM0Core {
    return this.core[0];
  }
  get core1(): CortexM0Core {
    return this.core[1];
  }

  /* Clocks */
  readonly clock = new SimulationClock();
  clkSys = 125 * MHz;
  clkPeri = 125 * MHz;

  /** Crystal oscillator frequency. 12 MHz on the Raspberry Pi Pico and most other boards. */
  xoscFreq = 12 * MHz;
  /** Ring oscillator frequency. Varies with voltage/temperature on real silicon. */
  roscFreq = 6.5 * MHz;

  readonly ppb = new RPPPB(this, 'PPB');
  readonly sio = new RPSIO(this, IRQ.SIO_PROC0, IRQ.SIO_PROC1);

  readonly uart = [
    new RPUART(this, 'UART0', IRQ.UART0, {
      rx: DREQChannel.DREQ_UART0_RX,
      tx: DREQChannel.DREQ_UART0_TX,
    }),
    new RPUART(this, 'UART1', IRQ.UART1, {
      rx: DREQChannel.DREQ_UART1_RX,
      tx: DREQChannel.DREQ_UART1_TX,
    }),
  ];
  readonly i2c = [
    new RPI2C(this, 'I2C0', IRQ.I2C0, {
      rx: DREQChannel.DREQ_I2C0_RX,
      tx: DREQChannel.DREQ_I2C0_TX,
    }),
    new RPI2C(this, 'I2C1', IRQ.I2C1, {
      rx: DREQChannel.DREQ_I2C1_RX,
      tx: DREQChannel.DREQ_I2C1_TX,
    }),
  ];
  readonly pwm = new RPPWM(this, 'PWM_BASE', IRQ.PWM_WRAP, DREQChannel.DREQ_PWM_WRAP0, 8, -1);
  readonly adc = new RPADC(this, 'ADC', IRQ.ADC_FIFO, DREQChannel.DREQ_ADC, 4);

  readonly gpio: Array<GPIOPin> = Array(30)
    .fill(0)
    .map((v, i) => new GPIOPin(this, i));

  readonly qspi: Array<GPIOPin> = [
    new GPIOPin(this, 0, 'SCLK'),
    new GPIOPin(this, 1, 'SS'),
    new GPIOPin(this, 2, 'SD0'),
    new GPIOPin(this, 3, 'SD1'),
    new GPIOPin(this, 4, 'SD2'),
    new GPIOPin(this, 5, 'SD3'),
  ];

  readonly dma = new RPDMA(this, 'DMA', IRQ.DMA_IRQ0);
  readonly pio: Array<RPPIO> = [
    new RPPIO(
      this,
      'PIO0',
      IRQ.PIO0_IRQ0,
      0,
      DREQChannel.DREQ_PIO0_RX0,
      DREQChannel.DREQ_PIO0_TX0,
      4
    ),
    new RPPIO(
      this,
      'PIO1',
      IRQ.PIO1_IRQ0,
      1,
      DREQChannel.DREQ_PIO1_RX0,
      DREQChannel.DREQ_PIO1_TX0,
      4
    ),
  ];
  readonly usbCtrl = new RPUSBController(this, 'USB', IRQ.USBCTRL);
  readonly spi = [
    new RPSPI(this, 'SPI0', IRQ.SPI0, {
      rx: DREQChannel.DREQ_SPI0_RX,
      tx: DREQChannel.DREQ_SPI0_TX,
    }),
    new RPSPI(this, 'SPI1', IRQ.SPI1, {
      rx: DREQChannel.DREQ_SPI1_RX,
      tx: DREQChannel.DREQ_SPI1_TX,
    }),
  ];

  // Built as fields rather than inside the address map, so transferState() can name them.
  private readonly ssi = new RPSSI(this, 'SSI');
  private readonly clocks = new RPClocks(this, 'CLOCKS_BASE');
  private readonly pllSys = new RPPLL(this, 'PLL_SYS_BASE');
  private readonly pllUsb = new RPPLL(this, 'PLL_USB_BASE');
  private readonly resets = new RPReset(this, 'RESETS_BASE');
  private readonly padsBank0 = new RPPADS(this, 'PADS_BANK0_BASE', 'bank0');
  private readonly padsQspi = new RPPADS(this, 'PADS_QSPI_BASE', 'qspi');
  private readonly busctrl = new RPBUSCTRL(this, 'BUSCTRL_BASE');
  private readonly timer0 = new RPTimer(this, 'TIMER_BASE', IRQ.TIMER_0);
  private readonly watchdog = new RPWatchdog(this, 'WATCHDOG_BASE');
  private readonly rtc = new RP2040RTC(this, 'RTC_BASE');
  private readonly vreg = new RP2040VregAndChipReset(this, 'VREG_AND_CHIP_RESET_BASE');

  public logger: Logger = new ConsoleLogger(LogLevel.Debug, true);

  // Host listeners notified when clk_sys changes. Push-only: like GPIOPin's listeners,
  // there is no unsubscribe (the closure was untranslatable to C).
  private readonly clockListeners: ClockListener[] = [];

  /** Registers a listener to be notified whenever clk_sys changes. */
  addClockListener(listener: ClockListener) {
    this.clockListeners.push(listener);
  }

  readonly peripherals: { [index: number]: Peripheral } = {
    0x18000: this.ssi,
    0x40000: new RP2040SysInfo(this, 'SYSINFO_BASE'),
    0x40004: new RP2040SysCfg(this, 'SYSCFG'),
    0x40008: this.clocks,
    0x4000c: this.resets,
    0x40010: new UnimplementedPeripheral(this, 'PSM_BASE'),
    0x40014: new RPIO(this, 'IO_BANK0_BASE'),
    0x40018: new UnimplementedPeripheral(this, 'IO_QSPI_BASE'),
    0x4001c: this.padsBank0,
    0x40020: this.padsQspi,
    0x40024: new UnimplementedPeripheral(this, 'XOSC_BASE'),
    0x40028: this.pllSys,
    0x4002c: this.pllUsb,
    0x40030: this.busctrl,
    0x40034: this.uart[0],
    0x40038: this.uart[1],
    0x4003c: this.spi[0],
    0x40040: this.spi[1],
    0x40044: this.i2c[0],
    0x40048: this.i2c[1],
    0x4004c: this.adc,
    0x40050: this.pwm,
    0x40054: this.timer0,
    0x40058: this.watchdog,
    0x4005c: this.rtc,
    0x40060: new UnimplementedPeripheral(this, 'ROSC_BASE'),
    0x40064: this.vreg,
    0x4006c: new RPTBMAN(this, 'TBMAN_BASE'),
    0x50000: this.dma,
    0x50110: this.usbCtrl,
    0x50200: this.pio[0],
    0x50300: this.pio[1],
  };

  // eslint-disable-next-line @typescript-eslint/no-unused-vars, @typescript-eslint/no-empty-function
  public onTrace = (coreNumber: number, pc: number, tag: string) => {};

  constructor(options: RP2040Options = {}) {
    // Auto-load the bundled RP2040 B1 bootrom and erased-flash state before
    // the initial reset. Subsequent reset() calls preserve flash contents
    // (matching hardware); callers can override via `loadBootrom(...)`.
    this.bootrom.set(bootromB1);
    this.flash.fill(0xff);

    this.reset();
    this.core[0].setOtherCore(this.core[1]);
    this.core[1].setOtherCore(this.core[0]);

    if (options.loadFirmware) {
      this.loadFirmware(options.loadFirmware);
    }
    // All of the chip's alarms now exist; anything created later is host-owned.
    this.clock.seal();
  }

  currentCore = 0;
  loadBootrom(bootromData: Uint32Array) {
    this.bootrom.set(bootromData);
    this.reset();
  }

  disassembly = '';
  loadDisassembly(dis: string) {
    this.disassembly = dis;
  }

  /**
   * Load firmware from a HEX or UF2 file, then (by default) re-initialise
   * the chip so the cores start ready to boot the loaded image. See
   * `src/utils/load-firmware.ts` for option details.
   */
  loadFirmware(path: string, options?: LoadFirmwareOptions): LoadFirmwareResult {
    const result = loadFirmware(this, path, options);
    // A new image, as yet unwritten. It still counts as a change: a state taken before
    // the reload left flash out, and must not restore onto this image.
    this.flashWritten = false;
    this.flashChanges = (this.flashChanges + 1) | 0;
    return result;
  }

  reset() {
    for (const c of this.core) c.reset();
    this.resetBlocks(~0);
    this.pwm.reset();

    // Set QSPI CSn pull-up (checked by bootrom).
    this.qspi[1].padValue = 0x56; // IE=1, PUE=1, SCHMITT=1
    this.qspi[1].setInputValue(true);
  }

  /** ADC, DMA, I2C, PIO, SPI, UART and USB controller are the blocks whose reset is modelled. */
  resetBlocks(blocks: number) {
    if (blocks & RESETS_ADC) this.adc.reset();
    if (blocks & RESETS_DMA) this.dma.reset();
    if (blocks & RESETS_I2C0) this.i2c[0].reset();
    if (blocks & RESETS_I2C1) this.i2c[1].reset();
    if (blocks & RESETS_PIO0) this.pio[0].reset();
    if (blocks & RESETS_PIO1) this.pio[1].reset();
    if (blocks & RESETS_SPI0) this.spi[0].reset();
    if (blocks & RESETS_SPI1) this.spi[1].reset();
    if (blocks & RESETS_UART0) this.uart[0].reset();
    if (blocks & RESETS_UART1) this.uart[1].reset();
    if (blocks & RESETS_USBCTRL) this.usbCtrl.reset();
  }

  readUint32(address: Uint32): Uint32 {
    address = address >>> 0; // round to 32-bits, unsigned
    if (address & 0x3) {
      this.logger.error(
        LOG_NAME,
        `read from address ${address.toString(16)}, which is not 32 bit aligned`
      );
    }

    const { bootrom } = this;
    if (address < bootrom.length * 4) {
      return bootrom[address / 4];
    } else if (address >= FLASH_START_ADDRESS && address < FLASH_END_ADDRESS) {
      // Flash is mirrored four times:
      // - 0x10000000 XIP
      // - 0x11000000 XIP_NOALLOC
      // - 0x12000000 XIP_NOCACHE
      // - 0x13000000 XIP_NOCACHE_NOALLOC
      const offset = address & 0x00ff_ffff;
      return this.flashView.getUint32(offset, true);
    } else if (address >= RAM_START_ADDRESS && address < RAM_START_ADDRESS + this.sram.length) {
      return this.sramView.getUint32(address - RAM_START_ADDRESS, true);
    } else if (
      address >= DPRAM_START_ADDRESS &&
      address < DPRAM_START_ADDRESS + this.usbDPRAM.length
    ) {
      return this.usbDPRAMView.getUint32(address - DPRAM_START_ADDRESS, true);
    } else if (address >>> 12 === 0xe000e) {
      return this.ppb.readUint32ViaCore(address & 0xfff, this.currentCore);
    } else if (address >= SIO_START_ADDRESS && address < SIO_START_ADDRESS + 0x10000000) {
      return this.sio.readUint32(address - SIO_START_ADDRESS, this.currentCore);
    }

    const peripheral = this.findPeripheral(address);
    if (peripheral) {
      return peripheral.readUint32(address & 0x3fff);
    }

    this.logger.warn(LOG_NAME, `Read from invalid memory address: ${address.toString(16)}`);
    return 0xffffffff;
  }

  /** PLL_SYS output frequency, in Hz, derived from its divider registers. */
  getPllSysFrequency(): Float64 {
    return this.pllSys.frequency;
  }

  /** PLL_USB output frequency, in Hz, derived from its divider registers. */
  getPllUsbFrequency(): Float64 {
    return this.pllUsb.frequency;
  }

  /**
   * Recomputes `clkSys` and `clkPeri` from the PLL and CLOCKS registers and updates the
   * peripherals derived from them. Until firmware configures the clock tree, each keeps
   * its default. Called by the PLL and CLOCKS peripherals when their registers change.
   */
  updateClocks() {
    this.updateClkSys();
    this.updateClkPeri();
  }

  private updateClkSys() {
    // Truncate up front to the C build's int32_t clkSys field, so both sides compare,
    // store and hand down the same value even when a fractional divider makes sysFreq
    // non-integer.
    const clkSys = this.clocks.sysFreq | 0;
    // 0 means clk_sys is fed from an unmodelled or unconfigured source: keep the last value
    if (!clkSys || clkSys === this.clkSys) {
      return;
    }
    const oldClkSys = this.clkSys;
    this.clkSys = clkSys;
    this.ppb.systickTimer.frequency = clkSys;
    this.pwm.clkSysChanged();
    this.dma.clkSysChanged(oldClkSys);
    for (const listener of this.clockListeners) {
      listener.onClockChange(clkSys, oldClkSys);
    }
  }

  private updateClkPeri() {
    // See updateClkSys: match the C build's int32_t clkPeri field.
    const clkPeri = this.clocks.periFreq | 0;
    // 0 means the clock generator is stopped, or the source is one we do not model
    if (!clkPeri || clkPeri === this.clkPeri) {
      return;
    }
    this.clkPeri = clkPeri;
    for (const uart of this.uart) {
      uart.clkPeriChanged();
    }
  }

  findPeripheral(address: Uint32): Peripheral {
    return this.peripherals[(address >>> 14) << 2];
  }

  /** We assume the address is 16-bit aligned */
  readUint16(address: Uint32): Uint32 {
    if (address >= FLASH_START_ADDRESS && address < FLASH_START_ADDRESS + this.flash.length) {
      return this.flashView.getUint16(address - FLASH_START_ADDRESS, true);
    } else if (address >= RAM_START_ADDRESS && address < RAM_START_ADDRESS + this.sram.length) {
      return this.sramView.getUint16(address - RAM_START_ADDRESS, true);
    }

    const value = this.readUint32(address & 0xfffffffc);
    return address & 0x2 ? (value & 0xffff0000) >>> 16 : value & 0xffff;
  }

  readUint8(address: Uint32): Uint32 {
    if (address >= FLASH_START_ADDRESS && address < FLASH_START_ADDRESS + this.flash.length) {
      return this.flash[address - FLASH_START_ADDRESS];
    } else if (address >= RAM_START_ADDRESS && address < RAM_START_ADDRESS + this.sram.length) {
      return this.sram[address - RAM_START_ADDRESS];
    }

    const value = this.readUint16(address & 0xfffffffe);
    return (address & 0x1 ? (value & 0xff00) >>> 8 : value & 0xff) >>> 0;
  }

  writeUint32(address: Uint32, value: Uint32) {
    address = address >>> 0;
    const { bootrom } = this;
    // findPeripheral() indexes a dense array in the C build (keyed by the raw
    // address, not a real sparse map), so it must never be called with an address
    // outside any peripheral's range — out-of-bounds there is undefined behavior in
    // C, unlike JS where an unmatched object-property lookup just returns undefined.
    // The PPB region (0xe000e000-0xe000efff) is one such range: checked here before
    // findPeripheral, matching readUint32's (already-correct) ordering.
    if (address < bootrom.length * 4) {
      bootrom[address / 4] = value;
    } else if (
      address >= FLASH_START_ADDRESS &&
      address < FLASH_START_ADDRESS + this.flash.length
    ) {
      this.flashView.setUint32(address - FLASH_START_ADDRESS, value, true);
      // Every flash write funnels through here (the 8- and 16-bit stores read-modify-
      // write via writeUint32), so this is where the image starts counting as written.
      this.flashWritten = true;
      this.flashChanges = (this.flashChanges + 1) | 0;
    } else if (address >= RAM_START_ADDRESS && address < RAM_START_ADDRESS + this.sram.length) {
      this.sramView.setUint32(address - RAM_START_ADDRESS, value, true);
    } else if (
      address >= DPRAM_START_ADDRESS &&
      address < DPRAM_START_ADDRESS + this.usbDPRAM.length
    ) {
      const offset = address - DPRAM_START_ADDRESS;
      this.usbDPRAMView.setUint32(offset, value, true);
      this.usbCtrl.DPRAMUpdated(offset, value);
    } else if (address >= SIO_START_ADDRESS && address < SIO_START_ADDRESS + 0x10000000) {
      this.sio.writeUint32(address - SIO_START_ADDRESS, value, this.currentCore);
    } else if (address >>> 12 === 0xe000e) {
      this.ppb.writeUint32ViaCore(address & 0xfff, value, this.currentCore);
    } else {
      const peripheral = this.findPeripheral(address);
      if (peripheral) {
        const atomicType = (address & 0x3000) >> 12;
        const offset = address & 0xfff;
        peripheral.writeUint32Atomic(offset, value, atomicType);
      } else {
        this.logger.warn(LOG_NAME, `Write to undefined address: ${address.toString(16)}`);
      }
    }
  }

  writeUint8(address: Uint32, value: Uint32) {
    if (address >= RAM_START_ADDRESS && address < RAM_START_ADDRESS + this.sram.length) {
      this.sram[address - RAM_START_ADDRESS] = value;
      return;
    }

    const alignedAddress = (address & 0xfffffffc) >>> 0;
    const peripheral = this.findPeripheral(address);
    if (peripheral) {
      const atomicType = (alignedAddress & 0x3000) >> 12;
      const offset = alignedAddress & 0xfff;
      peripheral.writeUint32Atomic(
        offset,
        (value & 0xff) | ((value & 0xff) << 8) | ((value & 0xff) << 16) | ((value & 0xff) << 24),
        atomicType
      );
      return;
    }
    if (address >= SIO_START_ADDRESS) {
      this.writeUint32(
        alignedAddress,
        (value & 0xff) | ((value & 0xff) << 8) | ((value & 0xff) << 16) | ((value & 0xff) << 24)
      );
      return;
    }
    const shift = (address & 0x3) << 3;
    const originalValue = this.readUint32(alignedAddress);
    this.writeUint32(
      alignedAddress,
      (originalValue & ~(0xff << shift)) | ((value & 0xff) << shift)
    );
  }

  writeUint16(address: Uint32, value: Uint32) {
    // we assume that addess is 16-bit aligned.
    // Ideally we should generate a fault if not!

    if (address >= RAM_START_ADDRESS && address < RAM_START_ADDRESS + this.sram.length) {
      this.sramView.setUint16(address - RAM_START_ADDRESS, value, true);
      return;
    }

    const alignedAddress = (address & 0xfffffffc) >>> 0;
    const peripheral = this.findPeripheral(address);
    if (peripheral) {
      const atomicType = (alignedAddress & 0x3000) >> 12;
      const offset = alignedAddress & 0xfff;
      peripheral.writeUint32Atomic(offset, (value & 0xffff) | ((value & 0xffff) << 16), atomicType);
      return;
    }
    if (address >= SIO_START_ADDRESS) {
      this.writeUint32(alignedAddress, (value & 0xffff) | ((value & 0xffff) << 16));
      return;
    }
    const shift = (address & 0x3) << 3;
    const originalValue = this.readUint32(alignedAddress);
    this.writeUint32(
      alignedAddress,
      (originalValue & ~(0xffff << shift)) | ((value & 0xffff) << shift)
    );
  }

  dma_clearDREQ(dreq: number) {
    this.dma.clearDREQ(dreq);
  }

  dma_setDREQ(dreq: number) {
    this.dma.setDREQ(dreq);
  }

  dma_requestDREQ(dreq: number, count: number) {
    this.dma.requestDREQ(dreq, count);
  }

  /** PIOs, SPIs and the ADC ask for what their FIFOs have or need; PWM wraps are over once sent. */
  dma_restartRequests(dreq: number): number {
    if (dreq <= DREQChannel.DREQ_PIO1_RX3) return this.pio[dreq >>> 3].dmaRequests(dreq & 7);
    if (dreq <= DREQChannel.DREQ_SPI1_RX) {
      return this.spi[dreq <= DREQChannel.DREQ_SPI0_RX ? 0 : 1].restartRequests(dreq);
    }
    if (dreq === DREQChannel.DREQ_ADC) return this.adc.restartRequests();
    return 0;
  }

  get cycles(): number {
    return this.core[0].getCycles();
  }

  gpioValues(start_index: number) {
    const { gpio } = this;
    let result = 0;
    for (let gpioIndex = start_index; gpioIndex < gpio.length; gpioIndex++) {
      if (gpio[gpioIndex].inputValue) {
        result |= 1 << gpioIndex;
      }
    }
    return result;
  }

  gpioRawOutputValue(index: number): boolean {
    const functionSelect = this.gpio[index].functionSelect;
    const mask = 1 << index;
    switch (functionSelect) {
      case FUNCTION_PWM:
        return !!(this.pwm.gpioValue & mask);
      case FUNCTION_SIO:
        return !!(this.sio.gpioValue & mask);
      case FUNCTION_PIO0:
        return this.pio[0].getPinValue(index);
      case FUNCTION_PIO1:
        return this.pio[1].getPinValue(index);
      default:
        return false;
    }
  }

  gpioRawOutputEnable(index: number): boolean {
    const functionSelect = this.gpio[index].functionSelect;
    const mask = 1 << index;
    switch (functionSelect) {
      case FUNCTION_PWM:
        return !!(this.pwm.gpioDirection & mask);
      case FUNCTION_SIO:
        return !!(this.sio.gpioOutputEnable & mask);
      case FUNCTION_PIO0:
        return this.pio[0].getPinOutputEnabled(index);
      case FUNCTION_PIO1:
        return this.pio[1].getPinOutputEnabled(index);
      default:
        return false;
    }
  }

  gpioInputValueHasBeenSet(index: number) {
    if (this.gpio[index].functionSelect === FUNCTION_PWM) {
      this.pwm.gpioOnInput(index);
    }
    for (const pio of this.pio) {
      for (const machine of pio.machines) {
        if (
          machine.enabled &&
          machine.waiting &&
          machine.waitType === WaitType.Pin &&
          machine.waitIndex === index
        ) {
          machine.checkWait();
        }
      }
    }
  }

  setInterrupt(irq: number, value: boolean) {
    this.core0.setInterrupt(irq, value);
    this.core1.setInterrupt(irq, value);
  }

  setInterruptCore(irq: number, value: boolean, core: number) {
    this.core[core].setInterrupt(irq, value);
  }

  updateIOInterrupt() {
    let interruptValue = false;
    for (const pin of this.gpio) {
      if (pin.irqValue) {
        interruptValue = true;
      }
    }
    this.setInterrupt(IRQ.IO_BANK0, interruptValue);
  }

  stepCores() {
    const core0StartCycles = this.core[0].getCycles();
    this.currentCore = 0;
    this.core[0].executeInstruction();
    this.currentCore = 1;
    // core0 doesn't execute again in this loop, so its cycle count is invariant here.
    // The catch-up itself lives inside the core so its per-iteration `cycles` read and
    // executeInstruction() call aren't ICpuCore vtable calls.
    const core0Cycles = this.core[0].getCycles();
    this.core[1].executeInstructionsUpTo(core0Cycles);
    return core0Cycles - core0StartCycles;
  }

  // Same active-machine lists as RP2350; see its updatePioActiveLists().
  readonly pioActiveSms = new Array<StateMachine>(8);
  pioActiveSmCount = 0;
  readonly pioActivePios = new Array<RPPIO>(2);
  pioActivePioCount = 0;

  updatePioActiveLists() {
    let smCount = 0;
    let pioCount = 0;
    for (const pio of this.pio) {
      if (pio.machinesActive) {
        this.pioActivePios[pioCount] = pio;
        pioCount++;
        // Enabled machines and those with a sticky pin write, which StateMachine.step()
        // replays every cycle, in write priority order
        for (let i = 0; i < 4; i++) {
          if (pio.machinesActive & (1 << i)) {
            this.pioActiveSms[smCount] = pio.machines[i];
            smCount++;
          }
        }
      }
    }
    this.pioActiveSmCount = smCount;
    this.pioActivePioCount = pioCount;
  }

  // Split out for the same reason as RP2350's; see there.
  stepPios(cycles: number) {
    for (let cycle = 0; cycle < cycles; cycle++) {
      for (let i = 0; i < this.pioActiveSmCount; i++) {
        this.pioActiveSms[i].step();
      }
      for (let i = 0; i < this.pioActivePioCount; i++) {
        this.pioActivePios[i].checkChangedPins();
      }
    }
  }

  stepThings(cycles: number) {
    if (this.pioActiveSmCount) {
      this.stepPios(cycles);
    }
    // Float64, not plain `number`: nanos-per-cycle is fractional whenever clk_sys
    // doesn't divide 1e9 (e.g. 6.5MHz ROSC → 153.846 while firmware brings the clock
    // tree up), and int32_t would truncate it, running the simulated clock fast in the
    // C build only. (125MHz divides 1e9 exactly, which is why the RP2040 could lean on
    // plain `number` before the CLOCKS registers actually drove clkSys.)
    const cycleNanos: Float64 = 1e9 / this.clkSys;
    this.clock.tick(cycles * cycleNanos);
  }

  step() {
    this.stepThings(this.stepCores());
  }

  // Nothing is left out; savestate-coverage.spec.ts holds the chip to that.
  getSerializationQuirks(): number {
    return SERIALIZATION_QUIRK_ENDIAN_DEPENDENT | SERIALIZATION_QUIRK_SINGLE_SESSION;
  }

  serializeSize(omit: number = 0): number {
    // Measured by a dry run rather than a formula, so it cannot drift from the layout.
    // Flash counts as present unless omitted, so the bound can never grow later.
    const s = new SaveStateStream(true, true);
    s.flags =
      SAVE_STATE_FLAG_FLASH_WRITTEN | (omit & SAVE_STATE_OMIT_FLASH ? 0 : SAVE_STATE_FLAG_FLASH);
    this.transferState(s);
    return (SAVE_STATE_HEADER_WORDS + s.pos) * 4;
  }

  // Flash is 16 MiB of firmware that rarely writes itself, so a state carries the image
  // only once something has: until then leaving it out is exact, and makes the state
  // about 0.3 MiB. `omit` (SAVE_STATE_OMIT_FLASH) leaves it out even afterwards, on the
  // caller's assurance that nothing will write it again: unserialize() then refuses the
  // state if something did.
  serialize(data: Uint8Array, size: number, omit: number = 0): boolean {
    const s = new SaveStateStream(true, false).attach(data, size);
    const flash = this.flashWritten
      ? SAVE_STATE_FLAG_FLASH_WRITTEN | (omit & SAVE_STATE_OMIT_FLASH ? 0 : SAVE_STATE_FLAG_FLASH)
      : 0;
    // The RP2040 has no PSRAM: that image's change count is always 0.
    writeSaveStateHeader(
      s,
      SAVE_STATE_CHIP_RP2040,
      SAVE_STATE_ARCH_ARM,
      flash,
      this.flashChanges,
      0
    );
    this.transferState(s);
    s.finish();
    return s.ok;
  }

  unserialize(data: Uint8Array, size: number): boolean {
    const s = new SaveStateStream(false, false).attach(data, size);
    const totalWords = readSaveStateHeader(s, SAVE_STATE_CHIP_RP2040, SAVE_STATE_ARCH_ARM);
    if (totalWords < 0) {
      return false;
    }
    // An image the state left out is left alone, which is exact only while nothing has
    // written it since the snapshot: the header's change count says, before anything is
    // restored.
    if (!(s.flags & SAVE_STATE_FLAG_FLASH) && s.flashChanges !== this.flashChanges) {
      return false;
    }
    this.transferState(s);
    // The size announced in the header must be exactly what the body turned out to use.
    if (!s.ok || s.pos - SAVE_STATE_HEADER_WORDS !== totalWords) {
      return false;
    }
    this.flashWritten = (s.flags & SAVE_STATE_FLAG_FLASH_WRITTEN) !== 0;
    this.flashChanges = s.flashChanges;
    // The PIO active lists are derived from the state machines' enable bits. (The RP2040
    // has no fetch-decode caches to drop.)
    this.updatePioActiveLists();
    this.usbCtrl.hostStateRestored();
    return true;
  }

  // Order defines the state layout: append new sections at the end, before the memory
  // images. Everything mutable is saved except construction wiring, host hooks and the
  // derived PIO active lists rebuilt above (savestate-coverage.spec.ts checks).
  transferState(s: SaveStateStream) {
    this.clkSys = s.i32(this.clkSys);
    this.clkPeri = s.i32(this.clkPeri);
    this.currentCore = s.i32(this.currentCore);
    this.clock.transferState(s);
    // One system-control block: its SysTick is shared, and each core's NVIC bits live
    // in the core.
    this.ppb.transferState(s);
    this.core[0].transferState(s);
    this.core[1].transferState(s);
    this.sio.transferState(s);
    this.watchdog.transferState(s);
    this.uart[0].transferState(s);
    this.uart[1].transferState(s);
    this.i2c[0].transferState(s);
    this.i2c[1].transferState(s);
    this.pwm.transferState(s);
    this.adc.transferState(s);
    for (let i = 0; i < 30; i++) {
      this.gpio[i].transferState(s);
    }
    for (let i = 0; i < 6; i++) {
      this.qspi[i].transferState(s);
    }
    this.dma.transferState(s);
    for (const pio of this.pio) {
      pio.transferState(s);
    }
    this.usbCtrl.transferState(s);
    this.spi[0].transferState(s);
    this.spi[1].transferState(s);
    this.ssi.transferState(s);
    this.clocks.transferState(s);
    this.resets.transferState(s);
    this.padsBank0.transferState(s);
    this.padsQspi.transferState(s);
    this.busctrl.transferState(s);
    this.timer0.transferState(s);
    this.rtc.transferState(s);
    this.vreg.transferState(s);
    this.pllSys.transferState(s);
    this.pllUsb.transferState(s);
    // Explicit lengths: typed-array length is erased in C.
    s.u32array(this.sram32, SRAM_SIZE / 4);
    s.u8array(this.usbDPRAM, 4 * KB);
    if (s.flags & SAVE_STATE_FLAG_FLASH) {
      s.u32array(this.flash32, FLASH_SIZE / 4);
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-empty-function
  stop() {}
  // eslint-disable-next-line @typescript-eslint/no-empty-function
  execute() {}
}
