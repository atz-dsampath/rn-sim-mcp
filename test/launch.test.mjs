import assert from 'node:assert/strict';
import { test } from 'node:test';

import { parseForce, planLaunch } from '../src/launch.mjs';

const ready = { depsChanged: false, nodeModules: true, installed: true, fit: 'match', metroUp: true };

test('nothing changed: the fast path only relaunches the app', () => {
  assert.deepEqual(planLaunch({ ...ready, force: parseForce() }), { deps: false, pods: false, build: false, metro: 'reuse' });
});

test('a moved lockfile or missing node_modules reinstalls dependencies', () => {
  assert.equal(planLaunch({ ...ready, depsChanged: true, force: parseForce() }).deps, true);
  assert.equal(planLaunch({ ...ready, nodeModules: false, force: parseForce() }).deps, true);
});

test('a native build happens only for a missing app, a known mismatch, or force app', () => {
  assert.equal(planLaunch({ ...ready, installed: false, force: parseForce() }).build, true);
  assert.equal(planLaunch({ ...ready, fit: 'differs', force: parseForce() }).build, true);
  assert.equal(planLaunch({ ...ready, fit: 'unknown', force: parseForce() }).build, false, 'an adopted app is probed, not rebuilt');
  assert.equal(planLaunch({ ...ready, force: parseForce('app') }).build, true);
});

test('force pods installs pods in the worktree, and Metro starts when its port is quiet', () => {
  assert.equal(planLaunch({ ...ready, force: parseForce(['pods']) }).pods, true);
  assert.equal(planLaunch({ ...ready, metroUp: false, force: parseForce() }).metro, 'start');
});

test('an unknown force value is refused by name', () => {
  assert.throws(() => parseForce('everything'), /deps, app, pods/);
});
