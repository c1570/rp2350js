/** Response codes for the packet handlers of a device attached to the host port.
 * Handlers return one of these, or (for IN packets) the number of bytes produced. */
export const USB_ACK = 0;
export const USB_NAK = -1;
export const USB_STALL = -2;

export const USB_SPEED_LOW = 1;
export const USB_SPEED_FULL = 2;

/**
 * A USB device plugged into the emulated controller's host port. The controller
 * addresses it by the device address the firmware programmed; the device decides
 * whether it answers.
 *
 * The device is reset when the firmware sees it connect, and packets reach it only while
 * SIE_STATUS shows that connection. Replacing or replugging a connected device shows the
 * firmware a disconnect first, then the connect in a later bus pass.
 *
 * The device is outside the chip's save state. After unserialize(), a connection in the
 * restored state ends with a disconnect, and whatever is attached then connects anew, so
 * that firmware enumerates a device whose state matches its own. A state without a
 * connected device replays the original run exactly if no device is attached on restore.
 */
export interface IUSBDevice {
  /** USB_SPEED_LOW or USB_SPEED_FULL. */
  getSpeed(): number;

  /** Current device address (0 until SET_ADDRESS completes). */
  getAddress(): number;

  /** Returns the device to its power-on state: address 0, unconfigured. Stored data
   * (a disk image) stays. */
  reset(): void;

  /** An 8-byte SETUP packet on endpoint 0. Returns USB_ACK or USB_STALL. */
  handleSetup(setup: Uint8Array): number;

  /** An OUT data packet. Returns USB_ACK, USB_NAK or USB_STALL. */
  handleOut(endpoint: number, data: Uint8Array, length: number): number;

  /** An IN token: writes at most `maxLength` bytes into `buffer` and returns the
   * count, or USB_NAK / USB_STALL. */
  handleIn(endpoint: number, buffer: Uint8Array, maxLength: number): number;
}
