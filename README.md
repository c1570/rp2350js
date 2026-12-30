## rp2350js (with rp2040 support, too)

https://github.com/c1570/rp2350js

Raspberry Pi Pico (2) emulator. Develop/test/debug RP2040/2350 projects on your PC/in your CI stack.

Web demo of rp2350js and time rewind feature: <https://c1570.github.io/rp2350js/>

This is a much improved fork of Uri Shaked's [rp2040js](https://github.com/wokwi/rp2040js) project. For its original README, see [README_OLD.md](/README_OLD.md).

### Status of rp2350js

- **RISC-V/Hazard3** support (machine mode; user mode only as a tracked privilege level, no privilege checks)
- basic **ARM/Cortex M33** support (no secure/insecure mode)
- runs from bootrom
- runs both no_flash/RAM binaries and flash binaries
- runs **pico-examples/blink_simple.c, hello_timer.c, hello_usb.c**
- runs **[Connomore64](https://github.com/c1570/Connomore64)** main and video mcu (dual core, PIO, DMA)
- runs **MicroPython** (both RISC-V and ARM variants)
- boots **[Linux](https://github.com/Mr-Bossman/pi-pico2-linux)** (RISC-V nommu, from flash + 8MB PSRAM)
- **USB host mode** with an emulated mass-storage stick (`USBMSCDevice`; runs TinyUSB host firmware, timing close to an RP2350A, see [usb_host_probe](/test/usb_host_probe/README.md))
- **GDB interface** ("monitor" outputting PIO/GPIO info; memory watch not supported)
- **MCP server** and **Agent Skill** for interfacing with coding agents (features similar to GDB); register MCP with, e.g., `opencode mcp add` and `npx ts-node demo/mcp-server.ts`; for skill CLI helper see .opencode/.claude
- built-in cycle profiler using markers in the RP's firmware
- optional timing of flash and PSRAM reads (`xipTiming`): -15-20% speed; QMI direct mode and the XIP stream reader are always timed
- warning when firmware reads the flash with a serial clock or sampling point that real flash may not keep up with
- on recent PCs, expect about **70M cycles per second** (with one RP2040/2350 core busy, all else idle; see `npm run bench:cpu`; `npm run bench:pio` measures four busy PIO state machines instead)
- can get **transpiled to C** for ~3x speed ([cts2c](/cts2c/README.md), also see releases)
- **save states**: `chip.serialize()` / `chip.unserialize()`, `chip.serializeSize()`; flash (and PSRAM) in state only if dirty; minimal state is about 0.3-0.6 MiB
- a restored state replays the original run exactly, with the same state bytes in the C build

#### Implemented

`*` = needs checking/fixing

```
Bootrom (A3)
GPIOs 30-47
GPIO CTRL/STATUS layout, pad resets, interrupt path (hardware-checked)
IRQSUMMARY (PROC0, PROC1, DORMANT_WAKE; secure only)
PROC1/DORMANT_WAKE INTE/INTF/INTS
BOOTRAM_BASE
PIO updates (register locations for INTR and up, IRQx_INTE with 8 IRQ flags, GPIOBASE, SHIFTCTRL.IN_COUNT, CTRL.NEXTPREVx, IRQ/WAIT NEXT/PREV, FJOIN_RX_PUT/GET with RXFx_PUTGETy and MOV to/from RXFIFO, MOV PINDIRS, WAIT JMPPIN, STATUS_SEL IRQ, OUT_STICKY/INLINE_OUT_EN/OUT_EN_SEL)
DMA updates (2->4 shared IRQs, 12->16 channels, CHxx_TRANS_COUNT/MODE, CTRL register offsets, INCR_READ_REV/INCR_WRITE_REV)
PWM: 12 slices (instead of RP2040's 8), second shared interrupt
DMA timing like an RP2350A (one engine shared by all channels with round-robin and priorities; start/chain latency, same-word and channel-switch costs, timer pacing, XIP stalls)
DREQ updates
PIO2_BASE
PIO timing: clock divider, stalls, autopull, IRQ flag timing (hardware-checked)
PIO SHIFTCTRL FJOIN_RX/FJOIN_TX
SYSINFO_BASE
SYSCFG_BASE *
TIMER1_BASE
RISC-V Platform Timer (64-bit mtime/mtimecmp, drives MIP.MTIP and SIO_IRQ_MTIMECMP)
PLL_SYS_BASE *
PLL_USB_BASE
XIP_CTRL_BASE (including the stream reader, hardware-checked)
XIP_QMI_BASE * (direct-mode FIFOs, timing and DMA requests hardware-checked)
XIP_AUX_BASE
WATCHDOG_BASE
TRNG_BASE
SHA256_BASE
HSTX_CTRL_BASE, HSTX_FIFO_BASE: command expander, TMDS encoder, output shifter, clock generator, DREQ (hardware-checked); `demo/dvi-capture.ts` writes the DVI picture on the GPIOs to PNG files
POWMAN_BASE * (AON timer and write password only)
Cortex-M33 cycle counter (DWT_CYCCNT, hardware-checked)
DCP (double coprocessor, register level)
External interrupts *
updated IRQ constants
Xh3irq (MEIEA, MEIPA, MEIFA, MEIPRA, MEINEXT, MEICONTEXT)
RISC-V software interrupt (SIO RISCV_SOFTIRQ drives MIP.MSIP)
SIO doorbells (secure and non-secure banks, SIO_IRQ_BELL and SIO_IRQ_BELL_NS)
Xh3power (h3.block and h3.unblock)
Xh3bextm (h3.bextmi and h3.bextm)
all Hazard3 opcodes (including RV32C, RV32Zcb, etc.; simplified reservation for lr.w/sc.w)
PSRAM on QMI CS1 (direct-mode ID read, 8MB at XIP window 0x11000000, executable)
Hazard3 traps: misaligned load/store/AMO, illegal instruction, ecall (U/M), MPP save/restore, MTVAL
basic Cortex M33 support (runs Micropython)
somewhat correct instruction cycle counts *
flash erase (sector, 32/64 KiB block, chip), write, SFDP; WEL and CS framing (RP2350, hardware-checked)
Cortex-M33 FPU: double-precision VLDM/VSTM, scalar VMOV Dd[x], VSCCLRM undefined (hardware-checked)
```

#### Missing

```
Exceptions other than the Hazard3 traps listed above (e.g., bus faults on invalid addresses)
PSRAM: QMI timing/format registers, XIP_CTRL write-enable, cache policy aliases (all aliases map to the same memory)
GPIO: USB pins
Pad outputs of UART, SPI, I2C, USB, QMI chip selects (only PIO, PWM, SIO, HSTX drive pads)
DMA sniffer
DMA: contention that depends on the SRAM banks used
TIMER: registers LOCK and SOURCE
Correct timers when changing sys_clk/PLL
QMI address translation
SIO: secure vs. insecure, SIO_NONSEC_BASE (only the doorbell registers are modelled in the non-secure window)
TMDS encoder of the SIO
XIP_MAINTENANCE_BASE (cache maintenance writes are handled)
QMI direct mode: bus errors for memory-mapped accesses while it is enabled
RP2040: XIP_CTRL_BASE (cache control, stream reader)
XOSC_BASE
ACCESSCTRL_BASE
BUSCTRL_BASE
HSTX: PIO-to-HSTX coupled mode
ROSC_BASE
TICKS_BASE
OTP_BASE ...
CORESIGHT_PERIPH_BASE ...
GLITCH_DETECTOR_BASE

Hazard3: User mode privilege checks (CSR access, mret, wfi)
Xh3pmpm (Physical Memory Protection PMP)
full lr.w/sc.w reservation semantics would need (expensive) tracking of all SRAM (DMA etc.) writes

Cortex-M33: TTT/TTA/TTAT (act as TT), Non-secure SAU attribution, SAU_CTRL.ALLNS, NSC regions, MPU_CTRL.PRIVDEFENA
Cortex-M33: global exclusive monitor and address matching for STREX
Cortex-M33: BXNS, BLXNS, SG checks (SAU/NSC region, SecureFault), Secure/Non-secure memory attribution
Cortex-M33 FPU: VLLDM/VLSTM (undefined, lazy FP layout), FPSCR_nzcvqc (MVE-only, expected UNDEF), double-precision load/store alignment faults, VPUSH/VPOP cycle counts, S16-S31 loads via VLDM (unverified)
```

Notes

- Xh3irq [CSR write bypass](https://github.com/Wren6991/Hazard3/blob/787da131a1e982543d9b308c1c25a09160e71a65/hdl/hazard3_core.v#L921)
- Hazard3 [rv_opcodes.vh](https://github.com/Wren6991/Hazard3/blob/stable/hdl/rv_opcodes.vh) and [hazard3_decode.v](https://github.com/Wren6991/Hazard3/blob/787da131a1e982543d9b308c1c25a09160e71a65/hdl/hazard3_decode.v#L305)

## License

- Released under the MIT licence.
- Copyright (c) 2023-2026, github.com/c1570 (rp2350js)
- Copyright (c) 2021-2025, Uri Shaked (original rp2040js project)
- thanks go to https://github.com/0x4D44/picoem (M33 reference), mingpepe (initial dual core support)
