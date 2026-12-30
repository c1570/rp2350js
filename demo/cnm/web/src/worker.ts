/** Runs the session in a worker, so the page stays responsive while the chips run. */
import { AgentTools } from './agent-tools';
import { FirmwareSet } from './firmware-files';
import { blobSource } from './recording';
import { Message, Request, SessionApi } from './rpc';
import { Session } from './session';

const post = (message: Message) => self.postMessage(message);

const session = new Session({
  onView: (view) => post({ type: 'view', view }),
  onTimeline: (timeline) => post({ type: 'timeline', timeline }),
});

const tools = new AgentTools(session);
const toolCalls = new Map<number, AbortController>();

async function callTool(call: number, tool: string, args: Record<string, unknown>) {
  const controller = new AbortController();
  toolCalls.set(call, controller);
  try {
    return await tools.call(tool, args, controller.signal);
  } finally {
    toolCalls.delete(call);
  }
}

const api: SessionApi = {
  openRecording: (file: Blob) => session.openRecording(blobSource(file)),
  openFirmware: (firmware: FirmwareSet) => session.openFirmware(firmware),
  setListing: (chipId, text) => session.setListing(chipId, text),
  selectChip: (chipId) => session.selectChip(chipId),
  seek: (cycles) => session.seek(cycles),
  move: (unit, direction) => session.move(unit, direction),
  goToPixelWrite: (x, y) => session.goToPixelWrite(x, y),
  goToLineChange: (direction) => session.goToLineChange(direction),
  run: () => session.run(),
  play: () => session.play(),
  pause: () => session.pause(),
  loadFrame: (index) => session.loadFrame(index),
  loadSound: (first, count) => session.loadSound(first, count),
  exportRecording: () => session.exportRecording(),
  callTool,
  cancelTool: async (call) => toolCalls.get(call)?.abort(),
};

self.onmessage = async ({ data }: MessageEvent<Request>) => {
  const { id, method, args } = data;
  try {
    const call = api[method] as (...args: unknown[]) => Promise<unknown>;
    post({ type: 'result', id, value: await call(...args) });
  } catch (error) {
    post({ type: 'error', id, message: error instanceof Error ? error.message : String(error) });
  }
};
