#!/usr/bin/env node
/**
 * Regression test for the CDP request deadline.
 *
 * A React Native app can disconnect between the /json/list call that resolves its debugger URL and the
 * socket actually opening. The socket then completes its handshake and answers nothing. Requests sent
 * over it once had no deadline of their own, so the caller hung until the agent's own timeout with
 * nothing said about why.
 *
 * Stands up a fake Metro that reproduces exactly that, using no network and no simulator.
 */

import { createServer } from 'node:http';
import { createHash } from 'node:crypto';

const WEBSOCKET_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const PORT = 8137;
const CEILING_MS = 15_000;

const server = createServer((req, res) => {
  if (req.url !== '/json/list') return res.writeHead(404).end();
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(
    JSON.stringify([
      {
        title: 'com.example.myapp (iPhone 17)',
        deviceName: 'iPhone 17',
        webSocketDebuggerUrl: `ws://localhost:${PORT}/inspector/debug`,
        reactNative: { capabilities: { prefersFuseboxFrontend: true } },
      },
    ]),
  );
});

server.on('upgrade', (req, socket) => {
  const accept = createHash('sha1')
    .update(req.headers['sec-websocket-key'] + WEBSOCKET_GUID)
    .digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
});

await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve));

const { evaluate } = await import('../src/cdp.mjs');
const started = Date.now();

let outcome;
try {
  await evaluate('1 + 1', { metroUrl: `http://localhost:${PORT}` });
  outcome = 'resolved, but the socket never answered';
} catch (error) {
  outcome = error.message;
}

const elapsed = Date.now() - started;
server.close();

let failures = 0;
function check(label, condition, detail = '') {
  if (condition) return console.log(`  ok    ${label}`);
  failures += 1;
  console.log(`  FAIL  ${label}${detail ? ` - ${detail}` : ''}`);
}

console.log(`a silent CDP socket settled in ${(elapsed / 1000).toFixed(1)}s`);
check('rejects on its own deadline rather than the agent-level one', elapsed < CEILING_MS, `took ${elapsed}ms`);
check('the error names Metro so the caller gets the right fix', /Metro debug socket/.test(outcome), outcome);

console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
