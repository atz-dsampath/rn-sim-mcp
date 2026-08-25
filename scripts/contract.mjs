#!/usr/bin/env node
/**
 * Protocol contract test. Speaks MCP over stdio to the real server binary, exactly as an agent would.
 *
 * Runs with RN_SIM_MCP_NO_UPSTREAM so it needs no network, no Xcode and no simulator, which is what
 * lets it gate every pull request. Anything requiring a booted simulator belongs in scripts/smoke.mjs.
 */

import { UpstreamClient } from '../src/jsonrpc.mjs';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { runInNewContext } from 'node:vm';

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

console.log('\nregistered styles');
const cdpSource = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cdp.mjs'), 'utf8');
const inspectSource = /const INSPECT_SOURCE = `([\s\S]*?)`;\n\nfunction buildInspectExpression/.exec(cdpSource)?.[1];
check('finds the injected inspection expression', typeof inspectSource === 'string');

function inspectStyle(style, metroRequire) {
  const collect = `
      if (testID === 'registered') {
        results.push({ style: flattenStyle(props.style) });
      }`;
  const expression = inspectSource.replace('__COLLECT__', collect).replace('__MAX_NODES__', '10');
  const hook = {
    renderers: new Map([[1, {}]]),
    getFiberRoots: () =>
      new Set([
        {
          current: {
            type: 'View',
            memoizedProps: { testID: 'registered', style },
            child: null,
            sibling: null,
          },
        },
      ]),
  };
  const raw = runInNewContext(expression, {
    __REACT_DEVTOOLS_GLOBAL_HOOK__: hook,
    __r: metroRequire,
  });
  return JSON.parse(raw).results[0].style;
}

const styleModules = new Map([
  [
    42,
    {
      verboseName: '/app/node_modules/react-native/Libraries/StyleSheet/StyleSheet.js',
    },
  ],
]);
const metroRequire = (moduleId) => {
  if (moduleId !== 42) throw new Error(`Unexpected module ${moduleId}`);
  return {
    default: {
      flatten: (style) => (style === 7 ? { opacity: 0.25, padding: 8 } : style),
    },
  };
};
metroRequire.getModules = () => styleModules;

const resolvedStyle = inspectStyle([{ color: 'red' }, 7, { opacity: 1 }], metroRequire);
check(
  'resolves registered styles through React Native and preserves array precedence',
  resolvedStyle.color === 'red' && resolvedStyle.padding === 8 && resolvedStyle.opacity === 1,
  JSON.stringify(resolvedStyle),
);

const unavailableRequire = () => {
  throw new Error('StyleSheet module unavailable');
};
unavailableRequire.getModules = () => styleModules;
const unresolvedStyle = inspectStyle(9, unavailableRequire);
check(
  'keeps the registeredStyleId fallback when runtime resolution fails',
  unresolvedStyle.registeredStyleId === 9,
  JSON.stringify(unresolvedStyle),
);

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
