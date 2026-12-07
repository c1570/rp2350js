import { IRPChip } from '../rpchip';
import { BasePeripheral, Peripheral } from './peripheral';
import { GPIOPin } from '../gpio-pin';
import { SaveStateStream } from '../utils/save-state';

const VOLTAGE_SELECT = 0;
const BANK0_FIRST = 0x4;
const BANK0_LAST = 0xc0;

const QSPI_FIRST = 0x4;
const QSPI_LAST = 0x18;

export type IIOBank = 'qspi' | 'bank0';

export class RP2350PADS<ChipType extends IRPChip = IRPChip>
  extends BasePeripheral<ChipType>
  implements Peripheral
{
  voltageSelect = 0;

  private readonly firstPadRegister = this.bank === 'qspi' ? QSPI_FIRST : BANK0_FIRST;
  private readonly lastPadRegister = this.bank === 'qspi' ? QSPI_LAST : BANK0_LAST;

  constructor(rpchip: ChipType, name: string, readonly bank: IIOBank) {
    super(rpchip, name);
  }

  getPinFromOffset(offset: number): GPIOPin {
    const gpioIndex = (offset - this.firstPadRegister) >>> 2;
    if (this.bank === 'qspi') {
      // Pad registers run SCLK, SD0-SD3, SS; rpchip.qspi is ordered SCLK, SS, SD0-SD3
      // (the IO_QSPI order).
      const qspiIndex = gpioIndex === 0 ? 0 : gpioIndex === 5 ? 1 : gpioIndex + 1;
      return this.rpchip.qspi[qspiIndex];
    } else {
      return this.rpchip.gpio[gpioIndex];
    }
  }

  readUint32(offset: number) {
    if (offset >= this.firstPadRegister && offset <= this.lastPadRegister) {
      const gpio = this.getPinFromOffset(offset);
      return gpio.padValue;
    }
    switch (offset) {
      case VOLTAGE_SELECT:
        return this.voltageSelect;
    }
    return super.readUint32(offset);
  }

  writeUint32(offset: number, value: number) {
    if (offset >= this.firstPadRegister && offset <= this.lastPadRegister) {
      const gpio = this.getPinFromOffset(offset);
      const oldInputEnable = gpio.inputEnable;
      gpio.padValue = value;
      gpio.checkForUpdates();
      if (oldInputEnable !== gpio.inputEnable) {
        gpio.refreshInput();
      }
      return;
    }
    switch (offset) {
      case VOLTAGE_SELECT:
        this.voltageSelect = value & 1;
        break;
      default:
        super.writeUint32(offset, value);
    }
  }

  transferState(s: SaveStateStream) {
    this.voltageSelect = s.i32(this.voltageSelect);
  }
}
