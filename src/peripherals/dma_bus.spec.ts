import { describe, expect, it } from 'vitest';
import { RP2040 } from '../rp2040';
import { RP2350 } from '../rp2350';
import { dmaTransferCycles } from './dma_bus';

const SRAM = 0x20001000;
const SRAM2 = 0x20003000;
const APB = 0x400a8014; // RP2350 PWM CH1_CC
const APB_RP2040 = 0x40050020; // PWM CH1_CC
const PIO_TXF = 0x50200010;
const PIO_RXF = 0x50200020;
const USB_REGISTER = 0x50110000;
const USB_DPRAM = 0x50100100;

const DMA = 0x50000000;
const PERMANENT = 0x3f;
const WORDS = 100;

describe('DMA bus cycles', () => {
  it('has the cycles per word of an RP2350A', () => {
    for (const [from, to, cycles] of [
      [SRAM, SRAM2, 1],
      [APB, SRAM, 3],
      [SRAM, APB, 4],
      [APB, APB, 7],
      [SRAM, PIO_TXF, 1],
      [PIO_RXF, SRAM, 1],
      [PIO_RXF, PIO_TXF, 2],
      [PIO_RXF, USB_REGISTER, 2],
      [PIO_RXF, APB, 4],
      [APB, PIO_TXF, 3],
      [USB_DPRAM, SRAM, 2],
      [SRAM, USB_DPRAM, 1],
      [USB_DPRAM, USB_DPRAM, 3],
      [USB_DPRAM, PIO_TXF, 3],
      [USB_DPRAM, APB, 4],
    ]) {
      expect([from, to, dmaTransferCycles(from, to)]).toEqual([from, to, cycles]);
    }
  });

  const chips = [
    {
      name: 'RP2040',
      create: () => new RP2040(),
      apb: APB_RP2040,
      ctrl: (ch: number) => (PERMANENT << 15) | (ch << 11),
      busy: 1 << 24,
    },
    {
      name: 'RP2350',
      create: () => new RP2350({ coreArch: 'riscv' }),
      apb: APB,
      ctrl: (ch: number) => (PERMANENT << 17) | (ch << 13),
      busy: 1 << 26,
    },
  ];

  it.each(chips)('$name stays busy until the last write is over', (info) => {
    const { apb, busy } = info;
    for (const [from, to, cycles] of [
      [SRAM, apb, 4],
      [apb, SRAM, 3],
      [apb, apb, 7],
    ]) {
      const chip = info.create();
      const base = DMA + 0x40;
      const INCR_READ = 1 << 4;
      chip.writeUint32(base, from);
      chip.writeUint32(base + 4, to);
      chip.writeUint32(base + 8, WORDS);
      const incr = from === SRAM ? INCR_READ : 0;
      chip.writeUint32(base + 0xc, info.ctrl(1) | incr | (2 << 2) | 1);
      const cycle = 1e9 / chip.clkSys;
      let taken = 0;
      while (chip.readUint32(base + 0xc) & busy && taken < 10000) {
        chip.clock.tick(cycle);
        taken++;
      }
      expect(Math.abs(taken - WORDS * cycles)).toBeLessThanOrEqual(5);
    }
  });
});
