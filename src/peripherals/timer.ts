import { AlarmCallback, IClock, IAlarm } from '../clock/clock';
import { IRPChip } from '../rpchip';
import { BasePeripheral, Peripheral } from './peripheral';
import { Float64 } from '../utils/types';
import { SaveStateStream } from '../utils/save-state';

const TIMEHR = 0x08;
const TIMELR = 0x0c;
const TIMERAWH = 0x24;
const TIMERAWL = 0x28;
const ALARM0 = 0x10;
const ALARM1 = 0x14;
const ALARM2 = 0x18;
const ALARM3 = 0x1c;
const ARMED = 0x20;
const PAUSE = 0x30;
const SOURCE = 0x38; // RP2350; on the RP2040 this is INTE

const INTR = 0x0;
const INTE = 0x4;
const INTF = 0x8;
const INTS = 0xc;

const ALARM_0 = 1 << 0;
const ALARM_1 = 1 << 1;
const ALARM_2 = 1 << 2;
const ALARM_3 = 1 << 3;

// Rounding allowance when turning a time span into a number of clk_sys cycles.
const CYCLE_EPSILON = 1e-3;

class RPTimerAlarm implements AlarmCallback {
  armed = false;
  // Value of the counter at which the alarm fires (32 bits).
  target = 0;
  clockAlarm!: IAlarm;

  constructor(private readonly timer: RPTimer, readonly bitValue: number, readonly index: number) {}

  fire() {
    this.timer.fireAlarm(this.index);
  }

  transferState(s: SaveStateStream) {
    this.armed = s.bool(this.armed);
    this.target = s.i32(this.target);
  }
}

export class RPTimer<ChipType extends IRPChip = IRPChip>
  extends BasePeripheral<ChipType>
  implements Peripheral
{
  private readonly clock: IClock;
  private latchedTimeHigh = 0;
  private readonly alarms: RPTimerAlarm[];
  private intRaw = 0;
  private intEnable = 0;
  private intForce = 0;
  private paused = false;
  private intRegBase = 0;
  private hasSource = false;
  // The counter counts microsecond ticks, or (SOURCE, RP2350) clk_sys cycles. It carries
  // on from its value when the source or clk_sys changes. On ticks it is the number of
  // microseconds since boot plus tickOffset; on clk_sys it is cycleBase plus the cycles
  // at cycleHz since cycleRefNanos.
  private onClkSys = false;
  private tickOffset: Float64 = 0;
  private cycleBase: Float64 = 0;
  private cycleRefNanos: Float64 = 0;
  private cycleHz = 0;

  constructor(rpchip: ChipType, name: string, readonly timer_irq_base: number) {
    super(rpchip, name);
    this.clock = rpchip.clock;
    switch (rpchip.identifier) {
      case 'rp2040':
        this.intRegBase = 0x34;
        break;
      case 'rp2350':
        this.intRegBase = 0x3c;
        this.hasSource = true;
        break;
      default:
        throw Error('Unknown rpchip identifier');
    }
    this.alarms = [
      new RPTimerAlarm(this, ALARM_0, 0),
      new RPTimerAlarm(this, ALARM_1, 1),
      new RPTimerAlarm(this, ALARM_2, 2),
      new RPTimerAlarm(this, ALARM_3, 3),
    ];
    for (const alarm of this.alarms) {
      alarm.clockAlarm = this.clock.createAlarm(alarm);
    }
  }

  get intStatus() {
    return (this.intRaw & this.intEnable) | this.intForce;
  }

  // The counter's value. On ticks it has a fraction, the part of the current microsecond.
  private count(): Float64 {
    if (this.onClkSys) {
      return this.cycleBase + this.cyclesSinceRef();
    }
    return this.clock.getNanos() / 1000 + this.tickOffset;
  }

  private cyclesSinceRef(): Float64 {
    const elapsed: Float64 = this.clock.getNanos() - this.cycleRefNanos;
    return Math.floor((elapsed * this.cycleHz) / 1e9 + CYCLE_EPSILON);
  }

  private low32(value: Float64): number {
    return (value - Math.floor(value / 2 ** 32) * 2 ** 32) >>> 0;
  }

  // Restarts the count, at its current value, on the given source.
  private rebase(onClkSys: boolean) {
    const count: Float64 = Math.floor(this.count());
    this.onClkSys = onClkSys;
    if (onClkSys) {
      this.cycleBase = count;
      this.cycleRefNanos = this.clock.getNanos();
      this.cycleHz = this.rpchip.clkSys;
    } else {
      this.tickOffset = count - Math.floor(this.clock.getNanos() / 1000);
      this.cycleBase = 0;
      this.cycleRefNanos = 0;
      this.cycleHz = 0;
    }
    for (const alarm of this.alarms) {
      if (alarm.armed) {
        this.scheduleAlarm(alarm);
      }
    }
  }

  private scheduleAlarm(alarm: RPTimerAlarm) {
    // Float64 keeps the uint32 delta exact in the C build (an int32_t local
    // would go negative past 2^31) and keeps the nanosecond multiply in
    // double precision (1000.0 — a delta of 2.5 s is 2.5e9 ns, past INT32_MAX).
    const nowNanos: Float64 = this.clock.getNanos();
    let deltaNanos: Float64 = 0;
    if (this.onClkSys) {
      const cycles: Float64 = this.cyclesSinceRef();
      const delta: Float64 = this.low32(alarm.target - this.low32(this.cycleBase + cycles));
      deltaNanos = this.cycleRefNanos + ((cycles + delta) * 1e9) / this.cycleHz - nowNanos;
    } else {
      const nowMicros: Float64 = Math.floor(nowNanos / 1000);
      const delta: Float64 = this.low32(alarm.target - this.low32(nowMicros + this.tickOffset));
      deltaNanos = delta * 1000.0 - (nowNanos - nowMicros * 1000.0);
    }
    alarm.clockAlarm.schedule(deltaNanos > 0 ? deltaNanos : 0);
  }

  /** To be called when clk_sys changed. */
  clkSysChanged() {
    if (this.onClkSys) {
      this.rebase(true);
    }
  }

  /** Selects the tick again, as after a reset. */
  resetSource() {
    if (this.onClkSys) {
      this.rebase(false);
    }
  }

  readUint32(offset: number) {
    // `time` (the counter) is computed only in the cases that need it
    // (TIMELR/TIMERAWH/TIMERAWL; TIMEHR returns the value latched by a prior TIMELR),
    // not up front — reading it costs a division against the nanosecond counter, and
    // most reads here (ALARM*/PAUSE/INTR-INTS/ARMED) never need it.
    switch (offset) {
      case TIMEHR:
        return this.latchedTimeHigh;

      case TIMELR: {
        const time: Float64 = this.count();
        this.latchedTimeHigh = Math.floor(time / 2 ** 32);
        return this.low32(time);
      }

      case TIMERAWH: {
        const time: Float64 = this.count();
        return Math.floor(time / 2 ** 32);
      }

      case TIMERAWL: {
        const time: Float64 = this.count();
        return this.low32(time);
      }

      case ALARM0:
        return this.alarms[0].target;
      case ALARM1:
        return this.alarms[1].target;
      case ALARM2:
        return this.alarms[2].target;
      case ALARM3:
        return this.alarms[3].target;

      case PAUSE:
        return this.paused ? 1 : 0;

      case SOURCE:
        if (this.hasSource) {
          return this.onClkSys ? 1 : 0;
        }
        break;

      case ARMED:
        return (
          (this.alarms[0].armed ? this.alarms[0].bitValue : 0) |
          (this.alarms[1].armed ? this.alarms[1].bitValue : 0) |
          (this.alarms[2].armed ? this.alarms[2].bitValue : 0) |
          (this.alarms[3].armed ? this.alarms[3].bitValue : 0)
        );
    }
    switch (offset - this.intRegBase) {
      case INTR:
        return this.intRaw;
      case INTE:
        return this.intEnable;
      case INTF:
        return this.intForce;
      case INTS:
        return this.intStatus;
    }
    return super.readUint32(offset);
  }

  writeUint32(offset: number, value: number) {
    switch (offset) {
      case ALARM0:
      case ALARM1:
      case ALARM2:
      case ALARM3: {
        const alarmIndex = (offset - ALARM0) / 4;
        const alarm = this.alarms[alarmIndex];
        alarm.armed = true;
        alarm.target = value;
        this.scheduleAlarm(alarm);
        return;
      }
      case ARMED:
        for (const alarm of this.alarms) {
          if (this.rawWriteValue & alarm.bitValue) {
            this.disarmAlarm(alarm);
          }
        }
        return;
      case PAUSE:
        this.paused = !!(value & 1);
        if (this.paused) {
          this.warn('Unimplemented Timer Pause');
        }
        // TODO actually pause the timer
        return;
      case SOURCE:
        if (this.hasSource) {
          if ((value & 1) !== (this.onClkSys ? 1 : 0)) {
            this.rebase((value & 1) !== 0);
          }
          return;
        }
        break;
    }
    switch (offset - this.intRegBase) {
      case INTR:
        this.intRaw &= ~this.rawWriteValue;
        this.checkInterrupts();
        return;
      case INTE:
        this.intEnable = value & 0xf;
        this.checkInterrupts();
        return;
      case INTF:
        this.intForce = value & 0xf;
        this.checkInterrupts();
        return;
    }
    super.writeUint32(offset, value);
  }

  fireAlarm(index: number) {
    const alarm = this.alarms[index];
    this.disarmAlarm(alarm);
    this.intRaw |= alarm.bitValue;
    this.checkInterrupts();
  }

  private checkInterrupts() {
    const { intStatus } = this;
    for (let i = 0; i < this.alarms.length; i++) {
      this.rpchip.setInterrupt(this.timer_irq_base + i, !!(intStatus & (1 << i)));
    }
  }

  private disarmAlarm(alarm: RPTimerAlarm) {
    alarm.clockAlarm.cancel();
    alarm.armed = false;
  }

  transferState(s: SaveStateStream) {
    this.latchedTimeHigh = s.i32(this.latchedTimeHigh);
    for (const alarm of this.alarms) {
      alarm.transferState(s);
    }
    this.intRaw = s.i32(this.intRaw);
    this.intEnable = s.i32(this.intEnable);
    this.intForce = s.i32(this.intForce);
    this.paused = s.bool(this.paused);
    this.onClkSys = s.bool(this.onClkSys);
    this.tickOffset = s.f64(this.tickOffset);
    this.cycleBase = s.f64(this.cycleBase);
    this.cycleRefNanos = s.f64(this.cycleRefNanos);
    this.cycleHz = s.i32(this.cycleHz);
  }
}
