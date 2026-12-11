/**
 * Per-project settings, read from rn-sim-mcp.json at the project root, and the git-derived keys that
 * say whether dependencies or native code moved.
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { mergeConfig } from './pool.mjs';

export const CONFIG_FILE = 'rn-sim-mcp.json';

const LOCKFILES = { pnpm: 'pnpm-lock.yaml', npm: 'package-lock.json', yarn: 'yarn.lock', bun: 'bun.lock' };

function findUp(start) {
  for (let dir = resolve(start); ; dir = dirname(dir)) {
    if (existsSync(join(dir, CONFIG_FILE))) return dir;
    if (dirname(dir) === dir) return null;
  }
}

export function loadConfig(start = process.cwd()) {
  const root = findUp(start);
  if (!root) throw new Error(`No ${CONFIG_FILE} found from ${start} upwards. Add one at the project root, see the README.`);
  const raw = JSON.parse(readFileSync(join(root, CONFIG_FILE), 'utf8'));
  const appRoot = raw.appRoot ?? '.';
  const packageManager = raw.packageManager ?? 'npm';
  const lockName = LOCKFILES[packageManager];
  if (!lockName) throw new Error(`packageManager must be one of ${Object.keys(LOCKFILES).join(', ')}.`);
  // A monorepo keeps its lockfile at the root, a single app beside its package.json.
  const lockRel = [join(appRoot, lockName), lockName].find((p) => existsSync(join(root, p))) ?? lockName;
  const pkgRel = join(appRoot, 'package.json');
  return {
    root,
    appRoot,
    appDir: join(root, appRoot),
    bundleId: raw.bundleId,
    scheme: raw.scheme,
    workspace: raw.workspace,
    packageManager,
    lockfile: join(root, lockRel),
    depsInputs: [lockRel, pkgRel],
    nativeInputs: raw.nativeInputs ?? [join(appRoot, 'ios'), pkgRel, lockRel],
    deviceType: raw.deviceType,
    maestroDir: raw.maestroDir ? join(root, raw.maestroDir) : null,
    pool: mergeConfig(raw.pool),
  };
}

export function requireConfig(config, keys) {
  const missing = keys.filter((key) => !config[key]);
  if (missing.length) throw new Error(`${CONFIG_FILE} is missing ${missing.join(', ')}.`);
  return config;
}

const git = (root, args) => spawnSync('git', ['-C', root, ...args], { encoding: 'buffer', maxBuffer: 256 * 1024 * 1024 }).stdout ?? Buffer.alloc(0);

// Only the dependency sets: adding an npm script must not look like a native change.
function dependencySets(text) {
  try {
    const { dependencies = {}, devDependencies = {} } = JSON.parse(text);
    const sorted = (deps) => Object.fromEntries(Object.entries(deps).sort(([a], [b]) => a.localeCompare(b)));
    return JSON.stringify([sorted(dependencies), sorted(devDependencies)]);
  } catch {
    return 'unreadable';
  }
}

/**
 * Committed tree ids plus the content of uncommitted and untracked changes, as one hash. Content, not
 * status letters, so a second edit to an already-dirty file still moves the key.
 */
export function inputsKey(root, paths) {
  const hash = createHash('sha256');
  const plain = paths.filter((p) => !p.endsWith('package.json'));
  for (const p of paths) {
    if (p.endsWith('package.json')) {
      hash.update(`${p}\n${existsSync(join(root, p)) ? dependencySets(readFileSync(join(root, p), 'utf8')) : 'absent'}\n`);
    } else {
      hash.update(git(root, ['rev-parse', `HEAD:${p}`]));
    }
  }
  if (!plain.length) return hash.digest('hex');
  hash.update(git(root, ['diff', 'HEAD', '--binary', '--', ...plain]));
  const untracked = git(root, ['ls-files', '-z', '--others', '--exclude-standard', '--', ...plain]).toString().split('\0').filter(Boolean);
  for (const file of untracked) hash.update(`${file}\n`).update(readFileSync(join(root, file)));
  return hash.digest('hex');
}

export const nativeKey = (config) => inputsKey(config.root, config.nativeInputs).slice(0, 16);
export const depsKey = (config) => inputsKey(config.root, config.depsInputs).slice(0, 16);
