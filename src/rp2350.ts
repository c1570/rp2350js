import { ClockListener, IRPChip } from './rpchip';
import { SimulationClock } from './clock/simulation-clock';
import { ICpuCore } from './cpu-core';
import { CPU } from './riscv/cpu';
import {
  GPIOPin,
  FUNCTION_HSTX,
  FUNCTION_PWM,
  FUNCTION_SIO,
  FUNCTION_PIO0,
  FUNCTION_PIO1,
  FUNCTION_PIO2,
} from './gpio-pin';
import { IRQ2350 } from './irq_rp2350';
import { RPADC } from './peripherals/adc';
import { RPBUSCTRL } from './peripherals/busctrl';
import { RPBootRAM } from './peripherals/bootram';
import { RP2350POWMAN } from './peripherals/powman_rp2350';
import { RP2350PSM } from './peripherals/psm_rp2350';
import {
  HSTX_FIRST_GPIO,
  HSTX_OUTPUTS,
  RP2350HSTX,
  RP2350HSTXFifo,
} from './peripherals/hstx_rp2350';
import { RP2350SHA256 } from './peripherals/sha256_rp2350';
import { RP2350TRNG } from './peripherals/trng_rp2350';
import { RP2350OTP, RP2350OTPData } from './peripherals/otp_data_rp2350';
import { RPClocks } from './peripherals/clocks';
import { DREQChannel2350, RP2350DMA } from './peripherals/dma_rp2350';
import { RPI2C } from './peripherals/i2c';
import { RP2350IO } from './peripherals/io_rp2350';
import { RP2350PADS } from './peripherals/pads_rp2350';
import { Peripheral, UnimplementedPeripheral } from './peripherals/peripheral';
import { RPPIO, StateMachine, WaitType } from './peripherals/pio';
import { RPPWM } from './peripherals/pwm';
import { RP2350PLL } from './peripherals/pll_rp2350';
import { RPReset } from './peripherals/reset';
import { RP2040RTC } from './peripherals/rtc';
import { RPSPI } from './peripherals/spi';
import { RP2350SysCfg } from './peripherals/syscfg_rp2350';
import { RP2350SysInfo } from './peripherals/sysinfo_rp2350';
import { RPTBMAN } from './peripherals/tbman';
import { RPTimer } from './peripherals/timer';
import { RPUART } from './peripherals/uart';
import { RPUSBController } from './peripherals/usb';
import { RPXIPQMI } from './peripherals/xip_rp2350';
import { RP2350XIPAux } from './peripherals/xip_aux_rp2350';
import { RP2350XIPCache } from './peripherals/xip_cache_rp2350';
import { RPIOQSPI } from './peripherals/io_qspi_rp2350';
import { RP2350SIO } from './sio_rp2350';
import { RPWatchdog } from './peripherals/watchdog';
import { ConsoleLogger, Logger, LogLevel } from './utils/logging';
import { CortexM33Core } from './cortex-m33/core';
import { RPPPB2350 } from './peripherals/ppb_rp2350';
import { bootrom_rp2350 } from './bootroms';
import { loadFirmware, LoadFirmwareOptions, LoadFirmwareResult } from './utils/load-firmware';
import { Uint32, Float64, Int53, Int53Array } from './utils/types';
import {
  SaveStateStream,
  SAVE_STATE_ARCH_ARM,
  SAVE_STATE_ARCH_RISCV,
  SAVE_STATE_CHIP_RP2350,
  SAVE_STATE_FLAG_FLASH,
  SAVE_STATE_FLAG_FLASH_WRITTEN,
  SAVE_STATE_FLAG_PSRAM,
  SAVE_STATE_FLAG_PSRAM_WRITTEN,
  SAVE_STATE_HEADER_WORDS,
  SAVE_STATE_OMIT_FLASH,
  SAVE_STATE_OMIT_PSRAM,
  SERIALIZATION_QUIRK_ENDIAN_DEPENDENT,
  SERIALIZATION_QUIRK_INCOMPLETE,
  SERIALIZATION_QUIRK_SINGLE_SESSION,
  readSaveStateHeader,
  writeSaveStateHeader,
} from './utils/save-state';

export const FLASH_START_ADDRESS = 0x10000000;
export const RAM_START_ADDRESS = 0x20000000;
export const APB_START_ADDRESS = 0x40000000;
export const DPRAM_START_ADDRESS = 0x50100000;
export const SIO_START_ADDRESS = 0xd0000000;
/** Private Peripheral Bus base (ARMv8-M PPB, per-core). */
export const PPB_START_ADDRESS = 0xe0000000;
/** End of internal PPB region (exclusive). */
export const PPB_END_ADDRESS = 0xe1000000;

const LOG_NAME = 'RP2350';

const KB = 1024;
const MB = 1024 * KB;
const MHz = 1_000_000;

const FLASH_SIZE = 16 * MB;
// Used by transferState(). The `sram` initializer keeps the equivalent literal on
// purpose: cts2c expands `this.sram.length` to that initializer expression verbatim,
// and a named const there becomes an undeclared C identifier.
const SRAM_SIZE = (256 * 2 + 8) * 1024;
/** Size of the PSRAM behind QMI chip-select 1 (APS6404L-class 8MiB part). */
export const PSRAM_SIZE = 8 * MB;
/** XIP windows are 16MiB each: 0x10xxxxxx = CS0 (flash), 0x11xxxxxx = CS1 (PSRAM).
 * Bits [25:24] pick the chip-select, bits [27:26] pick the alias: 0x10 cached,
 * 0x14 uncached, 0x18 cache maintenance (writes only, never memory), 0x1c
 * uncached + untranslated. */
const XIP_CS_MASK = 0x03000000;
const XIP_CS1 = 0x01000000;
const XIP_ALIAS_MASK = 0x0c000000;
const XIP_MAINTENANCE = 0x08000000;

// Block numbers in the RESETS registers
function isHstxGpio(index: number): boolean {
  return index >= HSTX_FIRST_GPIO && index < HSTX_FIRST_GPIO + HSTX_OUTPUTS;
}

const RESETS_ADC = 1 << 0;
const RESETS_DMA = 1 << 2;
const RESETS_HSTX = 1 << 3;
const RESETS_I2C0 = 1 << 4;
const RESETS_I2C1 = 1 << 5;
const RESETS_PIO0 = 1 << 11;
const RESETS_PIO1 = 1 << 12;
const RESETS_PIO2 = 1 << 13;
const RESETS_SHA256 = 1 << 17;
const RESETS_SPI0 = 1 << 18;
const RESETS_SPI1 = 1 << 19;
const RESETS_UART0 = 1 << 26;
const RESETS_UART1 = 1 << 27;
const RESETS_USBCTRL = 1 << 28;

/** Architecture selection for the two processor sockets on RP2350. */
export type CoreArch = 'riscv' | 'arm';

/** Constructor options for {@link RP2350}. */
export interface RP2350Options {
  /**
   * Architecture for both processor sockets. The RP2350 has two sockets each
   * of which may be a Cortex-M33 or a Hazard3 RISC-V; v1 of this emulator
   * requires homogeneous combos (both sockets the same arch).
   *
   * Defaults to `'riscv'` so existing rp2350js code keeps working unchanged.
   * Real silicon's factory default is `'arm'` (per datasheet §3.9 critical
   * OTP flags) but emulator consumers have historically expected RISC-V.
   */
  coreArch?: CoreArch;
  /** Path to a HEX/UF2 firmware image to load after initial reset. */
  loadFirmware?: string;
  /**
   * Models XIP access latency: a tag model of the 16 KiB XIP cache decides hits, and
   * each miss or uncached access stalls the accessing core for the QMI transfer time
   * derived from the M0/M1 timing registers. Off by default. Direct-mode QMI transfers and
   * the XIP stream reader always take their time, with or without this option.
   */
  xipTiming?: boolean;
  /**
   * Keeps the flash busy (status WIP set) for typical page program, sector/block/chip erase and
   * status write durations instead of completing them at once. Off by default.
   */
  flashBusyTiming?: boolean;
}

export class RP2350 implements IRPChip {
  readonly bootrom = new Uint32Array((32 >>> 2) * KB);
  readonly bootromBytes: Uint32 = this.bootrom.length * 4;
  readonly sram = new Uint8Array((256 * 2 + 8) * 1024);
  readonly sram32 = new Uint32Array(this.sram.buffer);
  readonly sram16 = new Uint16Array(this.sram.buffer);
  readonly flash = new Uint8Array(FLASH_SIZE);
  readonly flash16 = new Uint16Array(this.flash.buffer);
  readonly flash32 = new Uint32Array(this.flash.buffer);
  readonly psram = new Uint8Array(PSRAM_SIZE);
  readonly psram16 = new Uint16Array(this.psram.buffer);
  readonly psram32 = new Uint32Array(this.psram.buffer);
  readonly usbDPRAM = new Uint8Array(4 * KB);
  readonly usbDPRAMView = new DataView(this.usbDPRAM.buffer);

  // ─── RISC-V decoded-instruction cache ─────────────────────────────
  // One Int53Array per region: each slot packs ops(low32) + raw_imm(high21).
  // 0 = not-yet-decoded. Single array load on cache hit.
  readonly sramDecode = new Int53Array(this.sram.length / 2);
  readonly flashDecode = new Int53Array(FLASH_SIZE / 2);
  readonly psramDecode = new Int53Array(PSRAM_SIZE / 2);

  // Whether anything has written flash / PSRAM through the emulator, and how often
  // (wrapping, like the int32 the C build holds). A save state carries an image only
  // once it has been written; see serialize().
  private flashWritten = false;
  private psramWritten = false;
  private flashChanges = 0;
  private psramChanges = 0;

  readonly identifier = 'rp2350';

  /** Architecture of both cores (homogeneous in v1). */
  readonly coreArch: CoreArch;

  // Cached `coreArch === 'arm'` to avoid repeated string comparisons in the hot
  // memory access path (transpiled C build: strcmp() costs ~8-10% runtime).
  readonly isArmCore: boolean;

  /**
   * CPU cores. The concrete element type depends on {@link coreArch}:
   * `CPU` (Hazard3 RISC-V) when 'riscv', `CortexM33Core` when 'arm'. Consumers
   * that need the concrete type should narrow via {@link riscvCore0}/
   * {@link riscvCore1} or {@link armCore0}/{@link armCore1}.
   */
  readonly core: ICpuCore[];

  /** RISC-V core 0 (only valid when coreArch === 'riscv'). */
  get riscvCore0(): CPU {
    return this.core[0] as CPU;
  }
  /** RISC-V core 1 (only valid when coreArch === 'riscv'). */
  get riscvCore1(): CPU {
    return this.core[1] as CPU;
  }
  /** ARM Cortex-M33 core 0 (only valid when coreArch === 'arm'). */
  get armCore0(): CortexM33Core {
    return this.core[0] as CortexM33Core;
  }
  /** ARM Cortex-M33 core 1 (only valid when coreArch === 'arm'). */
  get armCore1(): CortexM33Core {
    return this.core[1] as CortexM33Core;
  }

  /**
   * Per-core Private Peripheral Bus (NVIC, SCB, SysTick, MPU, SAU, FP).
   * Present only when {@link coreArch} === 'arm'; undefined for RISC-V
   * (RISC-V uses its own CSR-based interrupt controller via SIO).
   */
  readonly ppb?: RPPPB2350;

  // Back-compat accessors (only valid when coreArch === 'riscv') ----------------
  get core0(): CPU {
    return this.core[0] as CPU;
  }
  get core1(): CPU {
    return this.core[1] as CPU;
  }

  /* Clocks */
  readonly clock = new SimulationClock(150 * MHz);
  clkSys = 150 * MHz;
  clkPeri = 150 * MHz;

  /** Crystal oscillator frequency. 12 MHz on the Raspberry Pi Pico 2 and most other boards. */
  xoscFreq = 12 * MHz;
  /** Ring oscillator frequency. Varies with voltage/temperature on real silicon. */
  roscFreq = 6.5 * MHz;

  readonly sio = new RP2350SIO(
    this,
    IRQ2350.SIO_IRQ_FIFO,
    IRQ2350.SIO_IRQ_FIFO,
    IRQ2350.SIO_IRQ_MTIMECMP
  );

  /** RP2350 OTP fuse array and control interface. */
  readonly otp = new RP2350OTP(this, 'OTP_BASE');

  readonly watchdog = new RPWatchdog(this, 'WATCHDOG_BASE');

  readonly uart = [
    new RPUART(this, 'UART0', IRQ2350.UART0_IRQ, {
      rx: DREQChannel2350.DREQ_UART0_RX,
      tx: DREQChannel2350.DREQ_UART0_TX,
    }),
    new RPUART(this, 'UART1', IRQ2350.UART1_IRQ, {
      rx: DREQChannel2350.DREQ_UART1_RX,
      tx: DREQChannel2350.DREQ_UART1_TX,
    }),
  ];
  readonly i2c = [
    new RPI2C(this, 'I2C0', IRQ2350.I2C0_IRQ, {
      rx: DREQChannel2350.DREQ_I2C0_RX,
      tx: DREQChannel2350.DREQ_I2C0_TX,
    }),
    new RPI2C(this, 'I2C1', IRQ2350.I2C1_IRQ, {
      rx: DREQChannel2350.DREQ_I2C1_RX,
      tx: DREQChannel2350.DREQ_I2C1_TX,
    }),
  ];
  readonly pwm = new RPPWM(
    this,
    'PWM_BASE',
    IRQ2350.PWM_IRQ_WRAP_0,
    DREQChannel2350.DREQ_PWM_WRAP0,
    12,
    IRQ2350.PWM_IRQ_WRAP_1
  );
  readonly adc = new RPADC(this, 'ADC', IRQ2350.ADC_IRQ_FIFO, DREQChannel2350.DREQ_ADC, 8);

  readonly gpio: Array<GPIOPin> = Array(48)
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

  readonly dma = new RP2350DMA(this, 'DMA', IRQ2350.DMA_IRQ_0);
  readonly pio: Array<RPPIO> = [
    new RPPIO(
      this,
      'PIO0',
      IRQ2350.PIO0_IRQ_0,
      0,
      DREQChannel2350.DREQ_PIO0_RX0,
      DREQChannel2350.DREQ_PIO0_TX0,
      8
    ),
    new RPPIO(
      this,
      'PIO1',
      IRQ2350.PIO1_IRQ_0,
      1,
      DREQChannel2350.DREQ_PIO1_RX0,
      DREQChannel2350.DREQ_PIO1_TX0,
      8
    ),
    new RPPIO(
      this,
      'PIO2',
      IRQ2350.PIO2_IRQ_0,
      2,
      DREQChannel2350.DREQ_PIO2_RX0,
      DREQChannel2350.DREQ_PIO2_TX0,
      8
    ),
  ];
  readonly usbCtrl = new RPUSBController(this, 'USB', IRQ2350.USBCTRL_IRQ);
  readonly spi = [
    new RPSPI(this, 'SPI0', IRQ2350.SPI0_IRQ, {
      rx: DREQChannel2350.DREQ_SPI0_RX,
      tx: DREQChannel2350.DREQ_SPI0_TX,
    }),
    new RPSPI(this, 'SPI1', IRQ2350.SPI1_IRQ, {
      rx: DREQChannel2350.DREQ_SPI1_RX,
      tx: DREQChannel2350.DREQ_SPI1_TX,
    }),
  ];

  public logger: Logger = new ConsoleLogger(LogLevel.Debug, true);

  // Host listeners notified when clk_sys changes. Push-only: like GPIOPin's listeners,
  // there is no unsubscribe (the closure was untranslatable to C).
  private readonly clockListeners: ClockListener[] = [];

  /** Registers a listener to be notified whenever clk_sys changes. */
  addClockListener(listener: ClockListener) {
    this.clockListeners.push(listener);
  }

  private readonly ioQspi = new RPIOQSPI(this, 'IO_QSPI_BASE');
  readonly xipQmi = new RPXIPQMI(this, 'XIP_QMI_BASE');
  private readonly xipCtrl = new RP2350XIPCache(this, 'XIP_CTRL_BASE');
  private readonly timer0 = new RPTimer(this, 'TIMER0_BASE', IRQ2350.TIMER0_IRQ_0);
  private readonly timer1 = new RPTimer(this, 'TIMER1_BASE', IRQ2350.TIMER1_IRQ_0);
  private readonly clocks = new RPClocks(this, 'CLOCKS_BASE');
  private readonly psm = new RP2350PSM(this, 'PSM_BASE');
  private readonly resets = new RPReset(this, 'RESETS_BASE');
  private readonly padsBank0 = new RP2350PADS(this, 'PADS_BANK0_BASE', 'bank0');
  private readonly padsQspi = new RP2350PADS(this, 'PADS_QSPI_BASE', 'qspi');
  private readonly pllSys = new RP2350PLL(this, 'PLL_SYS_BASE');
  private readonly pllUsb = new RP2350PLL(this, 'PLL_USB_BASE');
  private readonly bootRam = new RPBootRAM(this, 'BOOTRAM_BASE');
  private readonly trng = new RP2350TRNG(this, 'TRNG_BASE');
  private readonly sha256 = new RP2350SHA256(this, 'SHA256_BASE');
  readonly hstx = new RP2350HSTX(this, 'HSTX_CTRL_BASE');
  private readonly powman = new RP2350POWMAN(this, 'POWMAN_BASE');

  readonly peripherals: { [index: number]: Peripheral } = {
    0x40000: new RP2350SysInfo(this, 'SYSINFO_BASE'),
    0x40008: new RP2350SysCfg(this, 'SYSCFG'),
    0x40010: this.clocks,
    0x40018: this.psm,
    0x40020: this.resets,
    0x40028: new RP2350IO(this, 'IO_BANK0_BASE'),
    0x40030: this.ioQspi,
    0x40038: this.padsBank0,
    0x40040: this.padsQspi,
    0x40048: new UnimplementedPeripheral(this, 'XOSC_BASE'),
    0x40050: this.pllSys,
    0x40058: this.pllUsb,
    0x40060: new UnimplementedPeripheral(this, 'ACCESSCTRL_BASE'),
    0x40068: new UnimplementedPeripheral(this, 'BUSCTRL_BASE'), //TODO new RPBUSCTRL(this, 'BUSCTRL_BASE'),
    0x40070: this.uart[0],
    0x40078: this.uart[1],
    0x40080: this.spi[0],
    0x40088: this.spi[1],
    0x40090: this.i2c[0],
    0x40098: this.i2c[1],
    0x400a0: this.adc,
    0x400a8: this.pwm,
    0x400b0: this.timer0,
    0x400b8: this.timer1,
    0x400c0: this.hstx,
    0x400c8: this.xipCtrl,
    0x400d0: this.xipQmi,
    0x400d8: this.watchdog,
    0x400dc: this.watchdog,

    //0x400xx: new RP2040RTC(this, 'RTC_BASE'),
    0x400e0: this.bootRam,
    0x400e8: new UnimplementedPeripheral(this, 'ROSC_BASE'),
    0x400f0: this.trng,
    0x400f8: this.sha256,
    0x40100: this.powman,
    0x40108: new UnimplementedPeripheral(this, 'TICKS_BASE'),
    0x40120: this.otp,
    // OTP_DATA window (16KB at 0x40130000). Spans 4 x 16KB APB blocks.
    0x40130: new RP2350OTPData(this, 'OTP_DATA', this.otp),
    0x40134: new RP2350OTPData(this, 'OTP_DATA', this.otp),
    0x40138: new RP2350OTPData(this, 'OTP_DATA', this.otp),
    0x4013c: new RP2350OTPData(this, 'OTP_DATA', this.otp),
    0x40160: new RPTBMAN(this, 'TBMAN_BASE'),

    0x50000: this.dma,
    0x50110: this.usbCtrl,
    0x50200: this.pio[0],
    0x50300: this.pio[1],
    0x50400: this.pio[2],
    0x50500: new RP2350XIPAux(this, 'XIP_AUX_BASE', this.xipCtrl, this.xipQmi),
    0x50600: new RP2350HSTXFifo(this, 'HSTX_FIFO_BASE', this.hstx),
  };

  // eslint-disable-next-line @typescript-eslint/no-unused-vars, @typescript-eslint/no-empty-function
  public onTrace = (coreNumber: number, pc: number, tag: string) => {};

  /** XIP latency modelling is on (RP2350Options.xipTiming). */
  readonly xipTiming: boolean;
  // Whether XIP stalls are charged to the current core: off while peripherals (DMA)
  // run inside stepThings, whose accesses do not belong to a core.
  private xipChargeCores: boolean;
  // Stall cycles of XIP accesses made outside a core's instruction (DMA); see takeXipStall().
  private xipUnchargedStall = 0;
  /** Set by a watchdog trigger. The reset runs at the end of stepThings(), once the
   * instruction that wrote WATCHDOG_CTRL has completed: resetting the cores inside that
   * instruction would let it go on with the fresh reset state (a RISC-V core would add
   * its length to the reset pc). */
  private watchdogResetPending = false;
  /** Cores (bit mask) whose reset the PSM has asserted or released. It takes effect at the
   * end of stepThings(), as a core can reset itself. */
  coreResetPending = 0;
  // Set while an instruction fetch runs through xipAccess().
  private xipFetching = false;

  constructor(options: RP2350Options = {}) {
    this.xipQmi.ioQspi = this.ioQspi; // QMI tracks the bootrom's bitbanged SS chip-select
    this.xipQmi.xipCache = this.xipCtrl;
    this.xipTiming = options.xipTiming ?? false;
    this.xipChargeCores = this.xipTiming;
    this.xipQmi.flashBusyTiming = options.flashBusyTiming ?? false;
    this.coreArch = options.coreArch ?? 'riscv';
    this.isArmCore = this.coreArch === 'arm';
    if (this.isArmCore) {
      this.core = [new CortexM33Core(this, 'ARMCore0', 0), new CortexM33Core(this, 'ARMCore1', 1)];
      this.ppb = new RPPPB2350(this, 'PPB');
    } else {
      this.core = [new CPU(this, 'RISCVCore0', 0), new CPU(this, 'RISCVCore1', 1)];
    }

    // OTP ARCHSEL/ARCHSEL_STATUS (0x158/0x15c, bit0=core0, bit1=core1): the
    // bootrom reads ARCHSEL_STATUS to detect a CPU/image architecture
    // mismatch and reboot into the other arch. Since this emulator fixes one
    // architecture for the chip's lifetime, both registers must match
    // `coreArch` up front, or the bootrom loops forever requesting a switch.
    const archsel = this.coreArch === 'riscv' ? 0b11 : 0b00;
    this.otp.writeUint32(0x158, archsel);
    this.otp.writeUint32(0x15c, archsel);

    // Auto-load the bundled bootrom and erased-flash state before the
    // initial reset, so freshly-constructed chips boot the same way real
    // silicon does. Subsequent reset() calls preserve flash contents
    // (matching hardware); callers can override the bootrom via a
    // subsequent `loadBootrom(...)` call.
    this.bootrom.set(bootrom_rp2350);
    this.flash.fill(0xff);

    this.reset();
    this.core[0].setOtherCore(this.core[1]);
    this.core[1].setOtherCore(this.core[0]);

    // Pad reset values: bank 0 pads are isolated with input disabled and a pull-down; the
    // QSPI pads have input enabled, and SS has a pull-up instead of the pull-down.
    for (const pin of this.gpio) {
      pin.padValue = 0x116;
    }
    for (const pin of this.qspi) {
      pin.padValue = 0x156;
    }
    this.qspi[1].padValue = 0x15a;

    // Set QSPI CSn high (BOOTSEL not pressed). On real hardware, the flash chip's CSn line
    // has a pull-up resistor. Without this, the bootrom thinks BOOTSEL is pressed and enters
    // the USB bootloader instead of booting from flash. The SS pad's input enable from reset
    // lets the SIO GPIO_HI_IN read see the pin.
    this.qspi[1].setInputValue(true);

    // Watchdog reset: per PSM WDSEL configuration in the bootrom
    // (psm_hw->wdsel = ~PSM_WDSEL_PROC_COLD_BITS), this resets nearly the
    // full chip — cores, peripherals, and the watchdog's own CTRL/LOAD —
    // matching real silicon. Watchdog scratch is outside the PSM reset
    // scope, so vectored-boot info survives.
    this.watchdog.onWatchdogTrigger = () => {
      this.watchdogResetPending = true;
    };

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
   * the chip so the cores start ready to boot the loaded image.
   *
   * For SRAM images, watchdog scratch[4..7] is set up as a vectored-boot
   * handshake so the bootrom scans the SRAM window for an IMAGE_DEF block
   * and launches the firmware (replicating what nsboot does on real
   * hardware after a UF2 upload). For flash images, the bootrom does its
   * normal flash scan.
   *
   * See `src/utils/load-firmware.ts` for option details (override entry PC,
   * skip chip init, etc.).
   */
  loadFirmware(path: string, options?: LoadFirmwareOptions): LoadFirmwareResult {
    // Writes flash/SRAM directly rather than through writeUint*, so nothing else
    // invalidates the decode caches for it. Matters when loading onto an instance
    // that has already run.
    this.invalidateDecodeCache();
    const result = loadFirmware(this, path, options);
    // A new image, as yet unwritten. It still counts as a change: a state taken before
    // the reload left flash out, and must not restore onto this image.
    this.flashWritten = false;
    this.flashChanges = (this.flashChanges + 1) | 0;
    this.logXipState();
    return result;
  }

  /** Tells which XIP timing features the chip runs with, since they change cycle counts. */
  private logXipState() {
    if (this.xipTiming) {
      if (this.xipQmi.flashBusyTiming) {
        this.logger.info(
          'XIP',
          'XIP timing emulation is on (cache, QMI transfers, flash busy time)'
        );
      } else {
        this.logger.info(
          'XIP',
          'XIP timing emulation is on (cache, QMI transfers; flash busy time is off)'
        );
      }
    } else {
      this.logger.info(
        'XIP',
        'XIP timing emulation is off: flash and PSRAM reads take no extra time (RP2350Options.xipTiming enables it)'
      );
    }
  }

  /**
   * @param enableCoprocessors ARM only: when true, sets CPACR to enable full
   * access to all 8 coprocessor slots (CP0-CP11) directly, matching what the
   * real bootrom does during its own boot sequence. Defaults to false (real
   * ARMv8-M reset state: all coprocessors disabled) so that booting *through*
   * the emulated bootrom — which sets CPACR itself — isn't short-circuited.
   * Callers that skip the bootrom (e.g. jumping straight to a firmware reset
   * vector) can pass true to get FPU/DSP access without replicating the
   * bootrom's own CPACR setup.
   */
  reset(enableCoprocessors = false) {
    if (this.isArmCore) {
      for (const c of this.core as CortexM33Core[]) c.reset(enableCoprocessors);
    } else {
      for (const c of this.core) c.reset();
    }
    this.psm.reset();
    this.coreResetPending = 0;
    this.resetBlocks(~0);
    this.pwm.reset();
    this.timer0.resetSource();
    this.timer1.resetSource();
    this.xipCtrl.reset();
    this.xipQmi.reset();
  }

  /** ADC, DMA, HSTX, I2C, PIO, SHA-256, SPI, UART and USB controller are the blocks whose reset is modelled. */
  resetBlocks(blocks: number) {
    if (blocks & RESETS_ADC) this.adc.reset();
    if (blocks & RESETS_DMA) this.dma.reset();
    if (blocks & RESETS_HSTX) this.hstx.reset();
    if (blocks & RESETS_I2C0) this.i2c[0].reset();
    if (blocks & RESETS_I2C1) this.i2c[1].reset();
    if (blocks & RESETS_PIO0) this.pio[0].reset();
    if (blocks & RESETS_PIO1) this.pio[1].reset();
    if (blocks & RESETS_PIO2) this.pio[2].reset();
    if (blocks & RESETS_SHA256) this.sha256.reset();
    if (blocks & RESETS_SPI0) this.spi[0].reset();
    if (blocks & RESETS_SPI1) this.spi[1].reset();
    if (blocks & RESETS_UART0) this.uart[0].reset();
    if (blocks & RESETS_UART1) this.uart[1].reset();
    if (blocks & RESETS_USBCTRL) this.usbCtrl.reset();
  }

  readUint32(address: Uint32): Uint32 {
    address = address >>> 0; // round to 32-bits, unsigned
    if (address & 0x3) {
      // Only LDR/STR singles, LDRH/STRH, and TBH may access unaligned
      // addresses (handled separately in execute-thumb16.ts/execute-
      // thumb32.ts via byte-composed reads that never reach this method).
      // Anything that still calls readUint32 with an unaligned address is
      // LDM/LDRD or an exclusive/acquire-release access, which the M33
      // requires to be word-aligned and faults on otherwise (RP2350
      // datasheet / ARMv8-M ARM §B8.3).
      const pc = this.core[this.currentCore]?.PC;
      throw Error(
        `${LOG_NAME} unaligned word read from address ${address.toString(16)} at PC=${
          pc !== undefined ? pc.toString(16) : 'unknown'
        } (core${this.currentCore})`
      );
    }
    // Ordered by hit frequency, not address value: SRAM/flash (data/code, the
    // hottest ranges — every instruction fetch lands here) are checked before
    // SIO/PPB/peripherals/bootrom/DPRAM, which are comparatively rare per-step.
    if (address >= RAM_START_ADDRESS && address < RAM_START_ADDRESS + this.sram.length) {
      return this.sram32[(address - RAM_START_ADDRESS) >>> 2];
    } else if (address >= FLASH_START_ADDRESS && address < RAM_START_ADDRESS) {
      if (this.xipTiming) {
        this.xipAccess(address, false);
      }
      if (this.isPsramAddress(address)) {
        return this.psram32[(address & (PSRAM_SIZE - 1)) >>> 2];
      }
      // XIP mirrors flash four times. Also, reads from invalid adresses
      // don't seem to trigger exceptions (see Micropython)
      if (this.xipQmi.flashTimingUnchecked) this.xipQmi.checkFlashTiming();
      return this.flash32[(address & (FLASH_SIZE - 1)) >>> 2];
    } else if (address >= SIO_START_ADDRESS && address < SIO_START_ADDRESS + 0x10000000) {
      return this.sio.readUint32(address - SIO_START_ADDRESS, this.currentCore);
    } else if (this.isArmCore && address >= 0xe0020000 && address < 0xe0030000) {
      // NS PPB alias (TrustZone). Strip bit 17 to map to secure PPB offset.
      return this.ppb!.readUint32ViaCore(address & 0xfffdffff & 0xffffff, this.currentCore);
    } else if (this.isArmCore && address >= PPB_START_ADDRESS && address < PPB_END_ADDRESS) {
      // ARMv8-M PPB (per-core NVIC/SCB/SysTick/MPU/SAU/FP).
      return this.ppb!.readUint32ViaCore(address & 0xffffff, this.currentCore);
    }

    const peripheral = this.findPeripheral(address);
    if (peripheral) {
      return peripheral.readUint32(address & 0x3fff);
    }

    if (address < this.bootromBytes) {
      return this.bootrom[address >>> 2];
    } else if (
      address >= DPRAM_START_ADDRESS &&
      address < DPRAM_START_ADDRESS + this.usbDPRAM.length
    ) {
      return this.usbDPRAMView.getUint32(address - DPRAM_START_ADDRESS, true);
    }

    {
      const pc = this.core[this.currentCore]?.PC;
      throw Error(
        `${LOG_NAME} Read from invalid memory address: ${address.toString(16)} at PC=${
          pc !== undefined ? pc.toString(16) : 'unknown'
        } (core${this.currentCore})`
      );
    }
    //return 0xffffffff;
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
   * Recomputes `clkSys`, `clkPeri` and clk_hstx from the PLL and CLOCKS registers and updates the
   * peripherals derived from them. Until firmware configures the clock tree, each keeps
   * its default. Called by the PLL and CLOCKS peripherals when their registers change.
   */
  updateClocks() {
    this.updateClkSys();
    this.updateClkPeri();
    this.hstx.setClockFrequency(this.clocks.hstxFreq);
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
    if (this.ppb) {
      this.ppb.setSystickFrequency(clkSys);
    }
    this.pwm.clkSysChanged();
    this.dma.clkSysChanged(oldClkSys);
    this.timer0.clkSysChanged();
    this.timer1.clkSysChanged();
    this.xipQmi.flashTimingUnchecked = true;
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
    // Indexed access, not for-of: cts2c's inference does not see through this.uart.
    this.uart[0].clkPeriChanged();
    this.uart[1].clkPeriChanged();
  }

  findPeripheral(address: Uint32): Peripheral {
    return this.peripherals[(address >>> 14) << 2];
  }

  /** We assume the address is 16-bit aligned */
  readUint16(address: Uint32): Uint32 {
    // Same SRAM-before-flash ordering as readUint32, for consistency.
    if (address >= RAM_START_ADDRESS && address < RAM_START_ADDRESS + this.sram.length) {
      return this.sram16[(address - RAM_START_ADDRESS) >>> 1];
    } else if (address >= FLASH_START_ADDRESS && address < RAM_START_ADDRESS) {
      if (this.xipTiming) {
        this.xipAccess(address, false);
      }
      if (this.isPsramAddress(address)) {
        return this.psram16[(address & (PSRAM_SIZE - 1)) >>> 1];
      }
      if (this.xipQmi.flashTimingUnchecked) this.xipQmi.checkFlashTiming();
      return this.flash16[(address & (FLASH_SIZE - 1)) >>> 1];
    }

    const value = this.readUint32(address & 0xfffffffc);
    return address & 0x2 ? (value & 0xffff0000) >>> 16 : value & 0xffff;
  }

  readUint8(address: Uint32): Uint32 {
    if (address >= FLASH_START_ADDRESS && address < RAM_START_ADDRESS) {
      if (this.xipTiming) {
        this.xipAccess(address, false);
      }
      if (this.isPsramAddress(address)) {
        return this.psram[address & (PSRAM_SIZE - 1)];
      }
      if (this.xipQmi.flashTimingUnchecked) this.xipQmi.checkFlashTiming();
      return this.flash[address & (FLASH_SIZE - 1)];
    } else if (address >= RAM_START_ADDRESS && address < RAM_START_ADDRESS + this.sram.length) {
      return this.sram[address - RAM_START_ADDRESS];
    }

    const value = this.readUint16(address & 0xfffffffe);
    return (address & 0x1 ? (value & 0xff00) >>> 8 : value & 0xff) >>> 0;
  }

  /**
   * Runs an XIP access through the cache model and, on a miss or an uncached access,
   * stalls the current core until the QMI has transferred the data.
   */
  xipAccess(address: Uint32, write: boolean) {
    const fetch = this.xipFetching;
    if (this.xipCtrl.lookup(address, this.currentCore, fetch)) {
      return;
    }
    const core = this.core[this.currentCore];
    const stall = this.xipCtrl.miss(address, core.getCycles(), write, this.currentCore, fetch);
    if (this.xipChargeCores) {
      core.addCycles(stall);
    } else {
      this.xipUnchargedStall += stall;
    }
  }

  readXipWord(offset: Uint32): Uint32 {
    if (this.isPsramAddress(FLASH_START_ADDRESS | offset)) {
      return this.psram32[(offset & (PSRAM_SIZE - 1)) >>> 2];
    }
    if (this.xipQmi.flashTimingUnchecked) this.xipQmi.checkFlashTiming();
    return this.flash32[(offset & (FLASH_SIZE - 1)) >>> 2];
  }

  /** XIP stall of the accesses made while no core is being charged (see IRPChip). */
  takeXipStall(): number {
    const stall = this.xipUnchargedStall;
    this.xipUnchargedStall = 0;
    return stall;
  }

  /** Reads an instruction halfword: readUint16(), with an XIP access counted as an
   * instruction fetch (the fetch unit reads whole words). */
  fetchUint16(address: Uint32): Uint32 {
    if (this.xipTiming && address >= FLASH_START_ADDRESS && address < RAM_START_ADDRESS) {
      this.xipFetching = true;
      const value = this.readUint16(address);
      this.xipFetching = false;
      return value;
    }
    return this.readUint16(address);
  }

  /** Runs an instruction fetch through the XIP model (see fetchUint16). */
  xipFetch(address: Uint32) {
    if (this.xipCtrl.fetchRepeat(address, this.currentCore)) return;
    this.xipFetching = true;
    this.xipAccess(address, false);
    this.xipFetching = false;
  }

  /** True for XIP addresses (0x10000000..0x1fffffff) that hit the CS1 PSRAM window
   * (any alias except the cache-maintenance one). */
  private isPsramAddress(address: Uint32): boolean {
    return (address & XIP_CS_MASK) === XIP_CS1 && (address & XIP_ALIAS_MASK) !== XIP_MAINTENANCE;
  }

  private invalidatePsramDecode(offset: number, len: number) {
    this.psramWritten = true;
    this.psramChanges = (this.psramChanges + 1) | 0;
    const startIdx = offset >>> 1;
    const endIdx = (offset + len - 1) >>> 1;
    if (startIdx > 0) this.psramDecode[startIdx - 1] = 0;
    for (let i = startIdx; i <= endIdx; i++) {
      this.psramDecode[i] = 0;
    }
  }

  private invalidateSramDecode(address: Uint32, len: number) {
    const startIdx = (address - RAM_START_ADDRESS) >>> 1;
    const endIdx = (address + len - 1 - RAM_START_ADDRESS) >>> 1;
    // Entries are keyed on an instruction's FIRST halfword, so a 32-bit instruction
    // starting one halfword before the write overlaps it and must go too.
    if (startIdx > 0) this.sramDecode[startIdx - 1] = 0;
    for (let i = startIdx; i <= endIdx; i++) {
      this.sramDecode[i] = 0;
    }
  }

  /** Drops every cached decode. For callers that rewrite code memory behind the
   * caches' back, i.e. anything loading an image rather than executing stores. */
  invalidateDecodeCache() {
    this.sramDecode.fill(0);
    this.flashDecode.fill(0);
    this.psramDecode.fill(0);
  }

  /** Drops cached flash decodes covering a flash byte range (offset, len).
   * Called by the QMI direct-mode flash model after erase/program change
   * chip.flash behind the caches' back (XIP writes bypass writeUint*).
   * Mirrors invalidateSramDecode, including the preceding-halfword overlap. */
  invalidateFlashDecode(address: Uint32, len: number) {
    this.flashWritten = true;
    this.flashChanges = (this.flashChanges + 1) | 0;
    const startIdx = (address & (FLASH_SIZE - 1)) >>> 1;
    const endIdx = ((address + len - 1) & (FLASH_SIZE - 1)) >>> 1;
    // Entries are keyed on an instruction's FIRST halfword, so a 32-bit instruction
    // starting one halfword before the range overlaps it and must go too.
    if (startIdx > 0) this.flashDecode[startIdx - 1] = 0;
    for (let i = startIdx; i <= endIdx; i++) {
      this.flashDecode[i] = 0;
    }
  }

  /** Cache maintenance for writes to the 0x18 alias; latency for PSRAM writes. */
  private xipWrite(address: Uint32) {
    if ((address & XIP_ALIAS_MASK) === XIP_MAINTENANCE) {
      this.xipCtrl.maintenance(address);
    } else if (this.xipTiming && (address & XIP_CS_MASK) === XIP_CS1) {
      this.xipAccess(address, true);
    }
  }

  writeUint32(address: Uint32, value: Uint32) {
    address = address >>> 0;
    if (address & 0x3) {
      const pc = this.core[this.currentCore]?.PC;
      throw Error(
        `${LOG_NAME} unaligned word write to address ${address.toString(16)} at PC=${
          pc !== undefined ? pc.toString(16) : 'unknown'
        } (core${this.currentCore})`
      );
    }
    if (address >= RAM_START_ADDRESS && address < RAM_START_ADDRESS + this.sram.length) {
      this.sram32[(address - RAM_START_ADDRESS) >>> 2] = value;
      this.invalidateSramDecode(address, 4);
    } else if (address >= SIO_START_ADDRESS && address < SIO_START_ADDRESS + 0x10000000) {
      this.sio.writeUint32(address - SIO_START_ADDRESS, value, this.currentCore);
    } else if (this.isArmCore && address >= 0xe0020000 && address < 0xe0030000) {
      // NS PPB alias (TrustZone). Strip bit 17.
      this.ppb!.writeUint32ViaCore(address & 0xfffdffff & 0xffffff, value, this.currentCore);
    } else if (this.isArmCore && address >= PPB_START_ADDRESS && address < PPB_END_ADDRESS) {
      // ARMv8-M PPB (per-core NVIC/SCB/SysTick/MPU/SAU/FP).
      this.ppb!.writeUint32ViaCore(address & 0xffffff, value, this.currentCore);
    } else {
      const peripheral = this.findPeripheral(address);
      if (peripheral) {
        const atomicType = (address & 0x3000) >> 12;
        const offset = address & 0xfff;
        peripheral.writeUint32Atomic(offset, value, atomicType);
      } else if (address >= FLASH_START_ADDRESS && address < RAM_START_ADDRESS) {
        this.xipWrite(address);
        if (this.isPsramAddress(address)) {
          const off = address & (PSRAM_SIZE - 1);
          this.psram32[off >>> 2] = value;
          this.invalidatePsramDecode(off, 4);
        }
        return; // "XIP memory is read-only by default" (writes get downgraded to reads)
      } else if (address < this.bootromBytes) {
        return; // Bootrom is mask ROM — real hardware silently ignores writes to it.
      } else if (
        address >= DPRAM_START_ADDRESS &&
        address < DPRAM_START_ADDRESS + this.usbDPRAM.length
      ) {
        const offset = address - DPRAM_START_ADDRESS;
        this.usbDPRAMView.setUint32(offset, value, true);
        this.usbCtrl.DPRAMUpdated(offset, value);
      } else {
        const pc = this.core[this.currentCore]?.PC;
        throw Error(
          `${LOG_NAME} Write to invalid memory address: ${address.toString(16)} at PC=${
            pc !== undefined ? pc.toString(16) : 'unknown'
          } (core${this.currentCore})`
        );
      }
    }
  }

  writeUint8(address: Uint32, value: Uint32) {
    if (address >= RAM_START_ADDRESS && address < RAM_START_ADDRESS + this.sram.length) {
      this.sram[address - RAM_START_ADDRESS] = value;
      this.invalidateSramDecode(address, 1);
      return;
    }
    if (address >= FLASH_START_ADDRESS && address < RAM_START_ADDRESS) {
      this.xipWrite(address);
      if (this.isPsramAddress(address)) {
        const off = address & (PSRAM_SIZE - 1);
        this.psram[off] = value;
        this.invalidatePsramDecode(off, 1);
      }
      return;
    }

    const alignedAddress = (address & 0xfffffffc) >>> 0;
    const peripheral = this.findPeripheral(address);
    if (peripheral) {
      const shift = (address & 0x3) << 3;
      if (peripheral.byteAddressable()) {
        const offset = alignedAddress & 0x3fff;
        const originalValue = peripheral.readUint32(offset);
        peripheral.writeUint32(
          offset,
          (originalValue & ~(0xff << shift)) | ((value & 0xff) << shift)
        );
        return;
      }
      const atomicType = (alignedAddress & 0x3000) >> 12;
      const offset = alignedAddress & 0xfff;
      peripheral.writeNarrow(offset, value & 0xff, 1, atomicType);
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
      this.sram16[(address - RAM_START_ADDRESS) >>> 1] = value;
      this.invalidateSramDecode(address, 2);
      return;
    }
    if (address >= FLASH_START_ADDRESS && address < RAM_START_ADDRESS) {
      this.xipWrite(address);
      if (this.isPsramAddress(address)) {
        const off = address & (PSRAM_SIZE - 1);
        this.psram16[off >>> 1] = value;
        this.invalidatePsramDecode(off, 2);
      }
      return;
    }

    const alignedAddress = (address & 0xfffffffc) >>> 0;
    const peripheral = this.findPeripheral(address);
    if (peripheral) {
      const shift = (address & 0x3) << 3;
      if (peripheral.byteAddressable()) {
        const offset = alignedAddress & 0x3fff;
        const originalValue = peripheral.readUint32(offset);
        peripheral.writeUint32(
          offset,
          (originalValue & ~(0xffff << shift)) | ((value & 0xffff) << shift)
        );
        return;
      }
      const atomicType = (alignedAddress & 0x3000) >> 12;
      const offset = alignedAddress & 0xfff;
      peripheral.writeNarrow(offset, value & 0xffff, 2, atomicType);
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

  /**
   * The PIOs, SPIs, the ADC, the XIP stream reader, the QMI and the HSTX ask for what their FIFOs
   * have or need, and the SHA-256 core asks for a block until it gets one; PWM wraps are over once sent.
   */
  dma_restartRequests(dreq: number): number {
    if (dreq <= DREQChannel2350.DREQ_PIO2_RX3) return this.pio[dreq >>> 3].dmaRequests(dreq & 7);
    if (dreq <= DREQChannel2350.DREQ_SPI1_RX) {
      return this.spi[dreq <= DREQChannel2350.DREQ_SPI0_RX ? 0 : 1].restartRequests(dreq);
    }
    if (dreq === DREQChannel2350.DREQ_ADC) return this.adc.restartRequests();
    if (dreq === DREQChannel2350.DREQ_XIP_STREAM) return this.xipCtrl.streamRequests;
    if (dreq === DREQChannel2350.DREQ_XIP_QMITX) return this.xipQmi.txRequests;
    if (dreq === DREQChannel2350.DREQ_XIP_QMIRX) return this.xipQmi.rxRequests;
    if (dreq === DREQChannel2350.DREQ_HSTX) return this.hstx.requests;
    return dreq === DREQChannel2350.DREQ_SHA256 ? this.sha256.requests : 0;
  }

  get cycles(): Int53 {
    return this.core[0].getCycles();
  }

  gpioValues(start_index: number) {
    const { gpio } = this;
    let result = 0;
    const end_index = Math.min(start_index + 32, gpio.length);
    for (let gpioIndex = start_index; gpioIndex < end_index; gpioIndex++) {
      if (gpio[gpioIndex].inputValue) {
        result |= 1 << (gpioIndex - start_index);
      }
    }
    return result;
  }

  gpioRawOutputValue(index: number): boolean {
    const functionSelect = this.gpio[index].functionSelect;
    switch (functionSelect) {
      case FUNCTION_HSTX:
        return isHstxGpio(index) && this.hstx.getPinValue(index - HSTX_FIRST_GPIO);
      case FUNCTION_PWM:
        return this.pwm.getPinValue(index);
      case FUNCTION_SIO:
        return this.sio.getPinValue(index);
      case FUNCTION_PIO0:
        return this.pio[0].getPinValue(index);
      case FUNCTION_PIO1:
        return this.pio[1].getPinValue(index);
      case FUNCTION_PIO2:
        return this.pio[2].getPinValue(index);
      default:
        return false;
    }
  }

  gpioRawOutputEnable(index: number): boolean {
    const functionSelect = this.gpio[index].functionSelect;
    switch (functionSelect) {
      case FUNCTION_HSTX:
        return isHstxGpio(index);
      case FUNCTION_PWM:
        return this.pwm.getPinDirection(index);
      case FUNCTION_SIO:
        return this.sio.getOutputEnabled(index);
      case FUNCTION_PIO0:
        return this.pio[0].getPinOutputEnabled(index);
      case FUNCTION_PIO1:
        return this.pio[1].getPinOutputEnabled(index);
      case FUNCTION_PIO2:
        return this.pio[2].getPinOutputEnabled(index);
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
    // Use `this.core[i]`, not `this.core0`/`this.core1` — those are RISC-V-only
    // accessors that become dangerous concrete-pointer casts in the C build; on ARM
    // the array holds CortexM33Core, so calling CPU methods on them would corrupt memory.
    this.core[0].setInterrupt(irq, value);
    this.core[1].setInterrupt(irq, value);
  }

  setInterruptCore(irq: number, value: boolean, core: number) {
    this.core[core].setInterrupt(irq, value);
  }

  // Each core has its own GPIO interrupt enables: PROC0_INTS feeds core 0 and PROC1_INTS core 1.
  updateIOInterrupt() {
    let proc0 = false;
    let proc1 = false;
    for (const pin of this.gpio) {
      if (pin.rawInterrupt) {
        proc0 = true;
      }
      if (pin.proc1Interrupt) {
        proc1 = true;
      }
    }
    this.setInterruptCore(IRQ2350.IO_IRQ_BANK0, proc0, 0);
    this.setInterruptCore(IRQ2350.IO_IRQ_BANK0, proc1, 1);
  }

  // The hottest function in the emulator: one call per core0 instruction. Both
  // branches are the same three steps, but written against the concrete core type —
  // `core[]` is ICpuCore[], and every access through it costs an indirect vtable call
  // the C compiler can't devirtualize (`cycles` isn't even reachable through the fat
  // pointer, hence getCycles()). Narrowing once on the construction-fixed `isArmCore`
  // makes executeInstruction()/executeInstructionsUpTo() direct calls and `cycles` a
  // plain field read; the branch itself is perfectly predicted.
  stepCores() {
    if (this.isArmCore) {
      const core0 = this.armCore0;
      this.currentCore = 0;
      // Measured rather than executeInstruction()'s return value, so it includes XIP
      // stalls added through addCycles. (Done here, not inside the M33's
      // executeInstruction(): holding the start count across that function cost the C
      // build over 10% on both architectures.)
      const before = core0.cycles;
      core0.executeInstruction();
      this.currentCore = 1;
      // core0 doesn't execute again here, so its count is invariant for the catch-up.
      this.armCore1.executeInstructionsUpTo(core0.cycles);
      return core0.cycles - before;
    }
    const core0 = this.riscvCore0;
    this.currentCore = 0;
    const elapsed = core0.executeInstruction();
    this.currentCore = 1;
    this.riscvCore1.executeInstructionsUpTo(core0.cycles);
    return elapsed;
  }

  // The enabled state machines and those with a sticky pin write, and the PIOs owning them; rebuilt by
  // updatePioActiveLists() on every enable/disable.
  readonly pioActiveSms = new Array<StateMachine>(12);
  pioActiveSmCount = 0;
  readonly pioActivePios = new Array<RPPIO>(3);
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

  // Split from stepThings to keep the "no PIO running" path cheap.
  stepPios(cycles: number) {
    const pio0 = this.pio[0];
    const pio1 = this.pio[1];
    const pio2 = this.pio[2];
    pio0.irqDeferred = true;
    pio1.irqDeferred = true;
    pio2.irqDeferred = true;
    for (let cycle = 0; cycle < cycles; cycle++) {
      for (let i = 0; i < this.pioActiveSmCount; i++) {
        this.pioActiveSms[i].step();
      }
      for (let i = 0; i < this.pioActivePioCount; i++) {
        this.pioActivePios[i].checkChangedPins();
      }
      if (pio0.irqNext | pio1.irqNext | pio2.irqNext) {
        this.applyPioIrqs();
      }
    }
    pio0.irqDeferred = false;
    pio1.irqDeferred = false;
    pio2.irqDeferred = false;
    // A disabled machine's forced wait may have consumed a flag during the last update
    if (pio0.irqNext | pio1.irqNext | pio2.irqNext) {
      this.applyPioIrqs();
    }
  }

  private applyPioIrqs() {
    for (let i = 0; i < 3; i++) {
      if (this.pio[i].irqNext) this.pio[i].applyIrqNext();
    }
  }

  stepThings(cycles: number) {
    if (this.pioActiveSmCount) {
      this.stepPios(cycles);
    }
    // Float64, not plain `number`: nanos-per-cycle is fractional for any clkSys that
    // doesn't divide 1e9 (150MHz → 6.667), and int32_t would truncate it, running the
    // whole simulated clock fast in the C build only.
    const cycleNanos: Float64 = 1e9 / this.clkSys;
    this.xipChargeCores = false;
    this.clock.tick(cycles * cycleNanos);
    this.xipChargeCores = this.xipTiming;
    if (this.coreResetPending) {
      this.applyCoreResets();
    }
    if (this.watchdogResetPending) {
      this.watchdogReset();
    }
  }

  private applyCoreResets() {
    const cores = this.coreResetPending;
    this.coreResetPending = 0;
    for (let i = 0; i < 2; i++) {
      if (!(cores & (1 << i))) continue;
      const hold = this.psm.isCoreForcedOff(i);
      if (this.isArmCore) {
        (this.core[i] as CortexM33Core).warmReset(hold);
      } else {
        (this.core[i] as CPU).warmReset(hold);
      }
    }
  }

  private watchdogReset() {
    this.watchdogResetPending = false;
    this.logger.warn('WATCHDOG', 'Watchdog fired — resetting chip');
    this.reset();
    this.watchdog.resetAfterTrigger();
  }

  step() {
    this.stepThings(this.stepCores());
  }

  // A state is only valid for the core architecture it was taken on: the header says
  // which, so a RISC-V state is refused by an ARM chip and the other way round.
  private coreArchInState(): number {
    return this.isArmCore ? SAVE_STATE_ARCH_ARM : SAVE_STATE_ARCH_RISCV;
  }

  // Nothing is left out for either core architecture; savestate-coverage.spec.ts holds
  // the chip to that.
  getSerializationQuirks(): number {
    return SERIALIZATION_QUIRK_ENDIAN_DEPENDENT | SERIALIZATION_QUIRK_SINGLE_SESSION;
  }

  serializeSize(omit: number = 0): number {
    // Measured by a dry run rather than a formula, so it cannot drift from the layout.
    // An image that is not omitted counts as present even before anything has written
    // it, so the bound never grows later.
    const s = new SaveStateStream(true, true);
    s.flags =
      SAVE_STATE_FLAG_FLASH_WRITTEN |
      SAVE_STATE_FLAG_PSRAM_WRITTEN |
      (omit & SAVE_STATE_OMIT_FLASH ? 0 : SAVE_STATE_FLAG_FLASH) |
      (omit & SAVE_STATE_OMIT_PSRAM ? 0 : SAVE_STATE_FLAG_PSRAM);
    this.transferState(s);
    return (SAVE_STATE_HEADER_WORDS + s.pos) * 4;
  }

  // Flash and PSRAM are 24 MiB that firmware rarely writes, so a state carries an
  // image only once something has: until then leaving it out is exact, and makes the
  // state about 0.6 MiB. `omit` (SAVE_STATE_OMIT_*) leaves an image out even after it
  // has been written, on the caller's assurance that nothing will write it again:
  // unserialize() then refuses the state if something did.
  serialize(data: Uint8Array, size: number, omit: number = 0): boolean {
    const s = new SaveStateStream(true, false).attach(data, size);
    const flash = this.flashWritten
      ? SAVE_STATE_FLAG_FLASH_WRITTEN | (omit & SAVE_STATE_OMIT_FLASH ? 0 : SAVE_STATE_FLAG_FLASH)
      : 0;
    const psram = this.psramWritten
      ? SAVE_STATE_FLAG_PSRAM_WRITTEN | (omit & SAVE_STATE_OMIT_PSRAM ? 0 : SAVE_STATE_FLAG_PSRAM)
      : 0;
    writeSaveStateHeader(
      s,
      SAVE_STATE_CHIP_RP2350,
      this.coreArchInState(),
      flash | psram,
      this.flashChanges,
      this.psramChanges
    );
    this.transferState(s);
    s.finish();
    return s.ok;
  }

  unserialize(data: Uint8Array, size: number): boolean {
    const s = new SaveStateStream(false, false).attach(data, size);
    const totalWords = readSaveStateHeader(s, SAVE_STATE_CHIP_RP2350, this.coreArchInState());
    if (totalWords < 0 || !this.leftOutImagesStillHold(s)) {
      return false;
    }
    this.transferState(s);
    // The size announced in the header must be exactly what the body turned out to use.
    if (!s.ok || s.pos - SAVE_STATE_HEADER_WORDS !== totalWords) {
      return false;
    }
    this.flashWritten = (s.flags & SAVE_STATE_FLAG_FLASH_WRITTEN) !== 0;
    this.psramWritten = (s.flags & SAVE_STATE_FLAG_PSRAM_WRITTEN) !== 0;
    this.flashChanges = s.flashChanges;
    this.psramChanges = s.psramChanges;
    // Decode caches are keyed on memory content, so only an image the state rewrote
    // needs its cache dropped: one left out still matches it. (Clearing all three is
    // 96 MiB, most of a restore's cost.) The PIO active lists are derived from the
    // state machines' enable bits.
    this.sramDecode.fill(0);
    if (s.flags & SAVE_STATE_FLAG_FLASH) {
      this.flashDecode.fill(0);
    }
    if (s.flags & SAVE_STATE_FLAG_PSRAM) {
      this.psramDecode.fill(0);
    }
    this.updatePioActiveLists();
    this.usbCtrl.hostStateRestored();
    return true;
  }

  // An image the state left out is left alone by unserialize(). That is exact only
  // while nothing has written it since the snapshot: the header carries each image's
  // change count for this check, before anything is restored.
  private leftOutImagesStillHold(s: SaveStateStream): boolean {
    if (!(s.flags & SAVE_STATE_FLAG_FLASH) && s.flashChanges !== this.flashChanges) {
      return false;
    }
    if (!(s.flags & SAVE_STATE_FLAG_PSRAM) && s.psramChanges !== this.psramChanges) {
      return false;
    }
    return true;
  }

  // Order defines the state layout: append new sections at the end, before the
  // memory images. Everything mutable is saved except construction wiring, host
  // hooks and the two derived caches rebuilt above (savestate-coverage.spec.ts checks).
  transferState(s: SaveStateStream) {
    this.clkSys = s.i32(this.clkSys);
    this.clkPeri = s.i32(this.clkPeri);
    this.currentCore = s.i32(this.currentCore);
    this.clock.transferState(s);
    // Concrete accessors, not this.core[i]: cts2c cannot emit an interface method
    // that takes a class-typed parameter, so transferState() is not on ICpuCore.
    if (this.isArmCore) {
      this.ppb!.transferState(s);
      this.armCore0.transferState(s);
      this.armCore1.transferState(s);
    } else {
      this.riscvCore0.transferState(s);
      this.riscvCore1.transferState(s);
    }
    this.sio.transferState(s);
    this.otp.transferState(s);
    this.watchdog.transferState(s);
    this.uart[0].transferState(s);
    this.uart[1].transferState(s);
    this.i2c[0].transferState(s);
    this.i2c[1].transferState(s);
    this.pwm.transferState(s);
    this.adc.transferState(s);
    for (let i = 0; i < 48; i++) {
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
    this.ioQspi.transferState(s);
    this.xipQmi.transferState(s);
    this.timer0.transferState(s);
    this.timer1.transferState(s);
    this.clocks.transferState(s);
    this.psm.transferState(s);
    this.resets.transferState(s);
    this.padsBank0.transferState(s);
    this.padsQspi.transferState(s);
    this.pllSys.transferState(s);
    this.bootRam.transferState(s);
    this.trng.transferState(s);
    this.sha256.transferState(s);
    this.powman.transferState(s);
    this.pllUsb.transferState(s);
    this.xipCtrl.transferState(s);
    this.hstx.transferState(s);
    // Explicit lengths: typed-array length is erased in C.
    s.u32array(this.sram32, SRAM_SIZE / 4);
    s.u8array(this.usbDPRAM, 4 * KB);
    if (s.flags & SAVE_STATE_FLAG_FLASH) {
      s.u32array(this.flash32, FLASH_SIZE / 4);
    }
    if (s.flags & SAVE_STATE_FLAG_PSRAM) {
      s.u32array(this.psram32, PSRAM_SIZE / 4);
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-empty-function
  stop() {}
  // eslint-disable-next-line @typescript-eslint/no-empty-function
  execute() {}
}
