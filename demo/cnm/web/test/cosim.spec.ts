import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it, vi } from 'vitest';
import {
  BUS_GPIO,
  Cosim,
  CosimFirmware,
  FLOPPY,
  NO_LINE_DELAYS,
  RUNNER_STATE_SIZE,
  RunnerState,
  SID,
} from '../src/cosim';
import { GPIOPinState } from '../../../../src/gpio-pin';

// The chips report every access to an unimplemented register.
for (const level of ['info', 'warn', 'error'] as const) {
  vi.spyOn(console, level).mockImplementation(() => undefined);
}

function sameBytes(a: Uint8Array[], b: Uint8Array[]): boolean {
  return a.length === b.length && a.every((part, i) => Buffer.compare(part, b[i]) === 0);
}

function runTo(cosim: Cosim, cycles: number) {
  while (cosim.mainCycles < cycles) {
    const stop = cosim.step();
    if (stop) throw new Error(stop.message);
  }
}

describe('RunnerState', () => {
  function filledState(): RunnerState {
    const state = new RunnerState();
    state.busState = 3;
    state.vicL = 311;
    state.mainCycleStartOff = 0x20001234;
    state.lineChanges = 77;
    state.busCycleStartAt = 2 ** 40 + 1;
    state.renderIdleCycles = 17;
    state.mcuCyclesBehind[2] = -0.2625;
    state.pioCyclesBehind[4] = 5;
    state.pinStateInp[1 * 9 + 2] = GPIOPinState.High;
    state.pinStateRes[8] = 0x2aaa9;
    state.tags[0][0] = 'cycle start';
    state.ports[1] = 0xff3f;
    state.lines = 0b1001;
    state.linePulls[7] = -2;
    state.lineReleased[3] = 9;
    state.typed = 6;
    state.waitingSince = 2 ** 35;
    state.tags[5][1] = '\xe4'.repeat(40);
    state.mcuCyclesBehind[SID] = -3;
    state.pioCyclesBehind[SID] = 2;
    state.pinStateInp[5 * 9 + 8] = GPIOPinState.Low;
    state.tags[SID][1] = 'sid idle';
    return state;
  }

  it('reads version 2, which ends after the tags', () => {
    const old = filledState().encode().slice(0, 808);
    new DataView(old.buffer).setInt32(0, 2, true);
    const state = new RunnerState();
    state.linePulls.fill(5);
    state.decode(old);
    expect(state.lines).toBe(0b1001);
    expect(state.tags[0][0]).toBe('cycle start');
    expect([...state.linePulls]).toEqual(Array(8).fill(0));
  });

  it('reads version 3, which has no SID', () => {
    const old = filledState().encode().slice(0, 856);
    new DataView(old.buffer).setInt32(0, 3, true);
    const state = filledState();
    state.decode(old);
    expect(state.linePulls[7]).toBe(-2);
    expect(state.mcuCyclesBehind[2]).toBe(-0.2625);
    expect([state.mcuCyclesBehind[SID], state.pioCyclesBehind[SID]]).toEqual([0, 0]);
    expect([...state.pinStateInp.subarray(45)]).toEqual(Array(9).fill(GPIOPinState.InputPullUp));
    expect(state.tags[SID]).toEqual(['', '']);
  });

  it('has the layout of FORMAT.md', () => {
    const bytes = filledState().encode();
    const view = new DataView(bytes.buffer);
    expect(bytes.length).toBe(RUNNER_STATE_SIZE);
    expect(view.getInt32(0, true)).toBe(4);
    expect([view.getFloat64(856, true), view.getFloat64(864, true)]).toEqual([-3, 2]);
    expect(view.getInt32(872 + 8 * 4, true)).toBe(GPIOPinState.Low);
    expect(Buffer.from(bytes.subarray(944, 953)).toString('latin1')).toBe('sid idle\0');
    expect(view.getInt32(808 + 7 * 4, true)).toBe(-2);
    expect(view.getInt32(840 + 3 * 4, true)).toBe(9);
    expect(view.getInt32(4, true)).toBe(3);
    expect(view.getInt32(16, true)).toBe(311);
    expect(view.getInt32(20, true)).toBe(-1);
    expect(view.getInt32(24, true)).toBe(0x20001234);
    expect(view.getInt32(28, true)).toBe(77);
    expect(view.getFloat64(32, true)).toBe(2 ** 40 + 1);
    expect(view.getFloat64(88, true)).toBe(17);
    expect(view.getFloat64(96 + 2 * 8, true)).toBe(-0.2625);
    expect(view.getFloat64(144 + 4 * 8, true)).toBe(5);
    expect(view.getInt32(184, true)).toBe(GPIOPinState.InputPullUp);
    expect(view.getInt32(184 + (1 * 9 + 2) * 4, true)).toBe(GPIOPinState.High);
    expect(view.getInt32(364 + 8 * 4, true)).toBe(0x2aaa9);
    expect([400, 404, 408, 412].map((at) => view.getInt32(at, true))).toEqual([
      0xffff, 0xff3f, 0b1001, 6,
    ]);
    expect(view.getFloat64(416, true)).toBe(2 ** 35);
    expect(Buffer.from(bytes.subarray(424, 436)).toString('latin1')).toBe('cycle start\0');
    // tags are cut to 31 characters
    expect(bytes[807 - 1]).toBe(0xe4);
    expect(bytes[807]).toBe(0);
  });

  it('decodes what it encoded', () => {
    const bytes = filledState().encode();
    const embedded = new Uint8Array(RUNNER_STATE_SIZE + 3);
    embedded.set(bytes, 3);
    const state = new RunnerState();
    state.decode(embedded.subarray(3));
    expect(state.encode()).toEqual(bytes);
    expect(state.tags[0]).toEqual(['cycle start', '']);
  });

  it('refuses another size or version', () => {
    const state = new RunnerState();
    expect(() => state.decode(new Uint8Array(RUNNER_STATE_SIZE - 4))).toThrow(/bytes/);
    expect(() => state.decode(new Uint8Array(RUNNER_STATE_SIZE))).toThrow(/version 0/);
  });
});

describe('Cosim with idle chips', () => {
  // An endless loop at the entry point: c.j . at 0x10000036, b . at 0x10000000
  const riscv = ':020000041000EA\n:0200360001A027\n:00000001FF\n';
  const arm = ':020000041000EA\n:02000000FEE719\n:00000001FF\n';
  const firmware: CosimFirmware = {
    hex: [riscv, riscv, arm, arm, arm],
    cpuAddrOffset: 0x20000000,
    frameBufferOffset: 0x20000000,
  };

  it('passes a driven level to all chips after 7 cycles', () => {
    const cosim = new Cosim(firmware);
    const d0 = BUS_GPIO[1];
    const setInput = vi.spyOn(cosim.chips[4].gpio[d0], 'setInputValue');
    cosim.runner.pinStateInp[3 * 9 + 1] = GPIOPinState.High;
    const start = cosim.mainCycles;
    while (setInput.mock.calls.length === 0) expect(cosim.step()).toBeNull();
    expect(setInput).toHaveBeenCalledWith(true);
    // the value is there after the 8th bus tick: the one that queued it, then the latency
    expect(cosim.mainCycles - start).toBeGreaterThanOrEqual(8);
    expect(cosim.runner.pinStateRes[1] & 0b11).toBe(0b10);
  });

  it('reports a PIO error as stop', () => {
    const cosim = new Cosim(firmware);
    cosim.chips[3].pio[1].fdebug = 1 << 25;
    expect(cosim.step()).toEqual({ reason: 'error', message: 'CIA1 PIO 1 TX STALL: 2' });
  });

  describe('with the SID', () => {
    const withSid = { ...firmware, hex: [...firmware.hex, null, arm] };

    it('puts it on the bus', () => {
      const cosim = new Cosim(withSid);
      expect(cosim.floppy).toBeNull();
      const [d0, d1] = BUS_GPIO.slice(1).map((gpio, pin) => ({ gpio, pin: pin + 1 }));
      const sid = vi.spyOn(cosim.chip(SID).gpio[d0.gpio], 'setInputValue');
      const cia1 = vi.spyOn(cosim.chip(3).gpio[d1.gpio], 'setInputValue');
      cosim.runner.pinStateInp[3 * 9 + d0.pin] = GPIOPinState.High; // CIA1
      cosim.chip(SID).writeUint32(0x40014004 + d1.gpio * 8, 5); // SIO
      cosim.chip(SID).writeUint32(0xd0000014, 1 << d1.gpio); // GPIO_OUT_SET
      cosim.chip(SID).writeUint32(0xd0000024, 1 << d1.gpio); // GPIO_OE_SET
      while (cosim.mainCycles < 30) expect(cosim.step()).toBeNull();
      expect(sid).toHaveBeenCalledWith(true);
      expect(cia1).toHaveBeenCalledWith(true);
    });

    it('steps it at the clock of MAIN', () => {
      const cosim = new Cosim(withSid);
      runTo(cosim, 5000);
      expect(Math.abs(cosim.chip(SID).core0.cycles - cosim.mainCycles)).toBeLessThan(10);
    });

    it('lets its audio output run dry, and reports other PIO errors', () => {
      const cosim = new Cosim(withSid);
      cosim.chip(SID).pio[1].fdebug = 1 << 24;
      expect(cosim.step()).toBeNull();
      cosim.chip(SID).pio[1].fdebug = 1 << 16;
      expect(cosim.step()).toEqual({ reason: 'error', message: 'SID PIO 1 TX OVERFLOW: 1' });
    });

    it.each([
      ['alone', withSid.hex],
      ['and the drive', [...firmware.hex, riscv, arm]],
    ])('restores snapshots: %s', (_, hex) => {
      const cosim = new Cosim({ ...firmware, hex });
      cosim.chip(SID).sram[100] = 42;
      cosim.runner.tags[SID][0] = 'sid';
      runTo(cosim, 1000);
      const snapshot = cosim.snapshot();
      expect(snapshot.map((part) => part.length > 0)).toEqual([
        true,
        ...hex.map((text) => text !== null),
      ]);
      const restored = new Cosim({ ...firmware, hex });
      restored.restore(snapshot);
      expect(restored.chip(SID).sram[100]).toBe(42);
      expect(sameBytes(restored.snapshot(), snapshot)).toBe(true);
      runTo(cosim, 2000);
      runTo(restored, 2000);
      expect(sameBytes(restored.snapshot(), cosim.snapshot())).toBe(true);
    });

    it('samples the duty cycle of GPIO 13', () => {
      const sound: number[] = [];
      const cosim = new Cosim(withSid, {
        onSound: (index, value) => {
          expect(index).toBe(sound.length);
          sound.push(value);
        },
      });
      const slice = 0x40050000 + 6 * 20;
      runTo(cosim, 9080);
      cosim.chip(SID).writeUint32(slice + 16, 999); // TOP
      cosim.chip(SID).writeUint32(slice + 12, 750 << 16); // CC, channel B
      cosim.chip(SID).writeUint32(slice, 1); // CSR
      runTo(cosim, 9080 + 9071 * 2);
      expect(sound[0]).toBe(-32767); // off
      expect(Math.abs(sound[2] - 16384)).toBeLessThan(2);
    });

    it('needs the other chips', () => {
      const hex = [riscv, riscv, arm, null, arm, null, arm];
      expect(() => new Cosim({ ...firmware, hex })).toThrow(/missing: CIA1/);
    });
  });

  it('restores joined PIO FIFOs into a fresh instance', () => {
    const cosim = new Cosim(firmware);
    const [, , output] = cosim.chips;
    output.writeUint32(0x502000d0, 1 << 30); // SM0_SHIFTCTRL: join TX
    for (let i = 1; i <= 7; i++) output.writeUint32(0x50200010, i);
    const snapshot = cosim.snapshot();

    const restored = new Cosim(firmware);
    restored.restore(snapshot);
    expect(restored.chips[2].pio[0].machines[0].txFIFO.items).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(sameBytes(restored.snapshot(), snapshot)).toBe(true);
  });

  describe('lines to the drive', () => {
    const PA = 11;
    const SIO = 0xd0000000;

    /** Pulls pins low, as firmware does it on an open collector pin, and lets go of the others. */
    function pull(cosim: Cosim, chip: number, gpios: number[]) {
      const mask = gpios.reduce((bits, gpio) => bits | (1 << gpio), 0);
      const { gpio } = cosim.chips[chip];
      const rp2350 = chip === 0 || chip === FLOPPY;
      for (const n of gpios) {
        cosim.chips[chip].writeUint32((rp2350 ? 0x40028004 : 0x40014004) + n * 8, 5); // SIO
        if (rp2350) cosim.chips[chip].writeUint32(0x40038004 + n * 4, 0x40); // not isolated
        else cosim.chips[chip].writeUint32(0x4001c004 + n * 4, 0x40);
        expect(gpio[n].inputEnable).toBe(true);
      }
      cosim.chips[chip].writeUint32(SIO + (rp2350 ? 0x30 : 0x20), mask); // GPIO_OE
      cosim.step();
    }

    const create = (lineDelays = NO_LINE_DELAYS, floppyClock = 400) =>
      new Cosim({ ...firmware, hex: [...firmware.hex, riscv], lineDelays, floppyClock });
    const levels = (cosim: Cosim) => cosim.lineStates().map(({ level }) => (level ? 1 : 0));
    const inputs = (cosim: Cosim, chip: number, gpios: number[]) =>
      gpios.map((n) => (cosim.chips[chip].gpio[n]['rawInputValue'] ? 1 : 0));

    it('inverts what CIA2 drives', () => {
      const cosim = create();
      cosim.step();
      expect(levels(cosim)).toEqual([0, 0, 0, 1]);
      expect(cosim.lineStates()[1]).toEqual({ label: 'CLK', level: false, pulledBy: ['CIA2'] });
      pull(cosim, 4, [PA + 3, PA + 4, PA + 5]);
      expect(levels(cosim)).toEqual([1, 1, 1, 1]);
      expect(inputs(cosim, FLOPPY, [2, 3, 4, 5])).toEqual([1, 1, 1, 1]);
      pull(cosim, 4, [PA + 3, PA + 5]);
      expect(levels(cosim)).toEqual([1, 0, 1, 1]);
      expect(inputs(cosim, FLOPPY, [2, 3, 4, 5])).toEqual([1, 0, 1, 1]);
    });

    it('lets the CIAs read back their own pins, and the lines', () => {
      const cosim = create();
      pull(cosim, 3, [PA + 7, 0]);
      expect(inputs(cosim, 3, [PA, PA + 7, 0])).toEqual([1, 0, 0]);
      pull(cosim, 4, [PA + 3, PA + 4, PA + 5]);
      expect(inputs(cosim, 4, [11, 12, 13, 14, 15, 16, 17, 18])).toEqual([1, 1, 1, 0, 0, 0, 1, 1]);
      pull(cosim, FLOPPY, [4]);
      expect(inputs(cosim, 4, [11, 12, 13, 14, 15, 16, 17, 18])).toEqual([1, 1, 1, 0, 0, 0, 1, 0]);
      expect(inputs(cosim, FLOPPY, [3, 4])).toEqual([1, 0]);
      expect(cosim.lineStates()[2].pulledBy).toEqual(['FLOPPY']);
    });

    it('passes RESET from MAIN to the drive', () => {
      const cosim = create();
      pull(cosim, 0, [18]);
      expect(levels(cosim)[3]).toBe(0);
      expect(inputs(cosim, FLOPPY, [5])).toEqual([0]);
      expect(inputs(cosim, 0, [18])).toEqual([0]);
      const { lineChanges } = cosim.runner;
      pull(cosim, 0, []);
      expect(levels(cosim)[3]).toBe(1);
      expect(cosim.runner.lineChanges).toBe(lineChanges + 1);
    });

    /** Steps until a line has the given level; returns the cycles since `from`. */
    function cyclesUntil(cosim: Cosim, line: number, level: number, from: number) {
      while (levels(cosim)[line] !== level && cosim.mainCycles < from + 1000) cosim.step();
      return cosim.mainCycles - from;
    }
    /** The level is only looked at after each step of MAIN. */
    function expectAbout(cycles: number, delay: number) {
      expect(cycles).toBeGreaterThanOrEqual(delay);
      expect(cycles).toBeLessThan(delay + 8);
    }

    it('delays edges: rising ones more, and those through the inverter', () => {
      const cosim = create({ fall: 8, rise: 20, inverter: 5 });
      const CIA2 = 4;
      pull(cosim, CIA2, [PA + 3, PA + 4, PA + 5]);
      for (let i = 0; i < 50; i++) cosim.step();
      expect(levels(cosim)).toEqual([1, 1, 1, 1]);

      pull(cosim, FLOPPY, [3]);
      let start = cosim.mainCycles;
      expectAbout(cyclesUntil(cosim, 1, 0, start), 8);
      pull(cosim, FLOPPY, []);
      start = cosim.mainCycles;
      expectAbout(cyclesUntil(cosim, 1, 1, start), 20);

      pull(cosim, CIA2, [PA + 3, PA + 5]);
      start = cosim.mainCycles;
      expectAbout(cyclesUntil(cosim, 1, 0, start), 13);
      pull(cosim, CIA2, [PA + 3, PA + 4, PA + 5]);
      start = cosim.mainCycles;
      expectAbout(cyclesUntil(cosim, 1, 1, start), 25);
    });

    it('stays low if the line has no time to rise', () => {
      const cosim = create({ fall: 8, rise: 200, inverter: 5 });
      pull(cosim, 4, [PA + 3, PA + 4, PA + 5]);
      pull(cosim, FLOPPY, [3]);
      for (let i = 0; i < 300; i++) cosim.step();
      expect(levels(cosim)[1]).toBe(0);
      const { lineChanges } = cosim.runner;
      pull(cosim, FLOPPY, []);
      const start = cosim.mainCycles;
      while (cosim.mainCycles < start + 100) cosim.step();
      pull(cosim, FLOPPY, [3]);
      while (cosim.mainCycles < start + 500) cosim.step();
      expect(cosim.runner.lineChanges).toBe(lineChanges);
    });

    it('continues from a snapshot with an edge on its way', () => {
      const delays = { fall: 8, rise: 100, inverter: 5 };
      const cosim = create(delays);
      pull(cosim, 4, [PA + 3, PA + 4, PA + 5]);
      for (let i = 0; i < 200; i++) cosim.step();
      const restored = create(delays);
      for (const gpios of [[3], []]) {
        pull(cosim, FLOPPY, gpios);
        restored.restore(cosim.snapshot());
        for (let i = 0; i < 100; i++) {
          cosim.step();
          restored.step();
          expect(restored.runner.encode()).toEqual(cosim.runner.encode());
        }
        expect(levels(restored)[1]).toBe(gpios.length ? 0 : 1);
      }
    });

    it('runs the drive with its own clock', () => {
      for (const clock of [200, 400, 405]) {
        const cosim = create(NO_LINE_DELAYS, clock);
        const start = cosim.floppy!.core0.cycles;
        while (cosim.mainCycles < 20000) cosim.step();
        const cycles = cosim.floppy!.core0.cycles - start;
        expect(Math.abs(cycles / cosim.mainCycles - clock / 400)).toBeLessThan(0.005);
      }
    });

    it('refuses bad delays and clocks', () => {
      expect(() => create({ fall: 8, rise: 7, inverter: 0 })).toThrow(/delays/);
      expect(() => create({ fall: 30, rise: 30, inverter: 5 })).toThrow(/delays/);
      expect(() => create(NO_LINE_DELAYS, NaN)).toThrow(/clock/);
    });
  });

  it('types when the C64 waits for input', () => {
    const memory = 0x20010000;
    const typeText = 'LOAD"$",8\rRUN\r';
    const cosim = new Cosim({ ...firmware, c64MemoryOffset: memory, typeText });
    const { main, runner } = cosim;
    const loop = () => {
      runner.mainCycleStartOff = main.core0.PC;
      cosim.step();
    };
    const pause = () => {
      main.core0.cycles += 16_000_000;
      main.core1.cycles += 16_000_000;
    };
    const keys = () =>
      String.fromCharCode(...main.sram.subarray(0x10277, 0x10277 + main.readUint8(memory + 0xc6)));
    loop();
    expect(runner.waitingSince).toBe(-1); // BASIC has not started
    main.writeUint16(memory + 0x302, 0xa483);
    loop();
    expect(runner.waitingSince).toBeGreaterThan(0);
    pause();
    loop();
    expect(keys()).toBe('LOAD"$",8\r');
    loop();
    expect(runner.waitingSince).toBe(-1); // the C64 has not taken them
    main.writeUint8(memory + 0xc6, 0);
    loop();
    pause();
    loop();
    expect(keys()).toBe('RUN\r');
  });

  it('goes back to before the drive wrote its flash', () => {
    const cosim = new Cosim({ ...firmware, hex: [...firmware.hex, riscv] });
    const floppy = cosim.floppy!;
    const before = cosim.snapshot();
    floppy.flash[0x5000] = 0x12;
    floppy.invalidateFlashDecode(0x5000, 1);
    const after = cosim.snapshot();
    cosim.restore(before);
    expect(floppy.flash[0x5000]).toBe(0xff);
    expect(sameBytes(cosim.snapshot(), before)).toBe(true);
    cosim.restore(after);
    expect(floppy.flash[0x5000]).toBe(0x12);
    expect(sameBytes(cosim.snapshot(), after)).toBe(true);
  }, 20000);

  it('refuses snapshots that do not fit', () => {
    const cosim = new Cosim(firmware);
    const snapshot = cosim.snapshot();
    expect(() => cosim.restore(snapshot.slice(1))).toThrow(/parts/);
    const [runner, main, vic, output] = snapshot;
    const withFloppy = new Cosim({ ...firmware, hex: [...firmware.hex, riscv] });
    expect(() => withFloppy.restore(snapshot)).toThrow(/FLOPPY/);
    expect(() =>
      cosim.restore([runner, output, vic, main, main, main, ...snapshot.slice(6)])
    ).toThrow(/MAIN/);
  });
});

const cnmDir = path.join(__dirname, '../../../../../cnm');

describe.skipIf(!fs.existsSync(cnmDir))('Cosim with the cnm64 firmware', () => {
  function symbolAddress(chip: string, section: string): number {
    const map = fs.readFileSync(path.join(cnmDir, `cnm64_${chip}.elf.map`), 'utf-8');
    const line = map.split('\n').findIndex((l) => l.trim() === section);
    return parseInt(map.split('\n')[line + 1].trim().split(' ')[0]);
  }

  function createCosim(): Cosim {
    const hex = ['main', 'vic', 'output', 'cia1', 'cia2'].map((chip) =>
      fs.readFileSync(path.join(cnmDir, `cnm64_${chip}.hex`), 'utf-8')
    );
    const cpuAddrOffset = symbolAddress('main', '.sbss.addr');
    const frameBufferOffset = symbolAddress('output', '.bss.frame_buffer');
    return new Cosim({ hex, cpuAddrOffset, frameBufferOffset });
  }

  it('continues from a snapshot exactly as without it', () => {
    const cosim = createCosim();
    runTo(cosim, 3000000);
    const first = cosim.snapshot();
    runTo(cosim, 3200000);
    const second = cosim.snapshot();

    const restored = createCosim();
    restored.restore(first);
    expect(sameBytes(restored.snapshot(), first)).toBe(true);
    runTo(restored, 3200000);
    expect(sameBytes(restored.snapshot(), second)).toBe(true);

    // back in time in the same instance
    cosim.restore(first);
    runTo(cosim, 3200000);
    expect(sameBytes(cosim.snapshot(), second)).toBe(true);
    cosim.resetDebugLine();
    restored.resetDebugLine();
    expect(cosim.debugLine()).toBe(restored.debugLine());
  }, 30000);
});
