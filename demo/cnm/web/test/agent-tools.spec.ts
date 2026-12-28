import * as fs from 'fs';
import * as path from 'path';
import { beforeAll, describe, expect, it } from 'vitest';
import { AgentTools, checkArguments, parse6510Address, parseAddress } from '../src/agent-tools';
import { TOOLS } from '../src/agent-protocol';
import { SymbolTable } from '../src/chip-view';
import { firmwareFromFiles } from '../src/firmware-files';
import { Session, SessionView } from '../src/session';

describe('tool arguments', () => {
  it('fills in defaults', () => {
    expect(checkArguments('step', {})).toEqual({ unit: 'step', count: 1 });
    expect(checkArguments('run_until_pc', { chip: 'VIC', address: 'main' })).toEqual({
      chip: 'VIC',
      core: 0,
      address: 'main',
      max_cycles: 8_000_000,
    });
  });

  it.each([
    ['nope', {}, /Unknown tool "nope".*status/],
    ['status', { chip: 'VIC' }, /no argument "chip"/],
    ['seek', {}, /needs the argument "cycle"/],
    ['seek', { cycles: 1 }, /no argument "cycles". Allowed: cycle/],
    ['seek', { cycle: '5' }, /"cycle" must be an integer, got "5"/],
    ['seek', { cycle: 1.5 }, /must be an integer/],
    ['seek', { cycle: -1 }, /must be at least 0/],
    ['step', { count: 1001 }, /between -1000 and 1000, got 1001/],
    ['step', { unit: 'cycle6510' }, /one of step, cycle, line, frame/],
    ['read_chip', { chip: 'main' }, /one of MAIN, VIC, OUTPUT, CIA1, CIA2/],
    ['read_memory', { chip: 'VIC', address: true }, /a string or an integer/],
    ['find_symbol', { chip: 'VIC', text: '' }, /must not be empty/],
  ])('%s %j is refused', (tool, args, message) => {
    expect(() => checkArguments(tool, args as Record<string, unknown>)).toThrow(message);
  });

  it('reads addresses', () => {
    const table = new SymbolTable([
      { address: 0x20000100, size: 0, name: 'f' },
      { address: 0x20000100, size: 0x10, name: 'f' },
      { address: 0x20000200, size: 4, name: 'state' },
      { address: 0x20000300, size: 4, name: 'state' },
      { address: 0x20000400, size: 4, name: 'operator+' },
    ]);
    const parse = (value: unknown) => parseAddress(value, table, 'VIC');
    expect(parse(0x20001234)).toBe(0x20001234);
    expect(parse('0x20001234')).toBe(0x20001234);
    expect(parse('f')).toBe(0x20000100);
    expect(parse('f+0x10')).toBe(0x20000110);
    expect(parse('f + 4')).toBe(0x20000104);
    expect(parse('operator+')).toBe(0x20000400);
    expect(() => parse('state')).toThrow(/ambiguous in VIC: 0x20000200, 0x20000300/);
    expect(() => parse('stat')).toThrow(/no symbol "stat". Similar: state/);
    expect(() => parse(-4)).toThrow();
    expect(() => parse('0x123456789')).toThrow(/outside/);
    expect(table.search('F')).toEqual([{ address: 0x20000100, size: 0x10, name: 'f' }]);
  });

  it('reads 6510 addresses', () => {
    for (const value of ['0xe5cd', '$E5CD', 0xe5cd]) expect(parse6510Address(value)).toBe(0xe5cd);
    for (const value of ['$10000', 65536, -1, 'e5cd', '']) {
      expect(() => parse6510Address(value)).toThrow(/0 to 0xffff/);
    }
  });

  it('says that nothing is loaded', async () => {
    const tools = new AgentTools(new Session({ onView: () => 0, onTimeline: () => 0 }));
    await expect(tools.call('status', {})).rejects.toThrow(/Nothing is loaded/);
  });
});

// The firmware is not part of the repository.
const cnmDir = path.join(__dirname, '../../../../../cnm');

describe.skipIf(!fs.existsSync(cnmDir))('tools with the cnm firmware', () => {
  let view: SessionView;
  const session = new Session({ onView: (v) => (view = v), onTimeline: () => undefined });
  const tools = new AgentTools(session);
  const call = async (tool: string, args: Record<string, unknown> = {}) =>
    (await tools.call(tool, args)).text;

  beforeAll(async () => {
    const files = fs
      .readdirSync(cnmDir)
      .filter((name) => /\.(hex|map)$/.test(name))
      .map((name) => ({ name, text: fs.readFileSync(path.join(cnmDir, name), 'utf-8') }));
    await session.openFirmware(firmwareFromFiles(files));
  });

  it('implements every tool', async () => {
    const args: Record<string, Record<string, unknown>> = {
      seek: { cycle: 0 },
      run_until_pc: { chip: 'MAIN', address: 0, max_cycles: 100 },
      run_until_6510_address: { address: '$e5cd', max_cycles: 100 },
      run_until_raster: { line: 51, max_cycles: 100 },
      run_until_tag: { chip: 'MAIN', tag: 'no such tag', max_cycles: 100 },
      find_memory_change: { chip: 'MAIN', address: '0x20000000', direction: 'backward' },
      find_iec_change: { max_cycles: 100 },
      read_chip: { chip: 'CIA1' },
      read_memory: { chip: 'CIA1', address: 'main' },
      find_symbol: { chip: 'CIA1', text: 'main' },
      find_pixel_write: { x: 0, y: 0 },
    };
    for (const { name } of TOOLS) {
      expect(await call(name, args[name]), name).toMatch(/cycle \d+|0x[0-9a-f]{8}/);
    }
    expect(view.chipId).toBe(3);
    expect((await tools.call('screenshot', {})).picture?.pixels.length).toBe(400 * 300);
  }, 30_000);

  it('says where a run ended, and why', async () => {
    await call('seek', { cycle: 0 });
    await call('step', { count: 50 });
    const { pc } = view.chip.cores[0];
    expect(pc).toBeGreaterThan(0);
    const cycles = view.cycles;
    expect(await call('step', { count: -50 })).toMatch(/^Now at cycle 0 /);
    await call('read_chip', { chip: 'CIA1' });
    expect(await call('run_until_pc', { chip: 'CIA1', address: pc })).toMatch(/^Reached: CIA1/);
    expect(view.cycles).toBeLessThanOrEqual(cycles);
    const from = view.cycles;
    const text = await call('run_until_tag', { chip: 'VIC', tag: 'no such tag', max_cycles: 1000 });
    expect(text).toMatch(/^Not reached within 1000 cycles/);
    expect(view.cycles).toBeGreaterThanOrEqual(from + 1000);
    expect(text).toContain(`Now at cycle ${view.cycles} `);
  }, 30_000);

  it('rejects when another command takes over', async () => {
    const endless = call('run_until_pc', { chip: 'MAIN', address: 0, max_cycles: 1e9 });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await call('status')).toContain('running');
    void session.pause();
    await expect(endless).rejects.toThrow(/Interrupted.* got to cycle \d+/);
    expect(await call('status')).toContain('paused');
  }, 30_000);
});
