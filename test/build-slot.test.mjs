import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { buildInSlot, slotStatus } from '../src/build-slot.mjs';
import { loadConfig } from '../src/config.mjs';

// A throwaway project with pnpm, bundle and xcodebuild stubbed on PATH; no simulator is touched.
function fixture(t, { pnpm = 'mkdir -p node_modules', bundle = 'exit 0', xcodebuild }) {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'rn-sim-mcp-slot-')));
  const repo = join(tmp, 'repo');
  const bin = join(tmp, 'bin');
  mkdirSync(join(repo, 'app/ios'), { recursive: true });
  mkdirSync(bin);
  writeFileSync(join(repo, 'rn-sim-mcp.json'), JSON.stringify({ appRoot: 'app', bundleId: 'com.example.sample', scheme: 'Sample', workspace: 'ios/Sample.xcworkspace', packageManager: 'pnpm' }));
  writeFileSync(join(repo, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n');
  writeFileSync(join(repo, 'app/package.json'), '{"dependencies":{}}\n');
  writeFileSync(join(repo, 'app/Gemfile'), "gem 'cocoapods'\n");
  writeFileSync(join(repo, 'app/ios/Podfile'), '');
  const git = (...a) => spawnSync('git', ['-C', repo, '-c', 'user.email=t@t', '-c', 'user.name=t', ...a]);
  git('init', '-q');
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  symlinkSync(process.execPath, join(bin, 'node'));
  const stub = (name, body) => writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  stub('pnpm', pnpm);
  stub('bundle', bundle);
  stub('xcodebuild', xcodebuild);
  const saved = { ...process.env };
  Object.assign(process.env, {
    PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`,
    RN_SIM_MCP_POOL_DIR: join(tmp, 'pool'),
    RN_SIM_MCP_BUILD_SLOTS: join(tmp, 'slots'),
    RN_SIM_MCP_DERIVED_DATA: join(tmp, 'dd'),
  });
  t.after(() => {
    process.env = saved;
    rmSync(tmp, { recursive: true, force: true });
  });
  return { tmp, repo, build: () => buildInSlot({ worktree: repo, config: loadConfig(repo), install: false }) };
}

const XCODE_OK = 'dd=""; while [ $# -gt 0 ]; do [ "$1" = -derivedDataPath ] && dd="$2"; shift; done; mkdir -p "$dd/Build/Products/Debug-iphonesimulator/Sample.app"; echo "CompileC x"';

test('a failed slot build records its step, error lines and a kept copy of the log, and frees the lock', async (t) => {
  const f = fixture(t, { pnpm: 'echo "ERR_PNPM_FETCH_404 Error: GET https://registry.example/x: Not Found"; exit 1', xcodebuild: 'exit 1' });
  await assert.rejects(f.build(), /install failed/);
  const { latestFailure, lock } = await slotStatus(loadConfig(f.repo));
  assert.equal(latestFailure.step, 'install');
  assert.match(latestFailure.error, /ERR_PNPM_FETCH_404/);
  assert.match(readFileSync(latestFailure.log, 'utf8'), /Not Found/);
  assert.equal(lock, 'free');
});

test('stale precompiled modules: the module cache is cleared and the build runs once more', async (t) => {
  const f = fixture(t, {
    xcodebuild: `dd=""; while [ $# -gt 0 ]; do [ "$1" = -derivedDataPath ] && dd="$2"; shift; done
if [ ! -f "$dd/.first" ]; then mkdir -p "$dd/ModuleCache.noindex/X"; touch "$dd/.first"; echo "error: module 'RCTDeprecation' in precompiled file '$dd/ModuleCache.noindex/X/R.pcm' is not defined"; exit 65; fi
[ -d "$dd/ModuleCache.noindex" ] && { echo "error: retried with the stale cache"; exit 65; }
mkdir -p "$dd/Build/Products/Debug-iphonesimulator/Sample.app"; echo "CompileC x"`,
  });
  const built = await f.build();
  assert.ok(built.retried.includes('module-cache'));
  assert.equal(built.compiles, 1);
  assert.ok(built.app.endsWith('Sample.app'));
});

test('stale local podspecs: they are cleared and pod install runs once more', async (t) => {
  const f = fixture(t, {
    bundle: `[ "$1 $2" = "exec pod" ] || exit 0
if [ ! -f .first ]; then mkdir -p "Pods/Local Podspecs"; touch .first; echo 'The dependency \`hermes-engine\` differs from the version stored in \`Pods/Local Podspecs\`.'; exit 1; fi
[ -d "Pods/Local Podspecs" ] && { echo "retried with the stale podspecs"; exit 1; }
exit 0`,
    xcodebuild: XCODE_OK,
  });
  const built = await f.build();
  assert.ok(built.retried.includes('local-podspecs'));
});

test('any other build error is not retried', async (t) => {
  const f = fixture(t, { xcodebuild: 'echo "x.swift:1: error: cannot find Foo in scope"; exit 65' });
  await assert.rejects(f.build(), /xcodebuild failed/);
  const { latestFailure } = await slotStatus(loadConfig(f.repo));
  assert.equal(latestFailure.step, 'build');
  assert.match(latestFailure.error, /cannot find Foo/);
});

test('only the newest five failure logs are kept', async (t) => {
  const f = fixture(t, { xcodebuild: 'echo "error: nope"; exit 65' });
  for (let i = 0; i < 7; i += 1) await assert.rejects(f.build());
  const { failures } = await slotStatus(loadConfig(f.repo));
  assert.equal(failures.length, 5);
});

test("the slot builds the worktree's uncommitted and untracked changes", async (t) => {
  const f = fixture(t, { xcodebuild: XCODE_OK });
  writeFileSync(join(f.repo, 'app/package.json'), '{"dependencies":{},"x":1}\n');
  writeFileSync(join(f.repo, 'app/ios/New.swift'), 'let a = 1\n');
  await f.build();
  const slot = join(f.tmp, 'slots', 'com.example.sample', '1');
  assert.match(readFileSync(join(slot, 'app/package.json'), 'utf8'), /"x":1/);
  assert.ok(existsSync(join(slot, 'app/ios/New.swift')));
  assert.ok(readdirSync(join(f.tmp, 'pool', 'com.example.sample', 'builds')).length === 1, 'the build is pooled by native key');
});
