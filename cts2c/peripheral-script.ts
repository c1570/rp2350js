/**
 * What the parity check does with the peripherals: a list of commands that Node and the C harness
 * (play_script() in helper-cts2c-ensure-parity.c) both carry out from outside the firmware, which
 * only has to boot.
 *
 *   w <address> <value>   write a word (hex)
 *   r <address>           read a word (hex); both sides must get the same
 *   run <steps>
 *   clock <nanoseconds>   move the clock ahead to this time, without running the cores
 *   cycles <count>        add to the cycle counts of both cores
 *   state                 serialize; both sides must get the same bytes
 *
 * An integer that is 32 bits wide in C but not in JS goes wrong when a time or count passes 2^31
 * or 2^32, so the clock jumps to just before these points while everything with a fraction, a
 * divider or a pace of its own is busy.
 */

export type ScriptChip = 'rp2350' | 'rp2040';

const MS = 1e6;
const SECOND = 1e9;

const COMMON = { dma: 0x50000000, pio1: 0x50300000 };
const RP2350 = {
  ...COMMON,
  sram: 0x20060000,
  uart1: 0x40078000,
  spi0: 0x40080000,
  adc: 0x400a0000,
  pwm: 0x400a8000,
  timer: 0x400b8000, // TIMER1
  timerIntr: 0x3c,
  dmaTimer0: 0x440,
  dmaAbort: 0x464,
  /** Bit positions in the DMA control register. */
  dmaCtrl: { incrWrite: 6, ringSize: 8, ringSel: 12, chainTo: 13, treq: 17, irqQuiet: 23 },
  treq: { pio1Rx0: 12, spi0Tx: 24, uart1Tx: 30, pwmWrap0: 32, adc: 48 },
};
const RP2040: typeof RP2350 = {
  ...COMMON,
  sram: 0x20030000,
  uart1: 0x40038000,
  spi0: 0x4003c000,
  adc: 0x4004c000,
  pwm: 0x40050000,
  timer: 0x40054000,
  timerIntr: 0x34,
  dmaTimer0: 0x420,
  dmaAbort: 0x444,
  dmaCtrl: { incrWrite: 5, ringSize: 6, ringSel: 10, chainTo: 11, treq: 15, irqQuiet: 21 },
  treq: { pio1Rx0: 12, spi0Tx: 16, uart1Tx: 22, pwmWrap0: 24, adc: 36 },
};
const TREQ_TIMER0 = 0x3b;
const TREQ_PERMANENT = 0x3f;

const POWMAN = 0x40100000; // RP2350
const CLK_HSTX_CTRL = 0x40010054;
const RESETS = 0x40020000;
const PSM = 0x40018000;
const PSM_PROC1 = 1 << 24;
const HSTX = 0x400c0000;
const HSTX_FIFO = 0x50600000;
const GPIO12 = 0x40028060;
const DREQ_HSTX = 52;
const POWMAN_PASSWORD = 0x5afe0000;
const RTC = 0x4005c000; // RP2040
const SIO = 0xd0000000;

export function peripheralScript(chip: ScriptChip): string[] {
  const at = chip === 'rp2350' ? RP2350 : RP2040;
  const script: string[] = [];
  const hex = (value: number) => (value >>> 0).toString(16);
  const write = (address: number, value: number) => script.push(`w ${hex(address)} ${hex(value)}`);
  const read = (address: number) => script.push(`r ${hex(address)}`);
  const run = (steps: number) => script.push(`run ${steps}`);

  const source = at.sram;
  const target = at.sram + 0x1000;
  const slice = (n: number) => at.pwm + 0x14 * n;
  const startSlice = (n: number, div: number, top: number, levels: number) => {
    write(slice(n) + 0x10, top);
    write(slice(n) + 0x0c, levels);
    write(slice(n) + 0x04, div * 16);
    write(slice(n), 1);
  };

  /** Starts a transfer; `size` is 0 to 2 for 8 to 32 bits. */
  const dma = (
    channel: number,
    [from, to, count]: [number, number, number],
    treq: number,
    size: number,
    { incrRead = 0, incrWrite = 0, high = 0 }
  ) => {
    const bits = at.dmaCtrl;
    const base = at.dma + 0x40 * channel;
    write(base, from);
    write(base + 4, to);
    write(base + 8, count);
    write(
      base + 0x0c,
      1 |
        (high << 1) |
        (size << 2) |
        (incrRead << 4) |
        (incrWrite << bits.incrWrite) |
        (channel << bits.chainTo) | // none
        (treq << bits.treq) |
        (1 << bits.irqQuiet)
    );
  };

  const setUp = () => {
    // Counts all the time: a period that is no power of two, no divider
    startSlice(1, 1, 0xfffe, 0x4000_1234);
    // Alarm 1 of the timer, beyond 2^31 ns
    write(at.timer + 0x14, 4_000_000);
    if (chip === 'rp2350') {
      // The always-on timer, close to a carry into its high half
      write(POWMAN + 0x64, POWMAN_PASSWORD | 1);
      write(POWMAN + 0x60, POWMAN_PASSWORD);
      write(POWMAN + 0x68, POWMAN_PASSWORD | 0xffff);
      write(POWMAN + 0x6c, POWMAN_PASSWORD | 0xff00);
      write(POWMAN + 0x88, POWMAN_PASSWORD | 2);
      // The HSTX at clk_sys / 3, with an output on GPIO 12
      write(CLK_HSTX_CTRL, 1 << 11);
      write(CLK_HSTX_CTRL + 4, 3 << 16);
      write(GPIO12 + 4, 0);
    } else {
      // The RTC: Wednesday, 2024-02-28 23:59:50
      write(RTC, 46874);
      write(RTC + 0x04, (2024 << 12) | (2 << 8) | 28);
      write(RTC + 0x08, (3 << 24) | (23 << 16) | (59 << 8) | 50);
      write(RTC + 0x0c, 1 << 4);
      write(RTC + 0x0c, 1);
    }
    // ADC divider with a fraction, results to the FIFO with requests
    write(at.adc + 0x10, (200 << 8) | 0x55);
    write(at.adc + 0x08, 1 | (1 << 3) | (1 << 24));
    // UART 1 with a fractional divider, SPI 0 at clk_peri / 14, both with DMA requests
    write(at.uart1 + 0x24, 67);
    write(at.uart1 + 0x28, 52);
    write(at.uart1 + 0x2c, 0x70);
    write(at.uart1 + 0x48, 2);
    write(at.uart1 + 0x30, 0x301);
    write(at.spi0 + 0x10, 2);
    write(at.spi0, (6 << 8) | 7);
    write(at.spi0 + 0x24, 2);
    write(at.spi0 + 0x04, 2);
    // PIO 1 pushes a counter, at clock divider 2.5
    const program = [0xa0c9 /* mov isr, ~x */, 0x8000 /* push noblock */, 0x0040 /* jmp x--, 0 */];
    program.forEach((instruction, i) => write(at.pio1 + 0x48 + 4 * i, instruction));
    write(at.pio1 + 0xc8, 2.5 * 0x10000);
    write(at.pio1 + 0xcc, 2 << 12); // wraps after the third instruction
    // DMA timer 0: two transfers in seven cycles
    write(at.dma + at.dmaTimer0, (2 << 16) | 7);
    [0x44332211, 0x88776655, 0xccbbaa99, 0x00ffeedd].forEach((v, i) => write(source + 4 * i, v));
  };

  const divide = () => {
    const cases: [boolean, number, number][] = [
      [false, 0xffffffff, 1],
      [false, 100, 7],
      [true, -100, 7],
      [true, 0x80000000, -1],
      [true, -5, 0],
    ];
    for (const [signed, dividend, divisor] of cases) {
      write(SIO + (signed ? 0x68 : 0x60), dividend);
      write(SIO + (signed ? 0x6c : 0x64), divisor);
      read(SIO + 0x74);
      read(SIO + 0x70);
    }
  };

  const resetCore1 = () => {
    write(PSM + 0x2004, PSM_PROC1);
    run(1000);
    read(PSM + 0x0c);
    script.push('state');
    write(PSM + 0x3004, PSM_PROC1);
    run(5000);
    script.push('state');
  };

  const startWork = () => {
    startSlice(0, 1.5, 9, 0x0003_0005);
    write(at.adc, 1 | (1 << 3) | (1 << 12)); // channel 1, free-running
    write(at.pio1, 1);
    // Too long to end before compare(), which then sees them in all states of a transfer
    const count = 1_000_000;
    dma(0, [source, target, count], TREQ_TIMER0, 2, { incrRead: 1 });
    dma(1, [source, target + 0x04, count], at.treq.pwmWrap0, 2, { incrRead: 1, high: 1 });
    dma(2, [at.adc + 0x0c, target + 0x100, count], at.treq.adc, 1, { incrWrite: 1 });
    dma(3, [source, at.uart1, count], at.treq.uart1Tx, 0, { incrRead: 1 });
    dma(4, [source, at.spi0 + 0x08, count], at.treq.spi0Tx, 0, { incrRead: 1 });
    dma(5, [at.pio1 + 0x20, target + 0x08, count], at.treq.pio1Rx0, 2, {});
    // Two that always want to move, so that they compete
    dma(6, [source, target + 0x0c, count], TREQ_PERMANENT, 2, {});
    dma(7, [source + 4, target + 0x10, count], TREQ_PERMANENT, 2, {});
    if (chip === 'rp2350') {
      // DVI in RGB332
      write(HSTX + 0x04, 1 << 8);
      write(HSTX + 0x24, 0x04080100);
      write(HSTX + 0x28, 0x00405d3a);
      write(HSTX_FIFO + 4, 0x2000); // pixels without an end
      write(HSTX, 0x50050203);
      dma(8, [source, HSTX_FIFO + 4, count], DREQ_HSTX, 2, { incrRead: 1, high: 1 });
    }
  };

  const compare = () => {
    [slice(0) + 8, slice(1) + 8].forEach(read);
    [0x24, 0x28, at.timerIntr].forEach((offset) => read(at.timer + offset));
    [0x04, 0x08].forEach((offset) => read(at.adc + offset));
    [at.uart1 + 0x18, at.spi0 + 0x0c, at.spi0 + 0x08].forEach(read);
    [0x08, 0x10, 0x100].forEach((offset) => read(target + offset));
    for (let channel = 0; channel < 8; channel++) read(at.dma + 0x40 * channel + 8);
    read(at.pio1 + 0xd4);
    if (chip === 'rp2350') {
      [GPIO12, HSTX_FIFO, at.dma + 0x208].forEach(read);
      [POWMAN + 0x74, POWMAN + 0x70, SIO + 0x1b0, SIO + 0x1b4].forEach(read);
    } else {
      [RTC + 0x1c, RTC + 0x18].forEach(read);
    }
    script.push('state');
  };

  const stopWork = () => {
    // The clock can only jump far without the short periods
    write(slice(0), 0);
    write(at.adc, 1);
    write(at.pio1, 0);
    write(at.dma + at.dmaAbort, chip === 'rp2350' ? 0x1ff : 0xff);
    if (chip === 'rp2350') {
      write(RESETS + 0x2000, 1 << 3); // empties the FIFO
      write(RESETS + 0x3000, 1 << 3);
    }
    run(5000);
  };

  run(400_000);
  setUp();
  if (chip === 'rp2040') divide();
  else resetCore1();
  for (const jump of [
    `clock ${2 ** 31 - 0.2 * MS}`,
    `cycles ${2 ** 31 - 1_000_000}`,
    `clock ${2 ** 32 - 0.2 * MS}`,
    // PWM slice 1 passes 2^31 and 2^32 counts
    `clock ${20 * SECOND}`,
    `clock ${40 * SECOND}`,
  ]) {
    script.push(jump);
    startWork();
    run(120_000);
    compare();
    stopWork();
  }
  return script;
}
