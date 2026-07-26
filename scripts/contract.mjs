#!/usr/bin/env node
/**
 * Protocol contract test. Speaks MCP over stdio to the real server binary, exactly as an agent would.
 *
 * Runs with RN_SIM_MCP_NO_UPSTREAM so it needs no network, no Xcode and no simulator, which is what
 * lets it gate every pull request. Anything requiring a booted simulator belongs in scripts/smoke.mjs.
 */

import { UpstreamClient } from '../src/jsonrpc.mjs';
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

console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
