/* eslint-env browser, node, es2021 */
// Films a tour of the debugger page: drives headless Chrome with real mouse events, and turns what
// it draws into a 93 second FullHD video.
//
// Usage: node demo/cnm/web/video/make-video.mjs <recording.cnmrec> <video.mp4>
//
// Needs the built page, Node >= 22, ffmpeg and Chrome (its path in CHROME if it isn't
// "google-chrome"). The tour is made for the first 1.2 seconds of the C64 start:
//   demo/cnm/cnm-run --record boot.cnmrec --seconds 1.2
// The video shows code of the firmware in the recording.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const WIDTH = 1920;
const HEIGHT = 1080;
const FPS = 30;
const VIDEO_SECONDS = 93;
const PROJECT_URLS = ['github.com/c1570/Connomore64', 'github.com/c1570/rp2350js'];
const SCREEN_WIDTH = 400;
const SCREEN_HEIGHT = 300;

const [recording, output] = process.argv.slice(2);
if (!recording || !output) {
  console.error('Usage: make-video.mjs <recording.cnmrec> <video.mp4>');
  process.exit(1);
}

// --- Chrome ---------------------------------------------------------------------

/** Starts Chrome and returns its page, controlled with the DevTools protocol. */
async function openChrome(profile) {
  const chrome = spawn(
    process.env.CHROME ?? 'google-chrome',
    [
      '--headless=new',
      '--remote-debugging-port=0',
      '--no-first-run',
      '--hide-scrollbars',
      `--user-data-dir=${profile}`,
      `--window-size=${WIDTH},${HEIGHT}`,
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] }
  );
  const address = await new Promise((resolve, reject) => {
    let text = '';
    chrome.stderr.on('data', (data) => {
      text += data;
      const match = /ws:\/\/([^/]+)\//.exec(text);
      if (match) resolve(match[1]);
    });
    chrome.on('error', reject);
    chrome.on('exit', () => reject(new Error(`Chrome ended: ${text}`)));
  });
  const targets = await (await fetch(`http://${address}/json`)).json();
  const socket = new WebSocket(targets.find(({ type }) => type === 'page').webSocketDebuggerUrl);
  await once(socket, 'open');

  const waiting = new Map();
  const listeners = new Map();
  let requests = 0;
  socket.addEventListener('message', ({ data }) => {
    const { id, method, params, result, error } = JSON.parse(data);
    if (!id) return listeners.get(method)?.(params);
    const { resolve, reject } = waiting.get(id);
    waiting.delete(id);
    if (error) reject(new Error(error.message));
    else resolve(result);
  });
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      waiting.set(++requests, { resolve, reject });
      socket.send(JSON.stringify({ id: requests, method, params }));
    });
  return {
    send,
    on: (method, listener) => listeners.set(method, listener),
    async close() {
      const exited = once(chrome, 'exit');
      chrome.kill();
      await exited;
    },
  };
}

const profile = await mkdtemp(join(tmpdir(), 'cnm-video-'));
const { send, on, close } = await openChrome(profile);

/** Calls a function in the page; it can't use anything from here except its arguments. */
async function inPage(action, ...args) {
  const { result, exceptionDetails } = await send('Runtime.evaluate', {
    expression: `(${action})(...${JSON.stringify(args)})`,
    awaitPromise: true,
    returnByValue: true,
  });
  if (exceptionDetails) throw new Error(exceptionDetails.exception?.description);
  return result.value;
}

async function until(condition, ...args) {
  const end = Date.now() + 20_000;
  while (!(await inPage(condition, ...args))) {
    if (Date.now() > end) throw new Error(`Waited too long for ${condition}`);
    await sleep(30);
  }
}

async function openPage() {
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Emulation.setDeviceMetricsOverride', {
    width: WIDTH,
    height: HEIGHT,
    deviceScaleFactor: 1,
    mobile: false,
  });
  const loaded = new Promise((resolve) => on('Page.loadEventFired', resolve));
  await send('Page.navigate', { url: new URL('../dist/index.html', import.meta.url).href });
  await loaded;
  const { root } = await send('DOM.getDocument');
  const { nodeId } = await send('DOM.querySelector', { nodeId: root.nodeId, selector: '#files' });
  await send('DOM.setFileInputFiles', { nodeId, files: [resolve(recording)] });
  await until(() => !document.getElementById('debugger').hidden);
  await sleep(2500); // for the thumbnails
  const overlay = await readFile(fileURLToPath(new URL('overlay.js', import.meta.url)), 'utf8');
  await send('Runtime.evaluate', { expression: overlay });
}

// --- mouse ------------------------------------------------------------------------

const mouse = { x: WIDTH / 2, y: 900, down: false };

const smooth = (part) => part * part * (3 - 2 * part);
const steady = (part) => part;

function mouseEvent(type) {
  const { x, y, down } = mouse;
  const button = down || type !== 'mouseMoved' ? 'left' : 'none';
  const clickCount = type === 'mouseMoved' ? 0 : 1;
  return send('Input.dispatchMouseEvent', {
    type,
    x,
    y,
    button,
    buttons: down ? 1 : 0,
    clickCount,
  });
}

async function moveTo([x, y], ms = 600, easing = smooth) {
  const from = { ...mouse };
  const start = performance.now();
  for (let part = 0; part < 1; ) {
    part = Math.min(1, (performance.now() - start) / ms);
    mouse.x = from.x + (x - from.x) * easing(part);
    mouse.y = from.y + (y - from.y) * easing(part);
    await mouseEvent('mouseMoved');
    await sleep(12);
  }
}

async function press() {
  mouse.down = true;
  await mouseEvent('mousePressed');
}

async function release() {
  mouse.down = false;
  await mouseEvent('mouseReleased');
}

async function click() {
  await press();
  await sleep(70);
  await release();
}

/** A point in an element, given as parts of its width and height. */
async function pointIn(selector, partX = 0.5, partY = 0.55) {
  const [left, top, width, height] = await inPage((s) => {
    const box = document.querySelector(s).getBoundingClientRect();
    return [box.left, box.top, box.width, box.height];
  }, selector);
  return [left + width * partX, top + height * partY];
}

// --- the page ----------------------------------------------------------------------

const show = (box) => inPage((b) => window.video.show(b), box);
const hide = () => inPage(() => window.video.hide());
const enlarge = (on) => inPage((o) => window.video.enlarge(o), on);
const chip = (id) => `#board .chip[data-chip="${id}"]`;
const moveButton = (unit) => `[data-move=${unit}][data-dir="1"]`;
const position = () => inPage(() => document.getElementById('cycles').value);

/** Where the slider's thumb is for a time in ms. */
const onSlider = (ms) =>
  inPage((time) => {
    const slider = document.getElementById('slider');
    const { left, top, width, height } = slider.getBoundingClientRect();
    const thumb = 16;
    const cyclesPerMs = 400_000;
    const part = (time * cyclesPerMs) / Number(slider.max);
    return [left + thumb / 2 + (width - thumb) * part, top + height / 2];
  }, ms);
const sliderNow = async () => onSlider(Number(await position()) / 400_000);

/** Does something that moves the position, and waits until it has moved. */
async function andArrive(action) {
  const before = await position();
  await action();
  await until((old) => document.getElementById('cycles').value !== old, before);
}

/** Clicks a line of the trace, counted from the current one. */
async function clickTraceLine(distance) {
  const target = await inPage((lines) => {
    const line = document.querySelector('#lines .current').getBoundingClientRect();
    return [line.left + 330, line.top + line.height * (lines + 0.5)];
  }, distance);
  await moveTo(target);
  await sleep(250);
  await click();
}

// --- filming -------------------------------------------------------------------------

/** What Chrome drew, with the time in seconds. */
const frames = [];
let filmStart = 0;

async function startFilming() {
  on('Page.screencastFrame', ({ data, sessionId, metadata }) => {
    void send('Page.screencastFrameAck', { sessionId });
    frames.push({ time: metadata.timestamp, jpeg: Buffer.from(data, 'base64') });
  });
  filmStart = Date.now();
  await send('Page.startScreencast', {
    format: 'jpeg',
    quality: 95,
    maxWidth: WIDTH,
    maxHeight: HEIGHT,
  });
}

/** Waits for a second of the video, so what the emulator needs doesn't make it longer. */
async function at(second, name) {
  const left = second * 1000 - (Date.now() - filmStart);
  if (left < 0) console.warn(`${name} starts ${(-left / 1000).toFixed(1)} s late`);
  else await sleep(left);
}

async function film() {
  await mouseEvent('mouseMoved');
  await show({
    title: 'Connomore64 - A Commodore 64 rebuild using Raspberry Pi Picos',
    text:
      'This video showcases its digital twin, running on rp2350js, which was used for ' +
      'development¹. Almost no on-hardware debugging was needed, which would also be near ' +
      'impossible with several chips running concurrently.',
    note:
      "¹ The debugging runner wasn't quite as nice looking as this one though. The bulk of the " +
      'work happened before AI/LLMs were a thing. Hard manual work!',
  });
  await sleep(500);
  await startFilming();

  await at(17.9, 'Play');
  await hide();
  await sleep(250);
  await enlarge(true);
  await show({
    title: 'Play',
    text: 'The first second of the C64, from a recording, in real time. All panes follow.',
    at: [330, 560],
    around: ['#play'],
  });
  await moveTo(await pointIn('#play'), 900);
  await sleep(1500);
  await click();
  await sleep(1080);
  await click();

  await at(23.9, 'Screen');
  await enlarge(false);
  await show({
    title: 'Screen, C64 state and bus',
    text:
      'The picture in the frame buffer of OUTPUT, what the 6510 and the raster beam are doing, ' +
      'and the levels on the bus between the chips.',
    at: [345, 560],
    around: ['.panel.screen'],
  });
  await moveTo(await pointIn('.panel.screen', 0.55, 0.72), 700);

  await at(29.9, 'Cores');
  await show({
    title: 'The two cores of a chip',
    text:
      'Program counter, disassembly and registers. Values that changed are yellow. Step through ' +
      'single instructions, C64 bus cycles, raster lines or video frames.',
    at: [1330, 810],
    around: ['#core0', '#core1'],
  });
  await moveTo(await pointIn(moveButton('step')), 800);
  await sleep(1700);
  for (let i = 0; i < 6; i++) {
    await click();
    await sleep(430);
  }
  await moveTo(await pointIn(moveButton('cycle')), 350);
  for (let i = 0; i < 3; i++) {
    await click();
    await sleep(520);
  }

  await at(38.4, 'PIO');
  await show({
    title: 'PIO state machines',
    text: 'Those that are running, with their registers, FIFOs and program.',
    at: [1330, 830],
    around: ['#pios'],
  });
  await moveTo(await pointIn('#pios', 0.4, 0.6), 700);

  const chips = [
    [
      42.4,
      1,
      'Click a Pico on the board to look inside that chip. All of them are at the same point in time.',
    ],
    [46.4, 2, 'OUTPUT is an RP2040 and sends the picture to the monitor.'],
    [49.1, 3, 'CIA1 stands in for the chip that reads the keyboard and joysticks.'],
    [51.8, 0, 'MAIN is the 6510 processor, on the RISC-V cores of an RP2350.'],
  ];
  for (const [second, id, text] of chips) {
    const box = { title: 'Chip selection', text, at: [1340, 75] };
    await at(second, `Chip ${id}`);
    // The first text says what to click, the others are about the chip that is selected then.
    if (id === chips[0][1]) await show(box);
    await moveTo(await pointIn(`${chip(id)} polygon`));
    await click();
    if (id !== chips[0][1]) await show(box);
  }

  await at(55.2, 'Trace');
  await hide();
  await inPage(() =>
    window.video.scrollTo(document.documentElement.scrollHeight - innerHeight, 600)
  );
  await show({
    title: 'Trace',
    text:
      'What every chip did, one line per MAIN instruction, before and after this point. Click a ' +
      'line to go there.',
    at: [1330, 420],
    around: ['#trace'],
  });
  await sleep(1500);
  await clickTraceLine(5);
  await sleep(1000);
  await clickTraceLine(-4);

  await at(61.2, 'Pixel');
  await hide();
  await inPage(() => window.video.scrollTo(0, 500));
  await show({
    title: 'Who drew this pixel?',
    text:
      'Click into the C64 picture to go back to the moment VIC output that pixel. The debugger ' +
      'shows the core, the instruction and the raster position.',
    at: [345, 700],
    around: ['.picture'],
  });
  // The raster beam has just passed the word READY then, so the search is short.
  await moveTo(await onSlider(1000), 500);
  await andArrive(click);
  const [x, y] = [69.5, 84.5];
  await moveTo(await pointIn('#screen', x / SCREEN_WIDTH, y / SCREEN_HEIGHT), 700);
  await sleep(500);
  await click();
  await sleep(400);
  await moveTo(await pointIn('#pixelGo'), 500);
  await click();
  await until(() => document.getElementById('message').textContent.includes('was output by'));
  await show({
    title: 'Who drew this pixel?',
    text:
      'Core 1 of VIC. The instruction above the marked line has just handed over eight pixels, ' +
      'which go to OUTPUT over the bus.',
    at: [320, 800],
    around: ['#core1'],
  });

  await at(71.2, 'Snapshots');
  await show({
    title: "Let's do the time warp!",
    text:
      'Want to skip ahead or take a step backward in time for debugging? No problem: Internally, ' +
      'rp2350js snapshots are used for this.',
  });
  await sleep(500);
  await inPage(() => document.getElementById('pixelClose').click());

  await at(77.7, 'Scrubbing');
  await hide();
  await enlarge(true);
  await show({
    title: 'Time scrubbing',
    text:
      'The recording has a snapshot every millisecond. Drag the slider to any point in time: ' +
      'here, the C64 clears its screen and prints the start-up message.',
    at: [330, 560],
    around: ['#thumbs', '#slider'],
  });
  await moveTo(await sliderNow(), 700);
  await press();
  await moveTo(await onSlider(165), 1500);
  await sleep(200);
  await moveTo(await onSlider(365), 4600, steady);
  await moveTo(await onSlider(262), 900);
  await andArrive(release);

  await at(88, 'Thanks');
  await enlarge(false);
  await show({ title: "That's all, thanks!" });

  await at(90, 'Project addresses');
  await inPage((urls) => window.video.end(urls), PROJECT_URLS);

  await at(VIDEO_SECONDS, 'The end');
  await send('Page.stopScreencast');
}

/** Chrome only sends a frame when something has changed: repeats them for a steady rate. */
async function encode() {
  const ffmpeg = spawn(
    'ffmpeg',
    [
      ...['-v', 'error', '-y'],
      ...['-f', 'image2pipe', '-c:v', 'mjpeg', '-framerate', String(FPS), '-i', '-'],
      '-vf',
      'scale=out_range=tv:out_color_matrix=bt709,format=yuv420p',
      ...['-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709'],
      ...['-color_range', 'tv', '-c:v', 'libx264', '-crf', '17'],
      ...['-map_metadata', '-1', '-movflags', '+faststart', output],
    ],
    { stdio: ['pipe', 'inherit', 'inherit'] }
  );
  const closed = once(ffmpeg, 'close');
  let shown = 0;
  for (let i = 0; i < VIDEO_SECONDS * FPS; i++) {
    const time = frames[0].time + i / FPS;
    while (frames[shown + 1]?.time <= time) shown++;
    if (!ffmpeg.stdin.write(frames[shown].jpeg)) await once(ffmpeg.stdin, 'drain');
  }
  ffmpeg.stdin.end();
  const [code] = await closed;
  if (code !== 0) throw new Error(`ffmpeg failed with code ${code}`);
}

try {
  await openPage();
  await film();
} finally {
  await close();
  await rm(profile, { recursive: true, force: true, maxRetries: 5 });
}
await encode();
console.log(`${output}: ${VIDEO_SECONDS} s from ${frames.length} frames`);
