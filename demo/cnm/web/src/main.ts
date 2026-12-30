/** The debugger page: shows what the worker's session reports and sends it commands. */
import { AgentState, connectAgent } from './agent-link';
import { CoreView, MachineView } from './chip-view';
import { CHIPS } from './cosim';
import { chipOfFile, firmwareFromFiles } from './firmware-files';
import { Message, SessionApi } from './rpc';
import { MoveUnit, SessionView, TimelineInfo } from './session';
import { SoundPlayer } from './sound';

/** Source text of the bundled worker, put in by build.mjs. */
declare const WORKER_SOURCE: string;

const THUMBNAILS = 18;

/** Outlines of the chips in the board picture, by chip number. */
const OUTLINES = [
  '594,107 657,107 667,236 602,236',
  '369,108 431,108 430,237 365,237',
  '443,108 506,108 508,237 440,237',
  '822,105 885,105 905,234 838,234',
  '131,107 194,107 190,233 118,233',
  '215,107 277,107 274,234 205,234',
  '292,107 354,107 352,236 285,236',
];

function get<T extends Element = HTMLElement>(id: string): T {
  return document.getElementById(id) as unknown as T;
}

function element(tag: string, className = '', text = ''): HTMLElement {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

const hex = (value: number, digits = 8) => value.toString(16).padStart(digits, '0');

// --- worker -------------------------------------------------------------------

const worker = new Worker(
  URL.createObjectURL(new Blob([WORKER_SOURCE], { type: 'text/javascript' }))
);
const waiting = new Map<
  number,
  { resolve: (value: unknown) => void; reject: (error: Error) => void }
>();
let requests = 0;

/** Every call goes to the session in the worker. */
const session = new Proxy({} as SessionApi, {
  get:
    (_, method: keyof SessionApi) =>
    (...args: unknown[]) =>
      new Promise((resolve, reject) => {
        const id = ++requests;
        waiting.set(id, { resolve, reject });
        worker.postMessage({ id, method, args });
      }),
});

worker.onmessage = ({ data }: MessageEvent<Message>) => {
  if (data.type === 'view') return receiveView(data.view);
  if (data.type === 'timeline') return showTimeline(data.timeline);
  const request = waiting.get(data.id);
  waiting.delete(data.id);
  if (data.type === 'result') request?.resolve(data.value);
  else request?.reject(new Error(data.message));
};
worker.onerror = (event) => showMessage(`The emulator failed: ${event.message}`, true);

function showMessage(text: string, isError = false) {
  const message = get('message');
  message.textContent = text;
  message.classList.toggle('error', isError);
}

/** Runs a command and shows its error, if any. */
function perform(command: Promise<unknown>) {
  command.catch((error: Error) => showMessage(error.message, true));
}

// --- state on display -----------------------------------------------------------

let chipId = 0;
let view: SessionView | null = null;
let timeline: TimelineInfo | null = null;
let dragging = false;
/** Registers of the previous view, to mark changes; empty after another chip was selected. */
let oldRegisters: number[][] = [];
/** The message about the stop at the current position, if there is one. */
let shownStop = '';

function draw(canvas: HTMLCanvasElement, width: number, height: number, pixels: Uint8Array) {
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d')!;
  const image = context.createImageData(width, height);
  for (let i = 0; i < pixels.length; i++) {
    // RGB332, spread over the full range
    image.data[i * 4] = ((pixels[i] >> 5) * 255) / 7;
    image.data[i * 4 + 1] = (((pixels[i] >> 2) & 7) * 255) / 7;
    image.data[i * 4 + 2] = ((pixels[i] & 3) * 255) / 3;
    image.data[i * 4 + 3] = 255;
  }
  context.putImageData(image, 0, 0);
}

let waitingView: SessionView | null = null;

/** While something runs, shows only the latest view, at the rate the browser can draw. */
function receiveView(next: SessionView) {
  const scheduled = waitingView !== null;
  waitingView = next;
  if (!next.running) return showWaitingView();
  if (!scheduled) requestAnimationFrame(showWaitingView);
}

function showWaitingView() {
  const next = waitingView;
  waitingView = null;
  if (next) showView(next);
}

const sound = new SoundPlayer((first, count) => session.loadSound(first, count));

/** Views of the last second of playing, to measure the speed. */
let played: { at: number; cycles: number }[] = [];

function measureSpeed({ playing, cycles }: SessionView) {
  if (!playing) {
    played = [];
    return;
  }
  const at = performance.now();
  played.push({ at, cycles });
  while (played.length > 2 && played[1].at < at - 1000) played.shift();
}

/** Of real time, empty if not known. */
function speedText(): string {
  const [first, last] = [played[0], played[played.length - 1]];
  if (!timeline || !first || last.at - first.at < 250) return '';
  const seconds = (last.cycles - first.cycles) / timeline.mainHz;
  const percent = (seconds / ((last.at - first.at) / 1000)) * 100;
  return ` · ${percent.toFixed(percent < 10 ? 1 : 0)}% of real time`;
}

function showView(next: SessionView) {
  if (view && view.chipId !== next.chipId) oldRegisters = [];
  view = next;
  chipId = next.chipId;
  markChip();
  get('welcome').hidden = true;
  get('debugger').hidden = false;
  get<HTMLButtonElement>('save').disabled = false;
  get('play').textContent = next.playing ? 'Pause' : '▶ Play';
  get('run').textContent = next.running && !next.playing ? 'Pause' : 'Run';
  measureSpeed(next);
  const seconds = (cycles: number) => cycles / (timeline?.mainHz ?? 1);
  sound.follow(next.playing, seconds(next.cycles), seconds(timeline?.soundEnd ?? 0));
  const stop = next.stop ? `Stopped: ${next.stop.message}` : '';
  if (stop && stop !== shownStop) showMessage(stop, next.stop?.reason === 'error');
  else if (!stop && shownStop && get('message').textContent === shownStop) showMessage('');
  shownStop = stop;

  // While dragging, the screen shows the pictures along the slider.
  if (!dragging) draw(get<HTMLCanvasElement>('screen'), 400, 300, next.picture);
  showPixelColor();
  if (!dragging) get<HTMLInputElement>('slider').value = String(next.cycles);
  const cycles = get<HTMLInputElement>('cycles');
  if (document.activeElement !== cycles) cycles.value = String(next.cycles);
  showPosition();

  const c64: [string, string][] = [
    ['6510 address', `$${hex(next.addr6510, 4)}`],
    ['Bus cycle', next.cycles6510.toLocaleString('en')],
    ['Raster line / cycle', `${next.vicL} / ${next.vicH}`],
  ];
  get('c64').replaceChildren(
    ...c64.flatMap(([name, value]) => [element('dt', '', name), element('dd', '', value)])
  );

  showBus(next);
  showIec(next);
  next.chip.cores.forEach((core, i) => showCore(i, core));
  oldRegisters = next.chip.cores.map((core) => core.registers.map(({ value }) => value));
  showMachines(next.chip.machines);
  showLines(next);
}

function showPosition() {
  if (!view || !timeline) return;
  const ms = (cycles: number) => `${((cycles / timeline!.mainHz) * 1000).toFixed(3)} ms`;
  get('position').textContent = `${ms(view.cycles)} of ${ms(timeline.end)}${speedText()}`;
}

function showIec({ iec }: SessionView) {
  get('iec').replaceChildren(
    ...iec.flatMap(({ label, level, pulledBy }) => [
      element('dt', '', label),
      element('dd', '', level ? 'high' : `low, by ${pulledBy.join(' and ')}`),
    ])
  );
}

function showBus({ chip }: SessionView) {
  get('busPanel').hidden = !chip.bus.length;
  if (!chip.bus.length) return;
  get('busOwner').textContent = `as ${CHIPS[chipId].name} sees it`;
  const row = (title: string, cells: HTMLElement[]) => {
    const tr = element('tr');
    tr.append(element('th', '', title), ...cells);
    return tr;
  };
  const pins = [chip.bus[0], ...chip.bus.slice(1).reverse()];
  const level = (value: boolean | null) =>
    element('td', value ? 'high' : '', value === null ? '·' : value ? '1' : '0');
  get('bus').replaceChildren(
    row(
      '',
      pins.map(({ label }) => element('th', '', label === 'clock' ? 'clk' : label))
    ),
    row(
      'in',
      pins.map(({ input }) => level(input))
    ),
    row(
      'out',
      pins.map(({ output }) => level(output))
    )
  );
}

function codeBlock(lines: { text: string; current: boolean }[]) {
  const code = element('div', 'code');
  for (const { text, current } of lines) {
    code.append(element('div', current ? 'current' : '', text || ' '));
  }
  return code;
}

function showCore(index: number, core: CoreView) {
  const title = element('h2', '', `${CHIPS[chipId].name} core ${index}`);
  const where = element('div', 'where');
  where.append(element('b', '', hex(core.pc)), ` ${core.symbol} `);
  if (core.waiting) where.append(element('span', 'badge', 'sleeping'));
  const details = element('dl');
  details.append(element('dt', '', 'Trace tag'), element('dd', '', core.tag || '–'));
  details.append(element('dt', '', 'Cycles'), element('dd', '', core.cycles.toLocaleString('en')));
  const registers = element('div', 'regs');
  core.registers.forEach(({ name, value }, i) => {
    const old = oldRegisters[index]?.[i];
    const cell = element('div', old !== undefined && old !== value ? 'changed' : '');
    cell.append(element('span', '', name), hex(value));
    registers.append(cell);
  });
  const code = core.code.length
    ? codeBlock(core.code)
    : element(
        'p',
        'hint',
        core.wrongListing
          ? `The listing does not match the firmware: it has other code at ${hex(core.pc)}.`
          : timeline?.hasListing[chipId]
          ? 'The listing has no code at this address.'
          : `Drop the .dis file of ${CHIPS[chipId].name} here to see the code.`
      );
  get(`core${index}`).replaceChildren(title, where, details, code, registers);
}

function showMachines(machines: MachineView[]) {
  const panel = get('pios');
  panel.replaceChildren(element('h2', '', 'Running PIO state machines'));
  if (!machines.length) panel.append(element('p', 'hint', 'None at this point.'));
  for (const m of machines) {
    const box = element('div', 'machine');
    const where = element('div', 'where');
    where.append(element('b', '', `PIO${m.pio} SM${m.machine}`), ` at ${m.pc} `);
    if (m.stalled) where.append(element('span', 'badge', 'stalled'));
    else if (m.delay) where.append(element('span', 'badge', `delay ${m.delay}`));
    const fifo = (items: number[], size: number) =>
      `${items.length}/${size} ${items.map((item) => hex(item >>> 0)).join(' ')}`;
    const rows: [string, string][] = [
      ['X / Y', `${hex(m.x)} / ${hex(m.y)}`],
      ['ISR', `${hex(m.isr)} (${m.isrCount} bits)`],
      ['OSR', `${hex(m.osr)} (${m.osrCount} bits)`],
      ['RX', fifo(m.rx, m.rxSize)],
      ['TX', fifo(m.tx, m.txSize)],
      ['Clock', `÷ ${m.clockDivider}`],
    ];
    const details = element('dl');
    for (const [name, value] of rows) {
      details.append(element('dt', '', name), element('dd', '', value));
    }
    box.append(where, details, codeBlock(m.code));
    panel.append(box);
  }
}

function showLines({ lines, currentLine, playing }: SessionView) {
  const box = get('lines');
  if (playing && !lines.length) {
    box.replaceChildren(element('p', 'hint', 'Pause to see the instructions around the position.'));
    return;
  }
  const left = box.scrollLeft;
  box.replaceChildren(
    ...lines.map(({ cycles, text }, i) => {
      const line = element(
        'div',
        i < currentLine ? 'past' : i === currentLine ? 'current' : '',
        text
      );
      line.dataset.cycles = String(cycles);
      return line;
    })
  );
  const current = box.children[currentLine] as HTMLElement | undefined;
  if (current) {
    const top = current.getBoundingClientRect().top - box.getBoundingClientRect().top;
    box.scrollTop += top - box.clientHeight / 2;
  }
  box.scrollLeft = left;
}

// --- timeline ---------------------------------------------------------------------

function showTimeline(next: TimelineInfo) {
  if (timeline?.opened !== next.opened) {
    timeline = null;
    oldRegisters = [];
    shownFrames = [];
    get('thumbs').replaceChildren();
  }
  const thumbsStale =
    !timeline || timeline.frames.length !== next.frames.length || timeline.end !== next.end;
  timeline = next;
  get('sound').hidden = !next.soundEnd;
  // A chip that is not there can't be selected.
  document.querySelectorAll<SVGGElement>('.chip').forEach((chip) => {
    chip.style.display = next.hasChip[Number(chip.dataset.chip)] ? '' : 'none';
  });
  const slider = get<HTMLInputElement>('slider');
  slider.max = String(Math.max(1, next.end));
  if (!dragging && view) slider.value = String(view.cycles);
  showPosition();
  if (thumbsStale) void showThumbnails();
}

let thumbnailRun = 0;
let shownFrames: number[] = [];

/** The last of the frames at or before `cycles`, -1 if there is none. */
function frameAt(frames: number[], cycles: number): number {
  const later = frames.findIndex((frame) => frame > cycles);
  return (later < 0 ? frames.length : later) - 1;
}

async function showThumbnails() {
  if (!timeline) return;
  const { frames, end } = timeline;
  const run = ++thumbnailRun;
  const box = get('thumbs');
  while (box.children.length < THUMBNAILS) {
    box.append(document.createElement('canvas'));
    shownFrames.push(-1);
  }
  const wanted = shownFrames.map((_, i) => frameAt(frames, (end * (i + 1)) / THUMBNAILS));
  for (let i = 0; i < THUMBNAILS; i++) {
    if (wanted[i] === shownFrames[i]) continue;
    const canvas = box.children[i] as HTMLCanvasElement;
    if (wanted[i] < 0) {
      canvas.width = 1; // clears it
    } else {
      try {
        const { width, height, pixels } = await session.loadFrame(wanted[i]);
        if (run !== thumbnailRun) return;
        draw(canvas, width, height, pixels);
      } catch (error) {
        if (run !== thumbnailRun) return; // another file was opened meanwhile
        canvas.width = 1;
      }
    }
    shownFrames[i] = wanted[i];
  }
}

const slider = get<HTMLInputElement>('slider');
/** While dragging, the stored pictures; the exact state follows on release. */
async function previewFrame() {
  const cycles = Number(slider.value);
  const frame = frameAt(timeline?.frames ?? [], cycles);
  if (frame < 0) return;
  const { width, height, pixels } = await session.loadFrame(frame);
  if (dragging && Number(slider.value) === cycles) {
    draw(get<HTMLCanvasElement>('screen'), width, height, pixels);
  }
}

slider.addEventListener('input', () => {
  dragging = true;
  perform(previewFrame());
});
// There is no change event if the slider is released where it was.
slider.addEventListener('pointerup', () => (dragging = false));
slider.addEventListener('change', () => {
  dragging = false;
  perform(session.seek(Number(slider.value)));
});

// --- pixels -------------------------------------------------------------------------

const SCREEN_WIDTH = 400;
const SCREEN_HEIGHT = 300;
let pixel: { x: number; y: number } | null = null;

function choosePixel(next: typeof pixel) {
  pixel = next;
  get('pixel').hidden = get('pixelMark').hidden = !pixel;
  if (!pixel) return;
  const { x, y } = pixel;
  const mark = get('pixelMark').style;
  mark.left = `${((x + 0.5) / SCREEN_WIDTH) * 100}%`;
  mark.top = `${((y + 0.5) / SCREEN_HEIGHT) * 100}%`;
  get('pixelText').textContent = `Pixel ${x}, ${y}`;
  showPixelColor();
}

function showPixelColor() {
  if (!pixel) return;
  const canvas = get<HTMLCanvasElement>('screen');
  // While the slider is dragged, the picture is a smaller one.
  const x = Math.floor((pixel.x * canvas.width) / SCREEN_WIDTH);
  const y = Math.floor((pixel.y * canvas.height) / SCREEN_HEIGHT);
  const [r, g, b] = canvas.getContext('2d')!.getImageData(x, y, 1, 1).data;
  get('pixelColor').style.background = `rgb(${r}, ${g}, ${b})`;
}

async function goToPixelWrite({ x, y }: { x: number; y: number }) {
  const button = get<HTMLButtonElement>('pixelGo');
  button.disabled = true;
  showMessage(`Looking for the origin of pixel ${x}, ${y}…`);
  try {
    const write = await session.goToPixelWrite(x, y);
    if (!write) {
      showMessage(`Pixel ${x}, ${y} was not written during the last two frames`);
      return;
    }
    if (chipId !== write.chipId) selectChip(write.chipId);
    showMessage(
      `Pixel ${x}, ${y} was output by ${CHIPS[write.chipId].name} core ${write.core} at ${hex(
        write.pc
      )} ` + `${write.symbol}, raster line ${write.vicL}, cycle ${write.vicH}`
    );
  } finally {
    button.disabled = false;
  }
}

get('screen').addEventListener('click', (event) => {
  if (!view) return;
  const box = get('screen').getBoundingClientRect();
  const scale = (offset: number, size: number, pixels: number) =>
    Math.min(pixels - 1, Math.max(0, Math.floor((offset / size) * pixels)));
  choosePixel({
    x: scale(event.clientX - box.left, box.width, SCREEN_WIDTH),
    y: scale(event.clientY - box.top, box.height, SCREEN_HEIGHT),
  });
});
get('screen').addEventListener('keydown', (event) => {
  const arrows: Record<string, [number, number]> = {
    ArrowLeft: [-1, 0],
    ArrowRight: [1, 0],
    ArrowUp: [0, -1],
    ArrowDown: [0, 1],
  };
  const arrow = arrows[event.key];
  if (!view || event.ctrlKey || event.metaKey || event.altKey) return;
  if (!arrow && event.key !== 'Enter') return;
  event.preventDefault();
  event.stopPropagation();
  const { x, y } = pixel ?? { x: SCREEN_WIDTH / 2, y: SCREEN_HEIGHT / 2 };
  if (!arrow) {
    if (!pixel) choosePixel({ x, y });
    else if (!get<HTMLButtonElement>('pixelGo').disabled) perform(goToPixelWrite(pixel));
    return;
  }
  const distance = event.shiftKey ? 10 : 1;
  choosePixel({
    x: Math.min(SCREEN_WIDTH - 1, Math.max(0, x + arrow[0] * distance)),
    y: Math.min(SCREEN_HEIGHT - 1, Math.max(0, y + arrow[1] * distance)),
  });
});
get('pixelGo').addEventListener('click', () => pixel && perform(goToPixelWrite(pixel)));
get('pixelClose').addEventListener('click', () => choosePixel(null));

// --- chips --------------------------------------------------------------------------

function selectChip(id: number) {
  chipId = id;
  markChip();
  if (view) perform(session.selectChip(id));
}

function markChip() {
  document.querySelectorAll<SVGGElement>('.chip').forEach((chip) => {
    const selected = Number(chip.dataset.chip) === chipId;
    chip.setAttribute('aria-checked', String(selected));
    chip.setAttribute('tabindex', selected ? '0' : '-1');
  });
}

function addChips() {
  const board = get<SVGSVGElement>('board');
  const svg = (tag: string, attributes: Record<string, string | number>) => {
    const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, String(value));
    return node;
  };
  const middle = (points: string) => {
    const xs = points.split(' ').map((point) => Number(point.split(',')[0]));
    return xs.reduce((sum, x) => sum + x, 0) / xs.length;
  };
  // Left to right as on the board, which is also the order of the arrow keys
  const order = CHIPS.map((_, id) => id).sort((a, b) => middle(OUTLINES[a]) - middle(OUTLINES[b]));
  for (const id of order) {
    const { name } = CHIPS[id];
    const x = middle(OUTLINES[id]);
    const chip = svg('g', { class: 'chip', role: 'radio', 'aria-label': name, 'data-chip': id });
    const label = svg('text', { x, y: 180 });
    label.textContent = name;
    chip.append(
      svg('polygon', { points: OUTLINES[id] }),
      svg('rect', { x: x - 31, y: 165, width: 62, height: 21, rx: 4 }),
      label
    );
    chip.addEventListener('click', () => selectChip(id));
    chip.addEventListener('keydown', (event) => {
      const { key } = event as KeyboardEvent;
      const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[key];
      if (!step) return;
      event.preventDefault();
      event.stopPropagation();
      const there = order.filter((other) => !timeline || timeline.hasChip[other]);
      const next = there[(there.indexOf(id) + step + there.length) % there.length];
      selectChip(next);
      board.querySelector<SVGGElement>(`[data-chip="${next}"]`)?.focus();
    });
    board.append(chip);
  }
  markChip();
}

// --- files -----------------------------------------------------------------------------

/** Goes up with everything the user opens, to ignore what is still loading then. */
let openings = 0;

async function openFiles(files: File[]) {
  const recording = files.find((file) => /\.cnmrec$/i.test(file.name));
  if (recording) return openRecording(recording, recording.name);
  const listings = files.filter((file) => /\.dis$/i.test(file.name));
  if (view && listings.length && listings.length === files.length) {
    for (const file of listings) {
      const id = chipOfFile(file.name);
      if (id < 0) throw new Error(`Can't tell which chip ${file.name} is for`);
      await session.setListing(id, await file.text());
    }
    return showMessage(`Added ${listings.map((file) => file.name).join(', ')}`);
  }
  const firmware = firmwareFromFiles(
    await Promise.all(files.map(async (file) => ({ name: file.name, text: await file.text() })))
  );
  const opening = ++openings;
  showMessage('Starting…');
  await session.openFirmware(firmware);
  if (opening === openings) showMessage('Firmware loaded. Run records as it goes.');
}

async function openRecording(file: Blob, name: string) {
  const opening = ++openings;
  showMessage(`Opening ${name}…`);
  try {
    await session.openRecording(file);
  } catch (error) {
    if (opening === openings) throw error;
  }
  if (opening !== openings) return;
  const end = timeline?.endMessage;
  showMessage(end ? `The recording ends with: ${end}` : name, Boolean(end));
}

async function saveRecording() {
  showMessage('Saving…');
  const pieces = await session.exportRecording();
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob(pieces));
  link.download = 'cnm.cnmrec';
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
  showMessage('Saved. The file contains the firmware.');
}

/** `?rec=<url>` opens a recording that is served along with the page. */
async function openFromAddress() {
  const url = new URLSearchParams(location.search).get('rec');
  if (!url) return;
  const opening = ++openings;
  showMessage(`Loading ${url}…`);
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Can't load ${url}: ${response.status}`);
  const file = await response.blob();
  if (opening === openings) await openRecording(file, url);
}

// --- controls ----------------------------------------------------------------------------

function toggleRun() {
  if (!view) return;
  perform(view.running && !view.playing ? session.pause() : session.run());
}

function togglePlay() {
  if (!view) return;
  if (timeline?.soundEnd) sound.unlock();
  perform(view.playing ? session.pause() : session.play());
}

let moves = 0;

function move(unit: MoveUnit, direction: 1 | -1) {
  if (!view) return;
  moves++;
  perform(session.move(unit, direction).finally(() => moves--));
}

document.querySelectorAll<HTMLButtonElement>('[data-move]').forEach((button) => {
  const { move: unit, dir } = button.dataset;
  button.addEventListener('click', () => move(unit as MoveUnit, dir === '1' ? 1 : -1));
});
document.querySelectorAll<HTMLButtonElement>('[data-iec]').forEach((button) => {
  const direction = button.dataset.iec === '1' ? 1 : -1;
  button.addEventListener('click', () => perform(session.goToLineChange(direction)));
});
get('run').addEventListener('click', toggleRun);
get('play').addEventListener('click', togglePlay);
get('sound').addEventListener('click', () => {
  const on = get('sound').getAttribute('aria-pressed') !== 'true';
  get('sound').setAttribute('aria-pressed', String(on));
  get('sound').textContent = on ? '🔊' : '🔇';
  sound.mute(!on);
});
get('save').addEventListener('click', () => perform(saveRecording()));
get('goto').addEventListener('submit', (event) => {
  event.preventDefault();
  const cycles = Number(get<HTMLInputElement>('cycles').value.replace(/[\s,_]/g, ''));
  if (cycles >= 0) perform(session.seek(cycles));
  else showMessage('Enter a cycle number', true);
});
get('lines').addEventListener('click', ({ target }) => {
  const line = (target as HTMLElement).closest<HTMLElement>('[data-cycles]');
  if (line && !view?.running) perform(session.seek(Number(line.dataset.cycles)));
});

document.addEventListener('keydown', (event) => {
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  const target = event.target as HTMLElement;
  if (target.closest('input') || (event.key === ' ' && target.closest('button'))) return;
  const keys: Record<string, () => void> = {
    ' ': () => (view?.playing ? togglePlay() : toggleRun()),
    p: togglePlay,
    ArrowLeft: () => move(event.shiftKey ? 'cycle' : 'step', -1),
    ArrowRight: () => move(event.shiftKey ? 'cycle' : 'step', 1),
    PageUp: () => move('frame', -1),
    PageDown: () => move('frame', 1),
  };
  // Without Shift, Up and Down scroll the page
  if (event.shiftKey) {
    keys.ArrowUp = () => move('line', -1);
    keys.ArrowDown = () => move('line', 1);
  }
  if (!view || !keys[event.key]) return;
  event.preventDefault();
  // Moves wait for each other: a key held down must not pile them up.
  if (!event.repeat || (!moves && event.key !== ' ' && event.key !== 'p')) keys[event.key]();
});

const fileInput = get<HTMLInputElement>('files');
get('open').addEventListener('click', () => fileInput.click());
fileInput.addEventListener('change', () => {
  const files = Array.from(fileInput.files ?? []);
  fileInput.value = '';
  if (files.length) perform(openFiles(files));
});
document.addEventListener('dragover', (event) => {
  event.preventDefault();
  get('drop').hidden = false;
});
document.addEventListener('dragleave', (event) => {
  if (!event.relatedTarget) get('drop').hidden = true;
});
document.addEventListener('drop', (event) => {
  event.preventDefault();
  get('drop').hidden = true;
  const files = Array.from(event.dataTransfer?.files ?? []);
  if (files.length) perform(openFiles(files));
});

// --- agent -------------------------------------------------------------------------------

const AGENT_STATES: Record<AgentState, string> = {
  connected: 'Agent helper connected',
  ended: 'Agent helper has ended. A new one has a new address.',
  replaced: 'Agent uses another tab. Reload to use this one.',
};
let agentCalls = 0;

function pictureToPng(width: number, height: number, pixels: Uint8Array): string {
  const canvas = document.createElement('canvas');
  draw(canvas, width, height, pixels);
  return canvas.toDataURL('image/png').split(',')[1];
}

function startAgent() {
  const box = get('agent');
  box.hidden = false;
  connectAgent(new URL(location.href), {
    onState: (state) => {
      get('agentState').textContent = AGENT_STATES[state];
      box.classList.toggle('connected', state === 'connected');
    },
    cancel: (id) => perform(session.cancelTool(id)),
    call: async (id, tool, args) => {
      // The user sees what the agent does, because it moves the position they are looking at.
      const values = Object.values(args).map(String).join(' ');
      get('agentAction').textContent = `${tool} ${values}`;
      box.classList.toggle('busy', ++agentCalls > 0);
      try {
        const { text, picture } = await session.callTool(id, tool, args);
        if (!picture) return { text };
        return { text, png: pictureToPng(picture.width, picture.height, picture.pixels) };
      } finally {
        box.classList.toggle('busy', --agentCalls > 0);
      }
    },
  });
}

addChips();
perform(openFromAddress());
if (new URLSearchParams(location.search).has('agent')) startAgent();
