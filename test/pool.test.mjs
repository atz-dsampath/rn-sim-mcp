import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  DEFAULT_CONFIG,
  classifyHolder,
  deriveLabel,
  formatAge,
  isUnder,
  looksLikeMetro,
  mergeConfig,
  nextSlotId,
  planAcquire,
  planReap,
  portFor,
  sessionConflict,
  slotName,
} from '../src/pool.mjs';

const MIN = 60_000;
const NOW = 1_800_000_000_000;
const WT = '/Users/me/app.worktrees';

const slot = (id, holder = null, extra = {}) => ({ id, udid: `U${id}`, port: portFor(id), holder, ...extra });
const held = (name, minutesAgo) => ({ worktree: `${WT}/${name}`, acquiredAt: NOW - minutesAgo * MIN, touchedAt: NOW - minutesAgo * MIN });
const statusMap = (entries) => new Map(entries);

test('slot names carry a short label, the slot, and the port launch reads', () => {
  assert.equal(slotName(3, portFor(3)), 'free · P3 :8203');
  assert.equal(slotName(3, 8203, 'ABC-2866'), 'ABC-2866 · P3 :8203');
  assert.equal(nextSlotId([slot(1), slot(3)]), 2);
});

test('labels prefer an explicit label, then a ticket in the branch, then the worktree name', () => {
  assert.equal(deriveLabel({ explicit: 'Review: Sam', branch: 'fix/ABC-1-x' }), 'Review Sam');
  assert.equal(deriveLabel({ branch: 'agents/abc-2866-plan-development' }), 'ABC-2866');
  assert.equal(deriveLabel({ branch: 'fix/ABC-2927-share' }), 'ABC-2927');
  assert.equal(deriveLabel({ branch: 'main', worktree: '/x/app.worktrees/pool-e2e-second' }), 'pool-e2e-second');
  assert.equal(deriveLabel({ branch: 'convert-mp4-to-gif' }), 'in use', 'MP4 is not a ticket');
});

test('paths compare case-insensitively and by prefix boundary', () => {
  assert.ok(isUnder('/Users/Me/a/apps/mobile', '/users/me/a'));
  assert.ok(!isUnder('/Users/me/ab', '/Users/me/a'));
});

test('a removed worktree gives the slot up immediately', () => {
  assert.equal(classifyHolder({ holder: held('x', 1), worktreeExists: false, now: NOW }).state, 'gone');
});

test('git activity keeps an old lease alive', () => {
  const holder = held('x', 600);
  assert.equal(classifyHolder({ holder, worktreeExists: true, now: NOW }).state, 'expired');
  assert.equal(classifyHolder({ holder, worktreeExists: true, activity: { lastActivityMs: NOW - 5 * MIN }, now: NOW }).state, 'active');
});

test('idle thresholds: steal after 60m, release after 240m', () => {
  const c = (m) => classifyHolder({ holder: held('x', m), worktreeExists: true, now: NOW }).state;
  assert.equal(c(59), 'active');
  assert.equal(c(60), 'idle');
  assert.equal(c(240), 'expired');
});

test('acquire returns the slot this worktree already holds', () => {
  const slots = [slot(1, held('a', 5)), slot(2)];
  const plan = planAcquire({ slots, statuses: statusMap([[1, { state: 'active' }], [2, { state: 'free' }]]), worktree: `${WT}/A/` });
  assert.deepEqual([plan.action, plan.slot.id], ['reuse', 1]);
});

test('acquire prefers a booted free slot with the app over a cold one', () => {
  const slots = [slot(1), slot(2), slot(3)];
  const statuses = statusMap([
    [1, { state: 'free', booted: false, appInstalled: true }],
    [2, { state: 'free', booted: true, appInstalled: true }],
    [3, { state: 'free', booted: true, appInstalled: false }],
  ]);
  assert.equal(planAcquire({ slots, statuses, worktree: `${WT}/b` }).slot.id, 2);
});

test('a free slot whose build matches beats a warmer one that would need a native build', () => {
  const slots = [slot(1), slot(2)];
  const statuses = statusMap([
    [1, { state: 'free', booted: true, appInstalled: true, fit: 'differs' }],
    [2, { state: 'free', booted: false, appInstalled: true, fit: 'match' }],
  ]);
  const plan = planAcquire({ slots, statuses, worktree: `${WT}/b` });
  assert.deepEqual([plan.slot.id, plan.reinstall], [2, false]);
});

test('a slot that does not fit gets the pooled build reinstalled when one matches', () => {
  const statuses = statusMap([[1, { state: 'free', booted: true, appInstalled: true, fit: 'differs' }]]);
  assert.equal(planAcquire({ slots: [slot(1)], statuses, worktree: `${WT}/b`, buildFits: true }).reinstall, true);
  assert.equal(planAcquire({ slots: [slot(1)], statuses, worktree: `${WT}/b` }).reinstall, false);
});

test('acquire reclaims a gone holder before growing, and grows before it steals', () => {
  const gone = planAcquire({ slots: [slot(1, held('dead', 1))], statuses: statusMap([[1, { state: 'gone', reason: 'worktree removed' }]]), worktree: `${WT}/b` });
  assert.deepEqual([gone.action, gone.evict.reason], ['assign', 'worktree removed']);
  const grow = planAcquire({ slots: [slot(1, held('a', 90))], statuses: statusMap([[1, { state: 'idle', idleMs: 90 * MIN }]]), worktree: `${WT}/b` });
  assert.deepEqual(grow, { action: 'grow', id: 2, port: 8202 });
});

test('at the cap, acquire steals the longest-idle slot, never an active one', () => {
  const config = { ...DEFAULT_CONFIG, maxSlots: 3 };
  const slots = [slot(1, held('a', 70)), slot(2, held('b', 200)), slot(3, held('c', 1))];
  const statuses = statusMap([
    [1, { state: 'idle', idleMs: 70 * MIN }],
    [2, { state: 'idle', idleMs: 200 * MIN }],
    [3, { state: 'active', idleMs: MIN }],
  ]);
  const plan = planAcquire({ slots, statuses, worktree: `${WT}/d`, config });
  assert.deepEqual([plan.action, plan.slot.id], ['steal', 2]);
  const allActive = statusMap(slots.map((s) => [s.id, { state: 'active', idleMs: MIN }]));
  assert.equal(planAcquire({ slots, statuses: allActive, worktree: `${WT}/d`, config }).action, 'full');
});

test('a checkout shared by two sessions: the holder renews, an idle holder hands over, an active one blocks', () => {
  const holder = { worktree: `${WT}/main`, session: 'chat-a' };
  assert.equal(sessionConflict({ holder, session: 'chat-a', holderActive: true }), 'same');
  assert.equal(sessionConflict({ holder, session: 'chat-b', holderActive: true }), 'other-active');
  assert.equal(sessionConflict({ holder, session: 'chat-b', holderActive: false }), 'other-idle');
});

test('reap releases gone and expired holders and keeps only warmFree free sims booted', () => {
  const slots = [slot(1, held('a', 1)), slot(2, held('b', 300)), slot(3, null, { releasedAt: NOW - 50 * MIN }), slot(4, null, { releasedAt: NOW - 10 * MIN })];
  const statuses = statusMap([
    [1, { state: 'gone', reason: 'worktree removed', booted: true }],
    [2, { state: 'expired', reason: 'idle 5h', booted: true }],
    [3, { state: 'free', booted: true }],
    [4, { state: 'free', booted: false }],
  ]);
  const { release, shutdown } = planReap({ slots, statuses, config: { ...DEFAULT_CONFIG, warmFree: 1 }, now: NOW });
  assert.deepEqual(release.map((r) => r.slot.id), [1, 2]);
  assert.deepEqual(shutdown.map((s) => s.id).sort(), [2, 3]);
});

test('reap never touches an active holder', () => {
  const { release, shutdown } = planReap({
    slots: [slot(1, held('a', 1))],
    statuses: statusMap([[1, { state: 'active', booted: true }]]),
    now: NOW,
    config: { ...DEFAULT_CONFIG, warmFree: 0 },
  });
  assert.deepEqual([release.length, shutdown.length], [0, 0]);
});

test('under memory pressure, held simulators idle past pressureIdleMinutes are parked and no free one stays warm', () => {
  const config = { ...DEFAULT_CONFIG, warmFree: 1, pressureIdleMinutes: 60 };
  const slots = [slot(1, held('a', 1)), slot(2, held('b', 90)), slot(3, held('c', 90)), slot(4, null, { releasedAt: NOW - 10 * MIN })];
  const statuses = statusMap([
    [1, { state: 'active', idleMs: MIN, booted: true }],
    [2, { state: 'idle', idleMs: 90 * MIN, booted: true }],
    [3, { state: 'idle', idleMs: 90 * MIN, booted: false }],
    [4, { state: 'free', booted: true }],
  ]);
  const calm = planReap({ slots, statuses, config, now: NOW });
  assert.deepEqual([calm.park, calm.shutdown], [[], []]);
  const tight = planReap({ slots, statuses, config, now: NOW, pressure: true });
  assert.deepEqual(tight.park.map((s) => s.id), [2]);
  assert.deepEqual(tight.shutdown.map((s) => s.id), [4]);
  assert.deepEqual(planReap({ slots, statuses, config: { ...config, pressureIdleMinutes: 0 }, now: NOW, pressure: true }).park, []);
});

test('only a Metro command line counts as Metro', () => {
  assert.equal(looksLikeMetro('node /w/node_modules/react-native/cli.js start --port 8202'), true);
  assert.equal(looksLikeMetro('node /w/node_modules/@expo/cli/build/bin/cli start'), true);
  assert.equal(looksLikeMetro('node /w/node_modules/metro/src/cli.js serve'), true);
  assert.equal(looksLikeMetro('node server.js'), false);
  assert.equal(looksLikeMetro(''), false);
});

test('config merges numbers and ignores junk', () => {
  assert.deepEqual(mergeConfig({ maxSlots: '3', warmFree: -1, bogus: 9 }), { ...DEFAULT_CONFIG, maxSlots: 3 });
  assert.equal(formatAge(125 * MIN), '2h5m');
});
