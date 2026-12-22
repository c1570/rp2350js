import { RP2350 } from '../rp2350';
import { IRPChip } from '../rpchip';
import { BasePeripheral, Peripheral } from './peripheral';
import { SaveStateStream } from '../utils/save-state';

const RESET = 0x0; //Reset control.
const WDSEL = 0x4; //Watchdog select.
const RESET_DONE = 0x8; //Reset Done

export class RPReset<ChipType extends IRPChip = IRPChip>
  extends BasePeripheral<ChipType>
  implements Peripheral
{
  private reset: number = 0;
  private wdsel: number = 0;
  private reset_done: number = 0x1ffffff;
  private reset_mask: number = 0x1ffffff;
  private readonly usbctrlBit: number;

  constructor(protected rpchip: ChipType, readonly name: string) {
    super(rpchip, name);
    if (rpchip instanceof RP2350) {
      this.reset_done = this.reset_mask = 0x1fffffff;
      this.usbctrlBit = 1 << 28;
    } else {
      this.usbctrlBit = 1 << 24;
    }
  }

  readUint32(offset: number) {
    switch (offset) {
      case RESET:
        return this.reset;
      case WDSEL:
        return this.wdsel;
      case RESET_DONE:
        return this.reset_done;
    }
    return super.readUint32(offset);
  }

  writeUint32(offset: number, value: number) {
    switch (offset) {
      case RESET: {
        const asserted = value & this.reset_mask & ~this.reset;
        this.reset = value & this.reset_mask;
        // The USB controller is the one block whose reset is modelled.
        if (asserted & this.usbctrlBit) {
          this.rpchip.resetUSBController();
        }
        break;
      }
      case WDSEL:
        this.wdsel = value & this.reset_mask;
        break;
      default:
        super.writeUint32(offset, value);
        break;
    }
  }

  transferState(s: SaveStateStream) {
    this.reset = s.i32(this.reset);
    this.wdsel = s.i32(this.wdsel);
  }
}
