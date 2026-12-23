import { IRPChip } from '../rpchip';
import { BasePeripheral, Peripheral } from './peripheral';
import { RP2350XIPCache } from './xip_cache_rp2350';
import { RPXIPQMI } from './xip_rp2350';

const AUX_STREAM = 0x00;
const AUX_QMI_DIRECT_TX = 0x04;
const AUX_QMI_DIRECT_RX = 0x08;

/**
 * RP2350 XIP_AUX: a second way to the XIP stream FIFO and the QMI direct-mode FIFOs that other
 * XIP traffic doesn't stall. The DMA uses them here.
 */
export class RP2350XIPAux<ChipType extends IRPChip = IRPChip>
  extends BasePeripheral<ChipType>
  implements Peripheral
{
  constructor(
    rpchip: ChipType,
    name: string,
    private readonly xipCtrl: RP2350XIPCache,
    private readonly xipQmi: RPXIPQMI
  ) {
    super(rpchip, name);
  }

  readUint32(offset: number) {
    if (offset === AUX_STREAM) return this.xipCtrl.readStreamFifo();
    if (offset === AUX_QMI_DIRECT_RX) return this.xipQmi.readDirectRx();
    return super.readUint32(offset);
  }

  writeUint32(offset: number, value: number) {
    if (offset === AUX_QMI_DIRECT_TX) {
      this.xipQmi.writeDirectTx(value);
      return;
    }
    super.writeUint32(offset, value);
  }
}
