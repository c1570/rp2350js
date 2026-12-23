const APB = 4;
const AHB_PERIPHERALS = 5;
const USB_DPRAM_PAGE = 0x50100;

/**
 * System clock cycles from one DMA transfer to the next, by the buses it reads and writes
 * (measured on an RP2350A; the RP2040 datasheet gives the same numbers for its APB bridge).
 *
 * The read of a transfer overlaps the write of the previous one, so the slower of the two
 * counts, unless both go through the same peripheral bus.
 */
export function dmaTransferCycles(readAddr: number, writeAddr: number): number {
  const readBus = readAddr >>> 28;
  const writeBus = writeAddr >>> 28;
  let read = 1;
  if (readBus === APB) read = 3;
  else if (readAddr >>> 12 === USB_DPRAM_PAGE) read = 2;
  const write = writeBus === APB ? 4 : 1;
  if (readBus === writeBus && (readBus === APB || readBus === AHB_PERIPHERALS)) {
    return read + write;
  }
  return read > write ? read : write;
}
