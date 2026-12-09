import { IRPChip } from '../rpchip';
import { BasePeripheral, Peripheral } from './peripheral';

const GPIO_CTRL_LAST = 0x17c;
// GPIOn_CTRL bits that exist: FUNCSEL, OUTOVER, OEOVER, INOVER and IRQOVER (the rest read 0).
const GPIO_CTRL_MASK = 0x3003f01f;
const GPIO_CTRL_IRQOVER = 0x30000000;
const IRQSUMMARY_PROC0_SECURE0 = 0x200;
const IRQSUMMARY_PROC0_SECURE1 = 0x204;
const IRQSUMMARY_PROC1_SECURE0 = 0x210;
const IRQSUMMARY_PROC1_SECURE1 = 0x214;
const IRQSUMMARY_DORMANT_WAKE_SECURE0 = 0x220;
const IRQSUMMARY_DORMANT_WAKE_SECURE1 = 0x224;
const IRQSUMMARY_LAST = 0x22c;
const INTR0 = 0x230;
const PROC0_INTE0 = 0x248;
const PROC0_INTF0 = 0x260;
const PROC0_INTS0 = 0x278;
const PROC1_INTE0 = 0x290;
const PROC1_INTF0 = 0x2a8;
const PROC1_INTS0 = 0x2c0;
const DORMANT_WAKE_INTE0 = 0x2d8;
const DORMANT_WAKE_INTF0 = 0x2f0;
const DORMANT_WAKE_INTS0 = 0x308;
const DORMANT_WAKE_INTS5 = 0x31c;

// GPIOn_STATUS has only IRQTOPROC, INFROMPAD, OETOPAD and OUTTOPAD (measured on an RP2350B:
// the other RP2040 bits read 0 for every function and override). IRQTOPROC is the interrupt
// signal (pad input after IRQOVER), whether or not an interrupt is enabled or forced.
const STATUS_IRQTOPROC = 1 << 26;
const STATUS_INFROMPAD = 1 << 17;
const STATUS_OETOPAD = 1 << 13;
const STATUS_OUTTOPAD = 1 << 9;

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
      if (isCtrl) {
        return gpio.ctrl;
      }
      return (
        (gpio.irqSignal ? STATUS_IRQTOPROC : 0) |
        (gpio.padInput ? STATUS_INFROMPAD : 0) |
        (gpio.outputEnable ? STATUS_OETOPAD : 0) |
        (gpio.outputValue ? STATUS_OUTTOPAD : 0)
      );
    }
    if (offset >= IRQSUMMARY_PROC0_SECURE0 && offset <= IRQSUMMARY_LAST) {
      // One bit per GPIO with an enabled or forced interrupt: pins 0-31 in the SECURE0 and
      // pins 32-47 in the SECURE1 register, for PROC0, PROC1 and DORMANT_WAKE. All pins are
      // secure, so the NONSECURE registers read 0.
      const { gpio } = this.rpchip;
      const firstPin = offset & 4 ? 32 : 0;
      const lastPin = Math.min(firstPin + 32, gpio.length);
      const summary = offset & ~4;
      let result = 0;
      for (let pin = firstPin; pin < lastPin; pin++) {
        let pending = false;
        switch (summary) {
          case IRQSUMMARY_PROC0_SECURE0:
            pending = gpio[pin].rawInterrupt;
            break;
          case IRQSUMMARY_PROC1_SECURE0:
            pending = gpio[pin].proc1Interrupt;
            break;
          case IRQSUMMARY_DORMANT_WAKE_SECURE0:
            pending = gpio[pin].dormantInterrupt;
            break;
        }
        if (pending) {
          result |= 1 << (pin - firstPin);
        }
      }
      return result >>> 0;
    }
    if (offset >= INTR0 && offset <= DORMANT_WAKE_INTS5) {
      // INTR0..5 and the INTE, INTF and INTS groups of PROC0, PROC1 and DORMANT_WAKE each
      // occupy 6 consecutive registers (8 pins per register, 4 bits per pin), and the
      // groups repeat every 0x18 bytes.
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
          case PROC1_INTE0:
            result |= pin.irqEnableMask1;
            break;
          case PROC1_INTF0:
            result |= pin.irqForceMask1;
            break;
          case PROC1_INTS0:
            result |= (pin.irqStatus & pin.irqEnableMask1) | pin.irqForceMask1;
            break;
          case DORMANT_WAKE_INTE0:
            result |= pin.dormantEnableMask;
            break;
          case DORMANT_WAKE_INTF0:
            result |= pin.dormantForceMask;
            break;
          case DORMANT_WAKE_INTS0:
            result |= (pin.irqStatus & pin.dormantEnableMask) | pin.dormantForceMask;
            break;
        }
      }
      return result >>> 0;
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
        const oldCtrl = gpio.ctrl;
        gpio.ctrl = value & GPIO_CTRL_MASK;
        gpio.checkForUpdates();
        if ((oldCtrl ^ gpio.ctrl) & GPIO_CTRL_IRQOVER) {
          gpio.updateIrqSignal();
        }
      }
      return;
    }
    if (offset >= INTR0 && offset <= DORMANT_WAKE_INTS5) {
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
          case PROC1_INTE0:
            if (pin.irqEnableMask1 !== pinValue) {
              pin.irqEnableMask1 = pinValue;
              this.rpchip.updateIOInterrupt();
            }
            break;
          case PROC1_INTF0:
            if (pin.irqForceMask1 !== pinValue) {
              pin.irqForceMask1 = pinValue;
              this.rpchip.updateIOInterrupt();
            }
            break;
          case DORMANT_WAKE_INTE0:
            pin.dormantEnableMask = pinValue;
            break;
          case DORMANT_WAKE_INTF0:
            pin.dormantForceMask = pinValue;
            break;
        }
      }
      return;
    }

    super.writeUint32(offset, value);
  }
}
