/** Connects the page to the local helper (../../mcp-server.ts) that an agent talks to. */
import { ToolCall, ToolCancel, ToolReply } from './agent-protocol';

/** The helper's close code for a page that lost its place to a newer one. */
const REPLACED = 4000;

export type AgentState = 'connected' | 'ended' | 'replaced';

export interface AgentHandlers {
  /** `id` is unique among the calls in progress. */
  call(
    id: number,
    tool: string,
    args: Record<string, unknown>
  ): Promise<{ text: string; png?: string }>;
  /** Ends a call in progress: nobody waits for it any more. */
  cancel(id: number): void;
  onState(state: AgentState): void;
}

/**
 * The helper serves the page itself, so its address follows from the page's own. There is no
 * second attempt after the connection has ended: a new helper has a new address, and by then
 * another program could listen at the old one.
 */
export function connectAgent(page: URL, handlers: AgentHandlers) {
  const address = new URL('agent', page);
  address.search = '';
  address.hash = '';
  address.protocol = page.protocol === 'https:' ? 'wss:' : 'ws:';

  const socket = new WebSocket(address);
  const running = new Set<number>();
  socket.onopen = () => handlers.onState('connected');
  socket.onmessage = async ({ data }) => {
    const message = JSON.parse(data) as ToolCall | ToolCancel;
    if ('cancel' in message) {
      if (running.has(message.cancel)) handlers.cancel(message.cancel);
      return;
    }
    const { id, tool, args } = message;
    let reply: ToolReply;
    running.add(id);
    try {
      reply = { id, ok: true, ...(await handlers.call(id, tool, args)) };
    } catch (error) {
      reply = { id, ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    running.delete(id);
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(reply));
  };
  socket.onclose = ({ code }) => {
    for (const id of running) handlers.cancel(id);
    handlers.onState(code === REPLACED ? 'replaced' : 'ended');
  };
}
