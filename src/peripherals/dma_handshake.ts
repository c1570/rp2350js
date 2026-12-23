import { IRPChip } from '../rpchip';
import { SaveStateStream } from '../utils/save-state';

/**
 * DMA requests of a peripheral that has one request open at a time, for one or several FIFO
 * accesses (SPI and ADC, measured on an RP2350A). It can make the next request once all of
 * these accesses have happened, whoever makes them. Disabling the peripheral or its DMA
 * requests leaves an open request as it is; the trigger of a DMA channel starts over.
 */
export class DMAHandshake {
  /** FIFO accesses still to come for the open request. */
  private open = 0;

  constructor(private readonly rpchip: IRPChip, private readonly dreq: number) {}

  /** Requests `count` accesses, unless a request is open. */
  offer(count: number) {
    if (this.open === 0 && count > 0) {
      this.open = count;
      this.rpchip.dma_requestDREQ(this.dreq, count);
    }
  }

  /** Has to be called for each access to the FIFO, before the next offer. */
  access() {
    if (this.open > 0) this.open--;
  }

  /** A channel was triggered: opens a new request for `count` accesses and returns `count`. */
  restart(count: number): number {
    this.open = count;
    return count;
  }

  reset() {
    this.open = 0;
  }

  transferState(s: SaveStateStream) {
    this.open = s.i32(this.open);
  }
}
