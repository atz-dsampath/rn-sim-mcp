/**
 * Upstream composition.
 *
 * Both XcodeBuildMCP (MIT, maintained by Sentry) and ios-simulator-mcp (MIT) are actively developed.
 * Forking and merging their source would mean inheriting their bug backlog and losing every upstream
 * fix from that day on. Instead this acts as an MCP client to both and re-exposes a curated subset,
 * so the agent sees one server while the code stays upstream.
 *
 * The allowlist is the point: an unfiltered merge would expose well over a hundred tools and drown the
 * agent's context, which is the problem this package exists to solve.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { errorMessage } from './format.mjs';
import { UpstreamClient } from './jsonrpc.mjs';

const run = promisify(execFile);

/**
 * Versions are pinned deliberately. These servers run builds and shell commands with the developer's
 * credentials, so a floating tag is an unreviewed code path on every launch.
 */
export const UPSTREAMS = {
  xcode: {
    label: 'XcodeBuildMCP',
    command: 'npx',
    args: ['-y', 'xcodebuildmcp@2.7.0', 'mcp'],
    env: { INCREMENTAL_BUILDS_ENABLED: 'true', XCODEBUILDMCP_SENTRY_DISABLED: 'true' },
    allow: [
      'session_show_defaults',
      'session_set_defaults',
      'list_sims',
      'list_schemes',
      'build_run_sim',
      'build_sim',
      'test_sim',
      'launch_app_sim',
      'stop_app_sim',
      'open_sim',
      'snapshot_ui',
      'screenshot',
    ],
  },
  simulator: {
    label: 'ios-simulator-mcp',
    command: 'npx',
    args: ['-y', 'ios-simulator-mcp@1.6.0'],
    env: {},
    // Kept only for what XcodeBuildMCP does not reliably surface: precise frames and pointer input.
    allow: ['ui_describe_all', 'ui_find_element', 'ui_tap', 'ui_swipe', 'ui_type'],
  },
};

const VERIFY = {
  verify: {
    type: 'boolean',
    description:
      'Prove the input reached the app: touch contacts from backboardd and whether the screen changed. For ui_type, reads the focused field back.',
  },
};

// Local additions to proxied tools. The upstream never sees `verify`, only the defaults.
export const PROXY_OVERRIDES = {
  ui_tap: { properties: VERIFY },
  ui_type: { properties: VERIFY },
  // idb's own default is a zero-length contact, which sheets and scroll views ignore.
  ui_swipe: { properties: VERIFY, defaults: { duration: '0.6' }, note: '(duration defaults to "0.6" here)' },
};

const clients = new Map();

export async function bootedDevices() {
  const { stdout } = await run('xcrun', ['simctl', 'list', 'devices', 'booted', '-j']);
  return Object.values(JSON.parse(stdout).devices ?? {}).flat();
}

// Metro identifies a target only by device name, so a name shared by two booted sims binds to neither.
export async function uniqueDeviceName(udid) {
  const booted = await bootedDevices();
  const name = booted.find((d) => d.udid === udid)?.name;
  if (!name || booted.filter((d) => d.name === name).length > 1) throw new Error(`Cannot match ${udid} to one Metro target.`);
  return name;
}

// "The" simulator only when it is unambiguous: guessing can drive another session's.
export async function resolveUdid(explicit) {
  if (explicit) return explicit;
  const booted = await bootedDevices();
  if (booted.length === 1) return booted[0].udid;
  if (!booted.length) throw new Error('No simulator is booted.');
  throw new Error(`${booted.length} simulators are booted (${booted.map((d) => `${d.name} ${d.udid}`).join(', ')}). Pass udid.`);
}

// XcodeBuildMCP keeps session defaults in memory only, so adopt the booted simulator when unambiguous.
async function adoptBootedSimulator(client) {
  try {
    const booted = await bootedDevices();
    if (booted.length !== 1) return;
    await client.callTool('session_set_defaults', { simulatorId: booted[0].udid });
  } catch {
    /* upstream's own error already names session_set_defaults */
  }
}

async function connect(key) {
  if (clients.has(key)) return clients.get(key);

  const spec = UPSTREAMS[key];
  if (!spec) throw new Error(`Unknown upstream: ${key}`);

  const started = (async () => {
    // Evicting on exit lets the next call restart a crashed upstream; the identity check keeps a late exit from evicting the replacement.
    const onExit = () => {
      if (clients.get(key) === started) clients.delete(key);
    };
    const client = new UpstreamClient({ command: spec.command, args: spec.args, env: spec.env, onExit });
    await client.start();
    if (key === 'xcode') await adoptBootedSimulator(client);
    return client;
  })();

  clients.set(key, started);
  try {
    return await started;
  } catch (error) {
    clients.delete(key);
    throw error;
  }
}

/**
 * Upstreams are started lazily and independently. One of them failing to launch must not take the
 * whole server down, because the React inspection tools do not depend on either.
 *
 * RN_SIM_MCP_NO_UPSTREAM skips composition entirely, leaving only this package's own tools. That is
 * what makes the server testable without a network, a simulator, or an Xcode install.
 */
export async function listUpstreamTools() {
  if (process.env.RN_SIM_MCP_NO_UPSTREAM) return [];

  const tools = [];
  for (const [key, spec] of Object.entries(UPSTREAMS)) {
    try {
      const client = await connect(key);
      const upstreamTools = await client.listTools();
      for (const tool of upstreamTools) {
        if (!spec.allow.includes(tool.name)) continue;
        const override = PROXY_OVERRIDES[tool.name];
        const schema = tool.inputSchema ?? { type: 'object', properties: {} };
        tools.push({
          name: tool.name,
          description: `[${spec.label}] ${tool.description ?? ''} ${override?.note ?? ''}`.trim(),
          inputSchema: override ? { ...schema, properties: { ...schema.properties, ...override.properties } } : schema,
          _upstream: key,
        });
      }
    } catch (error) {
      tools.push({
        name: `${key}_unavailable`,
        description: `[${spec.label}] failed to start: ${errorMessage(error)}`,
        inputSchema: { type: 'object', properties: {} },
        _upstream: null,
      });
    }
  }
  return tools;
}

export async function callUpstream(key, name, args) {
  if (process.env.RN_SIM_MCP_NO_UPSTREAM) {
    throw new Error(`Upstream servers are disabled by RN_SIM_MCP_NO_UPSTREAM, so ${name} is unavailable.`);
  }

  const spec = UPSTREAMS[key];
  if (!spec?.allow.includes(name)) {
    throw new Error(`Tool ${name} is not allowlisted for upstream ${key}.`);
  }
  const { verify, ...forwarded } = { ...PROXY_OVERRIDES[name]?.defaults, ...args };
  const client = await connect(key);
  return client.callTool(name, forwarded);
}

/**
 * Used by the layout tools, which need the accessibility dump as data rather than as display text.
 */
export async function describeAll(udid) {
  // The upstream would default to the first booted simulator, which can be another session's.
  const result = await callUpstream('simulator', 'ui_describe_all', { udid: await resolveUdid(udid) });
  const text = result?.content?.find((c) => c.type === 'text')?.text ?? '[]';
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('Could not parse the accessibility dump as JSON.');
  }
}

export async function shutdown() {
  for (const [key, pending] of clients) {
    try {
      const client = await pending;
      await client.close();
    } catch {
      /* already gone */
    }
    clients.delete(key);
  }
}
