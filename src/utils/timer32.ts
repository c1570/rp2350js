import { SimulationClock } from '../clock/simulation-clock';
import { AlarmCallback, IAlarm } from '../clock/clock';
import { Uint32, Float64 } from './types';
import { SaveStateStream } from './save-state';

export enum TimerMode {
  Increment,
  Decrement,
  // Counts 0..top and back down to 0, holding the counter for two counts at each end: the
  // period is 2 * (top + 1) counts (the PWM phase-correct mode)
  ZigZag,
}

/** Euclidean modulo of whole numbers of any size: the result is never negative. */
function modulo(value: Float64, divisor: Float64): Float64 {
  return value - Math.floor(value / divisor) * divisor;
}

export class Timer32 {
  private baseValue = 0;
  private baseNanos: Float64 = 0;
  private topValue: Uint32 = 0xffffffff;
  /** Can have a fraction. */
  private prescalerValue: Float64 = 1;
  private timerMode = TimerMode.Increment;
  private enabled = true;
  readonly listeners: AlarmCallback[] = [];

  constructor(readonly label: string, readonly clock: SimulationClock, private baseFreq: number) {}

  reset() {
    this.baseNanos = this.clock.nanos;
    this.baseValue = 0;
    this.updated();
  }

  set(value: number, zigZagDown = false) {
    this.baseValue = zigZagDown ? this.topValue * 2 + 1 - value : value;
    this.baseNanos = this.clock.nanos;
    this.updated();
  }

  /**
   * Advances the counter by the given amount. Note that this will
   * decrease the counter if the timer is running in Decrement mode.
   *
   * @param delta The value to add to the counter. Can be negative.
   */
  advance(delta: number) {
    this.baseValue += delta;
  }

  /** Counts per period of the timer. */
  get period(): Float64 {
    // Float64: 2**32 for a full-width timer doesn't fit a 32-bit integer in C
    const top: Float64 = this.topValue;
    return this.timerMode == TimerMode.ZigZag ? top * 2 + 2 : top + 1;
  }

  /** Position within the period; in ZigZag mode, the second half counts down. */
  get rawCounter(): Float64 {
    const { baseFreq, prescalerValue, baseNanos, baseValue, enabled, timerMode } = this;
    if (!baseFreq || !prescalerValue || !enabled) {
      return baseValue;
    }
    // Float64 throughout: the ticks since `baseNanos` exceed 32 bits after some seconds, and
    // rounding has to see their fraction.
    const ticks: Float64 = ((this.clock.nanos - baseNanos) / 1e9) * (baseFreq / prescalerValue);
    const count: Float64 = timerMode == TimerMode.Decrement ? baseValue - ticks : baseValue + ticks;
    return modulo(Math.floor(count + 0.5), this.period);
  }

  get counter() {
    let currentValue: Float64 = this.rawCounter;
    if (this.timerMode == TimerMode.ZigZag && currentValue > this.topValue) {
      currentValue = this.topValue * 2 + 1 - currentValue;
    }
    return currentValue >>> 0;
  }

  get top(): Uint32 {
    return this.topValue;
  }

  set top(value: Uint32) {
    const { counter } = this;
    this.topValue = value;
    this.set(counter <= this.topValue ? counter : 0);
  }

  get frequency() {
    return this.baseFreq;
  }

  set frequency(value: number) {
    this.baseValue = this.counter;
    this.baseNanos = this.clock.nanos;
    this.baseFreq = value;
    this.updated();
  }

  get prescaler(): Float64 {
    return this.prescalerValue;
  }

  set prescaler(value: Float64) {
    this.baseValue = this.counter;
    this.baseNanos = this.clock.nanos;
    this.enabled = this.prescalerValue !== 0;
    this.prescalerValue = value;
    this.updated();
  }

  toNanos(cycles: Float64): Float64 {
    const { baseFreq, prescalerValue } = this;
    const nanosPerCycle: Float64 = 1e9 / (baseFreq / prescalerValue);
    return cycles * nanosPerCycle;
  }

  get enable() {
    return this.enabled;
  }

  set enable(value: boolean) {
    if (value !== this.enabled) {
      if (value) {
        this.baseNanos = this.clock.nanos;
      } else {
        this.baseValue = this.counter;
      }
      this.enabled = value;
      this.updated();
    }
  }

  get mode() {
    return this.timerMode;
  }

  set mode(value: TimerMode) {
    if (this.timerMode !== value) {
      const { counter } = this;
      this.timerMode = value;
      this.set(counter);
    }
  }

  private updated() {
    for (const listener of this.listeners) {
      listener.fire();
    }
  }

  transferState(s: SaveStateStream) {
    this.baseValue = s.i32(this.baseValue);
    this.baseNanos = s.f64(this.baseNanos);
    this.topValue = s.u32(this.topValue);
    this.prescalerValue = s.f64(this.prescalerValue);
    this.timerMode = s.i32(this.timerMode) as TimerMode;
    this.enabled = s.bool(this.enabled);
    this.baseFreq = s.i32(this.baseFreq);
  }
}

/** Re-schedules a Timer32PeriodicAlarm when its underlying Timer32 changes (reset,
 * frequency/prescaler/mode change, etc.) — a separate AlarmCallback identity from the
 * alarm's own `fire()` (the alarm firing) since they're different events. */
class Timer32PeriodicAlarmUpdateListener implements AlarmCallback {
  constructor(private readonly alarm: Timer32PeriodicAlarm) {}
  fire() {
    this.alarm.onTimerUpdated();
  }
}

export class Timer32PeriodicAlarm implements AlarmCallback {
  private targetValue = 0;
  private enabled = false;
  private clockAlarm: IAlarm;

  constructor(readonly label: string, readonly timer: Timer32, readonly callback: AlarmCallback) {
    this.clockAlarm = this.timer.clock.createAlarm(this);
    timer.listeners.push(new Timer32PeriodicAlarmUpdateListener(this));
  }

  get enable() {
    return this.enabled;
  }

  set enable(value: boolean) {
    if (value !== this.enabled) {
      this.enabled = value;
      if (value && this.timer.enable) {
        this.schedule();
      } else {
        this.cancel();
      }
    }
  }

  get target() {
    return this.targetValue;
  }

  set target(value: number) {
    if (value === this.targetValue) {
      return;
    }
    this.targetValue = value;
    if (this.enabled && this.timer.enable) {
      this.cancel();
      this.schedule();
    }
  }

  fire() {
    this.callback.fire();
    if (this.enabled && this.timer.enable) {
      this.schedule();
    }
  }

  onTimerUpdated() {
    this.cancel();
    if (this.enabled && this.timer.enable) {
      this.schedule();
    }
  }

  private schedule() {
    const { timer, targetValue } = this;
    if (targetValue > timer.top) {
      return;
    }
    const period: Float64 = timer.period;
    const position: Float64 = timer.rawCounter;
    let cycles: Float64;
    if (timer.mode === TimerMode.ZigZag) {
      // A phase-correct counter passes the target twice per period: it reaches it on the way
      // up (at count `target`) and has dropped below it on the way down (at count
      // `period - target`; for target 0 that is the same count as the up slope's).
      const up: Float64 = this.distance(targetValue - position, period);
      const down: Float64 = this.distance(period - targetValue - position, period);
      cycles = up < down ? up : down;
    } else if (timer.mode === TimerMode.Decrement) {
      cycles = this.distance(position - targetValue, period);
    } else {
      cycles = this.distance(targetValue - position, period);
    }
    this.clockAlarm.schedule(timer.toNanos(cycles));
  }

  /**
   * Counts until the next crossing, given its offset from the position in the direction of
   * travel. An offset of 0 means "firing right now" and wraps to the next period.
   */
  private distance(offset: Float64, period: Float64): Float64 {
    const counts: Float64 = modulo(offset, period);
    return counts === 0 ? period : counts;
  }

  private cancel() {
    this.clockAlarm.cancel();
  }

  transferState(s: SaveStateStream) {
    this.targetValue = s.i32(this.targetValue);
    this.enabled = s.bool(this.enabled);
  }
}
