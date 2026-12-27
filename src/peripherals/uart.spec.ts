import { describe, expect, it } from 'vitest';
import { RP2040 } from '../rp2040';
import { RPUART } from './uart';

const UARTIBRD = 0x24;
const UARTFBRD = 0x28;
const OFFSET_UARTLCR_H = 0x2c;
const UARTRIS = 0x3c;
const UARTICR = 0x44;
const OERIS = 1 << 10;

describe('UART', () => {
  it('should correctly return wordLength based on UARTLCR_H value', () => {
    const rp2040 = new RP2040();
    const uart = new RPUART(rp2040, 'UART', 0, { rx: 0, tx: 0 });
    uart.writeUint32(OFFSET_UARTLCR_H, 0x70);
    expect(uart.wordLength).toEqual(8);
  });

  it('should correctly calculate the baud rate based on UARTIBRD, UARTFBRD values', () => {
    const rp2040 = new RP2040();
    const uart = new RPUART(rp2040, 'UART', 0, { rx: 0, tx: 0 });
    uart.writeUint32(UARTIBRD, 67); // Values taken from example in section 4.2.7.1. of the datasheet
    uart.writeUint32(UARTFBRD, 52);
    expect(uart.baudRate).toEqual(115207);
  });

  it('should set the overrun interrupt when a byte arrives while the FIFO is full', () => {
    const rp2040 = new RP2040();
    const uart = new RPUART(rp2040, 'UART', 0, { rx: 0, tx: 0 });
    for (let i = 0; i < 32; i++) {
      uart.feedByte(i);
    }
    expect(uart.readUint32(UARTRIS) & OERIS).toEqual(0);
    uart.feedByte(32);
    expect(uart.readUint32(UARTRIS) & OERIS).toEqual(OERIS);
    uart.writeUint32Atomic(UARTICR, OERIS, 0);
    expect(uart.readUint32(UARTRIS) & OERIS).toEqual(0);
  });
});
