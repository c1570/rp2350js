import type { RP2350 } from './rp2350';
import { AlarmCallback, IAlarm } from './clock/clock';
import { RPSIOCore } from './sio-core';
import { FIFO } from './utils/fifo';
import { Float64, Uint32 } from './utils/types';
import { SaveStateStream } from './utils/save-state';
import { IRQ2350 } from './irq_rp2350';

const CPUID = 0x000;

// RISC-V platform timer (mtime/mtimecmp), memory-mapped via SIO. mtime is
// shared between cores; mtimecmp/mtimecmph are core-local (RP2350 datasheet
// / hardware_regs/sio.h). The interrupt (SIO_IRQ_MTIMECMP) is asserted
// whenever mtime >= mtimecmp, and is what tud_task()'s scheduling loop (and
// other periodic bare-metal polling) relies on to wake from `wfi`.
const RISCV_SOFTIRQ = 0x1a0;
const MTIME_CTRL = 0x1a4;
const MTIME = 0x1b0;
const MTIMEH = 0x1b4;
const MTIMECMP = 0x1b8;
const MTIMECMPH = 0x1bc;
const MTIME_CTRL_EN = 1 << 0;
const MTIME_CTRL_FULLSPEED = 1 << 1;
const MTIME_FREQUENCY = 1_000_000; // 1 MHz tick rate (functional approximation)
const MTIME_NANOS_PER_TICK: Float64 = 1e9 / MTIME_FREQUENCY;
// System clock cycles between mtime reaching mtimecmp and the interrupt line rising (a wfi
// wakes this many cycles after the crossing on an RP2350A).
const MTIMECMP_SYNC_CYCLES = 4;
const TWO32: Float64 = 0x100000000;
// Beyond this many ticks a compare value is unreachable in practice (and no longer exact as a double).
const MTIME_MAX_SCHEDULABLE_TICKS: Float64 = 9007199254740992; // 2**53

// GPIO
const GPIO_IN = 0x004; // Input value for GPIO pins
const GPIO_HI_IN = 0x008; // Input value for QSPI pins

const GPIO_OUT = 0x010; // GPIO output value
const GPIO_OUT_SET = 0x018; // GPIO output value set
const GPIO_OUT_CLR = 0x020; // GPIO output value clear
const GPIO_OUT_XOR = 0x028; // GPIO output value XOR
const GPIO_OE = 0x030; // GPIO output enable
const GPIO_OE_SET = 0x038; // GPIO output enable set
const GPIO_OE_CLR = 0x040; // GPIO output enable clear
const GPIO_OE_XOR = 0x048; // GPIO output enable XOR

const GPIO_HI_OUT = 0x014; // GPIO32..47, QSPI, USB output value
const GPIO_HI_OUT_SET = 0x01c; // GPIO32..47, QSPI, USB output value set
const GPIO_HI_OUT_CLR = 0x024; // GPIO32..47, QSPI, USB output value clear
const GPIO_HI_OUT_XOR = 0x02c; // GPIO32..47, QSPI, USB output value XOR
const GPIO_HI_OE = 0x034; // GPIO32..47, QSPI, USB output enable
const GPIO_HI_OE_SET = 0x03c; // GPIO32..47, QSPI, USB output enable set
const GPIO_HI_OE_CLR = 0x044; // GPIO32..47, QSPI, USB output enable clear
const GPIO_HI_OE_XOR = 0x04c; // GPIO32..47, QSPI, USB output enable XOR

const GPIO_LO_MASK = 0xffffffff; // GPIO0..31
const GPIO_MASK = 0x3fffffff;

// Doorbells: eight flags per core and security bank. A core posts to the other core
// through OUT_SET/OUT_CLR (reads return the flags currently posted to the other core),
// and sees and acknowledges its own flags through IN_SET/IN_CLR. A core's secure bank
// raises SIO_IRQ_BELL and its non-secure bank (SIO_NS, 0xd0020000) SIO_IRQ_BELL_NS
// while any flag is set.
const DOORBELL_OUT_SET = 0x180;
const DOORBELL_OUT_CLR = 0x184;
const DOORBELL_IN_SET = 0x188;
const DOORBELL_IN_CLR = 0x18c;
const DOORBELL_MASK = 0xff;
const SIO_NS_OFFSET = 0x20000;
const SIO_NS_END = 0x20200;

//SPINLOCK
const SPINLOCK_ST = 0x5c;
const SPINLOCK0 = 0x100;
const SPINLOCK31 = 0x17c;

/** Fires the per-core mtimecmp interrupt; a dedicated class (rather than RP2350SIO
 * implementing AlarmCallback itself) since there are two per-core alarms. */
class MtimecmpAlarmCallback implements AlarmCallback {
  constructor(private readonly sio: RP2350SIO, private readonly core: number) {}

  fire() {
    this.sio.mtimecmpReached(this.core);
  }
}

export class RP2350SIO {
  gpioValue = 0;
  gpioOutputEnable = 0;
  gpioHiValue = 0;
  gpioHiOutputEnable = 0;
  spinLock = 0;
  readonly sioCore: [RPSIOCore, RPSIOCore];

  // mtime: shared free-running 64-bit counter, derived from the simulation clock:
  // mtime = mtimeBaseValue + whole ticks since mtimeBaseNanos (while enabled).
  // mtimecmp/mtimecmph are core-local per the datasheet.
  private mtimeBaseValue: Float64 = 0;
  private mtimeBaseNanos: Float64 = 0;
  private mtimeEnabled = true;
  // Length of one mtime tick, in nanoseconds: 1000 at 1 MHz, or 1e9/clkSys
  // when MTIME_CTRL.FULLSPEED runs the timer directly from the system clock.
  private mtimeNanosPerTick: Float64 = MTIME_NANOS_PER_TICK;
  private mtimeCtrl = 0x0000000d; // reset value: DBGPAUSE_CORE1/0=1, FULLSPEED=0, EN=1
  // Two fields rather than a tuple: cts2c cannot build an array literal of interface values.
  private readonly mtimecmpAlarm0: IAlarm;
  private readonly mtimecmpAlarm1: IAlarm;
  // Uint32 (not number): cts2c infers number[] as int32_t[], so a compare with
  // bit 31 set (or the 0xffffffff reset value) became negative in the C build
  // and made mtimecmp look already-reached — an MTIP interrupt storm.
  private readonly mtimecmpLow: [Uint32, Uint32] = [0xffffffff, 0xffffffff];
  // The datasheet resets mtimecmph to 0xffffffff too; 0 keeps lo-only writes working and
  // the compare value (0xffffffff ticks, ~71 minutes) is just as unreachable in practice.
  private readonly mtimecmpHigh: [Uint32, Uint32] = [0, 0];
  // RISCV_SOFTIRQ flags (MIP.MSIP) of each core.
  private readonly softIrq: [boolean, boolean] = [false, false];
  // Doorbell IN flags, indexed bank * 2 + core (bank 0 secure, 1 non-secure).
  private readonly bellIn: [Uint32, Uint32, Uint32, Uint32] = [0, 0, 0, 0];
  // Fields rather than constructor locals so transferState() can save each FIFO
  // exactly once: both cores share them (one core's rx is the other's tx).
  private readonly rxFIFO = new FIFO(8);
  private readonly txFIFO = new FIFO(8);

  constructor(
    private readonly rpchip: RP2350,
    readonly sio_proc0_irq: number,
    readonly sio_proc1_irq: number,
    readonly sio_mtimecmp_irq: number = sio_proc0_irq
  ) {
    this.sioCore = [
      new RPSIOCore(rpchip, this.rxFIFO, this.txFIFO, sio_proc0_irq, sio_proc1_irq, 0, 1),
      new RPSIOCore(rpchip, this.txFIFO, this.rxFIFO, sio_proc1_irq, sio_proc0_irq, 1, 0),
    ];

    this.mtimecmpAlarm0 = rpchip.clock.createAlarm(new MtimecmpAlarmCallback(this, 0));
    this.mtimecmpAlarm1 = rpchip.clock.createAlarm(new MtimecmpAlarmCallback(this, 1));
  }

  transferState(s: SaveStateStream) {
    this.gpioValue = s.i32(this.gpioValue);
    this.gpioOutputEnable = s.i32(this.gpioOutputEnable);
    this.gpioHiValue = s.i32(this.gpioHiValue);
    this.gpioHiOutputEnable = s.i32(this.gpioHiOutputEnable);
    this.spinLock = s.i32(this.spinLock);
    this.sioCore[0].transferState(s);
    this.sioCore[1].transferState(s);
    this.rxFIFO.transferState(s);
    this.txFIFO.transferState(s);
    this.softIrq[0] = s.bool(this.softIrq[0]);
    this.softIrq[1] = s.bool(this.softIrq[1]);
    for (let i = 0; i < 4; i++) {
      this.bellIn[i] = s.u32(this.bellIn[i]);
    }
    this.mtimeBaseValue = s.f64(this.mtimeBaseValue);
    this.mtimeBaseNanos = s.f64(this.mtimeBaseNanos);
    this.mtimeEnabled = s.bool(this.mtimeEnabled);
    this.mtimeNanosPerTick = s.f64(this.mtimeNanosPerTick);
    this.mtimeCtrl = s.i32(this.mtimeCtrl);
    this.mtimecmpLow[0] = s.u32(this.mtimecmpLow[0]);
    this.mtimecmpLow[1] = s.u32(this.mtimecmpLow[1]);
    this.mtimecmpHigh[0] = s.u32(this.mtimecmpHigh[0]);
    this.mtimecmpHigh[1] = s.u32(this.mtimecmpHigh[1]);
  }

  private mtimecmpAlarm(cpuCore: number): IAlarm {
    return cpuCore === 0 ? this.mtimecmpAlarm0 : this.mtimecmpAlarm1;
  }

  private mtimeNow(): Float64 {
    if (!this.mtimeEnabled) {
      return this.mtimeBaseValue;
    }
    const elapsed: Float64 = this.rpchip.clock.nanos - this.mtimeBaseNanos;
    return this.mtimeBaseValue + Math.floor(elapsed / this.mtimeNanosPerTick);
  }

  private setMtime(value: Float64) {
    this.mtimeBaseValue = value;
    this.mtimeBaseNanos = this.rpchip.clock.nanos;
    this.updateMtimecmp(0);
    this.updateMtimecmp(1);
  }

  private mtimecmpValue(cpuCore: number): Float64 {
    // The explicit >>> 0 keeps the halves unsigned even if a caller/transpile
    // path narrows them to int32_t.
    return (this.mtimecmpHigh[cpuCore] >>> 0) * TWO32 + (this.mtimecmpLow[cpuCore] >>> 0);
  }

  /** Alarm callback: mtime has reached this core's mtimecmp. */
  mtimecmpReached(cpuCore: number) {
    this.rpchip.setInterruptCore(this.sio_mtimecmp_irq, true, cpuCore);
    this.rpchip.core[cpuCore].setTimerInterrupt(true);
  }

  /** Re-evaluates the level-sensitive mtime >= mtimecmp condition for a core and
   * schedules the crossing. Called whenever mtime, mtimecmp or MTIME_CTRL change
   * (writing mtimecmp is how firmware acknowledges and reschedules the tick). */
  private updateMtimecmp(cpuCore: number) {
    const alarm = this.mtimecmpAlarm(cpuCore);
    alarm.cancel();
    const compare = this.mtimecmpValue(cpuCore);
    const reached = this.mtimeNow() >= compare;
    this.rpchip.setInterruptCore(this.sio_mtimecmp_irq, reached, cpuCore);
    this.rpchip.core[cpuCore].setTimerInterrupt(reached);
    if (
      !reached &&
      this.mtimeEnabled &&
      compare - this.mtimeBaseValue < MTIME_MAX_SCHEDULABLE_TICKS
    ) {
      const sinceBase: Float64 = this.rpchip.clock.nanos - this.mtimeBaseNanos;
      const delta: Float64 = (compare - this.mtimeBaseValue) * this.mtimeNanosPerTick - sinceBase;
      alarm.schedule(delta + (MTIMECMP_SYNC_CYCLES * 1e9) / this.rpchip.clkSys);
    }
  }

  private updateDoorbellIrq(bank: number, cpuCore: number) {
    const irq = bank === 0 ? IRQ2350.SIO_IRQ_BELL : IRQ2350.SIO_IRQ_BELL_NS;
    this.rpchip.setInterruptCore(irq, this.bellIn[bank * 2 + cpuCore] !== 0, cpuCore);
  }

  /** Returns the doorbell register value, or -1 when offset is not a doorbell register. */
  private readDoorbell(offset: number, cpuCore: number, bank: number): number {
    switch (offset) {
      case DOORBELL_OUT_SET:
      case DOORBELL_OUT_CLR:
        return this.bellIn[bank * 2 + (1 - cpuCore)];
      case DOORBELL_IN_SET:
      case DOORBELL_IN_CLR:
        return this.bellIn[bank * 2 + cpuCore];
    }
    return -1;
  }

  private writeDoorbell(offset: number, value: number, cpuCore: number, bank: number): boolean {
    const bits = value & DOORBELL_MASK;
    let target = cpuCore;
    switch (offset) {
      case DOORBELL_OUT_SET:
        target = 1 - cpuCore;
        this.bellIn[bank * 2 + target] |= bits;
        break;
      case DOORBELL_OUT_CLR:
        target = 1 - cpuCore;
        this.bellIn[bank * 2 + target] &= ~bits;
        break;
      case DOORBELL_IN_SET:
        this.bellIn[bank * 2 + target] |= bits;
        break;
      case DOORBELL_IN_CLR:
        this.bellIn[bank * 2 + target] &= ~bits;
        break;
      default:
        return false;
    }
    this.updateDoorbellIrq(bank, target);
    return true;
  }

  readUint32(offset: number, cpuCore: number): number {
    if (offset >= SIO_NS_OFFSET && offset < SIO_NS_END) {
      // Only the doorbells are modelled in the non-secure SIO window.
      const nsValue = this.readDoorbell(offset - SIO_NS_OFFSET, cpuCore, 1);
      return nsValue < 0 ? 0 : nsValue;
    }
    const bellValue = this.readDoorbell(offset, cpuCore, 0);
    if (bellValue >= 0) {
      return bellValue;
    }
    if (offset >= SPINLOCK0 && offset <= SPINLOCK31) {
      const bitIndexMask = 1 << ((offset - SPINLOCK0) / 4);
      if (this.spinLock & bitIndexMask) {
        return 0;
      } else {
        this.spinLock |= bitIndexMask;
        return bitIndexMask;
      }
    }
    switch (offset) {
      case GPIO_IN:
        return this.rpchip.gpioValues(0);
      case GPIO_HI_IN: {
        // RP2350: QSPI pins at bits 31:26, GPIO32+ at bits 25:0.
        // QSPI_SCLK=bit31, QSPI_SS=bit27, QSPI_SD0=bit28, QSPI_SD1=bit29.
        const { qspi } = this.rpchip;
        let result = 0;
        for (let qspiIndex = 0; qspiIndex < qspi.length; qspiIndex++) {
          if (qspi[qspiIndex].inputValue) {
            result |= 1 << qspiIndex;
          }
        }
        result <<= 26;
        result |= this.rpchip.gpioValues(32);
        return result;
      }
      case GPIO_OUT:
        return this.gpioValue >>> 0;
      case GPIO_OE:
        return this.gpioOutputEnable >>> 0;
      case GPIO_HI_OUT:
        return this.gpioHiValue;
      case GPIO_HI_OE:
        return this.gpioHiOutputEnable;
      case GPIO_OUT_SET:
      case GPIO_OUT_CLR:
      case GPIO_OUT_XOR:
      case GPIO_OE_SET:
      case GPIO_OE_CLR:
      case GPIO_OE_XOR:
      case GPIO_HI_OUT_SET:
      case GPIO_HI_OUT_CLR:
      case GPIO_HI_OUT_XOR:
      case GPIO_HI_OE_SET:
      case GPIO_HI_OE_CLR:
      case GPIO_HI_OE_XOR:
        return 0; // TODO verify with silicone
      case CPUID:
        return cpuCore;
      case SPINLOCK_ST:
        return this.spinLock;
      case RISCV_SOFTIRQ:
        // Each core's flag reads back in both its SET bit and its CLR bit.
        return (this.softIrq[0] ? 0x101 : 0) | (this.softIrq[1] ? 0x202 : 0);
      case MTIME_CTRL:
        return this.mtimeCtrl;
      case MTIME:
        return Math.floor(this.mtimeNow()) % TWO32 >>> 0;
      case MTIMEH:
        return Math.floor(this.mtimeNow() / TWO32) >>> 0;
      case MTIMECMP:
        return this.mtimecmpLow[cpuCore];
      case MTIMECMPH:
        return this.mtimecmpHigh[cpuCore];
    }
    // Divider, Interpolator, FIFO get handled per core in sio-core
    return this.sioCore[cpuCore].readUint32(offset);
  }

  writeUint32(offset: number, value: number, cpuCore: number) {
    if (offset >= SIO_NS_OFFSET && offset < SIO_NS_END) {
      this.writeDoorbell(offset - SIO_NS_OFFSET, value, cpuCore, 1);
      return;
    }
    if (this.writeDoorbell(offset, value, cpuCore, 0)) {
      return;
    }
    if (offset >= SPINLOCK0 && offset <= SPINLOCK31) {
      const bitIndexMask = ~(1 << ((offset - SPINLOCK0) / 4));
      this.spinLock &= bitIndexMask;
      return;
    }
    const prevGpioValue = this.gpioValue;
    const prevGpioOutputEnable = this.gpioOutputEnable;
    const prevGpioHiValue = this.gpioHiValue;
    const prevGpioHiOutputEnable = this.gpioHiOutputEnable;
    switch (offset) {
      case GPIO_OUT:
        this.gpioValue = value & GPIO_LO_MASK;
        break;
      case GPIO_OUT_SET:
        this.gpioValue |= value & GPIO_LO_MASK;
        break;
      case GPIO_OUT_CLR:
        this.gpioValue &= ~value;
        break;
      case GPIO_OUT_XOR:
        this.gpioValue ^= value & GPIO_LO_MASK;
        break;
      case GPIO_OE:
        this.gpioOutputEnable = value & GPIO_LO_MASK;
        break;
      case GPIO_OE_SET:
        this.gpioOutputEnable |= value & GPIO_LO_MASK;
        break;
      case GPIO_OE_CLR:
        this.gpioOutputEnable &= ~value;
        break;
      case GPIO_OE_XOR:
        this.gpioOutputEnable ^= value & GPIO_LO_MASK;
        break;
      case GPIO_HI_OUT:
        this.gpioHiValue = value & GPIO_MASK;
        break;
      case GPIO_HI_OUT_SET:
        this.gpioHiValue |= value & GPIO_MASK;
        break;
      case GPIO_HI_OUT_CLR:
        this.gpioHiValue &= ~value;
        break;
      case GPIO_HI_OUT_XOR:
        this.gpioHiValue ^= value & GPIO_MASK;
        break;
      case GPIO_HI_OE:
        this.gpioHiOutputEnable = value & GPIO_MASK;
        break;
      case GPIO_HI_OE_SET:
        this.gpioHiOutputEnable |= value & GPIO_MASK;
        break;
      case GPIO_HI_OE_CLR:
        this.gpioHiOutputEnable &= ~value;
        break;
      case GPIO_HI_OE_XOR:
        this.gpioHiOutputEnable ^= value & GPIO_MASK;
        break;
      case RISCV_SOFTIRQ: {
        // Set and clear bits of both cores; a flag set and cleared by the same write is set.
        for (let core = 0; core < 2; core++) {
          if (value & (0x100 << core)) this.softIrq[core] = false;
          if (value & (1 << core)) this.softIrq[core] = true;
          this.rpchip.core[core].setSoftwareInterrupt(this.softIrq[core]);
        }
        break;
      }
      case MTIME_CTRL: {
        const timingMask = MTIME_CTRL_EN | MTIME_CTRL_FULLSPEED;
        const timingChanged = (value & timingMask) !== (this.mtimeCtrl & timingMask);
        this.mtimeCtrl = value;
        // Redundant writes (or DBGPAUSE-only changes) must not cancel and
        // reschedule both mtimecmp alarms — some firmware does this in a loop.
        if (!timingChanged) {
          break;
        }
        const enable = !!(value & MTIME_CTRL_EN);
        // Rebase so the count is continuous across the enable change.
        this.mtimeBaseValue = this.mtimeNow();
        this.mtimeBaseNanos = this.rpchip.clock.nanos;
        this.mtimeEnabled = enable;
        // FULLSPEED runs mtime from the system clock instead of the 1 MHz
        // system-level timer tick. The rebase above captured the count at the
        // old rate, so changing the tick length here leaves mtime continuous.
        this.mtimeNanosPerTick =
          value & MTIME_CTRL_FULLSPEED ? 1e9 / this.rpchip.clkSys : MTIME_NANOS_PER_TICK;
        this.updateMtimecmp(0);
        this.updateMtimecmp(1);
        break;
      }
      case MTIME:
        this.setMtime(Math.floor(this.mtimeNow() / TWO32) * TWO32 + (value >>> 0));
        break;
      case MTIMEH:
        this.setMtime((value >>> 0) * TWO32 + (Math.floor(this.mtimeNow()) % TWO32));
        break;
      case MTIMECMPH:
        this.mtimecmpHigh[cpuCore] = value >>> 0;
        this.updateMtimecmp(cpuCore);
        break;
      case MTIMECMP:
        this.mtimecmpLow[cpuCore] = value >>> 0;
        this.updateMtimecmp(cpuCore);
        break;
      default:
        // Divider, Interpolator, FIFO get handled per core in sio-core
        this.sioCore[cpuCore].writeUint32(offset, value);
    }

    let pinsToUpdate =
      (this.gpioValue ^ prevGpioValue) | (this.gpioOutputEnable ^ prevGpioOutputEnable);
    const { gpio } = this.rpchip;
    if (pinsToUpdate) {
      for (let gpioIndex = 0; gpioIndex < 32; gpioIndex++) {
        if (pinsToUpdate & (1 << gpioIndex)) {
          gpio[gpioIndex].checkForUpdates();
        }
      }
    }

    pinsToUpdate =
      (this.gpioHiValue ^ prevGpioHiValue) | (this.gpioHiOutputEnable ^ prevGpioHiOutputEnable);
    if (pinsToUpdate) {
      for (let gpioIndex = 32; gpioIndex < gpio.length; gpioIndex++) {
        if (pinsToUpdate & (1 << (gpioIndex - 32))) {
          gpio[gpioIndex].checkForUpdates();
        }
      }
    }
    //TODO qspi pins
  }

  getPinValue(index: number) {
    if (index < 32) {
      return !!(this.gpioValue & (1 << index));
    } else if (index < 48) {
      return !!(this.gpioHiValue & (1 << (index - 32)));
    }
    //TODO qspi pins
    return false;
  }

  getOutputEnabled(index: number) {
    if (index < 32) {
      return !!(this.gpioOutputEnable & (1 << index));
    } else if (index < 48) {
      return !!(this.gpioHiOutputEnable & (1 << (index - 32)));
    }
    //TODO qspi pins
    return false;
  }
}
