#!/usr/bin/env node
/**
 * Protocol contract test. Speaks MCP over stdio to the real server binary, exactly as an agent would.
 *
 * Runs with RN_SIM_MCP_NO_UPSTREAM so it needs no network, no Xcode and no simulator, which is what
 * lets it gate every pull request. Anything requiring a booted simulator belongs in scripts/smoke.mjs.
 */

import { UpstreamClient } from '../src/jsonrpc.mjs';
import { buildInspectExpression } from '../src/cdp.mjs';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const entry = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'index.mjs');

const EXPECTED_TOOLS = [
  'rn_component_tree',
  'rn_styles',
  'rn_eval',
  'rn_debug_targets',
  'sim_screenshot_hires',
  'ui_layout_audit',
  'ui_check_alignment',
];

let failures = 0;

function check(label, condition, detail = '') {
  if (condition) {
    console.log(`  ok    ${label}`);
    return;
  }
  failures += 1;
  console.log(`  FAIL  ${label}${detail ? ` - ${detail}` : ''}`);
}

const client = new UpstreamClient({
  command: process.execPath,
  args: [entry],
  env: { RN_SIM_MCP_NO_UPSTREAM: '1' },
});

await client.start();
console.log('initialize');
check('server completes the MCP handshake', true);

console.log('\ntools/list');
const tools = await client.listTools();
const names = tools.map((tool) => tool.name);

for (const expected of EXPECTED_TOOLS) {
  check(`exposes ${expected}`, names.includes(expected));
}
check('exposes no upstream tools when composition is disabled', names.length === EXPECTED_TOOLS.length, names.join(', '));
check(
  'every tool declares an object input schema',
  tools.every((tool) => tool.inputSchema?.type === 'object'),
);
check(
  'every tool has a description',
  tools.every((tool) => typeof tool.description === 'string' && tool.description.length > 0),
);

console.log('\nerror contract');
const missingArg = await client.callTool('rn_styles', {});
const missingArgText = missingArg?.content?.find((part) => part.type === 'text')?.text ?? '';
check('a missing required argument is an error', missingArg?.isError === true);
check('the error names the fix', missingArgText.includes('help:'), missingArgText);

const unknown = await client.callTool('does_not_exist', {});
check('an unknown tool is an error', unknown?.isError === true);

await client.close();

/**
 * Fiber walk against React internals it does not recognise.
 *
 * The walk reads internals, so a React major can move them. The failure that matters is the quiet one:
 * a walk that returns nothing rather than failing is indistinguishable from an empty screen, so an agent
 * concludes the screen is empty rather than that the tool is broken.
 *
 * Runs the real expression against fixture hooks, so it needs no simulator and no Metro.
 */
console.log('\nfiber walk against unrecognised React internals');

const EXPRESSION = buildInspectExpression(
  `if (testID) results.push({ testID, component: name, depth, path: nextPath.join(' > ') });`,
  25_000,
);
const walk = (hook) => JSON.parse(runInNewContext(EXPRESSION, { __REACT_DEVTOOLS_GLOBAL_HOOK__: hook }));

const fiber = (over) => ({ type: null, elementType: null, memoizedProps: null, child: null, sibling: null, ...over });
const view = (testID) => fiber({ type: 'View', memoizedProps: { testID } });
const hookFor = (roots, over) => ({ renderers: new Map([[1, {}]]), getFiberRoots: () => new Set(roots), ...over });
const rootOf = (child) => [{ current: fiber({ child }) }];

const found = walk(hookFor(rootOf(view('save-button'))));
check('a well-shaped fiber tree still walks', found.results?.[0]?.testID === 'save-button', JSON.stringify(found));

const noTestIds = walk(hookFor(rootOf(fiber({ type: 'View' }))));
check('a mounted tree with no testIDs stays an empty result', !noTestIds.error && noTestIds.count === 0, JSON.stringify(noTestIds));

const throwingProps = fiber({ type: 'View' });
Object.defineProperty(throwingProps, 'memoizedProps', {
  get() {
    throw new TypeError('memoizedProps was removed');
  },
});

const unrecognised = {
  'renderers is not an iterable map': hookFor([], { renderers: { 1: {} } }),
  'getFiberRoots is gone': hookFor([], { getFiberRoots: undefined }),
  'getFiberRoots throws': hookFor([], { getFiberRoots: () => { throw new TypeError('no longer supported'); } }),
  'getFiberRoots returns a non-iterable': hookFor([], { getFiberRoots: () => ({}) }),
  'renderers.keys returns a non-iterable': hookFor([], { renderers: { keys: () => 42 } }),
  'a fiber root has no current fiber': hookFor([{ stateNode: {} }]),
  'a traversal field was renamed': hookFor([
    { current: { type: null, elementType: null, memoizedProps: null, sibling: null, firstChild: view('save-button') } },
  ]),
  'a node deeper in the tree throws': hookFor(rootOf(throwingProps)),
};

for (const [label, hook] of Object.entries(unrecognised)) {
  const walked = walk(hook);
  check(`${label} fails loudly instead of empty`, walked.code === 'unsupported_react_internals', JSON.stringify(walked));
  check(`${label} names the React version as the cause`, /this React version/.test(walked.error ?? ''), walked.error);
}

// These three are recoverable states, not version breaks, and need to stay told apart from one.
for (const [label, hook, code] of [
  ['a missing DevTools hook', undefined, 'no_devtools_hook'],
  ['a hook with no renderer', { renderers: new Map(), getFiberRoots: () => new Set() }, 'no_renderer'],
  ['a renderer with nothing mounted', hookFor([]), 'no_fiber_root'],
]) {
  const walked = walk(hook);
  check(`${label} keeps its own error`, walked.code === code, JSON.stringify(walked));
}

/**
 * Closing stdin is the primary shutdown signal for an MCP stdio server: the client closes the stream
 * and expects the server to exit. Anything still pending keeps the event loop alive, so a server that
 * does not act on the close outlives its client. In real use that orphans the spawned upstreams on
 * every disconnect.
 *
 * Reproduced here without upstreams by pointing Metro at a socket that accepts and then never answers,
 * leaving a request in flight. The server should drain on its own bounded deadline and exit, rather
 * than waiting out the request.
 */
console.log('\nshutdown');

const blackhole = createServer(() => {
  // Accept the connection and never respond, so the in-flight fetch cannot settle on its own.
});
await new Promise((resolve) => blackhole.listen(8139, '127.0.0.1', resolve));

const shutdownChild = spawn(process.execPath, [entry], {
  stdio: ['pipe', 'pipe', 'ignore'],
  env: { ...process.env, RN_SIM_MCP_NO_UPSTREAM: '1', METRO_URL: 'http://127.0.0.1:8139' },
});

const frame = (id, method, params) => `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`;
shutdownChild.stdin.write(
  frame(1, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'contract', version: '1' },
  }),
);
await new Promise((resolve) => shutdownChild.stdout.once('data', resolve));

shutdownChild.stdin.write(frame(2, 'tools/call', { name: 'rn_debug_targets', arguments: {} }));
await new Promise((resolve) => setTimeout(resolve, 500));

const closedAt = Date.now();
shutdownChild.stdin.end();
const exitedIn = await Promise.race([
  new Promise((resolve) => shutdownChild.on('exit', () => resolve(Date.now() - closedAt))),
  new Promise((resolve) => setTimeout(() => resolve(null), 15_000)),
]);
if (exitedIn === null) shutdownChild.kill('SIGKILL');
blackhole.close();

check(
  'exits on its drain deadline when stdin closes with a request in flight',
  exitedIn !== null,
  'still running after 15s, so it would outlive its client and orphan the upstreams',
);

console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
