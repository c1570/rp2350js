/** Connects the page to the local helper (../../mcp-server.ts) that an agent talks to. */
import { ToolCall, ToolCancel, ToolReply } from './agent-protocol';

const RETRY_MS = 3000;
/** The helper's close code for a page that lost its place to a newer one. */
const REPLACED = 4000;

export type AgentState = 'connected' | 'waiting' | 'replaced';

export interface AgentHandlers {
  call(tool: string, args: Record<string, unknown>): Promise<{ text: string; png?: string }>;
  /** Ends the calls in progress: nobody waits for them any more. */
  cancel(): void;
  onState(state: AgentState): void;
}

/** The helper serves the page itself, so its address follows from the page's own. */
export function connectAgent(page: URL, handlers: AgentHandlers) {
  const address = new URL('agent', page);
  address.search = '';
  address.hash = '';
  address.protocol = page.protocol === 'https:' ? 'wss:' : 'ws:';

  const connect = () => {
    const socket = new WebSocket(address);
    const running = new Set<number>();
    socket.onopen = () => handlers.onState('connected');
    socket.onmessage = async ({ data }) => {
      const message = JSON.parse(data) as ToolCall | ToolCancel;
      if ('cancel' in message) {
        if (running.has(message.cancel)) handlers.cancel();
        return;
      }
      const { id, tool, args } = message;
      let reply: ToolReply;
      running.add(id);
      try {
        reply = { id, ok: true, ...(await handlers.call(tool, args)) };
      } catch (error) {
        reply = { id, ok: false, error: error instanceof Error ? error.message : String(error) };
      }
      running.delete(id);
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(reply));
    };
    socket.onclose = ({ code }) => {
      if (running.size) handlers.cancel();
      handlers.onState(code === REPLACED ? 'replaced' : 'waiting');
      if (code !== REPLACED) setTimeout(connect, RETRY_MS);
    };
  };
  connect();
}
