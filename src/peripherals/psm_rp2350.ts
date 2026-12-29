import { IRPChip } from '../rpchip';
import { BasePeripheral, Peripheral } from './peripheral';
import { SaveStateStream } from '../utils/save-state';
// Type-only, so this is no circular import (see ppb_rp2350.ts)
import type { RP2350 } from '../rp2350';

const FRCE_ON = 0x00;
const FRCE_OFF = 0x04;
const WDSEL = 0x08;
const DONE = 0x0c;

const PSM_BITS_MASK = 0x01ffffff;
/** PROC0 is bit 23, PROC1 bit 24. */
const PROC0_SHIFT = 23;

/**
 * RP2350 PSM (Power State Machine) peripheral.
 * Reference: RP2350 datasheet §7.4, base 0x40018000.
 *
 * FRCE_OFF resets the processors; for the other blocks, only the registers are modelled.
 * FRCE_ON has no effect, as in production devices (§7.4.2).
 */
export class RP2350PSM<ChipType extends IRPChip = IRPChip>
  extends BasePeripheral<ChipType>
  implements Peripheral
{
  private frceOn = 0;
  private frceOff = 0;
  private wdsel = 0;

  readUint32(offset: number) {
    switch (offset) {
      case FRCE_ON:
        return this.frceOn;
      case FRCE_OFF:
        return this.frceOff;
      case WDSEL:
        return this.wdsel;
      case DONE:
        return PSM_BITS_MASK & ~this.frceOff;
    }
    return 0;
  }

  writeUint32(offset: number, value: number) {
    switch (offset) {
      case FRCE_ON:
        this.frceOn = value & PSM_BITS_MASK;
        break;
      case FRCE_OFF:
        this.setForceOff(value & PSM_BITS_MASK);
        break;
      case WDSEL:
        this.wdsel = value & PSM_BITS_MASK;
        break;
    }
  }

  private setForceOff(value: number) {
    const changed = this.frceOff ^ value;
    this.frceOff = value;
    const chip = this.rpchip as unknown as RP2350;
    chip.coreResetPending |= (changed >>> PROC0_SHIFT) & 3;
  }

  isCoreForcedOff(core: number): boolean {
    return ((this.frceOff >>> (PROC0_SHIFT + core)) & 1) !== 0;
  }

  reset() {
    this.frceOn = 0;
    this.frceOff = 0;
    this.wdsel = 0;
  }

  transferState(s: SaveStateStream) {
    this.frceOn = s.i32(this.frceOn);
    this.frceOff = s.i32(this.frceOff);
    this.wdsel = s.i32(this.wdsel);
  }
}
