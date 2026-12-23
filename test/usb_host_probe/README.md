# RP2350 USB host probes

Firmwares that measure how the RP2350 USB controller behaves in host mode, on a real board with a
mass-storage stick on the native USB port. They are the reference for the emulator's host mode
(`src/peripherals/usb.ts`).

## Setup, build, run

- Board: RP2350A (revision 3), 12 MHz crystal. Debug probe: CMSIS-DAP on SWD, which also feeds VBUS.
- Images are `no_flash`: they are loaded into SRAM over SWD and print over RTT. Flash and OTP are
  never written.

```sh
export PICO_SDK_PATH=<pico-sdk>
cmake -G Ninja -S test/usb_host_probe -B <build>   # build type: Release
cmake --build <build>
test/usb_host_probe/run.py <build>/msc.elf -t 30   # -t: time limit in seconds
```

`run.py` exits 0 only if the program reaches `END_OF_TEST` without a `FAIL` line.
`emu.ts` runs the same image on the emulator (usage at the top of the file).

## Handling the stick

The programs overwrite blocks of the stick (0–1, 2000–2200, 3000–3200, 4096–4351).

The stick used here has stopped answering until power cycled after a series of SETUPs sent 0–100 ms
after controller resets; which of them did it is unknown (the guess is those within the 10 ms reset
recovery time). Therefore:

- Leave at least 10 ms after a bus reset or controller reset/disable before the first token.
- Don't send traffic to a halted bulk OUT endpoint (`p_fail` does; after a controller reset this
  stick then NAKs EP0 for seconds).
- Run `msc.elf` after a new program to check that the stick is alive.

`revive.elf` tries long bus resets and suspends. They did not bring the hung stick back.

## Programs

| Program | Tests |
|---|---|
| `bringup` | clocks, RTT, board basics |
| `msc` | TinyUSB host: mount, inquiry, read, write, read back |
| `address` | which actions make the device lose its address |
| `p_bus` | connect, automatic and manual bus reset, suspend/resume, SOF counter |
| `p_fail` | timeouts, STALL, STOP_TRANS, wrong FULL bit |
| `p_buffers` | short packets, interrupt enables, DPRAM wrap, SETUP+data, double buffering, data toggle |
| `p_intep` | interrupt-endpoint pacing, BUFF_STATUS bits, double buffering |
| `p_late` | transactions started late in a frame |
| `p_first` | first transaction after a pause, after a connect, after a timeout |
| `p_timing` | transaction durations, back-to-back packets, NAK retry spacing, stick latency |
| `irqload` | interrupt load and throughput of TinyUSB MSC transfers |
| `p_access` | cycles per CPU load and store: USB RAM and registers, SRAM, DMA, PIO, SIO, APB (no stick needed) |
| `p_branch` | cycles per branch, call and return (no stick needed) |
| `p_alu` | latency of ALU and multiply results (no stick needed) |
| `revive` | recovery attempts for a hung device |

`host.h` is the shared register-level helper (controller, transactions, BOT, and a recorder on
core 1 for bus lines or registers). Its timestamps come from TIMER1 on clk_sys (150 MHz).
Raw outputs are in `results/`; `*_runN` are from the board, `*_emulator` from the emulator.

## Measured hardware facts

Mark **S**: may be specific to this stick. All entries are from 3 runs unless noted.

### Connect, reset, suspend

| Fact | Program |
|---|---|
| With CONTROLLER_EN and PULLDOWN_EN both set, the controller waits 100 ms (from the later of the two), then drives SE0 for 50 ms by itself. SPEED appears 2.7 µs after SE0 ends, the first SOF about 1 ms later. No further automatic reset | p_bus |
| Manual RESET_BUS: SE0 for 50.000 ms. The bit reads 0 within 0.2 µs. SPEED reads 0 during the reset, CONN_DIS is raised at its start and again at reconnect. The device returns to address 0 | p_bus |
| RESET_BUS with SOF_EN off: 50 ms SE0, afterwards SPEED 0, SUSPENDED, no answer (S) | p_bus |
| CONTROLLER_EN off: SPEED reads 0 at once, no CONN_DIS. PULLDOWN_EN off while connected: no change | p_bus |
| SOF_EN and KEEP_ALIVE off: after 3.0 ms SUSPENDED, SPEED 0, CONN_DIS. Turning SOFs on again drives resume (K) for 20 ms, then SPEED and CONN_DIS return. Transactions while suspended: no token effect, no status | p_bus, p_first |
| SOF_RD steps every 1 ms, wraps after 2047, freezes while SOFs are off. SOF_WR takes effect at once while SOFs run | p_bus |

### Transactions on EPX

| Fact | Program |
|---|---|
| No response: RX_TIMEOUT, START_TRANS reads 0, no TRANS_COMPLETE, no BUFF_STATUS, AVAILABLE stays set. **The controller keeps retrying** until STOP_TRANS (SETUP every ~13 µs, IN ~4.5 µs, OUT 31 ~28 µs) | p_fail |
| IN and OUT timeouts also set ENDPOINT_ERROR (SIE_STATUS 23, INTR 21) and EP_RX_ERROR=1; SETUP does not | p_fail |
| Rewriting ADDR_ENDP during retries redirects the live transaction | p_fail |
| A transaction started while an unstopped, timed-out one retries: RX_TIMEOUT shows again, then the new one is ACKed (20/20). After STOP_TRANS it is clean | p_first |
| STALL: transfer stops; STALL_REC, no TRANS_COMPLETE, no BUFF_STATUS. Buffer 0 loses AVAILABLE; IN leaves FULL with length 0; OUT clears FULL and keeps the length. Buffer 1 stays AVAILABLE | p_fail |
| STOP_TRANS: tokens stop; AVAILABLE, status bits and START_TRANS unchanged. No effect on interrupt endpoints | p_fail |
| STOP_TRANS 2 or 6 µs after the START of an IN: the packet on the bus still finishes and sets NAK_REC. In the same µs as START: no NAK_REC. (Other answers than NAK not measured) | p_fail |
| OUT without FULL, or IN with FULL: no token, no status; correcting FULL lets it run | p_fail |
| SETUP with SEND_DATA or RECEIVE_DATA in one START: ACK_REC after ~14 µs without BUFF_STATUS or TRANS_COMPLETE, then the data phase. The buffer may be armed 200 µs after START | p_buffers |
| A missing response after pauses of 0–500 ms was not seen (S) | p_first |

### Buffers and BUFF_STATUS

| Fact | Program |
|---|---|
| **BUFF_STATUS is set only if the endpoint control word enables a buffer interrupt**, on EPX and interrupt endpoints. TRANS_COMPLETE comes regardless | p_buffers |
| Short non-zero IN without LAST: ends the transfer (TRANS_COMPLETE, SHORT_PACKET, BUFF_STATUS). An armed buffer 1 stays AVAILABLE | p_buffers |
| Zero-length IN armed with length 0 completes without SHORT_PACKET; armed with 64 it sets SHORT_PACKET | p_buffers |
| Full packet without LAST and nothing else armed: the transfer waits | p_buffers |
| Per-double-buffer interrupt with only buffer 0 armed: BUFF_STATUS only with LAST | p_buffers |
| Buffers alternate; each START begins with buffer 0. Re-arming only buffer 0 waits for buffer 1; arming only buffer 1 at START does nothing. Writing SEL did not redirect | p_buffers |
| In those two "one buffer armed" cases one device packet went missing (unexplained) | p_buffers |
| Two completions before BUFF_STATUS is cleared: it stays set after one clear; BUFF_CPU_SHOULD_HANDLE reads 0, then 1 | p_buffers |
| Wrong data toggle: DATA_SEQ_ERROR and ENDPOINT_ERROR, the packet is discarded, the next matching one is accepted | p_buffers |
| Buffer addresses wrap at 4 KiB (0x1200 → 0x200; buffer 1 of 0xfc0 → 0x000), IN and OUT | p_buffers |

### Interrupt ("asynchronous") endpoints

| Fact | Program |
|---|---|
| One transaction per endpoint per frame; interval field N polls every N+1 ms. Also with SOF_EN off. Unaffected by EPX traffic and by NAK_POLL | p_intep, p_timing |
| OUT completion sets the endpoint's **even (IN) BUFF_STATUS bit**, 2n for endpoint n | p_intep, irqload |
| No response: polled every frame, no status, stays armed | p_fail |
| STALL: no STALL_REC, stays armed, retries continuously; STOP_TRANS does not stop it | p_fail |
| Double buffering does not work: only buffer 0 is used; with per-double-buffer interrupt BUFF_STATUS never rises | p_intep |
| A completed IN buffer reads back with LAST set, also when armed without it | p_intep, p_buffers |

### Timing

Durations are from the START_TRANS write until a polling loop sees TRANS_COMPLETE (µs).

| Transaction | min / median / max | n per run | Program |
|---|---|---|---|
| SETUP | 13.84 / 13.92 / 14.00 | 150 | p_timing |
| IN 8 (control data) | 12.29 / 12.36 / 12.44 | 220 | p_timing |
| IN 18 (control data) | 18.96 / 19.04 / 19.11 | 220 | p_timing |
| IN 13 (CSW) (S) | 15.59 / 15.74 / 15.88 | 120 | p_timing |
| IN 64, data 0x00 / 0xff (S) | 49.69 / 49.76 / 49.84 and 56.80 / 56.88 / 56.95 | 144 | p_timing |
| OUT 31 (CBW) (S) | 29.32 / 29.40 / 29.56 | 120 | p_timing |
| OUT 64, data 0x00 / 0xff (S) | 51.40 / 51.48 / 51.56 and 58.49 / 58.60 / 58.68 | 144 | p_timing |

None of these samples saw a NAK.

| Fact | Program |
|---|---|
| Double-buffered EPX bulk, one START: a packet every 51.36 µs (0x00) or 58.48 µs (0xff), IN and OUT, i.e. 19 or 16 packets per frame; up to ~124 µs across a frame boundary (S) | p_timing |
| RX_TIMEOUT after START: SETUP 13.3, IN 4.8, OUT 31 29, OUT 64 50.8 µs | p_late, p_fail |
| A START up to 936 µs after the SOF_RD step goes out within 1 µs; from 938 µs it is held until after the next SOF. Same for SETUP, IN 64, OUT 64 | p_late |
| NAK retry spacing on EPX is about DELAY_FS + 6 µs: DELAY_FS 1/4/16/64/255/1023 → median 7.0/10.0/22.0/70/261/1029. NAK_POLL reads 0x00104010 after block reset | p_timing |

### Stick latency (S, all of this)

From the end of one transaction to the end of the next (µs), 120 samples per run.

| Step | min / median / max |
|---|---|
| CBW sent → first data packet in (1-block READ10) | 423–534 / 622–667 / 783 |
| Last data read → CSW in | 17.20 / 17.28 / 80.56 (no NAKs; the maximum is a frame boundary) |
| Last data written → CSW in (1-block WRITE10) | 323–345 / 386–390 / 128,600–144,600 |

### TinyUSB MSC (release build, clk_sys 150 MHz)

The throughput depends on the TinyUSB version. The Pico SDK (up to 2.3.1) comes with 0.18.0, whose
host driver is slow; the controller itself nearly fills the full-speed bus.

| TinyUSB | READ10, 127 blocks | WRITE10, 64 blocks | Handler, median cycles READ / WRITE | Handler, share of one core READ / WRITE |
|---|---|---|---|---|
| 0.18.0 | 63 kB/s | 63 kB/s | 365 / 367 | 0.24 % |
| 0.21.0 | 1208–1209 kB/s | 1202–1204 kB/s | 855 / 776 | 10.8 % / 9.8 % |
| 0.21.0, emulator | 1199–1200 kB/s | 1194–1195 kB/s | 834 / 770 | 10.5 % / 9.6 % |

- 0.18.0 runs bulk endpoints on the interrupt endpoints, so it moves one 64-byte packet per frame. 0.20.0 has the same
  throughput (one run).
- 0.21.0 runs them on EPX: a packet every 52 µs (median). One of 9 READ10 of 64 blocks took 179 ms instead of 27 ms (S).
- Both take 8 IRQs per block.

To build with another version: `cmake -DPICO_TINYUSB_PATH=<tinyusb> ...`. The logs of 0.21.0 are
`results/irqload_tinyusb021_*`.

Details for 0.18.0:

| Fact | Program |
|---|---|
| 8 IRQs per block (one BUFF_STATUS per packet, plus CBW and CSW per command), 1000 µs apart (median) | irqload |
| Handler: median 365 cycles READ, 367 WRITE (353–473), without exception entry/exit; 0.24 % of one core | irqload |
| The same with the handler in scratch X: median 362 for both, so 3–5 cycles are instruction fetches and data accesses colliding on an SRAM bank | irqload, sections renamed |
| Enumeration and MSC mount: 658 ms from `tuh_init`, 25 IRQs, first at 150 ms | irqload |
| Stick latency under 1 ms is hidden by the frame pacing | irqload |
| `tuh_msc_read10` takes at most 127 blocks: the data-stage length is 16 bits wide | source |

### Cortex-M33 cycles

| Fact | Program |
|---|---|
| USB RAM: a load takes 2 cycles, a store 1. USB, DMA, PIO and SIO registers: 1. APB: load 3, store 4 | p_access |
| Code in striped SRAM: up to 0.5 cycles more per pair of data accesses to striped SRAM; none for other targets or code in scratch X | p_access |
| Taken B, B\<cond\>, BX: 2 cycles, or 1 directly after a narrow instruction that has not itself paired (for B\<cond\>: and does not set the flags). B.W, BL, BLX: 2 | p_branch |
| Branch or return to a wide instruction at a halfword address: 1 more | p_branch |
| CBZ, CBNZ: 2 taken, 1 not taken, no pairing | p_branch |
| Loading PC (POP, LDM, LDR): 3 more than loading another register | p_branch |
| ALU instruction with a shifted operand: the result is late by 1 for the next instruction; not for LSL #1 to #3, plain shifts, or when it is only stored or accumulated. Flags it sets are late for IT and B\<cond\> | p_alu |
| MLA accumulator: no wait for a multiply or load just before | p_alu |

The Hazard3 cores take the same extra cycle for a USB RAM load (`test/benchmark/riscv_hardware`).

## Differences in the emulator

Found by running the programs in the emulator (`emu.ts`) and comparing with the board logs. On the
RP2040, the emulator assumes the behaviour measured on the RP2350.

| Emulator | Hardware |
|---|---|
| USBPHY_DIRECT is not modelled, so the line traces of `p_bus`, `p_late`, `p_fail` and `p_intep` are empty; STALL_NAK reads 0xffffffff | |
| No HOST_SOF interrupt, VBUS_DETECT interrupt or INTE bits 22–23 | |
| Data toggles are not checked | DATA_SEQ_ERROR, packet discarded |
| No packet goes missing in the "one buffer armed" cases | one does |
| STOP_TRANS in the same µs as START still lets the packet run and report | no NAK_REC |
| Interrupt endpoint transactions take no bus time from EPX (`p_intep`: 1044 SETUPs meanwhile) | 991 |
| NAK_POLL resets to 0x00100010, no retry count | 0x00104010 read after traffic |
| The stick has fixed latencies (READ 640 µs, write commit 390 µs, no 130 ms outliers) and otherwise never NAKs, so NAK_REC is rarer; it does not hang after traffic to a halted endpoint | varies |
| The stick's status after a write can come up to 34 µs before the latency is over | |
| `irqload` handler: median 357 cycles for a READ10, 358 for a WRITE10. SRAM bank collisions are not modelled; another 4–5 cycles are unexplained | 365, 367 |

Not measured, so the emulator keeps its own behaviour: unplugging a device (disconnect with
CONN_DIS).

## Open

- Physical hot plug/unplug (CONN_DIS on unplug), low-speed devices and hubs.
- Whether the **S** entries hold on another stick.
