import { IRPChip } from '../rpchip';
import { BasePeripheral, Peripheral } from './peripheral';
import { RP2350XIPCache } from './xip_cache_rp2350';

const AUX_STREAM = 0x00;

/**
 * RP2350 XIP_AUX: a second way to the XIP stream FIFO that other XIP traffic doesn't stall. The
 * DMA reads it here. The QMI direct-mode FIFOs of this block are not modelled.
 */
export class RP2350XIPAux<ChipType extends IRPChip = IRPChip>
  extends BasePeripheral<ChipType>
  implements Peripheral
{
  constructor(rpchip: ChipType, name: string, private readonly xipCtrl: RP2350XIPCache) {
    super(rpchip, name);
  }

  readUint32(offset: number) {
    if (offset === AUX_STREAM) return this.xipCtrl.readStreamFifo();
    return super.readUint32(offset);
  }
}
