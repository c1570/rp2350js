import { describe, expect, test } from 'vitest';
import { SimulationClock } from '../clock/simulation-clock';
import { Timer32, Timer32PeriodicAlarm, TimerMode } from './timer32';
import { SaveStateStream } from './save-state';

// 1 MHz timer: 1 cycle = 1 µs = 1000 ns.
const FREQ = 1e6;
const US = 1000; // nanos

// top+1 cycles for a full-width timer
const FULL_PERIOD = 2 ** 32;

function setup(mode: TimerMode, top = 0xffffffff) {
  const clock = new SimulationClock();
  const timer = new Timer32('test', clock, FREQ);
  timer.mode = mode;
  timer.top = top;
  let fires = 0;
  const alarm = new Timer32PeriodicAlarm('test_alarm', timer, { fire: () => fires++ });
  return { clock, timer, alarm, fireCount: () => fires };
}

describe('Timer32PeriodicAlarm.schedule', () => {
  test('increment: target ahead fires exactly on target', () => {
    const { clock, timer, alarm, fireCount } = setup(TimerMode.Increment, 0xffff);
    timer.set(100);
    alarm.target = 350;
    alarm.enable = true;
    clock.tick(249 * US);
    expect(fireCount()).toBe(0);
    clock.tick(2 * US);
    expect(fireCount()).toBe(1);
  });

  test('increment: target behind waits for wraparound', () => {
    const { clock, timer, alarm, fireCount } = setup(TimerMode.Increment, 0xffff);
    timer.set(200);
    alarm.target = 100;
    alarm.enable = true;
    // 0x10000 - 200 + 100 cycles to the wrapped target
    clock.tick((0x10000 - 100 - 1) * US);
    expect(fireCount()).toBe(0);
    clock.tick(2 * US);
    expect(fireCount()).toBe(1);
  });

  test('increment full-width: counter exactly at target schedules a full period (no 0ns refire)', () => {
    const { clock, timer, alarm, fireCount } = setup(TimerMode.Increment);
    timer.set(1234);
    alarm.target = 1234;
    alarm.enable = true;
    clock.tick(1);
    expect(fireCount()).toBe(0); // a 0ns-refire bug would have fired instantly
    const periodNanos = FULL_PERIOD * US;
    clock.tick(periodNanos - 1 - 2);
    expect(fireCount()).toBe(0);
    clock.tick(2);
    expect(fireCount()).toBe(1);
  });

  test('increment full-width: counter more than one period past target still schedules correctly', () => {
    const { clock, timer, alarm, fireCount } = setup(TimerMode.Increment);
    // rawCounter is not wrapped for full-width timers, so it can legitimately
    // sit multiple periods past the 32-bit target value.
    timer.set(FULL_PERIOD + 5);
    alarm.target = 10;
    alarm.enable = true;
    clock.tick(4 * US);
    expect(fireCount()).toBe(0); // instant refire would show here
    clock.tick(2 * US);
    expect(fireCount()).toBe(1); // (10 - 5) mod 2^32 = 5 cycles
  });

  test('decrement: counts down to target', () => {
    const { clock, timer, alarm, fireCount } = setup(TimerMode.Decrement, 0xffffff);
    timer.set(1000);
    alarm.target = 400;
    alarm.enable = true;
    clock.tick(599 * US);
    expect(fireCount()).toBe(0);
    clock.tick(2 * US);
    expect(fireCount()).toBe(1);
  });

  test('decrement: counter exactly at target schedules a full period', () => {
    const { clock, timer, alarm, fireCount } = setup(TimerMode.Decrement, 0xffffff);
    timer.set(500);
    alarm.target = 500;
    alarm.enable = true;
    clock.tick(1 * US);
    expect(fireCount()).toBe(0);
    clock.tick((0x1000000 - 2) * US);
    expect(fireCount()).toBe(0);
    clock.tick(2 * US);
    expect(fireCount()).toBe(1);
  });

  test('decrement full-width: schedules without the +period rawCounter bias', () => {
    // Decrement-mode rawCounter is computed as baseValue + (period - ticks %
    // period), i.e. biased a full period high until wrapped -- for a
    // full-width timer that wrap never happens in rawCounter itself.
    const { clock, timer, alarm, fireCount } = setup(TimerMode.Decrement);
    timer.set(1000);
    alarm.target = 400;
    alarm.enable = true;
    clock.tick(599 * US);
    expect(fireCount()).toBe(0);
    clock.tick(2 * US);
    expect(fireCount()).toBe(1); // biased scheduling would be 2^32 cycles late
  });

  test('target above top never fires', () => {
    const { clock, timer, alarm, fireCount } = setup(TimerMode.Increment, 0xffff);
    timer.set(0);
    alarm.target = 0x20000;
    alarm.enable = true;
    clock.tick(0x30000 * US);
    expect(fireCount()).toBe(0);
  });

  test('periodic refire: fires once per period', () => {
    const { clock, timer, alarm, fireCount } = setup(TimerMode.Increment, 999);
    timer.set(0);
    alarm.target = 500;
    alarm.enable = true;
    clock.tick(3500 * US);
    expect(fireCount()).toBe(4); // at 500, 1500, 2500, 3500 µs
  });

  test('zigzag: fires on reaching the target going up and on dropping below it going down', () => {
    const { clock, timer, alarm, fireCount } = setup(TimerMode.ZigZag, 100);
    timer.set(0);
    alarm.target = 30;
    alarm.enable = true;
    // Counter path: 0..100, 100..0 over a 202-count period (both ends are held for two
    // counts): 30 is reached at count 30, passed downwards at 172, reached again at 232, ...
    clock.tick(29 * US);
    expect(fireCount()).toBe(0);
    clock.tick(2 * US); // 31
    expect(fireCount()).toBe(1);
    clock.tick(140 * US); // 171
    expect(fireCount()).toBe(1);
    clock.tick(2 * US); // 173
    expect(fireCount()).toBe(2);
    clock.tick(58 * US); // 231
    expect(fireCount()).toBe(2);
    clock.tick(2 * US); // 233
    expect(fireCount()).toBe(3);
    clock.tick(140 * US); // 373
    expect(fireCount()).toBe(3);
    clock.tick(2 * US); // 375
    expect(fireCount()).toBe(4);
  });

  test('zigzag: the counter holds at both ends for two counts', () => {
    const { clock, timer } = setup(TimerMode.ZigZag, 3);
    timer.set(0);
    const seen: number[] = [];
    for (let count = 0; count < 10; count++) {
      seen.push(timer.counter);
      clock.tick(1 * US);
    }
    expect(seen).toEqual([0, 1, 2, 3, 3, 2, 1, 0, 0, 1]);
  });

  test('zigzag: target at top fires on both slopes, two counts apart', () => {
    const { clock, timer, alarm, fireCount } = setup(TimerMode.ZigZag, 100);
    timer.set(0);
    alarm.target = 100;
    alarm.enable = true;
    clock.tick(99.5 * US);
    expect(fireCount()).toBe(0);
    clock.tick(1 * US); // 100.5
    expect(fireCount()).toBe(1);
    clock.tick(2 * US); // 102.5
    expect(fireCount()).toBe(2);
    clock.tick(198 * US); // 300.5
    expect(fireCount()).toBe(2);
    clock.tick(2 * US); // 302.5
    expect(fireCount()).toBe(3);
  });

  test('zigzag: target 0 fires once per period, at the bottom', () => {
    const { clock, timer, alarm, fireCount } = setup(TimerMode.ZigZag, 100);
    timer.set(0);
    alarm.target = 0;
    alarm.enable = true;
    clock.tick(201 * US);
    expect(fireCount()).toBe(0);
    clock.tick(2 * US); // 203
    expect(fireCount()).toBe(1);
    clock.tick(200 * US); // 403
    expect(fireCount()).toBe(1);
    clock.tick(2 * US); // 405
    expect(fireCount()).toBe(2);
  });

  test('zigzag: starting on the down slope schedules the drop below the target next', () => {
    const { clock, timer, alarm, fireCount } = setup(TimerMode.ZigZag, 100);
    timer.set(30, true); // down slope at counter 30 (rawCounter 171)
    expect(timer.counter).toBe(30);
    alarm.target = 30;
    alarm.enable = true;
    // The counter drops below 30 one count from now (rawCounter 172)
    clock.tick(0.5 * US);
    expect(fireCount()).toBe(0);
    clock.tick(1 * US);
    expect(fireCount()).toBe(1);
  });

  test('a late alarm still hits its next target when the period is no power of two', () => {
    const { clock, timer, alarm, fireCount } = setup(TimerMode.Increment, 9);
    timer.set(6);
    alarm.target = 5;
    alarm.enable = true;
    clock.tick(9 * US - 1);
    expect(fireCount()).toBe(0);
    clock.tick(1);
    expect(fireCount()).toBe(1);
  });

  test('keeps counting after more than 2**32 ticks', () => {
    const { clock, timer, alarm, fireCount } = setup(TimerMode.Increment, 9);
    clock.tick((2 ** 32 + 7) * US); // 4294967303 % 10
    expect(timer.counter).toBe(3);
    alarm.target = 5;
    alarm.enable = true;
    clock.tick(US);
    expect(fireCount()).toBe(0);
    clock.tick(US);
    expect(fireCount()).toBe(1);
  });

  test('counts with a fractional prescaler, also after a restore', () => {
    const { clock, timer } = setup(TimerMode.Increment, 0xffff);
    timer.prescaler = 1.5;
    clock.tick(300 * US);
    expect(timer.counter).toBe(200);
    const data = new Uint8Array(64);
    timer.transferState(new SaveStateStream(true, false).attach(data, data.length));
    timer.prescaler = 4;
    timer.transferState(new SaveStateStream(false, false).attach(data, data.length));
    clock.tick(300 * US);
    expect(timer.counter).toBe(400);
  });
});

describe('Timer32.transferState', () => {
  test('round-trips the timer, its periodic alarm and the clock it is scheduled on', () => {
    const clock = new SimulationClock();
    const timer = new Timer32('t', clock, FREQ);
    timer.top = 1000;
    let fires = 0;
    const alarm = new Timer32PeriodicAlarm('a', timer, { fire: () => fires++ });
    alarm.target = 150;
    alarm.enable = true;
    timer.set(100);
    clock.tick(20 * US);
    expect(timer.counter).toBe(120);

    const data = new Uint8Array(256);
    const out = new SaveStateStream(true, false).attach(data, data.length);
    clock.transferState(out);
    timer.transferState(out);
    alarm.transferState(out);
    expect(out.ok).toBe(true);

    timer.top = 7;
    timer.mode = TimerMode.Decrement;
    timer.prescaler = 4;
    timer.set(3);
    timer.enable = false;
    alarm.target = 1;
    alarm.enable = false;
    clock.tick(500 * US);
    expect(fires).toBe(0);

    const input = new SaveStateStream(false, false).attach(data, data.length);
    clock.transferState(input);
    timer.transferState(input);
    alarm.transferState(input);
    expect(input.ok).toBe(true);
    expect(clock.nanos).toBe(20 * US);
    expect(timer.counter).toBe(120);
    expect(timer.top).toBe(1000);
    expect(timer.prescaler).toBe(1);
    expect(timer.mode).toBe(TimerMode.Increment);
    expect(timer.enable).toBe(true);
    expect(timer.frequency).toBe(FREQ);
    expect(alarm.target).toBe(150);
    expect(alarm.enable).toBe(true);

    clock.tick(29 * US);
    expect(fires).toBe(0);
    clock.tick(1 * US);
    expect(fires).toBe(1);
  });
});
