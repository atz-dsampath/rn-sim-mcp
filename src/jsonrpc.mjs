/**
 * Minimal MCP-over-stdio transport, both directions.
 *
 * This exists instead of the official SDK on purpose. MCP over stdio is newline-delimited JSON-RPC
 * 2.0, so the whole transport is short enough to own outright, and owning it keeps the package at zero
 * dependencies. That means `npx` fetches one small tarball and the server runs on bare `node`, with no
 * install step, no build, and no `dist` to drift out of date.
 *
 * Nothing may write to stdout except protocol frames. Diagnostics go to stderr.
 */

import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

import { NAME, VERSION } from './meta.mjs';

const PROTOCOL_VERSION = '2025-06-18';
const FALLBACK_PROTOCOL_VERSION = '2024-11-05';
const DRAIN_TIMEOUT_MS = 10_000;

function writeFrame(stream, message) {
  stream.write(`${JSON.stringify(message)}\n`);
}

/**
 * @param {{ name: string, version: string, listTools: () => Promise<object[]>, callTool: (name: string, args: object) => Promise<object>, onShutdown?: () => Promise<void> }} options
 */
export function serveStdio({ name, version, listTools, callTool, onShutdown }) {
  const reply = (id, result) => writeFrame(process.stdout, { jsonrpc: '2.0', id, result });
  const replyError = (id, code, message) => writeFrame(process.stdout, { jsonrpc: '2.0', id, error: { code, message } });

  const handlers = {
    initialize: (params) => ({
      // Mirror the caller's protocol version when it names one, so this stays compatible as MCP moves.
      protocolVersion: params?.protocolVersion ?? PROTOCOL_VERSION,
      capabilities: { tools: {} },
      serverInfo: { name, version },
    }),
    ping: () => ({}),
    'tools/list': async () => ({ tools: await listTools() }),
    'tools/call': async (params) => callTool(params?.name, params?.arguments ?? {}),
  };

  const rl = createInterface({ input: process.stdin });
  const inFlight = new Set();

  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;

    let message;
    try {
      message = JSON.parse(trimmed);
    } catch {
      return; // A malformed frame has no id to answer against.
    }

    // Notifications carry no id and must never be answered.
    if (message.id === undefined) return;

    const handler = handlers[message.method];
    if (!handler) {
      replyError(message.id, -32601, `Method not found: ${message.method}`);
      return;
    }

    const settled = (async () => {
      try {
        reply(message.id, await handler(message.params));
      } catch (error) {
        replyError(message.id, -32603, error.message ?? String(error));
      }
    })();

    inFlight.add(settled);
    await settled;
    inFlight.delete(settled);
  });

  // The stdio transport makes closing stdin the primary shutdown signal: the
  // client closes the stream and waits for the server to exit before it
  // escalates to SIGTERM. Spawned upstream children keep this process's event
  // loop alive, so without an explicit exit the server outlives its client and
  // orphans those children.
  //
  // Requests already running are drained first, bounded by DRAIN_TIMEOUT_MS so
  // a wedged upstream cannot hold shutdown open forever. That bound matters
  // most for the signal path, where a build or test tool may still be running.
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    try {
      if (inFlight.size > 0) {
        await Promise.race([
          Promise.allSettled([...inFlight]),
          new Promise((resolve) => setTimeout(resolve, DRAIN_TIMEOUT_MS)),
        ]);
      }
      await onShutdown?.();
    } finally {
      process.exit(0);
    }
  };

  rl.on('close', stop);
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, stop);
}

/**
 * Client half, used to proxy the upstream servers.
 */
export class UpstreamClient {
  #child = null;
  #pending = new Map();
  #nextId = 0;
  #buffer = '';

  constructor({ command, args = [], env = {}, timeoutMs = 180_000, onExit }) {
    this.spec = { command, args, env };
    this.timeoutMs = timeoutMs;
    this.onExit = onExit;
  }

  async start() {
    this.#child = spawn(this.spec.command, this.spec.args, {
      env: { ...process.env, ...this.spec.env },
      stdio: ['pipe', 'pipe', 'ignore'],
    });

    const fail = (error) => {
      for (const { reject, timer } of this.#pending.values()) {
        clearTimeout(timer);
        reject(error);
      }
      this.#pending.clear();
      this.#child = null;
      this.onExit?.();
    };
    this.#child.on('exit', () => fail(new Error('Upstream server exited.')));
    // A missing binary surfaces as 'error', not 'exit'; unhandled it would crash this server.
    this.#child.on('error', (error) => fail(new Error(`Could not start ${this.spec.command}: ${error.message}`)));
    this.#child.stdin.on('error', () => {});

    this.#child.stdout.setEncoding('utf8');
    this.#child.stdout.on('data', (chunk) => this.#consume(chunk));

    try {
      await this.#request('initialize', {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: NAME, version: VERSION },
      });
    } catch (error) {
      if (!this.#child) throw error;
      await this.#request('initialize', {
        protocolVersion: FALLBACK_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: NAME, version: VERSION },
      });
    }
    this.#notify('notifications/initialized');
  }

  #consume(chunk) {
    this.#buffer += chunk;
    let newlineIndex;
    while ((newlineIndex = this.#buffer.indexOf('\n')) !== -1) {
      const line = this.#buffer.slice(0, newlineIndex).trim();
      this.#buffer = this.#buffer.slice(newlineIndex + 1);
      if (!line) continue;

      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue; // Some servers print stray output on stdout; skip rather than die.
      }

      const entry = this.#pending.get(message.id);
      if (!entry) continue;
      this.#pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.error) entry.reject(new Error(message.error.message ?? 'Upstream error'));
      else entry.resolve(message.result);
    }
  }

  #notify(method, params = {}) {
    if (!this.#child) throw new Error('Upstream not started.');
    writeFrame(this.#child.stdin, { jsonrpc: '2.0', method, params });
  }

  #request(method, params = {}) {
    if (!this.#child) throw new Error('Upstream not started.');
    const id = ++this.#nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`Upstream timed out on ${method}.`));
      }, this.timeoutMs);
      this.#pending.set(id, { resolve, reject, timer });
      writeFrame(this.#child.stdin, { jsonrpc: '2.0', id, method, params });
    });
  }

  async listTools() {
    const result = await this.#request('tools/list');
    return result?.tools ?? [];
  }

  async callTool(name, args) {
    return this.#request('tools/call', { name, arguments: args ?? {} });
  }

  async close() {
    this.#child?.kill();
    this.#child = null;
  }
}
