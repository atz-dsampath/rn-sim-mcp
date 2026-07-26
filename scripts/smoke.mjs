#!/usr/bin/env node
/**
 * Starts the server over stdio exactly as an agent would, lists the tool surface, and exercises the
 * tools that do not need a build. Run with the app launched and Metro up for the full picture.
 */

import { UpstreamClient } from '../src/jsonrpc.mjs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const entry = join(here, '..', 'src', 'index.mjs');

const client = new UpstreamClient({ command: process.execPath, args: [entry] });
await client.start();

const tools = await client.listTools();
const native = tools.filter((t) => !t.description?.startsWith('['));
const proxied = tools.filter((t) => t.description?.startsWith('['));

console.log(`tool surface: ${tools.length} total  (${native.length} native, ${proxied.length} proxied)\n`);
console.log('native:');
for (const t of native) console.log(`  ${t.name}`);
console.log('\nproxied:');
for (const t of proxied) console.log(`  ${t.name}`);

async function tryTool(name, args = {}) {
  process.stdout.write(`\n--- ${name} ---\n`);
  try {
    const res = await client.callTool(name, args);
    const text = res?.content?.find((c) => c.type === 'text')?.text ?? '(no text)';
    console.log(res.isError ? `FAILED: ${text}` : text.slice(0, 700));
  } catch (error) {
    console.log(`THREW: ${error.message}`);
  }
}

await tryTool('rn_debug_targets');
await tryTool('rn_component_tree');
await tryTool('sim_screenshot_hires');
await tryTool('ui_layout_audit', { minTapTarget: 44 });

await client.close();
process.exit(0);
