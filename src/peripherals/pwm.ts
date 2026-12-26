import { AlarmCallback } from '../clock/clock';
import { SimulationClock } from '../clock/simulation-clock';
import { IRPChip } from '../rpchip';
import { Timer32, Timer32PeriodicAlarm, TimerMode } from '../utils/timer32';
import { BasePeripheral, Peripheral } from './peripheral';
import { Float64, Uint32 } from '../utils/types';
import { SaveStateStream } from '../utils/save-state';

/** Control and status register */
const CHn_CSR = 0x00;
/**
 * INT and FRAC form a fixed-point fractional number.
 * Counting rate is system clock frequency divided by this number.
 * Fractional division uses simple 1st-order sigma-delta.
 */
const CHn_DIV = 0x04;
/** Direct access to the PWM counter */
const CHn_CTR = 0x08;
/** Counter compare values */
const CHn_CC = 0x0c;
/** Counter wrap value */
const CHn_TOP = 0x10;

// The registers after the channels sit at the same distances from EN on both chips:
// EN aliases the CSR_EN bits of all channels (to enable or disable several at once), then
// INTR (raw interrupts) and INTE/INTF/INTS (enable, force, status after masking and forcing)
// for IRQ 0 and, on the RP2350 only, for IRQ 1.
const EN_RP2040 = 0xa0; // 8 channels
const EN_RP2350 = 0xf0; // 12 channels
const INTR_FROM_EN = 0x04;
const INTE_FROM_EN = 0x08;
const INTF_FROM_EN = 0x0c;
const INTS_FROM_EN = 0x10;
const INTE1_FROM_EN = 0x14;
const INTF1_FROM_EN = 0x18;
const INTS1_FROM_EN = 0x1c;

/* CHn_CSR bits */
const CSR_PH_ADV = 1 << 7;
const CSR_PH_RET = 1 << 6;
const CSR_DIVMODE_SHIFT = 4;
const CSR_DIVMODE_MASK = 0x3;
const CSR_B_INV = 1 << 3;
const CSR_A_INV = 1 << 2;
const CSR_PH_CORRECT = 1 << 1;
const CSR_EN = 1 << 0;

enum PWMDivMode {
  FreeRunning,
  BGated,
  BRisingEdge,
  BFallingEdge,
}

class PWMChannelAAlarmCallback implements AlarmCallback {
  constructor(private readonly channel: PWMChannel) {}
  fire() {
    this.channel.setA(this.channel.outputAfterCrossing(this.channel.alarmA.target));
  }
}

class PWMChannelBAlarmCallback implements AlarmCallback {
  constructor(private readonly channel: PWMChannel) {}
  fire() {
    this.channel.setB(this.channel.outputAfterCrossing(this.channel.alarmB.target));
  }
}

class PWMChannelBottomAlarmCallback implements AlarmCallback {
  constructor(private readonly channel: PWMChannel) {}
  fire() {
    this.channel.wrap();
  }
}

class PWMChannel {
  readonly timer = new Timer32(`PWM_Ch${this.index}_timer`, this.clock, this.pwm.clockFreq);
  readonly alarmA = new Timer32PeriodicAlarm(
    `PWM_Ch${this.index}_alarmA`,
    this.timer,
    new PWMChannelAAlarmCallback(this)
  );
  readonly alarmB = new Timer32PeriodicAlarm(
    `PWM_Ch${this.index}_alarmB`,
    this.timer,
    new PWMChannelBAlarmCallback(this)
  );
  readonly alarmBottom = new Timer32PeriodicAlarm(
    `PWM_Ch${this.index}_alarmBottom`,
    this.timer,
    new PWMChannelBottomAlarmCallback(this)
  );

  csr: number = 0;
  div: number = 0;
  cc: number = 0;
  top: number = 0;
  lastBValue = false;
  countingUp = true;
  ccUpdated = false;
  topUpdated = false;
  tickCounter: Float64 = 0;
  divMode = PWMDivMode.FreeRunning;

  // GPIO pin indices: Table 525. Mapping of PWM channels to GPIO pins on RP2040
  // On the RP2350, channels 0-7 also drive pins 16-31 and channels 8-11 drive pins 32-47.
  readonly pinA1 = this.index < 8 ? this.index * 2 : 32 + (this.index - 8) * 2;
  readonly pinB1 = this.pinA1 + 1;
  readonly pinA2 =
    this.pwm.sliceCount > 8 || this.index < 7 ? this.pinA1 + (this.index < 8 ? 16 : 8) : -1;
  readonly pinB2 = this.pinA2 >= 0 ? this.pinA2 + 1 : -1;

  constructor(private pwm: RPPWM, readonly clock: SimulationClock, readonly index: number) {
    this.alarmA.enable = true;
    this.alarmB.enable = true;
    this.alarmBottom.enable = true;
  }

  readRegister(offset: number) {
    switch (offset) {
      case CHn_CSR:
        return this.csr;
      case CHn_DIV:
        return this.div;
      case CHn_CTR:
        return this.timer.counter;
      case CHn_CC:
        return this.cc;
      case CHn_TOP:
        return this.top;
    }
    /* Shouldn't get here */
    return 0;
  }

  writeRegister(offset: number, value: number) {
    switch (offset) {
      case CHn_CSR: {
        const starting = (value & CSR_EN) !== 0 && !(this.csr & CSR_EN);
        if (starting) {
          this.updateDoubleBuffered();
        }
        this.csr = value & ~(CSR_PH_ADV | CSR_PH_RET);
        if (this.csr & CSR_PH_ADV) {
          this.timer.advance(1);
        }
        if (this.csr & CSR_PH_RET) {
          this.timer.advance(-1);
        }
        this.divMode = (this.csr >> CSR_DIVMODE_SHIFT) & CSR_DIVMODE_MASK;
        this.setBDirection(this.divMode === PWMDivMode.FreeRunning);
        this.updateEnable();
        this.lastBValue = this.gpioBValue;
        this.timer.mode = value & CSR_PH_CORRECT ? TimerMode.ZigZag : TimerMode.Increment;
        if (starting) {
          this.syncOutputs();
        }
        break;
      }
      case CHn_DIV: {
        this.div = value & 0x000f_ffff;
        const intValue = (value >> 4) & 0xff;
        const fracValue = value & 0xf;
        // Measured on an RP2350A: an integer part of 0 means 256, and with a fraction the
        // divider is 16 * fraction counts shorter (256 + fraction / 16 - 16 * fraction)
        let prescaler: Float64 = 256;
        if (intValue) {
          prescaler = intValue + fracValue / 16;
        } else if (fracValue) {
          prescaler = 256 + fracValue / 16 - 16 * fracValue;
        }
        this.timer.prescaler = prescaler;
        // Setting the prescaler starts the timer; a stopped slice must stay stopped
        this.updateEnable();
        break;
      }
      case CHn_CTR:
        this.timer.set(value & 0xffff);
        break;
      case CHn_CC:
        this.cc = value;
        this.ccUpdated = true;
        break;
      case CHn_TOP:
        this.top = value & 0xffff;
        this.topUpdated = true;
        break;
    }
  }

  reset() {
    this.writeRegister(CHn_CSR, 0);
    this.writeRegister(CHn_DIV, 0x01 << 4);
    this.writeRegister(CHn_CTR, 0);
    this.writeRegister(CHn_CC, 0);
    this.writeRegister(CHn_TOP, 0xffff);
    this.countingUp = true;
    this.timer.enable = false;
    this.timer.reset();
  }

  private updateDoubleBuffered() {
    if (this.ccUpdated) {
      this.alarmB.target = this.cc >>> 16;
      this.alarmA.target = this.cc & 0xffff;
      this.ccUpdated = false;
    }
    if (this.topUpdated) {
      this.timer.top = this.top;
      this.topUpdated = false;
    }
  }

  wrap() {
    this.pwm.channelInterrupt(this.index);
    this.updateDoubleBuffered();
    this.setA(this.alarmA.target > 0);
    this.setB(this.alarmB.target > 0);
  }

  /**
   * The output level once the counter has crossed `target`: free-running outputs go low
   * there; phase-correct ones go low on the way up and high again on the way down (and
   * stay low for a target of 0).
   */
  outputAfterCrossing(target: number): boolean {
    if (!(this.csr & CSR_PH_CORRECT)) {
      return false;
    }
    return this.timer.rawCounter > this.timer.top && target > 0;
  }

  setA(value: boolean) {
    if (this.csr & CSR_A_INV) {
      value = !value;
    }
    this.pwm.gpioSet(this.pinA1, value);
    if (this.pinA2 >= 0) {
      this.pwm.gpioSet(this.pinA2, value);
    }
  }

  setB(value: boolean) {
    if (this.csr & CSR_B_INV) {
      value = !value;
    }
    this.pwm.gpioSet(this.pinB1, value);
    if (this.pinB2 >= 0) {
      this.pwm.gpioSet(this.pinB2, value);
    }
  }

  get gpioBValue() {
    return (
      this.pwm.gpioRead(this.pinB1) || (this.pinB2 > 0 ? this.pwm.gpioRead(this.pinB2) : false)
    );
  }

  setBDirection(value: boolean) {
    this.pwm.gpioSetDir(this.pinB1, value);
    if (this.pinB2 >= 0) {
      this.pwm.gpioSetDir(this.pinB2, value);
    }
  }

  gpioBChanged() {
    const value = this.gpioBValue;
    if (value === this.lastBValue) {
      return;
    }
    this.lastBValue = value;
    switch (this.divMode) {
      case PWMDivMode.BGated:
        this.updateEnable();
        break;

      case PWMDivMode.BRisingEdge:
        if (value && this.csr & CSR_EN) {
          this.tickCounter++;
        }
        break;

      case PWMDivMode.BFallingEdge:
        if (!value && this.csr & CSR_EN) {
          this.tickCounter++;
        }
        break;
    }

    if (this.tickCounter >= this.timer.prescaler && this.csr & CSR_EN) {
      this.timer.advance(1);
      this.tickCounter -= this.timer.prescaler;
    }
  }

  updateEnable() {
    const { csr, divMode } = this;
    const enable = !!(csr & CSR_EN);
    this.timer.enable =
      enable &&
      (divMode === PWMDivMode.FreeRunning || (divMode === PWMDivMode.BGated && this.gpioBValue));
  }

  set en(value: number) {
    const starting = value !== 0 && !(this.csr & CSR_EN);
    if (starting) {
      this.updateDoubleBuffered();
    }
    if (value) {
      this.csr |= CSR_EN;
    } else {
      this.csr &= ~CSR_EN;
    }
    this.updateEnable();
    if (starting) {
      this.syncOutputs();
    }
  }

  /** The outputs are high while the counter is below the compare value; set that when the slice starts. */
  private syncOutputs() {
    const { counter } = this.timer;
    this.setA(counter < this.alarmA.target);
    this.setB(counter < this.alarmB.target);
  }

  transferState(s: SaveStateStream) {
    this.csr = s.i32(this.csr);
    this.div = s.i32(this.div);
    this.cc = s.i32(this.cc);
    this.top = s.i32(this.top);
    this.lastBValue = s.bool(this.lastBValue);
    this.countingUp = s.bool(this.countingUp);
    this.ccUpdated = s.bool(this.ccUpdated);
    this.topUpdated = s.bool(this.topUpdated);
    this.tickCounter = s.f64(this.tickCounter);
    this.divMode = s.i32(this.divMode) as PWMDivMode;
    this.timer.transferState(s);
    this.alarmA.transferState(s);
    this.alarmB.transferState(s);
    this.alarmBottom.transferState(s);
  }
}

export class RPPWM<ChipType extends IRPChip = IRPChip>
  extends BasePeripheral<ChipType>
  implements Peripheral
{
  // The RP2350 has 12 channels; an RP2040 only uses the first 8 (the others stay idle)
  readonly channels = [
    new PWMChannel(this, this.rpchip.clock as SimulationClock, 0),
    new PWMChannel(this, this.rpchip.clock as SimulationClock, 1),
    new PWMChannel(this, this.rpchip.clock as SimulationClock, 2),
    new PWMChannel(this, this.rpchip.clock as SimulationClock, 3),
    new PWMChannel(this, this.rpchip.clock as SimulationClock, 4),
    new PWMChannel(this, this.rpchip.clock as SimulationClock, 5),
    new PWMChannel(this, this.rpchip.clock as SimulationClock, 6),
    new PWMChannel(this, this.rpchip.clock as SimulationClock, 7),
    new PWMChannel(this, this.rpchip.clock as SimulationClock, 8),
    new PWMChannel(this, this.rpchip.clock as SimulationClock, 9),
    new PWMChannel(this, this.rpchip.clock as SimulationClock, 10),
    new PWMChannel(this, this.rpchip.clock as SimulationClock, 11),
  ];
  private intRaw = 0;
  private intEnable = 0;
  private intForce = 0;
  // IRQ 1 (RP2350 only)
  private intEnable1 = 0;
  private intForce1 = 0;
  private readonly enOffset = this.sliceCount > 8 ? EN_RP2350 : EN_RP2040;
  private readonly intMask = (1 << this.sliceCount) - 1;

  // Output values and directions of pins 0-31; pins 32-47 (RP2350) are in the High words
  gpioValue = 0;
  gpioDirection: Uint32 = 0;
  gpioValueHigh = 0;
  gpioDirectionHigh: Uint32 = 0;

  constructor(
    readonly rpchip: ChipType,
    name: string,
    readonly pwm_wrap_irq: number,
    readonly pwm_dreq_base: number,
    readonly sliceCount: number,
    readonly pwm_wrap_irq1: number // -1 without a second IRQ
  ) {
    super(rpchip, name);
  }

  get intStatus() {
    return (this.intRaw & this.intEnable) | this.intForce;
  }

  get intStatus1() {
    return (this.intRaw & this.intEnable1) | this.intForce1;
  }

  readUint32(offset: number) {
    const enOffset = this.enOffset;
    if (offset < enOffset) {
      const channel = Math.floor(offset / 0x14);
      return this.channels[channel].readRegister(offset % 0x14);
    }
    const hasIrq1 = this.pwm_wrap_irq1 >= 0;
    switch (offset - enOffset) {
      case 0: {
        let en = 0;
        for (let i = 0; i < this.sliceCount; i++) {
          en |= (this.channels[i].csr & CSR_EN) << i;
        }
        return en;
      }
      case INTR_FROM_EN:
        return this.intRaw;
      case INTE_FROM_EN:
        return this.intEnable;
      case INTF_FROM_EN:
        return this.intForce;
      case INTS_FROM_EN:
        return this.intStatus;
      case INTE1_FROM_EN:
        if (hasIrq1) return this.intEnable1;
        break;
      case INTF1_FROM_EN:
        if (hasIrq1) return this.intForce1;
        break;
      case INTS1_FROM_EN:
        if (hasIrq1) return this.intStatus1;
        break;
    }
    return super.readUint32(offset);
  }

  writeUint32(offset: number, value: number) {
    const enOffset = this.enOffset;
    if (offset < enOffset) {
      const channel = Math.floor(offset / 0x14);
      return this.channels[channel].writeRegister(offset % 0x14, value);
    }

    const hasIrq1 = this.pwm_wrap_irq1 >= 0;
    switch (offset - enOffset) {
      case 0:
        for (let i = this.sliceCount - 1; i >= 0; i--) {
          this.channels[i].en = value & (1 << i);
        }
        break;
      case INTR_FROM_EN:
        this.intRaw &= ~(value & this.intMask);
        this.checkInterrupts();
        break;
      case INTE_FROM_EN:
        this.intEnable = value & this.intMask;
        this.checkInterrupts();
        break;
      case INTF_FROM_EN:
        this.intForce = value & this.intMask;
        this.checkInterrupts();
        break;
      case INTE1_FROM_EN:
        if (hasIrq1) {
          this.intEnable1 = value & this.intMask;
          this.checkInterrupts();
          break;
        }
        super.writeUint32(offset, value);
        break;
      case INTF1_FROM_EN:
        if (hasIrq1) {
          this.intForce1 = value & this.intMask;
          this.checkInterrupts();
          break;
        }
        super.writeUint32(offset, value);
        break;
      default:
        super.writeUint32(offset, value);
    }
  }

  get clockFreq() {
    return this.rpchip.clkSys;
  }

  /** Called after a clk_sys change: retunes every channel's counter to the new rate. */
  clkSysChanged() {
    for (let i = 0; i < this.channels.length; i++) {
      this.channels[i].timer.frequency = this.clockFreq;
    }
  }

  channelInterrupt(index: number) {
    this.intRaw |= 1 << index;
    this.checkInterrupts();

    // Each wrap is one DMA request
    this.rpchip.dma_requestDREQ(this.pwm_dreq_base + index, 1);
  }

  checkInterrupts() {
    this.rpchip.setInterrupt(this.pwm_wrap_irq, !!this.intStatus);
    if (this.pwm_wrap_irq1 >= 0) {
      this.rpchip.setInterrupt(this.pwm_wrap_irq1, !!this.intStatus1);
    }
  }

  getPinValue(index: number): boolean {
    if (index >= 32) {
      return !!(this.gpioValueHigh & (1 << (index - 32)));
    }
    return !!(this.gpioValue & (1 << index));
  }

  getPinDirection(index: number): boolean {
    if (index >= 32) {
      return !!(this.gpioDirectionHigh & (1 << (index - 32)));
    }
    return !!(this.gpioDirection & (1 << index));
  }

  // Channels 8-11 exist on an RP2040 too (idle), but their pins do not
  private hasPin(index: number) {
    return index < this.rpchip.gpio.length;
  }

  gpioSet(index: number, value: boolean) {
    if (!this.hasPin(index) || this.getPinValue(index) === value) {
      return;
    }
    if (index >= 32) {
      this.gpioValueHigh ^= 1 << (index - 32);
    } else {
      this.gpioValue ^= 1 << index;
    }
    this.rpchip.gpio[index].checkForUpdates();
  }

  gpioSetDir(index: number, output: boolean) {
    if (!this.hasPin(index) || this.getPinDirection(index) === output) {
      return;
    }
    // `>>> 0`: the bitwise ops yield a signed int32, so without it the reset value
    // 0xffffffff never compares equal to its own unchanged result.
    if (index >= 32) {
      this.gpioDirectionHigh = (this.gpioDirectionHigh ^ (1 << (index - 32))) >>> 0;
    } else {
      this.gpioDirection = (this.gpioDirection ^ (1 << index)) >>> 0;
    }
    this.rpchip.gpio[index].checkForUpdates();
  }

  gpioRead(index: number) {
    return this.hasPin(index) && this.rpchip.gpio[index].inputValue;
  }

  gpioOnInput(index: number) {
    // `&`, not `&&`: this skips pins configured as outputs. With `&&` the whole check was
    // just "is gpioDirection non-zero", which after reset is always true, so B-pin input
    // changes never reached the channels and the B-gated/edge div modes never counted.
    if (this.getPinDirection(index)) {
      return;
    }
    for (let i = 0; i < this.channels.length; i++) {
      const channel = this.channels[i];
      if (channel.pinB1 === index || channel.pinB2 === index) {
        channel.gpioBChanged();
      }
    }
  }

  reset() {
    this.gpioDirection = 0xffffffff;
    this.gpioDirectionHigh = 0xffffffff;
    for (let i = 0; i < this.channels.length; i++) {
      this.channels[i].reset();
    }
  }

  transferState(s: SaveStateStream) {
    this.intRaw = s.i32(this.intRaw);
    this.intEnable = s.i32(this.intEnable);
    this.intForce = s.i32(this.intForce);
    this.intEnable1 = s.i32(this.intEnable1);
    this.intForce1 = s.i32(this.intForce1);
    this.gpioValue = s.i32(this.gpioValue);
    this.gpioDirection = s.u32(this.gpioDirection);
    this.gpioValueHigh = s.i32(this.gpioValueHigh);
    this.gpioDirectionHigh = s.u32(this.gpioDirectionHigh);
    for (let i = 0; i < this.channels.length; i++) {
      this.channels[i].transferState(s);
    }
  }
}
