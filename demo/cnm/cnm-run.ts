let debug_crash_cycle = parseInt(process.env.CNM64_RUN_TO_CYCLE || '0');
const debug_trace_from_emu_cycle = parseInt(process.env.CNM64_TRACE_FROM_EMU_CYCLE || '0');
const debug_trace_from_emu_addr = parseInt(process.env.CNM64_TRACE_FROM_EMU_ADDR || '0');
let trace_6510_filename = process.env.CNM64_TRACE_6510; //CNM64_FINISH_WITH_TRACE to exit(0) on trace validation end

const max_len_main_loop_stats = 1000;
const max_len_vic_loop_stats = 1000;

const { GifEncoder } = require('@skyra/gifenc');
const { buffer } = require('node:stream/consumers');
const { createCanvas, loadImage } = require('canvas');
const readline = require('readline');

import * as fs from 'fs';
import * as path from 'path';
import {
  BUS_LABELS,
  Cosim,
  FLOPPY_CLOCK,
  FRAME_HEIGHT,
  FRAME_WIDTH,
  LINE_DELAYS,
  LoopStats,
} from './web/src/cosim';

/** `--name value`, or an empty string. */
function option(name: string): string {
  const at = process.argv.indexOf(`--${name}`);
  return at < 0 ? '' : process.argv[at + 1] ?? '';
}
// The hex file of the p64oFloppy disk drive; without it there is none.
const floppy_file = option('floppy');
// The hex file of the SID; without it there is none.
const sid_file = option('sid');
// What to type when the C64 waits for input; \r is the Return key.
const type_text = option('type').replace(/\\r/g, '\r');
// Cycles that edges on the lines to the drive need: <fall>,<rise>,<inverter>
const line_delays = option('line-delays');
const [fall, rise, inverter] = line_delays.split(',').map(Number);
// Cycles of the drive in 400 cycles of MAIN
const floppy_clock = Number(option('floppy-clock') || FLOPPY_CLOCK);

const cnmDir = path.join(__dirname, '..', '..', '..', 'cnm');

const hex_files: [string, string | null][] = [
  ['MAIN', path.join(cnmDir, 'cnm64_main.hex')],
  ['VIC', path.join(cnmDir, 'cnm64_vic.hex')],
  ['OUTPUT', path.join(cnmDir, 'cnm64_output.hex')],
  ['CIA1', path.join(cnmDir, 'cnm64_cia1.hex')],
  ['CIA2', path.join(cnmDir, 'cnm64_cia2.hex')],
  ['FLOPPY', floppy_file || null],
  ['SID', sid_file || null],
];

function getVarOffs(mcu_id: number, var_name: string): number {
  const filename = hex_files[mcu_id][1]!.replace('.hex', '.elf.map');
  const content = fs.readFileSync(filename, 'utf-8');
  const search = var_name.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&');
  const re = new RegExp(search + '.*\n *(0x[0-9a-f]+) ');
  const res = re.exec(content);
  if (res == null)
    throw new Error(`Could not find offset of variable ${var_name} in map file ${filename}`);
  return parseInt(res[1]);
}

let vcd_file = fs.createWriteStream('/tmp/cnm64rp2040.vcd', {});

// write VCD file header
vcd_file.write('$timescale 1ns $end\n');
vcd_file.write('$scope module logic $end\n');
vcd_file.write(`$var wire 1 ! bus_conflict $end\n`);
for (let pin = 0; pin < BUS_LABELS.length; pin++) {
  let pin_vcd_id = String.fromCharCode(pin + 34);
  vcd_file.write(`$var wire 1 ${pin_vcd_id} ${BUS_LABELS[pin]} $end\n`);
}
vcd_file.write('$upscope $end\n');
vcd_file.write('$enddefinitions $end\n');

const cpu_addr_off = getVarOffs(0, '.sbss.addr');
const c64_memory_off = getVarOffs(0, '.bss.mem');
const framebuffer_off = getVarOffs(2, '.bss.frame_buffer');

let main_loop_stats: LoopStats[] = [];
let vic_loop_stats: LoopStats[] = [];

const cosim = new Cosim(
  {
    hex: hex_files.map(([, filename]) => filename && fs.readFileSync(filename, 'utf-8')),
    cpuAddrOffset: cpu_addr_off,
    frameBufferOffset: framebuffer_off,
    c64MemoryOffset: c64_memory_off,
    typeText: type_text,
    lineDelays: line_delays ? { fall, rise, inverter } : LINE_DELAYS,
    floppyClock: floppy_clock,
  },
  {
    onUartByte: (_mcuNumber, value) => {
      process.stdout.write(new Uint8Array([value]));
    },
    onEventTag: (mcuNumber, coreNumber, tag, cycles) => {
      console.log(`cycle_tag ${tag} on mcu ${mcuNumber} core ${coreNumber} cycle ${cycles}`);
    },
    onMainLoop: (stats) => {
      main_loop_stats.push(stats);
      if (main_loop_stats.length > 100000)
        main_loop_stats = main_loop_stats.slice(main_loop_stats.length - max_len_main_loop_stats);
    },
    onVicLoop: (stats) => {
      vic_loop_stats.push(stats);
      if (vic_loop_stats.length > 100000)
        vic_loop_stats = vic_loop_stats.slice(vic_loop_stats.length - max_len_vic_loop_stats);
    },
  }
);

hex_files.forEach(([, filename], i) => {
  if (!filename) return;
  const dis = filename.replace('.hex', '.dis');
  if (fs.existsSync(dis)) cosim.chip(i).loadDisassembly(fs.readFileSync(dis, 'utf-8'));
});

async function write_pic(filename: string) {
  const width = FRAME_WIDTH;
  const height = FRAME_HEIGHT;
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');
  const encoder = new GifEncoder(width, height);
  const stream = encoder.createReadStream();
  encoder.start();
  //encoder.setRepeat(0);
  //encoder.setDelay(1000);
  encoder.setQuality(10);
  const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const data = imageData.data;
  const pixels = cosim.readFrameBuffer();
  for (let i = 0; i < width * height; i++) {
    const pixel = pixels[i];
    data[i * 4 + 0] = (pixel & 0b11100000) << 0;
    data[i * 4 + 1] = (pixel & 0b00011100) << 3;
    data[i * 4 + 2] = (pixel & 0b00000011) << 6;
    data[i * 4 + 3] = 255;
  }
  data[0] = 255;
  ctx.putImageData(imageData, 0, 0);
  encoder.addFrame(ctx);
  encoder.finish();
  const buf = await buffer(stream);
  fs.writeFileSync(`${filename}_new`, buf);
  fs.renameSync(`${filename}_new`, filename);
}

let do_tracing = false;

let trace_6510_file: any = null;
let trace_6510_file_it: any = null;
if (trace_6510_filename != undefined) {
  if (fs.existsSync(trace_6510_filename)) {
    const rl = readline.createInterface({ input: fs.createReadStream(trace_6510_filename, {}) });
    trace_6510_file_it = rl[Symbol.asyncIterator]();
  } else {
    trace_6510_file = fs.createWriteStream(trace_6510_filename, {});
  }
}

let next_cycle_time_output = 0;

let addr_6510_last = -1;
let trace_6510_step = 0;

let got_sigint = false;
process.on('SIGINT', () => {
  got_sigint = true;
});

let logs: string[] = [];

async function run_mcus() {
  try {
    for (let i = 0; i < 1000000; i++) {
      if (cosim.mainCycles > next_cycle_time_output) {
        await write_pic('/tmp/cnm64.gif');
        next_cycle_time_output += 4000000;
        console.log(`clock: ${((cosim.mainCycles / 40000000) >>> 0) / 10} secs`);
      }

      const stop = cosim.step();
      if (stop) throw new Error(stop.message);

      if (do_tracing) {
        logs.push(cosim.debugLine());
        if (debug_crash_cycle > 0 && cosim.mainCycles > debug_crash_cycle)
          throw new Error('Debug end tracing');
      } else {
        if (debug_crash_cycle > 0 && cosim.mainCycles > debug_crash_cycle - 10000)
          do_tracing = true;
        if (
          debug_trace_from_emu_cycle > 0 &&
          cosim.runner.cycles6510 > debug_trace_from_emu_cycle
        ) {
          do_tracing = true;
          debug_crash_cycle = cosim.mainCycles + 4200;
        }
        if (debug_trace_from_emu_addr > 0 && cosim.addr6510 == debug_trace_from_emu_addr) {
          do_tracing = true;
          debug_crash_cycle = cosim.mainCycles + 4200;
        }
      }
      if (got_sigint) throw new Error('caught sigint');

      if (trace_6510_file || trace_6510_file_it) {
        let addr_6510 = cosim.addr6510;
        if (addr_6510 != addr_6510_last) {
          trace_6510_step++;
          if (trace_6510_file) {
            trace_6510_file.write(`${addr_6510.toString(16).padStart(4, '0')}\n`);
          } else {
            let line = await trace_6510_file_it.next();
            if (line.done) {
              console.log('Trace validation ended without mismatches.');
              write_pic(`${trace_6510_filename}.current.gif`);
              var tstBuf = fs.readFileSync(`${trace_6510_filename}.gif`);
              var curBuf = fs.readFileSync(`${trace_6510_filename}.current.gif`);
              if (curBuf.toString() !== tstBuf.toString())
                throw new Error(
                  `Video output differs after trace, see ${trace_6510_filename}.current.gif`
                );
              trace_6510_file_it = null;
              if (process.env.CNM64_FINISH_WITH_TRACE) process.exit(0);
            } else if (Number(`0x${line.value}`) != addr_6510)
              throw new Error(
                `6510 addr mismatch, expected ${line.value}, got ${addr_6510
                  .toString(16)
                  .padStart(4, '0')}, 6510 cycle ${
                  cosim.runner.cycles6510
                }, line ${trace_6510_step}, tracefile ${trace_6510_filename}`
              );
          }
          addr_6510_last = addr_6510;
        }
      }
    }

    write_pic('/tmp/cnm64.gif');
    setTimeout(() => run_mcus(), 0);
  } catch (e) {
    logs.push(`*** Exception ${e} - try running with CNM64_RUN_TO_CYCLE=${cosim.mainCycles} ***`);
    logs.push(cosim.debugLine());
    if (logs.length > 5000) logs = logs.slice(logs.length - 5000);
    console.error(logs.join('\n'));
    vcd_file.destroy();
    if (trace_6510_file) {
      trace_6510_file.destroy();
      write_pic(trace_6510_filename + '.gif');
    }
    fs.writeFileSync('/tmp/rp2040_crash.bin', Buffer.from(cosim.main.sram));
    console.error('\n*** 6510 statistics ***');
    if (main_loop_stats.length > max_len_main_loop_stats)
      main_loop_stats = main_loop_stats.slice(main_loop_stats.length - max_len_main_loop_stats);
    for (let l of main_loop_stats) {
      console.error(
        `6510 cycle ${l.cycle6510}, ARM cycle ${l.startCycle}, MAIN total/idle ${l.duration}/${
          l.idle
        } cycles, core1 idle ${l.idle2} cycles, bus addr ${l.addr6510
          .toString(16)
          .padStart(4, '0')}, vic_l ${l.vic_l}, vic_h ${l.vic_h}`
      );
    }
    console.error('\n*** VIC-II statistics ***');
    if (vic_loop_stats.length > max_len_vic_loop_stats)
      vic_loop_stats = vic_loop_stats.slice(vic_loop_stats.length - max_len_vic_loop_stats);
    for (let l of vic_loop_stats) {
      console.error(
        `6510 cycle ${l.cycle6510}, ARM cycle ${l.startCycle}, VIC tick/idle ${l.duration}/${l.idle} cycles, render idle ${l.idle2} cycles, vic_l ${l.vic_l}, vic_h ${l.vic_h}`
      );
    }
    write_pic('/tmp/cnm64.gif');
    process.exit((e as Error).message.startsWith('Debug ') ? 0 : 1);
  }
}

run_mcus();
