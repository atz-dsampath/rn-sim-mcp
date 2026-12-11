/**
 * The build slot: one fixed-path checkout per app where every native build happens. Xcode's incremental
 * build only holds while the source path stays the same, so building each worktree in place pays a cold
 * build and its own DerivedData every time; here a branch recompiles only what differs.
 */

import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, cpSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { promisify } from 'node:util';

import { nativeKey } from './config.mjs';
import { bootSim, buildsDir, simctl, stateDir, withLock } from './pool.mjs';

const run = promisify(execFile);
const KEEP_FAILURES = 5;
const KEEP_BUILDS = 3;
const STALE_MODULES = /in precompiled file .* is not defined|has been modified since the (module file|precompiled header)|module file .* is out of date|could not build module/;
const STALE_PODSPECS = /differs from the version stored in `Pods\/Local Podspecs`/;

const slotsRoot = (bundleId) => join(process.env.RN_SIM_MCP_BUILD_SLOTS ?? join(homedir(), 'Library', 'Developer', 'rn-sim-mcp', 'build-slots'), bundleId);
const slotDir = (bundleId) => join(slotsRoot(bundleId), '1');
const lockPath = (bundleId) => join(slotsRoot(bundleId), '.1.lock');
const slotState = (bundleId) => join(stateDir(), bundleId, 'build-slot');
const derivedData = (bundleId) => process.env.RN_SIM_MCP_DERIVED_DATA ?? join(homedir(), 'Library', 'Developer', 'Xcode', 'DerivedData', `rn-sim-mcp-${bundleId}-1`);

class StepError extends Error {}

// Runs a command with its output in a log file; resolves to the exit code.
export function runLogged(cmd, args, { log, cwd, env = process.env, input } = {}) {
  mkdirSync(dirname(log), { recursive: true });
  const fd = openSync(log, 'w');
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, env, stdio: [input == null ? 'ignore' : 'pipe', fd, fd] });
    if (input != null) child.stdin.end(input);
    child.on('error', (error) => {
      writeFileSync(log, `${error.message}\n`, { flag: 'a' });
      resolve(127);
    });
    child.on('close', (code) => {
      closeSync(fd);
      resolve(code);
    });
  });
}

const exec = (state, name, cmd, args, options) => runLogged(cmd, args, { ...options, log: join(state, `${name}.log`) });

// Through Bundler when the app pins its CocoaPods version in a Gemfile.
export const podCommand = (appDir) => (existsSync(join(appDir, 'Gemfile')) ? ['bundle', ['exec', 'pod', 'install']] : ['pod', ['install']]);

const readLog = (state, name) => (existsSync(join(state, `${name}.log`)) ? readFileSync(join(state, `${name}.log`), 'utf8') : '');

async function must(state, name, cmd, args, options, what = `${cmd} ${args[0] ?? ''}`.trim()) {
  if ((await exec(state, name, cmd, args, options)) !== 0) throw Object.assign(new StepError(`${what} failed; see ${join(state, `${name}.log`)}`), { step: name });
}

function prune(dir, keep) {
  const groups = [...new Set(readdirSync(dir).map((f) => f.replace(/\.(log|json|app)$/, '')))].sort();
  for (const stale of groups.slice(0, Math.max(0, groups.length - keep))) {
    for (const f of readdirSync(dir).filter((x) => x.startsWith(`${stale}.`))) rmSync(join(dir, f), { recursive: true, force: true });
  }
}

let failureSeq = 0;
function keepFailure(state, step, message) {
  const failed = join(state, 'failed');
  mkdirSync(failed, { recursive: true });
  const id = `${Date.now()}-${String(failureSeq++).padStart(4, '0')}-${step}`;
  const text = readLog(state, step);
  const errors = text.split('\n').filter((l) => /error:|fatal error|ERROR|Error:|\[!\] /.test(l)).slice(-3).join('\n');
  const log = join(failed, `${id}.log`);
  writeFileSync(log, text);
  writeFileSync(join(failed, `${id}.json`), JSON.stringify({ at: new Date().toISOString(), step, error: errors || message, log }));
  prune(failed, KEEP_FAILURES);
}

const hashOf = (...parts) => createHash('sha256').update(parts.join('\0')).digest('hex').slice(0, 16);
const read = (path) => (existsSync(path) ? readFileSync(path, 'utf8') : '');
const git = (cwd, args) => run('git', ['-C', cwd, ...args], { encoding: 'buffer', maxBuffer: 256 * 1024 * 1024 }).then((r) => r.stdout, () => null);

// The worktree's commit, then its uncommitted and untracked changes on top. Checkout rewrites only files that differ.
async function sync(state, worktree, slot) {
  if (!existsSync(slot)) {
    mkdirSync(dirname(slot), { recursive: true });
    await must(state, 'sync', 'git', ['-C', worktree, 'worktree', 'add', '--detach', slot, 'HEAD'], {}, 'creating the build slot');
  }
  const sha = (await git(worktree, ['rev-parse', 'HEAD'])).toString().trim();
  await must(state, 'sync', 'git', ['-C', slot, 'checkout', '-q', '-f', '--detach', sha], {}, `checking out ${sha.slice(0, 10)}`);
  await must(state, 'sync', 'git', ['-C', slot, 'clean', '-fdq'], {}, 'cleaning the slot');
  const diff = await git(worktree, ['diff', 'HEAD', '--binary']);
  if (diff?.length) await must(state, 'sync', 'git', ['-C', slot, 'apply', '--whitespace=nowarn', '-'], { input: diff }, "applying the worktree's changes");
  const untracked = (await git(worktree, ['ls-files', '-z', '--others', '--exclude-standard'])).toString().split('\0').filter(Boolean);
  for (const file of untracked) cpSync(join(worktree, file), join(slot, file), { recursive: true });
  return sha;
}

/**
 * Build the worktree's app in the slot and pool the result under its native key. Retries once after
 * clearing a stale module cache or stale local podspecs, the two failures a branch switch causes.
 */
export async function buildInSlot({ worktree, config, udid, install = true }) {
  const { bundleId, scheme, workspace, packageManager } = config;
  const state = slotState(bundleId);
  mkdirSync(state, { recursive: true });
  const slot = slotDir(bundleId);
  const dd = derivedData(bundleId);
  const key = nativeKey(config);
  const memo = join(state, 'keys.json');
  const keys = existsSync(memo) ? JSON.parse(readFileSync(memo, 'utf8')) : {};
  const retried = [];
  const secs = {};
  let step = 'sync';
  const timed = async (name, fn) => {
    step = name;
    const t = Date.now();
    await fn();
    secs[name] = Math.round((Date.now() - t) / 1000);
  };

  return withLock(
    lockPath(bundleId),
    async () => {
      try {
        let sha;
        await timed('sync', async () => {
          sha = await sync(state, worktree, slot);
        });
        const app = join(slot, relative(config.root, config.appDir));
        const lockfile = join(slot, relative(config.root, config.lockfile));
        const lockHash = hashOf(read(lockfile));
        if (keys.lockfile !== lockHash || !existsSync(join(dirname(lockfile), 'node_modules'))) {
          await timed('install', () => must(state, 'install', packageManager, ['install'], { cwd: dirname(lockfile), env: { ...process.env, CI: 'true' } }));
          keys.lockfile = lockHash;
        }
        const ios = join(app, 'ios');
        const gemfile = existsSync(join(app, 'Gemfile'));
        const podsKey = hashOf(read(join(ios, 'Podfile')), read(lockfile), read(join(app, 'package.json')));
        if (existsSync(join(ios, 'Podfile')) && (keys.pods !== podsKey || read(join(ios, 'Podfile.lock')) !== read(join(ios, 'Pods', 'Manifest.lock')))) {
          await timed('pods', async () => {
            if (gemfile && (await exec(state, 'gems', 'bundle', ['check'], { cwd: app })) !== 0) await must(state, 'gems', 'bundle', ['install'], { cwd: app });
            const [cmd, args] = podCommand(app);
            if ((await exec(state, 'pods', cmd, args, { cwd: ios })) === 0) return;
            if (!STALE_PODSPECS.test(readLog(state, 'pods'))) throw Object.assign(new StepError(`pod install failed; see ${join(state, 'pods.log')}`), { step: 'pods' });
            retried.push('local-podspecs');
            rmSync(join(ios, 'Pods', 'Local Podspecs'), { recursive: true, force: true });
            await must(state, 'pods', cmd, args, { cwd: ios }, 'pod install');
          });
          keys.pods = podsKey;
        }
        // A generic destination keeps the build reusable across simulators.
        const xcodeArgs = ['-workspace', join(app, workspace), '-scheme', scheme, '-configuration', 'Debug', '-destination', 'generic/platform=iOS Simulator', 'ARCHS=arm64', '-derivedDataPath', dd, 'build'];
        await timed('build', async () => {
          if ((await exec(state, 'build', 'xcodebuild', xcodeArgs, { cwd: ios })) === 0) return;
          if (!STALE_MODULES.test(readLog(state, 'build'))) throw Object.assign(new StepError(`xcodebuild failed; see ${join(state, 'build.log')}`), { step: 'build' });
          retried.push('module-cache');
          rmSync(join(dd, 'ModuleCache.noindex'), { recursive: true, force: true });
          rmSync(join(dd, 'Build', 'Intermediates.noindex', 'PrecompiledHeaders'), { recursive: true, force: true });
          await must(state, 'build', 'xcodebuild', xcodeArgs, { cwd: ios }, 'xcodebuild');
        });
        writeFileSync(memo, JSON.stringify({ ...keys, source: `${basename(worktree)}@${sha.slice(0, 10)}` }));
        const built = join(dd, 'Build', 'Products', 'Debug-iphonesimulator', `${scheme}.app`);
        if (!existsSync(built)) throw Object.assign(new StepError(`the build reported success but there is no app at ${built}`), { step: 'build' });
        const pooled = join(buildsDir(bundleId), `${key}.app`);
        rmSync(pooled, { recursive: true, force: true });
        cpSync(built, pooled, { recursive: true });
        prune(buildsDir(bundleId), KEEP_BUILDS);
        if (install && udid) {
          await bootSim(udid);
          await simctl(['install', udid, pooled]);
        }
        const compiles = readLog(state, 'build').split('\n').filter((l) => /^(CompileC|SwiftCompile) /.test(l)).length;
        return { app: built, pooled, key, compiles, retried, secs };
      } catch (error) {
        keepFailure(state, error.step ?? step, error.message);
        throw error;
      }
    },
    { waitMs: 60 * 60_000, pollMs: 2000 },
  );
}

export async function slotStatus(config) {
  const state = slotState(config.bundleId);
  const failedDir = join(state, 'failed');
  const failures = existsSync(failedDir) ? readdirSync(failedDir).filter((f) => f.endsWith('.json')).sort() : [];
  const memo = join(state, 'keys.json');
  return {
    slot: slotDir(config.bundleId),
    source: existsSync(memo) ? JSON.parse(readFileSync(memo, 'utf8')).source ?? 'never built' : 'never built',
    lock: existsSync(lockPath(config.bundleId)) ? 'held' : 'free',
    failures: failures.map((f) => f.replace(/\.json$/, '')),
    latestFailure: failures.length ? JSON.parse(readFileSync(join(failedDir, failures.at(-1)), 'utf8')) : null,
  };
}
