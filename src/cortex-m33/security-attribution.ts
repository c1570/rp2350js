import type { M33CoreState } from '../peripherals/ppb_rp2350';

/** Bit positions of the TT / TTT / TTA / TTAT result word. */
const TT_MRVALID = 1 << 16;
const TT_SREGION_VALID = 1 << 17;
const TT_IRVALID = 1 << 23;
const TT_S = 1 << 22;
const TT_RW = 1 << 19;
const TT_R = 1 << 18;

/**
 * Result of the Test Target instruction for one address.
 *
 * Model, checked against the RP2350B board (see test/probe_template and the TT probe):
 * - R and RW are set unless an enabled MPU region covers the address (see below).
 * - S is set for a Secure caller. Addresses outside every enabled SAU region are reported
 *   Secure, and so are addresses inside an enabled region with NSC clear. A Non-secure
 *   caller always sees S clear.
 * - The IDAU pattern (address below 0x10000000 with bits 14:9 all set) adds IRVALID with
 *   IREGION 2.
 * - The first enabled MPU region covering the address adds MRVALID and MREGION, and its AP
 *   field sets RW.
 * - The first enabled SAU region covering the address adds SRVALID and SREGION.
 *
 * Not measured on the board yet: Non-secure attribution from an SAU region, SAU_CTRL.ALLNS,
 * NSC callable regions, and MPU_CTRL.PRIVDEFENA with no covering region.
 */
export function testTarget(st: M33CoreState, addr: number, callerSecure: boolean): number {
  const a = addr >>> 0;
  let result = TT_R | TT_RW;
  if (callerSecure) result |= TT_S;

  if (a < 0x10000000 && (a & 0x7e00) === 0x7e00) {
    result |= TT_IRVALID | (2 << 24);
  }

  if ((st.mpuCtrl & 1) !== 0) {
    for (let i = 0; i < 8; i++) { // MPU_TYPE: 8 regions
      const region = st.mpuRegions[i];
      if ((region.rlar & 1) === 0) continue;
      const base = region.rbar >>> 0;
      const limit = ((region.rlar & 0xffffffe0) | 0x1f) >>> 0;
      if (a >= base && a <= limit) {
        // AP (RBAR bits 2:1): 0 and 1 are read-write, 2 and 3 are read-only.
        const readWrite = ((region.rbar >>> 1) & 2) === 0;
        result = (result & ~TT_RW) | TT_R | (readWrite ? TT_RW : 0);
        result |= TT_MRVALID | (i & 0xff);
        break;
      }
    }
  }

  if ((st.sauCtrl & 1) !== 0) {
    for (let i = 0; i < 8; i++) { // SAU_TYPE: 8 regions
      const region = st.sauRegions[i];
      if ((region.rlar & 1) === 0) continue;
      const base = region.rbar >>> 0;
      const limit = ((region.rlar & 0xffffffe0) | 0x1f) >>> 0;
      if (a >= base && a <= limit) {
        result |= TT_SREGION_VALID | (i << 8);
        break;
      }
    }
  }

  return result >>> 0;
}
