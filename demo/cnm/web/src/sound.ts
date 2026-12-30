/** The C64's sound: the average duty cycle of the PWM signal that the SID outputs. */
import { SOUND_RATE } from './recording';

/** Turns a duty cycle over time into samples. Sample n covers 1 / SOUND_RATE s from n / SOUND_RATE. */
export class SoundSampler {
  private index = -1;
  private area = 0;
  private covered = 0;
  private readonly period: number;

  constructor(mainHz: number, private readonly onSample: (index: number, value: number) => void) {
    this.period = mainHz / SOUND_RATE;
  }

  /** Has to be called when the time jumps. */
  reset() {
    this.index = -1;
  }

  /** The duty cycle (0 to 1) from one time to another, in cycles of MAIN. */
  add(from: number, to: number, duty: number) {
    if (this.index < 0) {
      this.index = Math.floor(from / this.period);
      this.area = this.covered = 0;
    }
    for (;;) {
      const end = (this.index + 1) * this.period;
      const until = Math.min(to, end);
      this.area += duty * (until - from);
      this.covered += until - from;
      if (to < end) return;
      const average = this.covered > 0 ? this.area / this.covered : duty;
      this.onSample(this.index, Math.floor((average - 0.5) * 65534 + 0.5));
      this.index++;
      this.area = this.covered = 0;
      from = until;
    }
  }
}

/** Length of the pieces the player loads, and how far ahead it does so, in seconds. */
const PIECE = 0.25;
const AHEAD = 0.6;
/** How far sound and picture may be apart, in seconds. */
const MAX_DRIFT = 0.15;

/** Plays the recorded sound along with the views of a session that is playing. */
export class SoundPlayer {
  private context: AudioContext | null = null;
  private input: AudioNode | null = null;
  private output: GainNode | null = null;
  private volume = 1;
  private sources: AudioBufferSourceNode[] = [];
  /** Changes with every start and stop, to drop what is still loading. */
  private run = 0;
  private playing = false;
  /** The recorded time that is heard at time 0 of the context, in seconds. */
  private offset = 0;
  /** End of the sound, as of the start: what is added later comes slower than real time. */
  private end = 0;

  /** `load` returns `count` samples from number `first` on. */
  constructor(private readonly load: (first: number, count: number) => Promise<Int16Array>) {}

  /** Browsers only allow sound after a click or key: to be called from there. */
  unlock() {
    if (!this.context) {
      this.context = new AudioContext();
      this.output = this.context.createGain();
      this.output.gain.value = this.volume;
      // Takes the place of the capacitor that keeps the PWM's DC level from the loudspeaker
      const filter = this.context.createBiquadFilter();
      filter.type = 'highpass';
      filter.frequency.value = 10;
      filter.connect(this.output).connect(this.context.destination);
      this.input = filter;
    }
    void this.context.resume();
  }

  mute(muted: boolean) {
    this.volume = muted ? 0 : 1;
    if (this.output) this.output.gain.value = this.volume;
  }

  /** `position` is what the page shows, `end` the end of the recorded sound, in seconds. */
  follow(playing: boolean, position: number, end: number) {
    const { context } = this;
    if (!context || !playing) return this.stop();
    if (!this.playing) {
      this.playing = true;
      this.end = end;
      this.start(position);
    } else if (context.state === 'running') {
      const heard = context.currentTime + this.offset;
      if (heard < this.end && Math.abs(heard - position) > MAX_DRIFT) this.start(position);
    }
  }

  private stop() {
    this.playing = false;
    this.silence();
  }

  private silence() {
    this.run++;
    for (const source of this.sources) source.stop();
    this.sources = [];
  }

  private start(position: number) {
    this.silence();
    this.offset = position - this.context!.currentTime;
    void this.fill(this.run, Math.round(position * SOUND_RATE)).catch(() => this.silence());
  }

  private async fill(run: number, first: number) {
    const context = this.context!;
    const count = Math.round(PIECE * SOUND_RATE);
    for (let next = first; next < this.end * SOUND_RATE; next += count) {
      const samples = await this.load(next, count);
      if (run !== this.run) return;
      const buffer = context.createBuffer(1, count, SOUND_RATE);
      buffer.getChannelData(0).set(Float32Array.from(samples, (value) => value / 32768));
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(this.input!);
      const at = next / SOUND_RATE - this.offset;
      const late = Math.max(0, context.currentTime - at);
      if (late >= PIECE) continue;
      source.start(Math.max(at, context.currentTime), late);
      source.onended = () => (this.sources = this.sources.filter((other) => other !== source));
      this.sources.push(source);
      while (next / SOUND_RATE - this.offset > context.currentTime + AHEAD - PIECE) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        if (run !== this.run) return;
      }
    }
  }
}
