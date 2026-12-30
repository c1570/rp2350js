/** Messages between the page and the worker that runs the session. */
import { ToolResult } from './agent-tools';
import { FirmwareSet } from './firmware-files';
import { RecordingFrame } from './recording';
import { MoveUnit, PixelWrite, SessionView, TimelineInfo } from './session';

export interface SessionApi {
  openRecording(file: Blob): Promise<void>;
  openFirmware(firmware: FirmwareSet): Promise<void>;
  setListing(chipId: number, text: string): Promise<void>;
  selectChip(chipId: number): Promise<void>;
  seek(cycles: number): Promise<void>;
  move(unit: MoveUnit, direction: 1 | -1): Promise<void>;
  goToPixelWrite(x: number, y: number): Promise<PixelWrite | null>;
  goToLineChange(direction: 1 | -1): Promise<unknown>;
  run(): Promise<void>;
  play(): Promise<void>;
  pause(): Promise<void>;
  loadFrame(index: number): Promise<RecordingFrame>;
  loadSound(first: number, count: number): Promise<Int16Array>;
  exportRecording(): Promise<BlobPart[]>;
  /** `call` is a number to cancel it by. */
  callTool(call: number, tool: string, args: Record<string, unknown>): Promise<ToolResult>;
  cancelTool(call: number): Promise<void>;
}

export interface Request {
  id: number;
  method: keyof SessionApi;
  args: unknown[];
}

export type Message =
  | { type: 'result'; id: number; value: unknown }
  | { type: 'error'; id: number; message: string }
  | { type: 'view'; view: SessionView }
  | { type: 'timeline'; timeline: TimelineInfo };
