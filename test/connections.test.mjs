import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { evaluate } from '../src/cdp.mjs';
import { callUpstream, shutdown, UPSTREAMS } from '../src/upstream.mjs';

const FAKE_UPSTREAM = fileURLToPath(new URL('./fixtures/fake-upstream.mjs', import.meta.url));

test('an upstream that exits is restarted by the next call', { timeout: 10_000 }, async () => {
  UPSTREAMS.fake = { label: 'fake', command: process.execPath, args: [FAKE_UPSTREAM], env: {}, allow: ['echo', 'crash'] };
  const pid = async () => Number((await callUpstream('fake', 'echo', {})).content[0].text);
  try {
    const first = await pid();
    await assert.rejects(callUpstream('fake', 'crash', {}), /exited/);
    assert.notEqual(await pid(), first);
  } finally {
    await shutdown();
    delete UPSTREAMS.fake;
  }
});

// Lists one app the way Metro does, then drops its inspector socket on the first frame, as an app reload does.
// Like the React Native 0.86 inspector, it refuses a socket that has no Origin.
async function fakeMetro(t) {
  const server = createServer((req, res) => {
    const webSocketDebuggerUrl = `ws://127.0.0.1:${server.address().port}/inspector/debug`;
    res.end(JSON.stringify([{ title: 'com.example.app (iPhone 17)', webSocketDebuggerUrl }]));
  });
  server.on('upgrade', (req, socket) => {
    if (!req.headers.origin) return socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n');
    const key = `${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`;
    const accept = createHash('sha1').update(key).digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    socket.once('data', () => socket.destroy());
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}`;
}

test('a bundleId that matches no connected app is refused, not run in another app', { timeout: 5000 }, async (t) => {
  const metroUrl = await fakeMetro(t);
  await assert.rejects(evaluate('1', { metroUrl, bundleId: 'com.example.other' }), /No Metro target matches com\.example\.other/);
});

test('a CDP socket that closes mid-call fails the call instead of hanging', { timeout: 5000 }, async (t) => {
  const metroUrl = await fakeMetro(t);
  await assert.rejects(evaluate('1', { metroUrl }), /closed the Metro debug socket/);
});

test('a deviceName binds evaluation to that simulator, not the first connected app', { timeout: 5000 }, async (t) => {
  const upgraded = [];
  const server = createServer((req, res) => {
    const ws = (path) => `ws://127.0.0.1:${server.address().port}/${path}`;
    res.end(JSON.stringify([
      { title: 'com.example.app (iPhone 17)', deviceName: 'iPhone 17', webSocketDebuggerUrl: ws('a') },
      { title: 'com.example.app (iPhone 17 Pro)', deviceName: 'iPhone 17 Pro', webSocketDebuggerUrl: ws('b') },
    ]));
  });
  server.on('upgrade', (req, socket) => {
    upgraded.push(req.url);
    socket.destroy();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const metroUrl = `http://127.0.0.1:${server.address().port}`;

  await assert.rejects(evaluate('1', { metroUrl, deviceName: 'iPhone 17 Pro' }));
  assert.deepEqual(upgraded, ['/b']);
  await assert.rejects(evaluate('1', { metroUrl, deviceName: 'iPad Air' }), /No Metro target runs on iPad Air/);
});
