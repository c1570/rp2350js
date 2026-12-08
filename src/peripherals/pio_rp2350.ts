import { IRPChip } from '../rpchip';
import type { RPPIO } from './pio';

// RP2350 PIO register map additions (functions called by RPPIO when it is on an RP2350): the RX FIFO storage registers, GPIOBASE, the
// interrupt registers (moved up, with eight IRQ flags) and the CTRL bits that act on the
// neighbouring PIO blocks. The instruction set additions live in StateMachine.
const RXF0_PUTGET0 = 0x128; // RXFx_PUTGETy: x = state machine, y = FIFO entry
const RXF3_PUTGET3 = 0x164;
const GPIOBASE = 0x168;
const INTR = 0x16c;
const IRQ0_INTE = 0x170;
const IRQ0_INTF = 0x174;
const IRQ0_INTS = 0x178;
const IRQ1_INTE = 0x17c;
const IRQ1_INTF = 0x180;
const IRQ1_INTS = 0x184;

const CTRL_NEXTPREV_SM_ENABLE = 1 << 24;
const CTRL_NEXTPREV_SM_DISABLE = 1 << 25;
const CTRL_NEXTPREV_CLKDIV_RESTART = 1 << 26;

const SHIFTCTRL_FJOIN_RX_PUT = 1 << 15;
const SHIFTCTRL_FJOIN_RX_GET = 1 << 14;

/** True for the register offsets handled by readRp2350Register/writeRp2350Register. */
export function isRp2350Register(offset: number) {
  return offset >= RXF0_PUTGET0 && offset <= IRQ1_INTS;
}

export function readRp2350Register<ChipType extends IRPChip>(pio: RPPIO<ChipType>, offset: number) {
  if (offset <= RXF3_PUTGET3) {
    // The processor can read the storage when only the state machine writes it
    // (FJOIN_RX_PUT); otherwise the registers do not return the storage.
    const machine = pio.machines[(offset - RXF0_PUTGET0) >> 4];
    const { shiftCtrl, rxFIFO } = machine;
    if (
      shiftCtrl & SHIFTCTRL_FJOIN_RX_PUT &&
      !(shiftCtrl & SHIFTCTRL_FJOIN_RX_GET) &&
      rxFIFO.capacity >= 4
    ) {
      return rxFIFO.buffer[((offset - RXF0_PUTGET0) >> 2) & 3];
    }
    return 0;
  }
  switch (offset) {
    case GPIOBASE:
      return pio.gpiobase;
    case INTR:
      return pio.intRaw;
    case IRQ0_INTE:
      return pio.irq0IntEnable;
    case IRQ0_INTF:
      return pio.irq0IntForce;
    case IRQ0_INTS:
      return pio.irq0IntStatus;
    case IRQ1_INTE:
      return pio.irq1IntEnable;
    case IRQ1_INTF:
      return pio.irq1IntForce;
    case IRQ1_INTS:
      return pio.irq1IntStatus;
  }
  return 0;
}

export function writeRp2350Register<ChipType extends IRPChip>(
  pio: RPPIO<ChipType>,
  offset: number,
  value: number
) {
  if (offset <= RXF3_PUTGET3) {
    // The processor can write the storage when only the state machine reads it
    // (FJOIN_RX_GET).
    const machine = pio.machines[(offset - RXF0_PUTGET0) >> 4];
    const { shiftCtrl, rxFIFO } = machine;
    if (
      shiftCtrl & SHIFTCTRL_FJOIN_RX_GET &&
      !(shiftCtrl & SHIFTCTRL_FJOIN_RX_PUT) &&
      rxFIFO.capacity >= 4
    ) {
      rxFIFO.buffer[((offset - RXF0_PUTGET0) >> 2) & 3] = value;
    }
    return;
  }
  switch (offset) {
    case GPIOBASE:
      pio.gpiobase = value & 16;
      break;
    case IRQ0_INTE:
      pio.irq0IntEnable = value & pio.intMask;
      pio.checkInterrupts();
      break;
    case IRQ0_INTF:
      pio.irq0IntForce = value & pio.intMask;
      pio.checkInterrupts();
      break;
    case IRQ1_INTE:
      pio.irq1IntEnable = value & pio.intMask;
      pio.checkInterrupts();
      break;
    case IRQ1_INTF:
      pio.irq1IntForce = value & pio.intMask;
      pio.checkInterrupts();
      break;
  }
}

/**
 * CTRL can enable, disable and restart the clock dividers of state machines in the
 * previous (PREV_PIO_MASK, bits 19:16) and the next PIO block (NEXT_PIO_MASK, bits 23:20).
 */
export function controlNeighbourPios<ChipType extends IRPChip>(
  pio: RPPIO<ChipType>,
  value: number
) {
  const enableSm = !!(value & CTRL_NEXTPREV_SM_ENABLE);
  const disableSm = !!(value & CTRL_NEXTPREV_SM_DISABLE);
  const clkDivRestart = !!(value & CTRL_NEXTPREV_CLKDIV_RESTART);
  for (let direction = -1; direction <= 1; direction += 2) {
    const affectedPio = pio.neighbour(direction);
    const affectedMachines = direction < 0 ? value >>> 16 : value >>> 20;
    for (let index = 0; index < 4; index++) {
      if (affectedMachines & (1 << index)) {
        if (enableSm) affectedPio.machines[index].enabled = true;
        if (disableSm) affectedPio.machines[index].enabled = false;
        if (clkDivRestart) affectedPio.machines[index].clkDivRestart();
      }
    }
  }
}
