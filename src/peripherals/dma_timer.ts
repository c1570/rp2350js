import { SaveStateStream } from '../utils/save-state';
import { Float64 } from '../utils/types';

/** The first timer in the TREQ_SEL field of a channel; the last one is the permanent request. */
export const TREQ_TIMER0 = 0x3b;
export const TREQ_PERMANENT = 0x3f;

/** Register value of a timer that ticks in every cycle. */
export const DMA_TIMER_EVERY_CYCLE = 0x10001;

/** Cycles from a write to the register to the point the ticks count from (measured on an RP2350A,
 * including the way of a request to the channel). */
const START_CYCLES = 1;
/** Margin, in cycles, for times that differ by rounding only. */
const EPSILON = 0.001;

/**
 * A pacing timer of the DMA: ticks at X/Y of the system clock from the write to its register
 * on, whatever the channels do. The ticks follow from the time, so a running timer costs
 * nothing until a channel looks at it. Times are in nanoseconds of simulated time.
 */
export class DMATimer {
  private start: Float64 = 0;

  constructor(private value: number) {}

  get register(): number {
    return this.value;
  }

  write(value: number, now: Float64, cycleNanos: Float64) {
    this.value = value;
    this.start = now + START_CYCLES * cycleNanos;
  }

  /** Ticks per cycle; at most one. */
  private get rate(): Float64 {
    const x = this.value >>> 16;
    const y = this.value & 0xffff;
    if (y === 0) return 0;
    return x < y ? x / y : 1;
  }

  /** Ticks from the start to the given time. */
  ticksAt(time: Float64, cycleNanos: Float64): Float64 {
    if (time <= this.start) return 0;
    const cycles: Float64 = Math.floor((time - this.start) / cycleNanos + EPSILON);
    return Math.floor(cycles * this.rate + EPSILON);
  }

  /** Time of the given tick, or -1 if the timer is stopped. */
  timeOf(tick: Float64, cycleNanos: Float64): Float64 {
    const rate: Float64 = this.rate;
    if (rate === 0) return -1;
    return this.start + Math.ceil(tick / rate - EPSILON) * cycleNanos;
  }

  /** Keeps the number of cycles since the start when the system clock changes. */
  clkSysChanged(now: Float64, oldClkSys: number, clkSys: number) {
    this.start = now - ((now - this.start) * oldClkSys) / clkSys;
  }

  transferState(s: SaveStateStream) {
    this.value = s.i32(this.value);
    this.start = s.f64(this.start);
  }
}
