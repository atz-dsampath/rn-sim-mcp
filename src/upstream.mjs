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

import { UpstreamClient } from './jsonrpc.mjs';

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

const clients = new Map();

async function connect(key) {
  if (clients.has(key)) return clients.get(key);

  const spec = UPSTREAMS[key];
  if (!spec) throw new Error(`Unknown upstream: ${key}`);

  const started = (async () => {
    const client = new UpstreamClient({ command: spec.command, args: spec.args, env: spec.env });
    await client.start();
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
        tools.push({
          name: tool.name,
          description: `[${spec.label}] ${tool.description ?? ''}`.trim(),
          inputSchema: tool.inputSchema ?? { type: 'object', properties: {} },
          _upstream: key,
        });
      }
    } catch (error) {
      tools.push({
        name: `${key}_unavailable`,
        description: `[${spec.label}] failed to start: ${error.message}`,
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
  const client = await connect(key);
  return client.callTool(name, args ?? {});
}

/**
 * Used by the layout tools, which need the accessibility dump as data rather than as display text.
 */
export async function describeAll() {
  const result = await callUpstream('simulator', 'ui_describe_all', {});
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
