/**
 * A pool of iOS simulators shared by every checkout on one Mac. A slot is one simulator paired with one
 * fixed Metro port, leased to one checkout at a time. Pure decisions come first so they test alone.
 */

import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

const run = promisify(execFile);

export const DEFAULT_CONFIG = Object.freeze({
  maxSlots: 5,
  basePort: 8201,
  warmFree: 1,
  stealAfterMinutes: 60,
  releaseAfterMinutes: 240,
  // Under memory pressure a held simulator idle this long is shut down; the lease stays. 0 turns it off.
  pressureIdleMinutes: 60,
});

const MINUTE = 60_000;

// APFS is case-insensitive by default, and some tools lowercase the paths they store.
const normalize = (p) => String(p ?? '').replace(/\/+$/, '').toLowerCase();
export const samePath = (a, b) => normalize(a) === normalize(b);
export const isUnder = (child, parent) => normalize(child) === normalize(parent) || normalize(child).startsWith(`${normalize(parent)}/`);

// A bare `node` is not enough: any Node server qualifies, and only Metro is ours to stop.
export const looksLikeMetro = (command) => /\b(?:react-native|expo)\b.*\bstart\b|\bmetro\b/i.test(String(command ?? ''));

// The trailing " :<port>" says which Metro the app talks to; everything before is for people.
export const slotName = (id, port, label = null) => `${label || 'free'} · P${id} :${port}`;
export const portFor = (id, config = DEFAULT_CONFIG) => config.basePort + id - 1;

export function nextSlotId(slots) {
  const used = new Set(slots.map((s) => s.id));
  let id = 1;
  while (used.has(id)) id += 1;
  return id;
}

const LABEL_MAX = 22;
function shorten(text) {
  const clean = String(text ?? '').replace(/[:·]/g, ' ').replace(/\s+/g, ' ').trim();
  return clean.length > LABEL_MAX ? `${clean.slice(0, LABEL_MAX - 1).trimEnd()}…` : clean;
}

// Two digits minimum keeps codec and model names like MP4 out.
const ticketIn = (text) => {
  const m = /(?:^|[/_-])([a-z]{2,10})-(\d{2,7})(?=$|[/_-])/i.exec(String(text ?? ''));
  return m ? `${m[1].toUpperCase()}-${m[2]}` : null;
};

export function deriveLabel({ explicit = null, branch = '', worktree = '' } = {}) {
  if (explicit && shorten(explicit)) return shorten(explicit);
  const name = worktree.split('/').filter(Boolean).pop() ?? '';
  return ticketIn(branch) ?? ticketIn(name) ?? (shorten(name) || 'in use');
}

export function formatAge(ms) {
  if (ms == null || Number.isNaN(ms)) return 'unknown';
  const m = Math.floor(ms / MINUTE);
  if (m < 1) return '<1m';
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h${m % 60 ? `${m % 60}m` : ''}`;
  return `${Math.floor(h / 24)}d`;
}

export function mergeConfig(stored = {}) {
  const out = { ...DEFAULT_CONFIG };
  for (const key of Object.keys(DEFAULT_CONFIG)) {
    const v = Number(stored?.[key]);
    if (Number.isFinite(v) && v >= 0) out[key] = v;
  }
  return out;
}

/**
 * free: nobody holds it. gone: the worktree was deleted. expired: idle past releaseAfterMinutes.
 * idle: a caller may take it when the pool is full. active: leave it alone.
 */
export function classifyHolder({ holder, worktreeExists, activity = {}, now, config = DEFAULT_CONFIG }) {
  if (!holder) return { state: 'free' };
  if (!worktreeExists) return { state: 'gone', reason: 'worktree removed' };
  const idleMs = Math.max(0, now - Math.max(holder.acquiredAt ?? 0, holder.touchedAt ?? 0, activity.lastActivityMs ?? 0));
  if (idleMs >= config.releaseAfterMinutes * MINUTE) return { state: 'expired', reason: `idle ${formatAge(idleMs)}`, idleMs };
  if (idleMs >= config.stealAfterMinutes * MINUTE) return { state: 'idle', idleMs };
  return { state: 'active', idleMs };
}

// One checkout has one working tree and one Metro, so two sessions in it cannot test two branches.
export function sessionConflict({ holder, session, holderActive }) {
  if (!holder?.session || holder.session === session) return 'same';
  return holderActive ? 'other-active' : 'other-idle';
}

// How an installed app relates to the checkout's native key; an app of unknown origin has no key.
export const fitOf = (app, key) => (!app ? 'none' : !app.key || !key ? 'unknown' : app.key === key ? 'match' : 'differs');

const FIT_RANK = { match: 0, unknown: 1, differs: 2, none: 3 };
const fitRank = (status) => FIT_RANK[status.fit ?? 'unknown'] ?? FIT_RANK.unknown;

// A fitting build first, since a mismatch costs a native build; then booted, then app-carrying, then freshest.
function byFitThenWarmth(a, b) {
  const [sa, sb] = [a.status, b.status];
  return (
    fitRank(sa) - fitRank(sb) ||
    Number(!!sb.booted) - Number(!!sa.booted) ||
    Number(!!sb.appInstalled) - Number(!!sa.appInstalled) ||
    (b.slot.releasedAt ?? 0) - (a.slot.releasedAt ?? 0) ||
    a.slot.id - b.slot.id
  );
}

/**
 * Which slot a worktree gets: the one it holds, a reclaimable one, a new one under the cap, then the
 * longest idle. reinstall says to put the pooled build on it because its own app does not fit.
 */
export function planAcquire({ slots, statuses, worktree, config = DEFAULT_CONFIG, buildFits = false }) {
  const mine = slots.find((s) => s.holder && samePath(s.holder.worktree, worktree));
  if (mine) return { action: 'reuse', slot: mine };

  const rows = slots.map((slot) => ({ slot, status: statuses.get(slot.id) ?? { state: 'free' } }));
  const evictOf = ({ slot, status }) => (slot.holder ? { holder: slot.holder, reason: status.reason ?? status.state } : null);
  const reinstall = (status) => buildFits && status.fit !== 'match';

  const best = rows.filter((r) => ['free', 'gone', 'expired'].includes(r.status.state)).sort(byFitThenWarmth)[0];
  if (best) return { action: 'assign', slot: best.slot, evict: evictOf(best), reinstall: reinstall(best.status) };

  if (slots.length < config.maxSlots) {
    const id = nextSlotId(slots);
    return { action: 'grow', id, port: portFor(id, config) };
  }

  const idle = rows.filter((r) => r.status.state === 'idle').sort((a, b) => b.status.idleMs - a.status.idleMs)[0];
  if (idle) {
    return { action: 'steal', slot: idle.slot, evict: { holder: idle.slot.holder, reason: `idle ${formatAge(idle.status.idleMs)}` }, reinstall: reinstall(idle.status) };
  }
  return { action: 'full', holders: rows.map((r) => ({ id: r.slot.id, worktree: r.slot.holder?.worktree, idleMs: r.status.idleMs })) };
}

/**
 * Release gone and expired holders, shut down free booted simulators beyond warmFree, and under memory
 * pressure keep none warm and park held ones idle past pressureIdleMinutes.
 */
export function planReap({ slots, statuses, config = DEFAULT_CONFIG, now, pressure = false }) {
  const release = slots
    .filter((s) => s.holder && ['gone', 'expired'].includes(statuses.get(s.id)?.state))
    .map((slot) => ({ slot, reason: statuses.get(slot.id).reason ?? statuses.get(slot.id).state }));
  const released = new Set(release.map((r) => r.slot.id));
  const shutdown = slots
    .filter((s) => (!s.holder || released.has(s.id)) && statuses.get(s.id)?.booted)
    .sort((a, b) => (released.has(b.id) ? now : b.releasedAt ?? 0) - (released.has(a.id) ? now : a.releasedAt ?? 0) || a.id - b.id)
    .slice(pressure ? 0 : config.warmFree);
  const parkAfter = config.pressureIdleMinutes * MINUTE;
  const park =
    pressure && parkAfter
      ? slots.filter((s) => {
          const st = statuses.get(s.id);
          return s.holder && !released.has(s.id) && st?.booted && ['active', 'idle'].includes(st.state) && st.idleMs >= parkAfter;
        })
      : [];
  return { release, shutdown, park };
}

// ---- state ----------------------------------------------------------------------------------------

export const stateDir = () => process.env.RN_SIM_MCP_POOL_DIR ?? join(homedir(), 'Library', 'Application Support', 'rn-sim-mcp');
const poolFile = () => join(stateDir(), 'pool.json');
export const SESSION = process.env.RN_SIM_MCP_SESSION ?? `pid-${process.pid}`;

function loadPool() {
  try {
    return JSON.parse(readFileSync(poolFile(), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return { slots: [] };
    throw new Error(`${poolFile()} is unreadable (${error.message}); fix or delete it.`);
  }
}

function savePool(pool) {
  mkdirSync(stateDir(), { recursive: true });
  const tmp = `${poolFile()}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(pool, null, 2)}\n`);
  renameSync(tmp, poolFile());
}

export function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

// mkdir is atomic, so it is the lock; a lock whose owner died is taken over.
export async function withLock(dir, fn, { waitMs = 10 * MINUTE, pollMs = 250 } = {}) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      mkdirSync(dir, { recursive: false });
      writeFileSync(join(dir, 'pid'), String(process.pid));
      break;
    } catch (error) {
      if (error.code === 'ENOENT') {
        mkdirSync(join(dir, '..'), { recursive: true });
        continue;
      }
      if (error.code !== 'EEXIST') throw error;
      let holder = NaN;
      try {
        holder = Number(readFileSync(join(dir, 'pid'), 'utf8').trim());
      } catch {
        /* the owner has not written its pid yet */
      }
      const age = Date.now() - (statSync(dir, { throwIfNoEntry: false })?.mtimeMs ?? Date.now());
      if ((holder > 0 && !pidAlive(holder)) || (!(holder > 0) && age > 10_000)) {
        rmSync(dir, { recursive: true, force: true });
        continue;
      }
      if (Date.now() > deadline) throw new Error(`${dir} has been locked by pid ${holder} for too long.`);
      await sleep(pollMs);
    }
  }
  try {
    return await fn();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---- simulators -------------------------------------------------------------------------------------

export const simctl = (args, options = {}) => run('xcrun', ['simctl', ...args], { maxBuffer: 64 * 1024 * 1024, ...options });

async function listSims() {
  const { stdout } = await simctl(['list', 'devices', '-j']);
  const map = new Map();
  for (const devices of Object.values(JSON.parse(stdout).devices ?? {})) {
    for (const d of devices) if (d.isAvailable !== false) map.set(d.udid, d);
  }
  return map;
}

export async function bootSim(udid) {
  await simctl(['bootstatus', udid, '-b']);
}

export async function appContainer(udid, bundleId) {
  return (await simctl(['get_app_container', udid, bundleId, 'app']).catch(() => ({ stdout: '' }))).stdout.trim() || null;
}

async function newestDevice(deviceType) {
  const { stdout } = await simctl(['list', 'runtimes', 'available', '-j']);
  const runtime = JSON.parse(stdout).runtimes.filter((r) => r.platform === 'iOS').at(-1);
  if (!runtime) throw new Error('No iOS simulator runtime is installed. Add one in Xcode > Settings > Components.');
  const types = runtime.supportedDeviceTypes ?? [];
  const type = deviceType ? types.find((t) => t.name === deviceType || t.identifier === deviceType) : types.filter((t) => /^iPhone \d+ Pro$/.test(t.name)).at(-1);
  if (!type) throw new Error(`No device type ${deviceType ?? 'iPhone Pro'} for ${runtime.name}.`);
  return { runtime: runtime.identifier, type: type.identifier };
}

export async function servesMetro(port) {
  try {
    const res = await fetch(`http://localhost:${port}/status`, { signal: AbortSignal.timeout(2000) });
    return (await res.text()).trim() === 'packager-status:running';
  } catch {
    return false;
  }
}

// Only a process shown to be Metro is stopped, so an unrelated server on a pool port is left alone.
export async function stopMetro(port) {
  const { stdout } = await run('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t']).catch(() => ({ stdout: '' }));
  const stopped = [];
  for (const pid of new Set(stdout.split(/\s+/).filter(Boolean).map(Number))) {
    const { stdout: command } = await run('ps', ['-o', 'command=', '-p', String(pid)]).catch(() => ({ stdout: '' }));
    if (!looksLikeMetro(command) && !(await servesMetro(port))) continue;
    // Metro runs in its own process group, so its workers go with it.
    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        /* already gone */
      }
    }
    stopped.push(pid);
  }
  return stopped;
}

async function clearSlot(slot, booted) {
  const stopped = await stopMetro(slot.port);
  if (booted) await simctl(['terminate', slot.udid, slot.bundleId]).catch(() => {});
  return stopped;
}

const gitOut = (cwd, args) => run('git', ['-C', cwd, ...args]).then((r) => r.stdout.trim(), () => '');

async function gitActivity(worktree) {
  const gitDir = await gitOut(worktree, ['rev-parse', '--absolute-git-dir']);
  return gitDir ? statSync(join(gitDir, 'index'), { throwIfNoEntry: false })?.mtimeMs ?? 0 : 0;
}

export function memoryPressure() {
  const forced = process.env.RN_SIM_MCP_PRESSURE;
  if (forced === '0' || forced === '1') return Promise.resolve(forced === '1');
  return run('sysctl', ['-n', 'kern.memorystatus_vm_pressure_level']).then((r) => Number(r.stdout) >= 2, () => false);
}

export const buildsDir = (bundleId) => join(stateDir(), bundleId, 'builds');
export const pooledBuild = (bundleId, key) => {
  const path = join(buildsDir(bundleId), `${key}.app`);
  return existsSync(path) ? path : null;
};

async function statusesFor(pool, sims, config, key) {
  const now = Date.now();
  const statuses = new Map();
  for (const slot of pool.slots) {
    const activity = slot.holder ? { lastActivityMs: await gitActivity(slot.holder.worktree) } : {};
    const worktreeExists = !slot.holder || existsSync(slot.holder.worktree);
    const state = classifyHolder({ holder: slot.holder, worktreeExists, activity, now, config });
    statuses.set(slot.id, { ...state, booted: sims.get(slot.udid)?.state === 'Booted', appInstalled: !!slot.app, fit: fitOf(slot.app, key) });
  }
  return statuses;
}

const lockDir = () => join(stateDir(), 'lock');

async function rename(slot) {
  await simctl(['rename', slot.udid, slotName(slot.id, slot.port, slot.holder?.label)]).catch(() => {});
}

async function freeSlot(slot, booted) {
  if (slot.holder?.metroPid) {
    try {
      process.kill(-slot.holder.metroPid, 'SIGTERM');
    } catch {
      /* already gone */
    }
  }
  await clearSlot(slot, booted);
  slot.holder = null;
  slot.releasedAt = Date.now();
  await rename(slot);
}

// The reaper, run on every pool call instead of a launchd job.
async function reapLocked(pool, sims, config) {
  const statuses = await statusesFor(pool, sims, config);
  const pressure = await memoryPressure();
  const plan = planReap({ slots: pool.slots, statuses, config, now: Date.now(), pressure });
  for (const { slot } of plan.release) await freeSlot(slot, statuses.get(slot.id).booted);
  for (const slot of [...plan.shutdown, ...plan.park]) await simctl(['shutdown', slot.udid]).catch(() => {});
  return { released: plan.release.length, shutDown: plan.shutdown.length, parked: plan.park.length, pressure };
}

// Pool calls run outside a project too, so slots for other apps are left out rather than refused.
const forBundle = (pool, bundleId) => ({ slots: pool.slots.filter((s) => s.bundleId === bundleId) });

// Reads device folders rather than asking simctl, which cannot answer for a shut-down simulator.
async function seedApp(slot, sims) {
  const devices = join(homedir(), 'Library', 'Developer', 'CoreSimulator', 'Devices');
  const found = [];
  for (const udid of sims.keys()) {
    const apps = join(devices, udid, 'data', 'Containers', 'Bundle', 'Application');
    if (udid === slot.udid || !existsSync(apps)) continue;
    for (const container of readdirSync(apps)) {
      const app = readdirSync(join(apps, container)).find((f) => f.endsWith('.app'));
      if (!app) continue;
      const plist = join(apps, container, app, 'Info.plist');
      const { stdout } = await run('plutil', ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', plist]).catch(() => ({ stdout: '' }));
      if (stdout.trim() === slot.bundleId) found.push({ path: join(apps, container, app), mtime: statSync(plist).mtimeMs });
    }
  }
  return found.sort((a, b) => b.mtime - a.mtime)[0]?.path ?? null;
}

/**
 * Lease a slot for a checkout, install the pooled build when its native key matches, boot it. A second
 * live session in the same checkout is refused unless it passes takeover.
 */
export async function acquire({ worktree, config, label, takeover = false, key }) {
  const got = await withLock(lockDir(), async () => {
    const pool = loadPool();
    const sims = await listSims();
    pool.slots = pool.slots.filter((s) => sims.has(s.udid));
    await reapLocked(pool, sims, config.pool);

    const mine = forBundle(pool, config.bundleId);
    const statuses = await statusesFor(mine, sims, config.pool, key);
    const build = pooledBuild(config.bundleId, key);
    const plan = planAcquire({ slots: mine.slots, statuses, worktree, config: config.pool, buildFits: !!build });
    const now = Date.now();
    const holder = { worktree, session: SESSION, pid: process.pid, acquiredAt: now, touchedAt: now };
    let slot = plan.slot;
    let note;

    if (plan.action === 'full') {
      const lines = plan.holders.map((h) => `slot ${h.id}: ${h.worktree ? basename(h.worktree) : 'free'} idle ${formatAge(h.idleMs)}`);
      throw new Error(`The pool is full (${config.pool.maxSlots} slots) and every holder is active: ${lines.join('; ')}. Raise pool.maxSlots in rn-sim-mcp.json.`);
    }
    if (plan.action === 'reuse') {
      const status = statuses.get(slot.id);
      const holderActive = status.state === 'active' && (!slot.holder.pid || slot.holder.session === SESSION || pidAlive(slot.holder.pid));
      const conflict = sessionConflict({ holder: slot.holder, session: SESSION, holderActive });
      if (conflict === 'other-active' && !takeover) {
        throw new Error(`Another live session (${slot.holder.session}) holds this checkout's simulator. Use a separate worktree, or pass takeover: true once it is done.`);
      }
      note = conflict === 'same' ? 'already held by this checkout' : 'taken over from another session';
      slot.holder = conflict === 'same' ? { ...slot.holder, touchedAt: now, session: SESSION, pid: process.pid } : holder;
    } else if (plan.action === 'grow') {
      const { runtime, type } = await newestDevice(config.deviceType);
      const { stdout } = await simctl(['create', slotName(plan.id, plan.port), type, runtime]);
      slot = { id: plan.id, udid: stdout.trim(), port: plan.port, bundleId: config.bundleId, holder, app: null };
      pool.slots.push(slot);
      note = 'new simulator';
    } else {
      await clearSlot(slot, statuses.get(slot.id).booted);
      note = plan.evict ? `${plan.action === 'steal' ? 'took' : 'reclaimed'} from ${basename(plan.evict.holder.worktree)} (${plan.evict.reason})` : 'was free';
      slot.holder = holder;
    }
    const branch = await gitOut(worktree, ['rev-parse', '--abbrev-ref', 'HEAD']);
    slot.holder.label = deriveLabel({ explicit: label ?? slot.holder.label, branch, worktree });
    await rename(slot);
    savePool(pool);
    return { slot: { ...slot }, note, install: build && (plan.reinstall || !slot.app || slot.app.key !== key) ? build : null };
  });

  // Booting and installing take minutes, so they run outside the pool lock.
  const { slot } = got;
  await bootSim(slot.udid);
  let app = slot.app;
  if (got.install) {
    await simctl(['install', slot.udid, got.install]);
    app = { key };
    got.note += '; pooled build installed';
  } else if (!slot.app) {
    const seed = await seedApp(slot, await listSims());
    if (seed) {
      await simctl(['install', slot.udid, seed]);
      app = { key: null };
      got.note += '; app copied from another simulator, launch checks it';
    } else {
      got.note += '; no app yet, sim_launch builds it';
    }
  }
  if (app !== slot.app) await updateSlot(slot.id, (s) => (s.app = app));
  return { slot: slot.id, udid: slot.udid, port: slot.port, name: slotName(slot.id, slot.port, slot.holder.label), note: got.note, fit: fitOf(app, key) };
}

export async function updateSlot(id, change) {
  return withLock(lockDir(), async () => {
    const pool = loadPool();
    const slot = pool.slots.find((s) => s.id === id);
    if (slot) {
      change(slot);
      savePool(pool);
    }
    return slot;
  });
}

// Any folder inside the checkout finds its lease, since a server often starts in a subfolder.
export const leaseFor = (dir) => loadPool().slots.find((s) => s.holder && isUnder(dir, s.holder.worktree)) ?? null;

export async function release({ worktree }) {
  const held = leaseFor(worktree);
  if (!held) return null;
  return withLock(lockDir(), async () => {
    const pool = loadPool();
    const slot = pool.slots.find((s) => s.id === held.id && s.holder);
    if (!slot) return null;
    const sims = await listSims();
    await freeSlot(slot, sims.get(slot.udid)?.state === 'Booted');
    savePool(pool);
    return { slot: slot.id, udid: slot.udid, port: slot.port };
  });
}

export async function poolStatus(config) {
  return withLock(lockDir(), async () => {
    const pool = loadPool();
    const sims = await listSims();
    pool.slots = pool.slots.filter((s) => sims.has(s.udid));
    const settings = config?.pool ?? mergeConfig();
    const reaped = await reapLocked(pool, sims, settings);
    savePool(pool);
    const statuses = await statusesFor(pool, await listSims(), settings);
    const slots = pool.slots.map((s) => {
      const st = statuses.get(s.id);
      return {
        slot: s.id,
        app: s.bundleId,
        port: s.port,
        holder: s.holder ? basename(s.holder.worktree) : 'free',
        label: s.holder?.label ?? '',
        state: st.state,
        idle: s.holder ? formatAge(st.idleMs) : '',
        booted: st.booted,
        udid: s.udid,
      };
    });
    return { slots, reaped };
  });
}
