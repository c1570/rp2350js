/**
 * MCP server that lets an agent use the debugger page in the user's browser.
 *
 * Usage: npx tsx demo/cnm/mcp-server.ts [--port 6510] [--recording <file.cnmrec>]
 */

import * as path from 'path';
import { parseArgs } from 'util';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { Bridge, createMcpServer } from './bridge';

// stdout carries the MCP messages.
const log = (message: string) => console.error(`cnm-debugger: ${message}`);

async function main() {
  const { values } = parseArgs({
    options: { port: { type: 'string', default: '6510' }, recording: { type: 'string' } },
  });
  const port = Number(values.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Not a port number: ${values.port}`);
  }
  const page = path.join(__dirname, 'web/dist/index.html');
  const bridge = await Bridge.start({ page, recording: values.recording, port, log });
  const server = createMcpServer(bridge);

  const end = () => {
    bridge.close().then(() => process.exit(0));
  };
  server.onclose = end;
  // The SDK's transport doesn't notice when the client goes away.
  process.stdin.on('end', end);
  process.stdin.on('close', end);
  process.stdout.on('error', end);
  process.on('SIGINT', end);
  process.on('SIGTERM', end);

  await server.connect(new StdioServerTransport());
  log(`open ${bridge.url}`);
}

main().catch((error) => {
  log(error.message);
  process.exit(1);
});
