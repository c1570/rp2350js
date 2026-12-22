#!/usr/bin/env python3
"""Runs a RAM-only RP2350 image on a real board over SWD and prints its RTT output.

The exit status is 0 only if the output reaches a line "END_OF_TEST" within the time
limit and no line contains "FAIL". Flash and OTP are never written.

Every run starts from the same state: a watchdog reset of the whole chip (all but the
oscillators) takes it through the bootrom into a stub that zeroes SRAM and spins. The
image is then loaded and entered from there. A plain `reset halt` would not do: it stops
at the bootrom entry, before the bootrom has initialised anything (RCP salts among other
things).
"""
import argparse
import os
import socket
import struct
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))

SRAM_BASE, SRAM_END = 0x20000000, 0x20082000
RESETS_RESET_SET = 0x40022000
PSM_WDSEL = 0x40018008
VTOR = 0xE000ED08
WATCHDOG_CTRL = 0x400D8000
WATCHDOG_SCRATCH4 = 0x400D801C
RESET_DMA = 1 << 2
WDSEL_ALL_BUT_OSCILLATORS = 0x01FFFFFF & ~0xC

# Thumb code at SRAM_BASE: zeroes SRAM_BASE+0x100..SRAM_END, then spins at STUB_SPIN.
STUB = [0x49044803, 0x23002200, 0x4288C00C, 0xE7FED3FC, 0x20000100, SRAM_END]
STUB_SPIN = SRAM_BASE + 0xE


class Failure(Exception):
    pass


def read_image(path):
    """Returns (load_image arguments, entry point or None, RTT control block address or None).

    A .bin has no entry point: it starts with its vector table.
    """
    if path.endswith(".bin"):
        if os.path.getsize(path) > SRAM_END - SRAM_BASE:
            raise Failure("image does not fit into SRAM")
        elf = path[:-4] + ".elf"
        rtt = read_elf(elf)[1] if os.path.exists(elf) else None
        return "0x%08x bin" % SRAM_BASE, None, rtt
    entry, rtt = read_elf(path)
    return "", entry, rtt


def read_elf(path):
    """Returns (entry point, address of _SEGGER_RTT or None)."""
    with open(path, "rb") as f:
        data = f.read()
    if data[:6] != b"\x7fELF\x01\x01":
        raise Failure("%s is not a 32-bit little-endian ELF file" % path)
    entry, phoff, shoff = struct.unpack_from("<III", data, 24)
    phentsize, phnum, shentsize, shnum = struct.unpack_from("<HHHH", data, 42)
    for i in range(phnum):
        kind, _, _, paddr, filesz = struct.unpack_from("<IIIII", data, phoff + i * phentsize)
        if kind == 1 and filesz and not (SRAM_BASE <= paddr and paddr + filesz <= SRAM_END):
            raise Failure("%s loads outside SRAM (0x%08x); build it as no_flash" % (path, paddr))
    sections = [struct.unpack_from("<10I", data, shoff + i * shentsize) for i in range(shnum)]
    for sec in sections:
        if sec[1] != 2:  # SHT_SYMTAB
            continue
        strings = sections[sec[6]][4]
        for off in range(sec[4], sec[4] + sec[5], 16):
            name, value = struct.unpack_from("<II", data, off)
            start = strings + name
            if data[start : data.index(b"\0", start)] == b"_SEGGER_RTT":
                return entry, value
    return entry, None


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class OpenOCD:
    """An OpenOCD process, driven through its Tcl RPC port."""

    def __init__(self):
        self.log = tempfile.TemporaryFile(mode="w+")
        port = free_port()
        self.proc = subprocess.Popen(
            ["openocd", "-c", "tcl_port %d; telnet_port disabled; gdb_port disabled" % port,
             "-f", os.path.join(HERE, "openocd.cfg")],
            stdout=self.log, stderr=subprocess.STDOUT)
        self.sock = None
        deadline = time.monotonic() + 10
        while self.sock is None:
            if self.proc.poll() is not None or time.monotonic() > deadline:
                log = self.log_tail()
                self.close()
                raise Failure("OpenOCD did not start:\n" + log)
            try:
                self.sock = socket.create_connection(("127.0.0.1", port), timeout=30)
            except OSError:
                time.sleep(0.05)

    def cmd(self, command):
        """Runs a Tcl command and returns its printed output and result."""
        # capture returns both the printed output and the result of the command.
        wrapped = ("if {[catch {set _o [capture {%s}]} _m]} {set _o \"ERROR $_m\"}; set _o"
                   % command)
        self.sock.sendall(wrapped.encode() + b"\x1a")
        reply = b""
        while not reply.endswith(b"\x1a"):
            chunk = self.sock.recv(4096)
            if not chunk:
                raise Failure("OpenOCD closed the connection:\n" + self.log_tail())
            reply += chunk
        text = reply[:-1].decode(errors="replace").strip()
        if text.startswith("ERROR "):
            raise Failure("OpenOCD: %s: %s" % (command, text[6:]))
        return text

    def read32(self, addr, count=1):
        words = [int(w, 0) for w in self.cmd("read_memory 0x%08x 32 %d" % (addr, count)).split()]
        return words[0] if count == 1 else words

    def write32(self, addr, *values):
        self.cmd("write_memory 0x%08x 32 {%s}" % (addr, " ".join("0x%08x" % v for v in values)))

    def reg(self, name):
        return int(self.cmd("reg %s" % name).split()[-1], 0)

    def halt(self):
        self.cmd("halt")
        self.cmd("wait_halt 1000")

    def log_tail(self, lines=25):
        self.log.seek(0)
        return "".join(self.log.readlines()[-lines:])

    def close(self):
        try:
            if self.sock and self.proc.poll() is None:
                self.sock.sendall(b"shutdown\x1a")
                self.proc.wait(timeout=5)
        except (OSError, subprocess.TimeoutExpired):
            pass
        finally:
            if self.proc.poll() is None:
                self.proc.kill()
                self.proc.wait()
            if self.sock:
                self.sock.close()


def clean_reset(ocd):
    """Leaves core 0 halted in the stub, after a chip reset through the bootrom."""
    ocd.halt()
    # Keep a previous program's DMA from overwriting the stub.
    ocd.write32(RESETS_RESET_SET, RESET_DMA)
    ocd.write32(SRAM_BASE, *STUB)
    if ocd.read32(SRAM_BASE, len(STUB)) != STUB:
        raise Failure("reset stub did not verify")
    # The bootrom's watchdog boot vector: magic, pc ^ -magic, sp, pc.
    magic, pc = 0xB007C0D3, SRAM_BASE | 1
    ocd.write32(WATCHDOG_CTRL, 0)
    ocd.write32(WATCHDOG_SCRATCH4, magic, pc ^ (-magic & 0xFFFFFFFF), SRAM_END, pc)
    ocd.write32(PSM_WDSEL, WDSEL_ALL_BUT_OSCILLATORS)
    try:
        ocd.write32(WATCHDOG_CTRL, 1 << 31)
    except Failure:
        pass  # the reset may cut off the write's acknowledgement
    time.sleep(0.2)
    ocd.halt()
    pc = ocd.reg("pc")
    if pc != STUB_SPIN:
        raise Failure("after the watchdog reset the core is at 0x%08x, not in the stub" % pc)


def set_entry(ocd, entry):
    """Points core 0 at the loaded image."""
    if entry is None:
        sp, entry = ocd.read32(SRAM_BASE, 2)
        ocd.write32(VTOR, SRAM_BASE)
    else:
        sp = SRAM_END  # the ELF entry point loads VTOR and SP from the vector table itself
    ocd.cmd("reg msp 0x%08x" % sp)
    ocd.cmd("reg pc 0x%08x" % (entry & ~1))


def start_rtt(ocd, rtt_addr):
    """Starts the image and returns a socket streaming its RTT channel 0."""
    base, size = (SRAM_BASE, SRAM_END - SRAM_BASE) if rtt_addr is None else (rtt_addr, 0x100)
    ocd.cmd('rtt setup 0x%08x 0x%x "SEGGER RTT"' % (base, size))
    ocd.cmd("rtt polling_interval 10")
    ocd.cmd("resume")
    deadline = time.monotonic() + 5
    while True:
        # The control block appears once the image has initialised stdio.
        if "Control block found" in ocd.cmd("rtt start"):
            break
        if time.monotonic() > deadline:
            raise Failure("no RTT control block appeared")
        time.sleep(0.05)
    port = free_port()
    ocd.cmd("rtt server start %d 0" % port)
    return socket.create_connection(("127.0.0.1", port), timeout=5)


def capture(ocd, rtt, limit, out):
    """Copies RTT output to out until END_OF_TEST. Returns True if no line reported FAIL."""
    deadline = time.monotonic() + limit
    pending, passed, halted_since = b"", True, None
    rtt.settimeout(0.1)
    while True:
        try:
            chunk = rtt.recv(4096)
            if not chunk:
                raise Failure("RTT connection closed")
        except socket.timeout:
            chunk = b""
        pending += chunk
        *lines, pending = pending.split(b"\n")
        for raw in lines:
            line = raw.decode(errors="replace").rstrip("\r")
            out(line)
            passed &= "FAIL" not in line
            if line == "END_OF_TEST":
                return passed
        # A halted core (breakpoint, panic, unhandled exception) produces no more output;
        # give RTT a moment to drain before giving up.
        if ocd.cmd("rp2350.core0 curstate") != "halted":
            halted_since = None
        elif halted_since is None:
            halted_since = time.monotonic()
        reason = None
        if halted_since and time.monotonic() - halted_since > 0.5:
            reason = "core halted before END_OF_TEST"
        elif time.monotonic() > deadline:
            reason = "no END_OF_TEST within %g s" % limit
        if reason:
            if pending:
                out(pending.decode(errors="replace"))
            raise Failure(reason)


def diagnose(ocd):
    """Core state and fault registers, to tell hangs and faults apart."""
    ocd.halt()
    lines = ["core 0: " + "  ".join("%s=0x%08x" % (r, ocd.reg(r))
                                     for r in ("pc", "lr", "sp", "xPSR"))]
    regs = (("CFSR", 0xE000ED28), ("HFSR", 0xE000ED2C), ("MMFAR", 0xE000ED34),
            ("BFAR", 0xE000ED38), ("DHCSR", 0xE000EDF0), ("ICSR", 0xE000ED04))
    lines.append("        " + "  ".join("%s=0x%08x" % (n, ocd.read32(a)) for n, a in regs))
    return "\n".join(lines)


def run(image, limit, out):
    load_args, entry, rtt_addr = read_image(image)
    ocd = OpenOCD()
    started = False
    try:
        clean_reset(ocd)
        for command in ("load_image", "verify_image"):
            ocd.cmd("%s {%s} %s" % (command, os.path.abspath(image), load_args))
        set_entry(ocd, entry)
        started = True
        with start_rtt(ocd, rtt_addr) as rtt:
            return capture(ocd, rtt, limit, out)
    except (Failure, OSError) as e:
        if not started:
            raise
        try:
            state = diagnose(ocd)
        except (Failure, OSError) as e2:
            state = "(core state unavailable: %s)" % e2
        raise Failure("%s\n%s" % (e, state))
    finally:
        ocd.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("image", help="no_flash .elf or .bin")
    parser.add_argument("-t", "--timeout", type=float, default=30,
                        help="seconds to wait for END_OF_TEST (default %(default)s)")
    args = parser.parse_args()
    try:
        passed = run(args.image, args.timeout, lambda line: print(line, flush=True))
    except (Failure, OSError) as e:
        print("run.py: %s" % e, file=sys.stderr)
        return 1
    if not passed:
        print("run.py: the test reported FAIL", file=sys.stderr)
    return 0 if passed else 1


if __name__ == "__main__":
    sys.exit(main())
