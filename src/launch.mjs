/**
 * The launch pipeline for a leased simulator: dependencies, native build, Metro on the slot's port, and
 * the app pointed at it. Every step is skipped when its inputs have not moved since it last succeeded.
 */

import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

import { buildInSlot } from './build-slot.mjs';
import { listTargets } from './cdp.mjs';
import { depsKey, nativeKey } from './config.mjs';
import { appContainer, bootSim, servesMetro, simctl, slotName, stateDir, updateSlot } from './pool.mjs';

const run = promisify(execFile);
const FORCE_STEPS = ['deps', 'app', 'pods'];

export function parseForce(force = []) {
  const steps = [force].flat().filter(Boolean);
  const unknown = steps.filter((s) => !FORCE_STEPS.includes(s));
  if (unknown.length) throw new Error(`force takes ${FORCE_STEPS.join(', ')}; got ${unknown.join(', ')}.`);
  return new Set(steps);
}

// An app of unknown origin is launched and probed, not rebuilt; only a known mismatch costs a build.
export function planLaunch({ force, depsChanged, nodeModules, installed, fit, metroUp }) {
  return {
    deps: force.has('deps') || depsChanged || !nodeModules,
    pods: force.has('pods'),
    build: force.has('app') || !installed || fit === 'differs',
    metro: metroUp ? 'reuse' : 'start',
  };
}

const memoFile = (config, worktree) =>
  join(stateDir(), config.bundleId, 'worktrees', `${createHash('sha1').update(worktree).digest('hex').slice(0, 12)}.json`);

function spawnLogged(cmd, args, { cwd, env, log }) {
  mkdirSync(dirname(log), { recursive: true });
  const fd = openSync(log, 'w');
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, env, stdio: ['ignore', fd, fd] });
    child.on('error', reject);
    child.on('close', (code) => {
      closeSync(fd);
      code === 0 ? resolve() : reject(new Error(`${cmd} ${args.join(' ')} failed; see ${log}`));
    });
  });
}

export async function installDeps(config, worktree = config.root) {
  const log = join(stateDir(), config.bundleId, 'logs', 'install.log');
  await spawnLogged(config.packageManager, ['install'], { cwd: dirname(config.lockfile), env: process.env, log });
  const memo = memoFile(config, worktree);
  mkdirSync(dirname(memo), { recursive: true });
  writeFileSync(memo, JSON.stringify({ deps: depsKey(config) }));
}

async function podInstall(config) {
  const gemfile = existsSync(join(config.appDir, 'Gemfile'));
  const [cmd, args] = gemfile ? ['bundle', ['exec', 'pod', 'install']] : ['pod', ['install']];
  await spawnLogged(cmd, args, { cwd: join(config.appDir, 'ios'), env: process.env, log: join(stateDir(), config.bundleId, 'logs', 'pods.log') });
}

// Detached in its own process group, so it outlives this server and sim_down can stop all of it.
async function startMetro(config, port) {
  const log = join(stateDir(), config.bundleId, 'logs', `metro-${port}.log`);
  mkdirSync(dirname(log), { recursive: true });
  const fd = openSync(log, 'w');
  const child = spawn('npx', ['react-native', 'start', '--port', String(port)], {
    cwd: config.appDir,
    env: { ...process.env, RCT_METRO_PORT: String(port) },
    detached: true,
    stdio: ['ignore', fd, fd],
  });
  child.unref();
  closeSync(fd);
  for (let i = 0; i < 60; i += 1) {
    if (await servesMetro(port)) return child.pid;
    if (child.exitCode !== null) break;
    await sleep(2000);
  }
  throw new Error(`Metro did not come up on ${port}: ${tail(log)}`);
}

const tail = (log) => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').slice(-5).join(' | ') : 'no log');

// A reused binary keeps the port it was built with, so the installed copy and the defaults are both pointed at ours.
async function pinPort(udid, bundleId, port) {
  const app = await appContainer(udid, bundleId);
  if (app) await run('/usr/libexec/PlistBuddy', ['-c', `Set :RCTMetroPort ${port}`, join(app, 'Info.plist')]).catch(() => {});
  await simctl(['spawn', udid, 'defaults', 'write', bundleId, 'RCT_jsLocation', `localhost:${port}`]);
}

// The app gives up on a bundle after 60s and a cold Metro can take minutes, so the bundle is built first.
async function warmBundle(port) {
  const res = await fetch(`http://localhost:${port}/index.bundle?platform=ios&dev=true&minify=false`, { signal: AbortSignal.timeout(15 * 60_000) });
  await res.arrayBuffer();
  if (!res.ok) throw new Error(`Metro on ${port} could not build the bundle (${res.status}).`);
}

async function attached(port, deviceName) {
  const targets = await listTargets(`http://localhost:${port}`).catch(() => []);
  return targets.some((t) => t.deviceName === deviceName);
}

export async function launch({ worktree, config, lease, force }) {
  const forced = parseForce(force);
  const { udid, port, bundleId } = { ...lease, bundleId: config.bundleId };
  const deviceName = slotName(lease.id, port, lease.holder?.label);
  const steps = [];
  const timed = async (step, did, fn) => {
    const t = Date.now();
    await fn();
    steps.push({ step, did, secs: Math.round((Date.now() - t) / 1000) });
  };

  const memo = existsSync(memoFile(config, worktree)) ? JSON.parse(readFileSync(memoFile(config, worktree), 'utf8')) : {};
  await timed('boot', 'booted', () => bootSim(udid));
  const key = nativeKey(config);
  const fit = !lease.app ? 'none' : !lease.app.key ? 'unknown' : lease.app.key === key ? 'match' : 'differs';
  const plan = planLaunch({
    force: forced,
    depsChanged: memo.deps !== depsKey(config),
    nodeModules: existsSync(join(dirname(config.lockfile), 'node_modules')),
    installed: !!(await appContainer(udid, bundleId)),
    fit,
    metroUp: await servesMetro(port),
  });

  if (plan.deps) await timed('deps', `${config.packageManager} install`, () => installDeps(config, worktree));
  if (plan.pods) await timed('pods', 'pod install', () => podInstall(config));
  if (plan.build) {
    await timed('build', 'built in the build slot', async () => {
      await buildInSlot({ worktree, config, udid });
      await updateSlot(lease.id, (s) => (s.app = { key }));
    });
  }
  if (plan.metro === 'start') {
    await timed('metro', `started on ${port}`, async () => {
      const pid = await startMetro(config, port);
      await updateSlot(lease.id, (s) => s.holder && (s.holder.metroPid = pid));
    });
  }
  if (plan.build || plan.metro === 'start' || !(await attached(port, deviceName))) {
    await timed('app', 'launched against this Metro', async () => {
      await warmBundle(port);
      await pinPort(udid, bundleId, port);
      await simctl(['terminate', udid, bundleId]).catch(() => {});
      await simctl(['launch', udid, bundleId]);
      // The first bundle of a cold Metro can take a few minutes.
      for (let i = 0; i < 60 && !(await attached(port, deviceName)); i += 1) await sleep(3000);
      if (!(await attached(port, deviceName))) {
        throw new Error(`${bundleId} launched but never attached to Metro on ${port}. Metro log: ${tail(join(stateDir(), bundleId, 'logs', `metro-${port}.log`))}`);
      }
    });
  }
  return { udid, port, metroUrl: `http://localhost:${port}`, fit: plan.build ? 'match' : fit, steps: steps.length > 1 ? steps : [...steps, { step: 'all', did: 'nothing to do', secs: 0 }] };
}
