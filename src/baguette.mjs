/**
 * baguette sidecar.
 *
 * baguette ships no MCP server, so it is driven as a CLI, the same way capture.mjs drives simctl. It
 * only does what nothing else here can: network conditioning, sized video, native focus, pinch and a
 * live view. Taps and typing stay on idb, because Device Hub silently drops baguette's keyboard events.
 */

import { execFile, spawn } from 'node:child_process';
import { mkdir, mkdtemp, readdir, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

import { flattenTree } from './capture.mjs';

const run = promisify(execFile);
const LIVE_VIEW = 'http://127.0.0.1:8421';
const NOT_INSTALLED = 'baguette is not installed. Install it with: brew install baguette';

async function baguette(args) {
  try {
    return await run('baguette', args, { timeout: 60_000, maxBuffer: 32 * 1024 * 1024 });
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error(NOT_INSTALLED);
    throw new Error(`baguette ${args[0]} failed: ${(error.stderr || error.message).trim().split('\n').pop()}`);
  }
}

export async function describeUi(udid) {
  const { stdout } = await baguette(['describe-ui', '--udid', udid]);
  return JSON.parse(stdout);
}

const isKey = (node) => node.role === 'AXKey' || (node.role === 'AXButton' && (node.label ?? '').length === 1);

export function focusSummary(tree) {
  const nodes = flattenTree(tree);
  const node = nodes.findLast((n) => n.focused && n.role !== 'AXApplication');
  const keys = nodes.filter(isKey).length;
  return {
    focused: node
      ? {
          testID: node.identifier ?? null,
          label: node.label ?? null,
          role: node.subrole ?? node.role,
          value: node.value ?? null,
          frame: node.frame,
        }
      : null,
    keyboard: keys ? `up, ${keys} keys` : 'down',
  };
}

export function typedCheck(focused, text) {
  if (!focused) return 'no field has focus, so the text went nowhere';
  if (focused.role === 'AXSecureTextField') return 'secure field, the value cannot be read back';
  return String(focused.value ?? '').includes(text) ? 'matches' : `field reads ${JSON.stringify(focused.value ?? '')}`;
}

// Gestures take width and height in the same points as x and y. `chrome layout` reports 438x954 on a
// 440x956 iPhone 17 Pro Max, so the accessibility root is the only size that matches the frames.
const screens = new Map();
async function screenSize(udid) {
  if (!screens.has(udid)) {
    const { frame } = await describeUi(udid);
    screens.set(udid, { width: frame.width, height: frame.height });
  }
  return screens.get(udid);
}

export function parseNetworkStatus(text) {
  if (/no network conditioning/.test(text)) return 'none';
  return /network: (.+?)\.?$/m.exec(text)?.[1] ?? 'unknown';
}

async function networkStatus(udid) {
  const { stdout, stderr } = await baguette(['network', 'status', '--udid', udid]);
  return parseNetworkStatus(`${stdout}\n${stderr}`);
}

async function appPid(udid, bundleId) {
  const { stdout } = await run('xcrun', ['simctl', 'spawn', udid, 'launchctl', 'list']);
  const line = stdout.split('\n').find((l) => l.includes(`UIKitApplication:${bundleId}[`));
  const pid = Number.parseInt(line ?? '', 10);
  return pid > 0 ? pid : null;
}

// The conditioning library is injected at launch, so only an app started after the first arm has it.
async function appConditioning(udid, bundleId) {
  const pid = await appPid(udid, bundleId);
  if (!pid) return 'not running';
  const { stdout } = await run('lsof', ['-p', String(pid)]).catch(() => ({ stdout: '' }));
  return stdout.includes('VirtualNetwork.dylib') ? 'conditioned' : 'NOT conditioned, it launched before the first arm';
}

async function relaunchApp(udid, bundleId) {
  await run('xcrun', ['simctl', 'launch', '--terminate-running-process', udid, bundleId]);
  // A testID on screen means the JS bundle has loaded. Flipping offline before that starves the download.
  for (let attempt = 0; attempt < 30; attempt += 1) {
    await sleep(1500);
    const tree = await describeUi(udid).catch(() => null);
    if (tree && flattenTree(tree).some((n) => n.identifier)) return;
  }
  throw new Error(`${bundleId} relaunched but showed nothing with a testID within 45s. Is Metro up?`);
}

const SET_FLAGS = {
  offline: () => ['--offline'],
  latency: (value) => ['--latency', String(value)],
  profile: (value) => ['--profile', String(value)],
};

export async function network(udid, { mode = 'status', value, relaunch = false, bundleId } = {}) {
  if (!bundleId && mode !== 'status' && mode !== 'clear') throw new Error('bundleId is required, or set it in rn-sim-mcp.json');
  if (mode === 'clear') {
    await baguette(['network', 'clear', '--udid', udid]);
    const { stdout } = await run('xcrun', ['simctl', 'spawn', udid, 'launchctl', 'getenv', 'DYLD_INSERT_LIBRARIES']).catch(() => ({
      stdout: '',
    }));
    return { applied: await networkStatus(udid), injection: stdout.trim() ? `still set: ${stdout.trim()}` : 'removed' };
  }
  if (mode !== 'status') {
    const flags = SET_FLAGS[mode];
    if (!flags) throw new Error(`Unknown mode ${mode}. Use status, offline, latency, profile or clear.`);
    if (mode !== 'offline' && (value === undefined || value === '')) throw new Error(`mode ${mode} needs a value`);
    if (relaunch) {
      // Arm something harmless first, so the relaunch can still download the JS bundle.
      await baguette(['network', 'set', '--udid', udid, '--latency', '1']);
      await relaunchApp(udid, bundleId);
    }
    await baguette(['network', 'set', '--udid', udid, ...flags(value)]);
  }
  const applied = await networkStatus(udid);
  if (applied === 'none' || !bundleId) return { applied };
  return {
    applied,
    app: `${bundleId} ${await appConditioning(udid, bundleId)}${relaunch ? ', relaunched, so navigation state was reset' : ''}`,
  };
}

const recorders = new Map();
const slug = (text) =>
  String(text)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '') || 'recording';

export async function nextPath(story, label) {
  if (!story) return join(await mkdtemp(join(tmpdir(), 'rn-sim-mcp-')), `${slug(label)}.mp4`);
  // The story id becomes a directory name, so anything path-like is refused.
  if (!/^[A-Z0-9][A-Z0-9-]{1,40}$/.test(story)) throw new Error(`story must look like ABC-123, got ${story}`);
  const dir = join(process.env.RN_SIM_MCP_RECORDINGS_DIR ?? join(homedir(), 'Movies', 'rn-sim-mcp'), story);
  await mkdir(dir, { recursive: true });
  const used = (await readdir(dir)).map((file) => Number.parseInt(file.slice(story.length + 1), 10)).filter((n) => n > 0);
  return join(dir, `${story}-${String(Math.max(0, ...used) + 1).padStart(2, '0')}-${slug(label)}.mp4`);
}

export function parseRecordSummary(log) {
  const match = /Recorded (\d+) frames · ([\d.]+)s · (\d+)×(\d+)/.exec(log);
  return match ? { frames: Number(match[1]), seconds: Number(match[2]), size: `${match[3]}x${match[4]}` } : {};
}

export async function recordStart(udid, { story, label = 'recording', maxSeconds = 600, size = '660x1434' } = {}) {
  const active = recorders.get(udid);
  if (active && !active.finished) throw new Error(`Already recording to ${active.path}. Stop that first.`);
  const path = await nextPath(story, label);
  const child = spawn(
    'baguette',
    ['record', '--udid', udid, '-o', path, '--size', size, '--bitrate', '2000000', '--duration', String(maxSeconds)],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  );
  let log = '';
  child.stderr.on('data', (chunk) => {
    log += chunk;
  });
  // --duration can end it on its own. That frees the slot, and the entry stays so stop still returns the file.
  const recording = { child, path, finished: false };
  recording.done = new Promise((resolve) =>
    child.on('close', () => {
      recording.finished = true;
      resolve(log);
    }),
  );
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', (error) => reject(error.code === 'ENOENT' ? new Error(NOT_INSTALLED) : error));
  });
  await sleep(400);
  if (child.exitCode !== null) throw new Error(`baguette record exited: ${log.trim().split('\n').pop()}`);
  recorders.set(udid, recording);
  return { recording: path, stopsItselfAfter: `${maxSeconds}s` };
}

export async function recordStop(udid) {
  const recording = recorders.get(udid);
  if (!recording) throw new Error('Nothing is recording on this simulator.');
  recording.child.kill('SIGINT');
  const log = await recording.done;
  recorders.delete(udid);
  const { size } = await stat(recording.path);
  return { path: recording.path, ...parseRecordSummary(log), mb: Number((size / 1e6).toFixed(1)) };
}

export async function pinch(udid, { cx, cy, fromSpread, toSpread, duration = 0.6 }) {
  const { width, height } = await screenSize(udid);
  await baguette([
    'pinch',
    '--udid',
    udid,
    '--cx',
    String(cx),
    '--cy',
    String(cy),
    '--start-spread',
    String(fromSpread),
    '--end-spread',
    String(toSpread),
    '--width',
    String(width),
    '--height',
    String(height),
    '--duration',
    String(duration),
  ]);
}

let liveServer = null;

export async function liveView(udid, action = 'start') {
  if (action === 'stop') {
    if (!liveServer) return { liveView: 'not running from this server' };
    liveServer.kill('SIGINT');
    liveServer = null;
    return { liveView: 'stopped' };
  }
  // serve has crashed after a few minutes upstream (baguette #85), so a dead one is simply restarted.
  if (!liveServer || liveServer.exitCode !== null) {
    liveServer = spawn('baguette', ['serve', '--host', '127.0.0.1', '--port', '8421', '--no-plugins'], { stdio: 'ignore' });
    liveServer.on('error', () => {
      liveServer = null;
    });
  }
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const up = await fetch(`${LIVE_VIEW}/simulators.json`, { signal: AbortSignal.timeout(500) }).then(
      (r) => r.ok,
      () => false,
    );
    if (up) return { url: `${LIVE_VIEW}/simulators/${udid}`, warning: 'Clicks and keys in that page drive the simulator.' };
    await sleep(250);
  }
  throw new Error('baguette serve did not come up on 127.0.0.1:8421. Is the port taken?');
}

export function stopSidecar() {
  liveServer?.kill('SIGINT');
  for (const { child } of recorders.values()) child.kill('SIGINT');
}
