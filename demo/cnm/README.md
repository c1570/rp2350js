# Connomore64 runner and debugger

Runs the firmware of the five Connomore64 chips (MAIN, VIC, OUTPUT, CIA1, CIA2) together, wired
through an emulated bus, and lets you look at any point in time in the browser. The
SID and the [p64oFloppy](https://github.com/c1570/p64oFloppy) disk drive can join in.

|                                |                                                               |
| ------------------------------ | ------------------------------------------------------------- |
| `cnm-run.ts`                   | command line runner in JavaScript, the reference              |
| `cnm-run.c`, `cnm-recording.h` | the same in C, about three times faster; can write recordings |
| `FORMAT.md`                    | the recording format                                          |
| `web/`                         | the debugger page                                             |
| `mcp-server.ts`, `bridge.ts`   | lets an agent use the open page                               |

The firmware is not part of this repository. The runners expect it in `../cnm`, next to the
repository: `cnm64_{main,vic,output,cia1,cia2}.hex`, their `.elf.map` files and, optionally, `.dis`
listings. Run everything from the root of the repository.

## Make a recording

```sh
npm run cts2c:full
gcc -O3 -ffp-contract=off -o demo/cnm/cnm-run demo/cnm/cnm-run.c -lm -lz
mkdir -p ~/cnm_snapshots
demo/cnm/cnm-run --record ~/cnm_snapshots/test.cnmrec --seconds 10
```

One emulated second takes over a minute. Ctrl-C ends the recording early and keeps what is there.
`--interval-ms` sets the distance between snapshots (default 1). `--seconds 0` stores just the
firmware.

**A recording contains the firmware.** Think of that before you pass one on or put it online.

## The SID

`--sid <hex file>` adds the SID, also in `cnm-run.ts`. It is an RP2040 on the bus like the CIAs, with
the same clock. Without the option, reads from the SID find nobody on the bus.

Its sound is the PWM signal on GPIO 13. Recordings hold it as 44.1 kHz samples, and Play on the page
lets you hear it, as far as recorded. The speaker button next to Play turns it off.

## The disk drive

`--floppy <hex file>` adds the p64oFloppy Pico, and `--type` types on the C64 whenever it waits for
input (`\r` is the Return key). Both also work with `cnm-run.ts`.

```sh
demo/cnm/cnm-run --floppy p64ofloppy.hex --type 'LOAD"$",8\rLIST\r' \
  --record ~/cnm_snapshots/floppy.cnmrec --seconds 3
```

The drive starts through the boot ROM, so its hex file needs the whole flash image, with the store
that holds the disks. There is no SD card. It is not on the bus of the other chips:

| Line  | Pulled low by                               | FLOPPY | Read by          |
| ----- | ------------------------------------------- | ------ | ---------------- |
| ATN   | CIA2 PA3 (GPIO 14) through a 74LS06, FLOPPY | GPIO 2 | FLOPPY           |
| CLK   | CIA2 PA4 (GPIO 15) through a 74LS06, FLOPPY | GPIO 3 | FLOPPY, CIA2 PA6 |
| DATA  | CIA2 PA5 (GPIO 16) through a 74LS06, FLOPPY | GPIO 4 | FLOPPY, CIA2 PA7 |
| RESET | MAIN GPIO 18                                | GPIO 5 | FLOPPY, MAIN     |

`--line-delays <fall>,<rise>,<inverter>` sets how many cycles of 400 MHz an edge needs from the output
of a chip to the inputs on the line. Lines rise slowly because only a pullup does that, and the
inverter adds to both. The default is `8,20,5`; longer cables need a longer rise time.
`--floppy-clock <n>` lets the drive run n cycles (fractions are fine) in 400 cycles of MAIN, because
the chips have a crystal each: 399.98 and 400.02 are 50 ppm off.

## The page

```sh
node demo/cnm/web/build.mjs
```

This writes `demo/cnm/web/dist/index.html`, a single file that works from disk or any web server.
Drop one of these on it:

- a finished recording, or a copy of one in progress: browsers don't read files that change. The whole timeline is there at once, and Run continues past its end.
- the five `.hex` files with the `.map` files of MAIN and OUTPUT. The page then runs the firmware
  itself, and the timeline grows as it goes. The hex files of the SID and the drive are optional; their
  names have to contain `sid` as a word of its own (`cnm64_sid.hex`) and `p64ofloppy`. "Save recording" keeps the result.
- `.dis` listings, at any time, to see the code around each core's program counter.

`index.html?rec=<url>` opens a recording from a web server.

Click a pixel of the C64 picture to go back to where it comes from: the last time a core of VIC handed
it to its PIO, which sends it to OUTPUT. For a picture that OUTPUT makes itself ("NO VIC-II SIGNAL"),
that is where OUTPUT wrote it to its frame buffer. With the keyboard, move to the picture with Tab, choose the pixel with the
arrow keys (Shift for 10 pixels) and press Enter.

Play goes through the recorded part in real time. It jumps from snapshot to snapshot, about 20 times a
second for a recording with the default interval, and leaves out what this computer has no time for.
Past the end of the recording it runs the chips, as Run does, and shows how much slower that is.

Click a chip on the board to see its cores and running PIO state machines. Time is counted in cycles
of MAIN's core 0 (400 MHz), and the smallest step is one of its instructions; the other chips follow
along.

The panel "IEC lines" shows which chip pulls a line low, and goes to the next or previous change.

| Key                     |                                                              |
| ----------------------- | ------------------------------------------------------------ |
| Left, Right             | one MAIN instruction                                         |
| Shift+Left, Shift+Right | one C64 bus cycle; these go on while VIC DMA pauses the 6510 |
| Shift+Up, Shift+Down    | one raster line                                              |
| Page Up, Page Down      | one video frame                                              |
| P                       | play, pause                                                  |
| Space                   | run, pause                                                   |

## Let an agent use the page

`mcp-server.ts` is an MCP server. For Claude Code, for example, with the page built:

```sh
claude mcp add cnm -- npx tsx demo/cnm/mcp-server.ts --recording ~/cnm_snapshots/test.cnmrec
```

Ask the agent for the address of the page and open it. You and the agent share one position on the
timeline: you see every move it makes, and a move of yours ends a search or run of the agent. The tools are
listed in `web/src/agent-protocol.ts`.

The server listens on 127.0.0.1 only (`--port`, default 6510) and has a new secret address for every
start; after a restart, open the page at the new one. It hands out the recording, and so the firmware, to whoever has that address. What the agent
reads goes to the service it runs on: registers, memory, code and screenshots.

## Make a video of the page

`web/video/make-video.mjs` films a 93 second tour of the page with headless Chrome and ffmpeg:

```sh
demo/cnm/cnm-run --record ~/cnm_snapshots/boot.cnmrec --seconds 1.2
node demo/cnm/web/video/make-video.mjs ~/cnm_snapshots/boot.cnmrec cnm-debugger.mp4
```

The video shows code of the firmware.

## Tests

`npx vitest run demo/cnm`. Tests that need the firmware are skipped without it. So is the one that
needs a recording of the C64 start, `~/cnm_snapshots/boot-1.2s-v3.cnmrec` (`--seconds 1.2`).
