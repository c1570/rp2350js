#!/usr/bin/env python3
"""Runs a kernels image on the RISC-V cores of a real RP2350 over SWD and prints its results.

The image is loaded into SRAM from the Arm side, then the bootrom's reboot() starts it on the
Hazard3 cores. The results are read through the bus port of the RISC-V debug module, and a
watchdog reset takes the chip back to the Arm cores. Flash and OTP are never written.
"""
import os
import re
import subprocess
import sys
import time

sys.dont_write_bytecode = True
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "..", "usb_host_probe"))
import run as arm  # noqa: E402

SPIN = 0x2007F000
RESULTS, DONE = 0x2007F100, 0x600DBEEF
ROM_TABLE_LOOKUP_PTR, FUNC_ARM_SEC = 0x16, 0x0004
REBOOT_TYPE_PC_SP, REBOOT_TO_RISCV = 0xD, 0x20
ARCHSEL = 0x40120158  # a register: selects the architecture for the next core reset

# Debug module registers as seen through its access port (DMI address * 4)
DMCONTROL, SBCS, SBADDRESS0, SBDATA0 = 0x40, 0xE0, 0xE4, 0xF0
SBCS_CLEAR_ERRORS = 1 << 22 | 7 << 12
SBCS_READ = 1 << 20 | 2 << 17  # 32 bits wide, read when the address is written
SBCS_WRITE = 2 << 17


def call(ocd, function, *args):
    """Calls an Arm bootrom function and returns its result."""
    ocd.write32(SPIN, 0xBE00BE00)  # returns into a breakpoint
    for i, value in enumerate(args):
        ocd.cmd("reg r%d 0x%08x" % (i, value))
    ocd.cmd("reg lr 0x%08x" % (SPIN | 1))
    ocd.cmd("reg pc 0x%08x" % (function & ~1))
    ocd.cmd("resume")
    ocd.cmd("wait_halt 1000")
    if ocd.reg("pc") & ~1 != SPIN:
        raise arm.Failure("the bootrom call stopped at 0x%08x" % ocd.reg("pc"))
    return ocd.reg("r0")


def start_on_riscv(image):
    entry = arm.read_elf(image)[0]
    ocd = arm.OpenOCD()
    try:
        arm.clean_reset(ocd)
        for command in ("load_image", "verify_image"):
            ocd.cmd("%s {%s}" % (command, os.path.abspath(image)))
        ocd.cmd("reg msp 0x%08x" % (SPIN - 0x1000))
        lookup = int(ocd.cmd("read_memory 0x%x 16 1" % ROM_TABLE_LOOKUP_PTR), 0)
        reboot = call(ocd, lookup, ord("R") | ord("B") << 8, FUNC_ARM_SEC)
        if not reboot:
            raise arm.Failure("the bootrom has no reboot()")
        status = call(ocd, reboot, REBOOT_TYPE_PC_SP | REBOOT_TO_RISCV, 100, entry, arm.SRAM_END)
        if status:
            raise arm.Failure("reboot() returned %d" % status)
        ocd.write32(SPIN, 0xE7FEE7FE)  # b . (Thumb), for the wait and for the way back
        ocd.cmd("resume")
    finally:
        ocd.close()


def debug_module(operations):
    """Runs Tcl using `rd <address>` and `wr <address> <value>`; returns the words read."""
    script = "; ".join([
        "targets rp2350.dm",
        "proc dm {reg value} {write_memory $reg 32 $value}",
        "proc rd {a} {dm %d $a; echo \"WORD [read_memory %d 32 1]\"}" % (SBADDRESS0, SBDATA0),
        "proc wr {a v} {dm %d %d; dm %d $a; dm %d $v; dm %d %d}"
        % (SBCS, SBCS_WRITE, SBADDRESS0, SBDATA0, SBCS, SBCS_READ),
        "dm %d 1" % DMCONTROL,
        "dm %d %d" % (SBCS, SBCS_CLEAR_ERRORS | SBCS_READ),
        operations, "shutdown"])
    log = subprocess.run(["openocd", "-f", os.path.join(HERE, "openocd.cfg"), "-c", script],
                         capture_output=True, text=True, timeout=20).stderr
    return [int(w, 0) for w in re.findall(r"^WORD (\S+)", log, re.M)], log


def read_results():
    words, log = debug_module("; ".join("rd 0x%x" % (RESULTS + 4 * i) for i in range(32)))
    if len(words) != 32 or words[31] != DONE:
        raise arm.Failure("no results from the RISC-V cores:\n" + log)
    return words


def back_to_arm():
    pc, magic = SPIN | 1, 0xB007C0D3
    writes = [(ARCHSEL, 0), (SPIN, 0xE7FEE7FE), (arm.WATCHDOG_CTRL, 0)]
    vector = (magic, pc ^ (-magic & 0xFFFFFFFF), arm.SRAM_END, pc)
    writes += [(arm.WATCHDOG_SCRATCH4 + 4 * i, v) for i, v in enumerate(vector)]
    writes += [(arm.PSM_WDSEL, arm.WDSEL_ALL_BUT_OSCILLATORS)]
    # The reset cuts off the acknowledgement of the last write.
    debug_module("; ".join("wr 0x%x 0x%x" % w for w in writes)
                 + "; catch {wr 0x%x 0x%x}" % (arm.WATCHDOG_CTRL, 1 << 31))
    time.sleep(0.3)
    ocd = arm.OpenOCD()
    try:
        ocd.halt()
    finally:
        ocd.close()


def report(r):
    def row(name, value):
        print("%-28s%s" % (name, value))
    for i, name in enumerate(("arith", "bitops", "hash", "sort")):
        row(name, "%.2f" % (r[i] / 200))
    row("total", "%.2f" % (sum(r[:4]) / 200))
    row("checksums", " ".join("%08x" % w for w in r[4:8]))
    names = ["100 %s %s" % (op, target) for target in ("SRAM", "USB RAM", "USB regs")
             for op in ("loads", "stores")]
    names += ["10 loops, %s %s" % (what, where) for what in ("exit", "target")
              for where in ("aligned", "halfway")]
    for name, value in zip(names, r[8:]):
        row(name, value)


def main():
    if len(sys.argv) != 2:
        print("usage: run.py <kernels_*.elf>", file=sys.stderr)
        return 2
    try:
        start_on_riscv(sys.argv[1])
        time.sleep(1)
        try:
            results = read_results()
        finally:
            back_to_arm()
    except (arm.Failure, OSError, subprocess.SubprocessError) as e:
        print("run.py: %s" % e, file=sys.stderr)
        return 1
    report(results)
    return 0


if __name__ == "__main__":
    sys.exit(main())
