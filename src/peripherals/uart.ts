import { IRPChip } from '../rpchip';
import { FIFO } from '../utils/fifo';
import { SaveStateStream } from '../utils/save-state';
import { Float64 } from '../utils/types';
import { BasePeripheral, Peripheral } from './peripheral';

const UARTDR = 0x0;
const UARTFR = 0x18;
const UARTIBRD = 0x24;
const UARTFBRD = 0x28;
const UARTLCR_H = 0x2c;
const UARTCR = 0x30;
const UARTIMSC = 0x38;
const UARTIRIS = 0x3c;
const UARTIMIS = 0x40;
const UARTICR = 0x44;
const UARTDMACR = 0x48;
const UARTPERIPHID0 = 0xfe0;
const UARTPERIPHID1 = 0xfe4;
const UARTPERIPHID2 = 0xfe8;
const UARTPERIPHID3 = 0xfec;
const UARTPCELLID0 = 0xff0;
const UARTPCELLID1 = 0xff4;
const UARTPCELLID2 = 0xff8;
const UARTPCELLID3 = 0xffc;

// UARTFR bits:
const TXFE = 1 << 7;
const RXFF = 1 << 6;
const RXFE = 1 << 4;

// UARTLCR_H bits:
const FEN = 1 << 4;

// UARTCR bits:
const RXE = 1 << 9;
const TXE = 1 << 8;
const LBE = 1 << 7;
const UARTEN = 1 << 0;

// UARTDMACR bits:
const TXDMAE = 1 << 1;
const RXDMAE = 1 << 0;
const DMACR_MASK = 0x7;

// Interrupt bits
const UARTOEINTR = 1 << 10;
const UARTTXINTR = 1 << 5;
const UARTRXINTR = 1 << 4;

export interface IUARTDMAChannels {
  rx: number;
  tx: number;
}

export class RPUART<ChipType extends IRPChip = IRPChip>
  extends BasePeripheral<ChipType>
  implements Peripheral
{
  private ctrlRegister = RXE | TXE;
  private lineCtrlRegister = 0;
  private rxFIFO = new FIFO(32);
  private interruptMask = 0;
  private interruptStatus = 0;
  private intDivisor = 0;
  private fracDivisor = 0;
  private dmaControl = 0;

  public onByte?: (value: number) => void;
  public onBaudRateChange?: (baudRate: number) => void;

  constructor(
    rpchip: ChipType,
    name: string,
    readonly irq: number,
    readonly dreq: IUARTDMAChannels
  ) {
    super(rpchip, name);
  }

  get enabled() {
    return !!(this.ctrlRegister & UARTEN);
  }

  get txEnabled() {
    return !!(this.ctrlRegister & TXE);
  }

  get rxEnabled() {
    return !!(this.ctrlRegister & RXE);
  }

  get fifosEnabled() {
    return !!(this.lineCtrlRegister & FEN);
  }

  /**
   * Number of bits per UART character
   */
  get wordLength() {
    switch ((this.lineCtrlRegister >>> 5) & 0x3) {
      case 0b00:
        return 5;
      case 0b01:
        return 6;
      case 0b10:
        return 7;
      case 0b11:
        return 8;
    }
  }

  get baudDivider(): Float64 {
    return this.intDivisor + this.fracDivisor / 64;
  }

  get baudRate() {
    return Math.round(this.rpchip.clkPeri / (this.baudDivider * 16));
  }

  /** Re-reports the baud rate, unless the firmware has not set the divider yet. */
  clkPeriChanged() {
    if (this.baudDivider) {
      this.onBaudRateChange?.(this.baudRate);
    }
  }

  get flags() {
    return (this.rxFIFO.full ? RXFF : 0) | (this.rxFIFO.empty ? RXFE : 0) | TXFE;
  }

  checkInterrupts() {
    // TODO We should actually implement a proper FIFO for TX
    this.interruptStatus |= UARTTXINTR;
    this.rpchip.setInterrupt(this.irq, !!(this.interruptStatus & this.interruptMask));
  }

  /** Internal loopback: the receiver listens to the transmitter instead of the pin. */
  get loopback() {
    return !!(this.ctrlRegister & LBE);
  }

  reset() {
    this.ctrlRegister = RXE | TXE;
    this.lineCtrlRegister = 0;
    this.rxFIFO.reset();
    this.interruptMask = 0;
    this.interruptStatus = 0;
    this.intDivisor = 0;
    this.fracDivisor = 0;
    this.dmaControl = 0;
    this.checkInterrupts();
    this.updateDMA();
  }

  /** Requests a transfer while there is a byte to read, or room to write (always, without a TX FIFO). */
  private updateDMA() {
    if (this.enabled && this.dmaControl & TXDMAE) {
      this.rpchip.dma_setDREQ(this.dreq.tx);
    } else {
      this.rpchip.dma_clearDREQ(this.dreq.tx);
    }
    if (this.enabled && this.dmaControl & RXDMAE && !this.rxFIFO.empty) {
      this.rpchip.dma_setDREQ(this.dreq.rx);
    } else {
      this.rpchip.dma_clearDREQ(this.dreq.rx);
    }
  }

  /** A byte arrives on the RX pin. */
  feedByte(value: number) {
    if (!this.loopback) {
      this.receive(value);
    }
  }

  private receive(value: number) {
    if (this.rxFIFO.full) {
      this.interruptStatus |= UARTOEINTR; // overrun: the byte is lost
    }
    this.rxFIFO.push(value);
    // TODO check if the FIFO has reached the threshold level
    this.interruptStatus |= UARTRXINTR;
    this.checkInterrupts();
    this.updateDMA();
  }

  readUint32(offset: number) {
    switch (offset) {
      case UARTDR: {
        const value = this.rxFIFO.pull();
        if (!this.rxFIFO.empty) {
          this.interruptStatus |= UARTRXINTR;
        } else {
          this.interruptStatus &= ~UARTRXINTR;
        }
        this.checkInterrupts();
        this.updateDMA();
        return value;
      }
      case UARTFR:
        return this.flags;
      case UARTIBRD:
        return this.intDivisor;
      case UARTFBRD:
        return this.fracDivisor;
      case UARTLCR_H:
        return this.lineCtrlRegister;
      case UARTCR:
        return this.ctrlRegister;
      case UARTIMSC:
        return this.interruptMask;
      case UARTIRIS:
        return this.interruptStatus;
      case UARTIMIS:
        return this.interruptStatus & this.interruptMask;
      case UARTDMACR:
        return this.dmaControl;
      case UARTPERIPHID0:
        return 0x11;
      case UARTPERIPHID1:
        return 0x10;
      case UARTPERIPHID2:
        return 0x34;
      case UARTPERIPHID3:
        return 0x00;
      case UARTPCELLID0:
        return 0x0d;
      case UARTPCELLID1:
        return 0xf0;
      case UARTPCELLID2:
        return 0x05;
      case UARTPCELLID3:
        return 0xb1;
    }
    return super.readUint32(offset);
  }

  writeUint32(offset: number, value: number) {
    switch (offset) {
      case UARTDR:
        this.onByte?.(value & 0xff);
        if (this.loopback) {
          this.receive(value & 0xff);
        }
        break;

      case UARTIBRD:
        this.intDivisor = value & 0xffff;
        this.onBaudRateChange?.(this.baudRate);
        break;

      case UARTFBRD:
        this.fracDivisor = value & 0x3f;
        this.onBaudRateChange?.(this.baudRate);
        break;

      case UARTLCR_H:
        this.lineCtrlRegister = value;
        break;

      case UARTCR:
        this.ctrlRegister = value;
        this.updateDMA();
        break;

      case UARTDMACR:
        this.dmaControl = value & DMACR_MASK;
        this.updateDMA();
        break;

      case UARTIMSC:
        this.interruptMask = value & 0x7ff;
        this.checkInterrupts();
        break;

      case UARTICR:
        this.interruptStatus &= ~this.rawWriteValue;
        this.checkInterrupts();
        break;

      default:
        super.writeUint32(offset, value);
    }
  }

  transferState(s: SaveStateStream) {
    this.ctrlRegister = s.i32(this.ctrlRegister);
    this.lineCtrlRegister = s.i32(this.lineCtrlRegister);
    this.rxFIFO.transferState(s);
    this.interruptMask = s.i32(this.interruptMask);
    this.interruptStatus = s.i32(this.interruptStatus);
    this.intDivisor = s.i32(this.intDivisor);
    this.fracDivisor = s.i32(this.fracDivisor);
    this.dmaControl = s.i32(this.dmaControl);
  }
}
