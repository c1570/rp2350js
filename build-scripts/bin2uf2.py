#!/usr/bin/env python3
"""Convert a raw flash image to a UF2 file for the RP2350 (ARM-S), like picotool does.

The test firmwares under test/ keep their .uf2 next to the .hex so they can be flashed
without picotool (which the CMakeLists disable with PICO_NO_PICOTOOL). The output is
byte-identical to picotool's for the .uf2 files already in the tree:

    python3 build-scripts/bin2uf2.py build/dcp_timing/dcp_timing.bin \
        build/dcp_timing/dcp_timing.uf2

Pass a family id as the third argument for another chip (e.g. 0xe48bff58 for RP2350 RISC-V,
0xe48bff56 for RP2040).
"""
import struct
import sys

MAGIC0 = 0x0A324655
MAGIC1 = 0x9E5D5157
MAGIC_END = 0x0AB16F30
FLAG_FAMILY_ID = 0x2000
RP2350_ARM_S = 0xE48BFF59
FLASH_BASE = 0x10000000
PAYLOAD = 256


def to_uf2(image: bytes, family: int = RP2350_ARM_S, base: int = FLASH_BASE) -> bytes:
    blocks = []

    def block(addr, payload):
        # 512-byte block: 32-byte header, PAYLOAD data, zero padding up to the end magic
        data = payload.ljust(PAYLOAD, b'\0')
        head = struct.pack(
            '<8I', MAGIC0, MAGIC1, FLAG_FAMILY_ID, addr, PAYLOAD, 0, 0, family
        )
        return head + data + bytes(512 - 32 - PAYLOAD - 4) + struct.pack('<I', MAGIC_END)

    for off in range(0, len(image), PAYLOAD):
        blocks.append(block(base + off, image[off:off + PAYLOAD]))
    total = len(blocks)
    out = bytearray()
    for n, b in enumerate(blocks):
        b = bytearray(b)
        struct.pack_into('<I', b, 20, n)  # blockNo
        struct.pack_into('<I', b, 24, total)  # numBlocks
        out += b
    return bytes(out)


def from_uf2(uf2: bytes) -> dict:
    """Decode, for checking the encoder against a known-good file."""
    blocks = {}
    for off in range(0, len(uf2), 512):
        b = uf2[off:off + 512]
        if len(b) < 512:
            break
        magic0, magic1, flags, addr, size, num, total, fam = struct.unpack('<8I', b[:32])
        assert magic0 == MAGIC0 and magic1 == MAGIC1, 'bad magic'
        assert struct.unpack('<I', b[508:])[0] == MAGIC_END, 'bad end magic'
        blocks[num] = (addr, b[32:32 + size], total, fam)
    addrs = [blocks[i][0] for i in range(len(blocks))]
    return {'blocks': blocks, 'total': len(blocks), 'family': blocks[0][3], 'addrs': addrs}


if __name__ == '__main__':
    src, dst = sys.argv[1], sys.argv[2]
    family = int(sys.argv[3], 0) if len(sys.argv) > 3 else RP2350_ARM_S
    with open(src, 'rb') as f:
        image = f.read()
    with open(dst, 'wb') as f:
        f.write(to_uf2(image, family))
    print(f'{src} ({len(image)} bytes) -> {dst}')
