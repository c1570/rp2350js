import { IRPChip } from '../rpchip';
import { BasePeripheral, Peripheral } from './peripheral';

const GPIO_CTRL_LAST = 0x17c;
const IRQSUMMARY_PROC0_SECURE0 = 0x200;
const IRQSUMMARY_PROC0_SECURE1 = 0x204;
const IRQSUMMARY_LAST = 0x22c;
const INTR0 = 0x230;
const PROC0_INTE0 = 0x248;
const PROC0_INTF0 = 0x260;
const PROC0_INTS0 = 0x278;
const PROC0_INTS5 = 0x28c;

export class RP2350IO<ChipType extends IRPChip = IRPChip>
  extends BasePeripheral<ChipType>
  implements Peripheral
{
  constructor(rpchip: ChipType, name: string) {
    super(rpchip, name);
  }

  readUint32(offset: number) {
    if (offset <= GPIO_CTRL_LAST) {
      // Inlined (not a getPinFromOffset() helper): cts2c would heap-allocate the
      // returned object per call, and this is a hot path (every GPIO register access).
      const gpio = this.rpchip.gpio[offset >>> 3];
      const isCtrl = !!(offset & 0x4);
      return isCtrl ? gpio.ctrl : gpio.status;
    }
    if (offset >= IRQSUMMARY_PROC0_SECURE0 && offset <= IRQSUMMARY_LAST) {
      // One bit per GPIO with an enabled or forced interrupt: pins 0-31 in the SECURE0 and
      // pins 32-47 in the SECURE1 register. Only PROC0 interrupts are modelled, and all pins
      // are secure (the NONSECURE registers read 0; so do PROC1 and DORMANT_WAKE, whose
      // interrupt enables do not exist here).
      if (offset > IRQSUMMARY_PROC0_SECURE1) {
        return 0;
      }
      const { gpio } = this.rpchip;
      const firstPin = offset === IRQSUMMARY_PROC0_SECURE0 ? 0 : 32;
      const lastPin = Math.min(firstPin + 32, gpio.length);
      let result = 0;
      for (let pin = firstPin; pin < lastPin; pin++) {
        if (gpio[pin].rawInterrupt) {
          result |= 1 << (pin - firstPin);
        }
      }
      return result >>> 0;
    }
    if (offset >= INTR0 && offset <= PROC0_INTS5) {
      // INTR0..5, PROC0_INTE0..5, PROC0_INTF0..5 and PROC0_INTS0..5 each
      // occupy 6 consecutive registers (8 pins per register, 4 bits per pin),
      // and the four groups repeat every 0x18 bytes.
      const groupOffset = (offset - INTR0) % 0x18;
      const startIndex = groupOffset * 2;
      const register = offset - groupOffset;
      const { gpio } = this.rpchip;
      let result = 0;
      for (let index = 7; index >= 0; index--) {
        const pin = gpio[index + startIndex];
        if (!pin) {
          continue;
        }
        result <<= 4;
        switch (register) {
          case INTR0:
            result |= pin.irqStatus;
            break;
          case PROC0_INTE0:
            result |= pin.irqEnableMask;
            break;
          case PROC0_INTF0:
            result |= pin.irqForceMask;
            break;
          case PROC0_INTS0:
            result |= (pin.irqStatus & pin.irqEnableMask) | pin.irqForceMask;
            break;
        }
      }
      return result;
    }
    return super.readUint32(offset);
  }

  writeUint32(offset: number, value: number) {
    if (offset >= IRQSUMMARY_PROC0_SECURE0 && offset <= IRQSUMMARY_LAST) {
      return; // read-only
    }
    if (offset <= GPIO_CTRL_LAST) {
      const gpio = this.rpchip.gpio[offset >>> 3];
      const isCtrl = !!(offset & 0x4);
      if (isCtrl) {
        gpio.ctrl = value;
        gpio.checkForUpdates();
      }
      return;
    }
    if (offset >= INTR0 && offset <= PROC0_INTS5) {
      const groupOffset = (offset - INTR0) % 0x18;
      const startIndex = groupOffset * 2;
      const register = offset - groupOffset;
      const { gpio } = this.rpchip;
      for (let index = 0; index < 8; index++) {
        const pin = gpio[index + startIndex];
        if (!pin) {
          continue;
        }
        const pinValue = (value >> (index * 4)) & 0xf;
        const pinRawWriteValue = (this.rawWriteValue >> (index * 4)) & 0xf;
        switch (register) {
          case INTR0:
            pin.updateIRQValue(pinRawWriteValue);
            break;
          case PROC0_INTE0:
            if (pin.irqEnableMask !== pinValue) {
              pin.irqEnableMask = pinValue;
              this.rpchip.updateIOInterrupt();
            }
            break;
          case PROC0_INTF0:
            if (pin.irqForceMask !== pinValue) {
              pin.irqForceMask = pinValue;
              this.rpchip.updateIOInterrupt();
            }
            break;
        }
      }
      return;
    }

    super.writeUint32(offset, value);
  }
}
