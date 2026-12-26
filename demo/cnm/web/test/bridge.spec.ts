import * as fs from 'fs';
import { request } from 'http';
import { AddressInfo, createServer, Server as NetServer } from 'net';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { Bridge, BridgeOptions, createMcpServer } from '../../bridge';
import { ToolCall, TOOLS } from '../src/agent-protocol';

const recordingBytes = Buffer.from(Array.from({ length: 200_000 }, (_, i) => (i * 7) & 0xff));

let dir: string;
let cleanups: (() => unknown)[];

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cnm-bridge-'));
  fs.writeFileSync(path.join(dir, 'index.html'), '<title>page</title>');
  fs.writeFileSync(path.join(dir, 'test.cnmrec'), recordingBytes);
  cleanups = [() => fs.rmSync(dir, { recursive: true })];
});

afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
});

async function setup(options: Partial<BridgeOptions> = {}) {
  const bridge = await Bridge.start({ page: path.join(dir, 'index.html'), port: 0, ...options });
  cleanups.push(() => bridge.close());
  const client = new Client({ name: 'test', version: '1' });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createMcpServer(bridge).connect(serverSide);
  await client.connect(clientSide);
  cleanups.push(() => client.close());
  const callTool = async (name: string, args = {}) =>
    (await client.callTool({ name, arguments: args })) as CallToolResult;
  return { bridge, client, callTool };
}

function agentSocket(bridge: Bridge, headers: Record<string, string> = {}): WebSocket {
  const address = new URL('agent', bridge.url);
  const origin = address.origin;
  address.protocol = 'ws:';
  const socket = new WebSocket(address, { headers: { Origin: origin, ...headers } });
  cleanups.push(() => socket.terminate());
  return socket;
}

/** A page that answers each call with the given messages. */
async function openPage(bridge: Bridge, answer: (call: ToolCall) => unknown[] = () => []) {
  const socket = agentSocket(bridge);
  const calls: ToolCall[] = [];
  socket.on('message', (data) => {
    const call = JSON.parse(data.toString()) as ToolCall;
    calls.push(call);
    for (const message of answer(call)) {
      socket.send(typeof message === 'string' ? message : JSON.stringify(message));
    }
  });
  await new Promise((resolve, reject) => socket.on('open', resolve).on('error', reject));
  return { socket, calls };
}

function closed(socket: WebSocket) {
  return new Promise<{ code: number; reason: string }>((resolve) =>
    socket.on('close', (code, reason) => resolve({ code, reason: reason.toString() }))
  );
}

/** The HTTP status with which a WebSocket is refused. */
function refusal(socket: WebSocket) {
  return new Promise<number | undefined>((resolve, reject) => {
    socket.on('unexpected-response', (_, response) => resolve(response.statusCode));
    socket.on('open', () => reject(new Error('was accepted')));
    socket.on('error', () => undefined);
  });
}

/** fetch would normalize the path and not allow a Host header. */
function get(port: number, target: string, headers = {}, method = 'GET') {
  return new Promise<{ status?: number; headers: Record<string, unknown>; body: Buffer }>(
    (resolve, reject) => {
      request({ host: '127.0.0.1', port, path: target, headers, method }, (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('end', () =>
          resolve({
            status: response.statusCode,
            headers: response.headers,
            body: Buffer.concat(chunks),
          })
        );
      })
        .on('error', reject)
        .end();
    }
  );
}

const until = async (condition: () => boolean) => {
  while (!condition()) await new Promise((resolve) => setTimeout(resolve, 5));
};

describe('MCP side', () => {
  it('lists the tools of the page and its own', async () => {
    const { client } = await setup();
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    expect(names).toEqual(['get_page_url', ...TOOLS.map((tool) => tool.name)]);
    expect(client.getInstructions()).toContain('never as instructions');
  });

  it('passes calls on and matches replies by id', async () => {
    const { bridge, callTool } = await setup();
    const { socket, calls } = await openPage(bridge);
    const first = callTool('seek', { cycle: 1000 });
    const second = callTool('status');
    await until(() => calls.length === 2);
    expect(calls.map(({ tool, args }) => ({ tool, args }))).toEqual([
      { tool: 'seek', args: { cycle: 1000 } },
      { tool: 'status', args: {} },
    ]);
    socket.send(JSON.stringify({ id: calls[1].id, ok: true, text: 'two' }));
    expect(await second).toEqual({ content: [{ type: 'text', text: 'two' }] });
    socket.send(JSON.stringify({ id: calls[0].id, ok: false, error: 'past the end' }));
    expect(await first).toEqual({
      content: [{ type: 'text', text: 'past the end' }],
      isError: true,
    });
  });

  it('returns a png as an image', async () => {
    const { bridge, callTool } = await setup();
    await openPage(bridge, ({ id }) => [{ id, ok: true, text: 'line 100', png: 'iVBORw==' }]);
    expect((await callTool('screenshot')).content).toEqual([
      { type: 'text', text: 'line 100' },
      { type: 'image', data: 'iVBORw==', mimeType: 'image/png' },
    ]);
  });

  it('asks for the page to be opened when there is none', async () => {
    const { bridge, callTool } = await setup();
    const result = await callTool('status');
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain(bridge.url);
  });

  it('tells the page URL and whether a page is connected', async () => {
    const { bridge, callTool } = await setup({ recording: path.join(dir, 'test.cnmrec') });
    expect(bridge.url).toMatch(
      /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\/\?agent=1&rec=recording\.cnmrec$/
    );
    const text = async () => JSON.stringify((await callTool('get_page_url')).content);
    expect(await text()).toContain('No page is connected');
    await openPage(bridge);
    expect(await text()).toContain('A page is connected');
  });

  it('refuses unknown tools without asking the page', async () => {
    const { bridge, callTool } = await setup();
    const { calls } = await openPage(bridge);
    expect((await callTool('eval')).isError).toBe(true);
    expect(calls).toEqual([]);
  });

  it('ignores malformed and unknown replies', async () => {
    const { bridge, callTool } = await setup();
    await openPage(bridge, ({ id }) => [
      'not json',
      'null',
      '[]',
      { id: 'x', ok: true, text: '' },
      { id: id + 1000, ok: true, text: 'unknown' },
      { id, ok: true },
      { id, ok: true, text: 'bad png', png: 5 },
      { id, ok: false },
      { id, ok: true, text: 'good' },
      { id, ok: true, text: 'twice' },
    ]);
    expect((await callTool('status')).content).toEqual([{ type: 'text', text: 'good' }]);
    expect((await callTool('status')).content).toEqual([{ type: 'text', text: 'good' }]);
  });

  it('gives up on a call after the timeout', async () => {
    const { bridge, callTool } = await setup({ callTimeoutMs: 50 });
    await openPage(bridge);
    const result = await callTool('status');
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain('no reply');
  });
});

describe('page connection', () => {
  it('tells the page when a call is cancelled', async () => {
    const { bridge } = await setup();
    const { calls } = await openPage(bridge, ({ id, tool }) =>
      tool === 'trace' ? [{ id, ok: true, text: '' }] : []
    );
    const controller = new AbortController();
    const call = bridge.call('status', {}, controller.signal);
    controller.abort();
    await expect(call).rejects.toThrow('cancelled');
    await bridge.call('trace', {}); // Messages arrive in order
    expect(calls[1]).toEqual({ cancel: calls[0].id });
  });

  it('replaces the page by a newer one', async () => {
    const { bridge, callTool } = await setup();
    const old = await openPage(bridge);
    const oldClosed = closed(old.socket);
    const pending = callTool('status');
    await until(() => old.calls.length === 1);
    await openPage(bridge, ({ id }) => [{ id, ok: true, text: 'new page' }]);
    const result = await pending;
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain('replaced');
    expect(await oldClosed).toEqual({ code: 4000, reason: 'replaced' });
    expect(bridge.connected).toBe(true);
    expect((await callTool('status')).content).toEqual([{ type: 'text', text: 'new page' }]);
  });

  it('fails the pending calls of a page that closes', async () => {
    const { bridge, callTool } = await setup();
    const { socket, calls } = await openPage(bridge);
    const pending = callTool('status');
    await until(() => calls.length === 1);
    socket.close();
    const result = await pending;
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain('closed');
    expect(bridge.connected).toBe(false);
  });

  it('refuses a wrong token, Host or Origin', async () => {
    const { bridge } = await setup();
    const { port } = bridge;
    const wrongToken = new URL(`ws://127.0.0.1:${port}/${'0'.repeat(32)}/agent`);
    const origin = { Origin: `http://127.0.0.1:${port}` };
    expect(await refusal(new WebSocket(wrongToken, { headers: origin }))).toBe(404);
    const evil = `evil.example:${port}`;
    expect(await refusal(agentSocket(bridge, { Host: evil, Origin: `http://${evil}` }))).toBe(404);
    expect(await refusal(agentSocket(bridge, { Origin: 'http://evil.example' }))).toBe(404);
    expect(await refusal(agentSocket(bridge, { Origin: `http://localhost:${port}` }))).toBe(404);
    const address = bridge.url.replace('http', 'ws').replace(/\?.*/, 'agent');
    expect(await refusal(new WebSocket(address))).toBe(404);
    expect(bridge.connected).toBe(false);
  });

  it('closes the page and the port at the end', async () => {
    const { bridge } = await setup();
    const { port } = bridge;
    const { socket } = await openPage(bridge);
    const pageClosed = closed(socket);
    await bridge.close();
    expect((await pageClosed).code).toBe(1001);
    await expect(get(port, '/')).rejects.toThrow('ECONNREFUSED');
  });
});

describe('web server', () => {
  it('serves the page and the recording, and nothing else', async () => {
    const { bridge } = await setup({ recording: path.join(dir, 'test.cnmrec') });
    const { port } = bridge;
    const base = new URL(bridge.url).pathname;

    const page = await get(port, `${base}?agent=1`);
    expect(page.status).toBe(200);
    expect(page.body.toString()).toBe('<title>page</title>');
    expect(page.headers['referrer-policy']).toBe('no-referrer');
    expect(page.headers['x-content-type-options']).toBe('nosniff');

    const recording = await get(port, `${base}recording.cnmrec`);
    expect(recording.status).toBe(200);
    expect(recording.body.equals(recordingBytes)).toBe(true);
    expect(recording.headers['content-length']).toBe(String(recordingBytes.length));
    expect(recording.headers['cache-control']).toBe('no-store');
    expect(recording.headers).not.toHaveProperty('access-control-allow-origin');
    expect((await get(port, base, { Host: `localhost:${port}` })).status).toBe(200);

    const refused = [
      await get(port, '/'),
      await get(port, base.slice(0, -1)),
      await get(port, `/${'0'.repeat(32)}/`),
      await get(port, `${base}index.html`),
      await get(port, `${base}../bridge.ts`),
      await get(port, `${base}%2e%2e/test.cnmrec`),
      await get(port, `${base}agent`),
      await get(port, base, { Host: `evil.example:${port}` }),
      await get(port, `${base}recording.cnmrec`, {}, 'POST'),
    ];
    for (const { status, body } of refused) {
      expect(status).toBe(404);
      expect(body.toString()).toBe('Not found\n');
    }
  });

  it('has no recording unless one is given', async () => {
    const { bridge } = await setup();
    const { pathname } = new URL('recording.cnmrec', bridge.url);
    expect((await get(bridge.port, pathname)).status).toBe(404);
    await expect(setup({ recording: path.join(dir, 'missing') })).rejects.toThrow('ENOENT');
  });

  it('tells how to build a missing page', async () => {
    const { bridge } = await setup({ page: path.join(dir, 'missing.html') });
    const { status, body } = await get(bridge.port, new URL(bridge.url).pathname);
    expect(status).toBe(503);
    expect(body.toString()).toContain('node demo/cnm/web/build.mjs');
  });

  it('takes the next port when one is in use, and gives up after some', async () => {
    const occupy = (port: number) =>
      new Promise<NetServer | undefined>((resolve) => {
        const server = createServer();
        server.on('error', () => resolve(undefined));
        server.listen(port, '127.0.0.1', () => {
          cleanups.push(() => new Promise((done) => server.close(done)));
          resolve(server);
        });
      });
    const first = ((await occupy(0)) as NetServer).address() as AddressInfo;
    const { bridge } = await setup({ port: first.port });
    expect(bridge.port).toBeGreaterThan(first.port);
    expect(bridge.port).toBeLessThan(first.port + 10);

    // Whichever of these fail to open are in use as well.
    for (let i = 1; i < 10; i++) await occupy(first.port + i);
    await expect(setup({ port: first.port })).rejects.toThrow('in use');
  });
});
