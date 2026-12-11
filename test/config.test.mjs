import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { inputsKey, loadConfig, nativeKey } from '../src/config.mjs';

function repo(t, files) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'rn-sim-mcp-config-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  const git = (...args) => spawnSync('git', ['-C', root, '-c', 'user.email=t@t', '-c', 'user.name=t', ...args]);
  git('init', '-q');
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  return root;
}

const PROJECT = {
  'rn-sim-mcp.json': JSON.stringify({ appRoot: 'apps/app', bundleId: 'com.example.sample', scheme: 'Sample', workspace: 'ios/Sample.xcworkspace', packageManager: 'pnpm' }),
  'pnpm-lock.yaml': 'lockfileVersion: 9\n',
  'apps/app/package.json': JSON.stringify({ scripts: { a: 'a' }, dependencies: { react: '1' } }),
  'apps/app/ios/Podfile': "platform :ios, '15.0'\n",
  'apps/app/src/App.tsx': 'export {}\n',
};

test('the config is found from any folder in the project and fills in defaults', (t) => {
  const root = repo(t, PROJECT);
  const config = loadConfig(join(root, 'apps/app/src'));
  assert.equal(config.root, root);
  assert.equal(config.appDir, join(root, 'apps/app'));
  assert.equal(config.bundleId, 'com.example.sample');
  assert.equal(config.lockfile, join(root, 'pnpm-lock.yaml'));
  assert.deepEqual(config.nativeInputs, ['apps/app/ios', 'apps/app/package.json', 'pnpm-lock.yaml']);
  assert.equal(config.pool.maxSlots, 5);
});

test('a project with no config says which file to add', (t) => {
  const root = repo(t, { 'package.json': '{}' });
  assert.throws(() => loadConfig(root), /rn-sim-mcp\.json/);
});

test('every edit to an already-dirty file moves the key, and untracked files count by content', (t) => {
  const root = repo(t, PROJECT);
  const paths = ['apps/app/ios'];
  const clean = inputsKey(root, paths);
  writeFileSync(join(root, 'apps/app/ios/Podfile'), "platform :ios, '16.0'\n");
  const first = inputsKey(root, paths);
  writeFileSync(join(root, 'apps/app/ios/Podfile'), "platform :ios, '17.0'\n");
  const second = inputsKey(root, paths);
  assert.equal(new Set([clean, first, second]).size, 3);
  writeFileSync(join(root, 'apps/app/ios/New.swift'), 'a');
  const untracked = inputsKey(root, paths);
  writeFileSync(join(root, 'apps/app/ios/New.swift'), 'b');
  assert.notEqual(inputsKey(root, paths), untracked);
});

test('the native key ignores JS edits and package.json scripts, but not dependencies', (t) => {
  const root = repo(t, PROJECT);
  const config = loadConfig(root);
  const base = nativeKey(config);
  writeFileSync(join(root, 'apps/app/src/App.tsx'), 'export const x = 1\n');
  writeFileSync(join(root, 'apps/app/package.json'), JSON.stringify({ scripts: { a: 'b' }, dependencies: { react: '1' } }));
  assert.equal(nativeKey(config), base);
  writeFileSync(join(root, 'apps/app/package.json'), JSON.stringify({ dependencies: { react: '1', 'react-native-new': '1' } }));
  assert.notEqual(nativeKey(config), base);
});
