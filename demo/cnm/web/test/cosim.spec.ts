import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it, vi } from 'vitest';
import { BUS_GPIO, Cosim, CosimFirmware, RUNNER_STATE_SIZE, RunnerState } from '../src/cosim';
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
    state.busCycleStartAt = 2 ** 40 + 1;
    state.renderIdleCycles = 17;
    state.mcuCyclesBehind[2] = -0.2625;
    state.pioCyclesBehind[4] = 5;
    state.pinStateInp[1 * 9 + 2] = GPIOPinState.High;
    state.pinStateRes[8] = 0x2aaa9;
    state.tags[0][0] = 'cycle start';
    state.tags[4][1] = '\xe4'.repeat(40);
    return state;
  }

  it('has the layout of FORMAT.md', () => {
    const bytes = filledState().encode();
    const view = new DataView(bytes.buffer);
    expect(bytes.length).toBe(RUNNER_STATE_SIZE);
    expect(view.getInt32(0, true)).toBe(1);
    expect(view.getInt32(4, true)).toBe(3);
    expect(view.getInt32(16, true)).toBe(311);
    expect(view.getInt32(20, true)).toBe(-1);
    expect(view.getInt32(24, true)).toBe(0x20001234);
    expect(view.getFloat64(32, true)).toBe(2 ** 40 + 1);
    expect(view.getFloat64(88, true)).toBe(17);
    expect(view.getFloat64(96 + 2 * 8, true)).toBe(-0.2625);
    expect(view.getFloat64(136 + 4 * 8, true)).toBe(5);
    expect(view.getInt32(176, true)).toBe(GPIOPinState.InputPullUp);
    expect(view.getInt32(176 + (1 * 9 + 2) * 4, true)).toBe(GPIOPinState.High);
    expect(view.getInt32(356 + 8 * 4, true)).toBe(0x2aaa9);
    expect(Buffer.from(bytes.subarray(392, 404)).toString('latin1')).toBe('cycle start\0');
    // tags are cut to 31 characters
    expect(bytes[711 - 1]).toBe(0xe4);
    expect(bytes[711]).toBe(0);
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

  it('refuses snapshots that do not fit', () => {
    const cosim = new Cosim(firmware);
    const snapshot = cosim.snapshot();
    expect(() => cosim.restore(snapshot.slice(1))).toThrow(/parts/);
    const [runner, main, vic, output] = snapshot;
    expect(() => cosim.restore([runner, output, vic, main, main, main])).toThrow(/MAIN/);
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
