# cnm recording format (`.cnmrec`), version 2

A recording holds the firmware of the five cnm64 chips and maybe of the p64oFloppy disk drive, and,
optionally, snapshots of the whole system over time. A file without snapshots is valid: the reader
then runs the firmware from power-on.

**A recording contains the firmware.** Publishing one publishes the firmware.

All numbers are little-endian. Chip order everywhere: 0 MAIN, 1 VIC (RP2350, RISC-V), 2 OUTPUT, 3
CIA1, 4 CIA2 (RP2040), 5 FLOPPY (RP2350, RISC-V). The last one is optional. Time is counted in
`mainCycles`: the cycle counter of MAIN's core 0 (400 MHz). "zlib" means a zlib stream (RFC 1950;
`DecompressionStream('deflate')`).

## File

| Offset | Type | Content |
|---|---|---|
| 0 | 8 bytes | `CNMREC\0\0` |
| 8 | u32 | format version, 2 |
| 12 | u32 | 0 |
| 16 | | chunks, one after the other |

## Chunk

| Offset | Type | Content |
|---|---|---|
| 0 | 4 bytes | type, ASCII |
| 4 | u32 | payload size in bytes, without padding |
| 8 | | payload, then 0 to 3 zero bytes so the next chunk starts at a multiple of 4 |

Readers skip chunk types they don't know. A chunk that reaches past the end of the file is
ignored: the recorder was killed while writing it. Missing padding after the last chunk is fine.

Order: `META`, then `FIRM`/`SYMS`/`DISA`, then `SNAP`/`FRAM` in time order, then `ENDR`, `INDX`,
`TAIL`. The last three are missing if the recorder was killed.

### `META`: JSON, UTF-8

```json
{
  "saveStateVersion": 16,
  "mainHz": 400000000,
  "intervalCycles": 400000,
  "cpuAddrOffset": 536870912,
  "frameBufferOffset": 536870912,
  "c64MemoryOffset": 536870912,
  "typeText": "LOAD\"$\",8\r",
  "chips": [{ "name": "MAIN", "type": "rp2350", "entryPc": 268435510, "hexSize": 1, "hexCrc32": 1 }]
}
```

`cpuAddrOffset` is the address of the 6510 address variable in MAIN, `frameBufferOffset` the one of
the picture (400x300, RGB332) in OUTPUT, `c64MemoryOffset` the one of the C64's memory in MAIN.
`typeText` is what the runner types when the C64 waits for input, `\r` for Return; how far it got is
part of the runner state. `chips` has five entries without the drive. An `entryPc` of null means
that the chip starts through its boot ROM. `hexSize`/`hexCrc32` are for the uncompressed hex text.
Snapshots only load into an emulator with the same `saveStateVersion`.

### `FIRM`, one per chip

u32 chip, then zlib of the Intel HEX file, byte for byte.

### `SYMS`, one per chip

u32 chip, then zlib of text lines `<address hex> <size hex> <name>\n`, from the linker map. The size
is 0 when the map doesn't give one. The name goes up to the end of the line and may contain spaces.

### `DISA`, optional, at most one per chip

u32 chip, then zlib of the objdump listing. Home directory paths are cut down to the file name.

### `SNAP`

| Offset | Type | Content |
|---|---|---|
| 0 | f64 | mainCycles |
| 8 | u32 | bit n set: part n is stored as XOR with part n of the previous `SNAP` |
| 12 | u32 | 0 |
| 16 | u32[7] | sizes of the parts in bytes |
| 44 | u32 | 0 |
| 48 | | zlib of the seven parts, one after the other |

Part 0 is the runner state (below), parts 1 to 6 are the `serialize()` output of chips 0 to 5 (cut
to the size the state header gives); part 6 is empty without the drive. A part whose size differs
from the previous one is never stored as XOR. A snapshot with mask 0 is a full snapshot and needs no
other one; any other mask needs the snapshot before it. How often full snapshots come is up to the
recorder.

A snapshot is taken at the start of a main loop step, before MAIN executes, at the first step where
`mainCycles >= next`; `next` starts at 0 and then becomes
`(floor(mainCycles / intervalCycles) + 1) * intervalCycles`.

### Runner state (808 bytes)

| Offset | Type | Content |
|---|---|---|
| 0 | i32 | layout version, 2 |
| 4 | i32 | bus_state |
| 8 | i32 | clock_pin_state |
| 12 | i32 | vic_h |
| 16 | i32 | vic_l |
| 20 | i32 | vic_cycle_state |
| 24 | i32 | main_cycle_start_off |
| 28 | i32 | line_changes: how often a line to the drive has changed |
| 32 | f64 | bus_cycle_start_at |
| 40 | f64 | main_cycle_start_at |
| 48 | f64 | vic_cycle_start_at |
| 56 | f64 | cycles_6510 |
| 64 | f64 | main_idle_cycles |
| 72 | f64 | main_idle2_cycles |
| 80 | f64 | vic_idle_cycles |
| 88 | f64 | render_idle_cycles |
| 96 | f64[6] | mcu_cycles_behind |
| 144 | f64[5] | pio_cycles_behind, for the chips on the bus |
| 184 | i32[5][9] | pin_state_inp, by chip on the bus, then bus pin |
| 364 | i32[9] | pin_state_res |
| 400 | i32[2] | port_levels of CIA1 and CIA2: bits 0 to 7 are PA0 to PA7, bits 8 to 15 PB0 to PB7 |
| 408 | i32 | line_levels: bits 0 to 3 are ATN, CLK, DATA, RESET |
| 412 | i32 | typed: characters of `typeText` typed so far |
| 416 | f64 | waiting_since: mainCycles since when the C64 has been waiting for input, or -1 |
| 424 | char[6][2][32] | trace tag by chip and core: Latin-1, at most 31 characters, filled up with zeros |

To restore, unserialize the chips first and set the runner state afterwards: restoring a chip may
call its GPIO listeners.

### `FRAM`, one per completed video frame

f64 mainCycles, u32 width, u32 height, then zlib of the pixels (RGB332, row by row). The recorder
writes every second pixel of every second line (200x150). Taken at the start of the first main loop
step after `vic_l` went back to 0.

### `ENDR`: JSON, UTF-8

`{"mainCycles": 1, "reason": "finished", "message": ""}`. Reason: `finished`, `interrupted`, `quit`
(the firmware's `_quit` tag) or `error` (for example a PIO stall, see `message`).

### `INDX`

u32 number of entries, u32 0, then per `SNAP`/`FRAM` chunk, in file order: 4 bytes chunk type, u32
the `SNAP` mask (0 for `FRAM`), f64 mainCycles, f64 file offset of the chunk. The other chunks are
found by walking the parts of the file before the first and after the last entry.

### `TAIL`: always the last 16 bytes of a complete file

f64 file offset of the `INDX` chunk. If the file doesn't end with this chunk, the reader finds the
chunks by walking through the file.
