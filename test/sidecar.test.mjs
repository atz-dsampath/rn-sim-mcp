import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { focusSummary, nextPath, parseNetworkStatus, parseRecordSummary, recordStart, recordStop, typedCheck } from '../src/baguette.mjs';
import { auditLayout } from '../src/capture.mjs';
import { classifyContacts, describeDelivery } from '../src/verify.mjs';

const line = (time, presence, finger = 0) =>
  `2026-09-22 ${time} Df backboardd[63852:26ba85] [com.apple.BackBoard:TouchEvents] contact ${finger} presence: ${presence}`;

test('an idb tap lifts in the same millisecond and still counts as delivered', () => {
  const contacts = classifyContacts([line('01:30:26.236', 'touching'), line('01:30:26.236', 'none')]);
  assert.deepEqual(contacts, [{ finger: 0, ms: 0 }]);
  assert.equal(describeDelivery(contacts), '1 contact, 1 finger, held 0ms');
});

test("idb's default swipe lands and lifts in the same millisecond, which a swipe ignores", () => {
  const contacts = classifyContacts([line('23:58:10.168', 'touching'), line('23:58:10.168', 'none')]);
  assert.match(describeDelivery(contacts, { needsMovement: true }), /zero-length/);
});

test("idb's 0.6s swipe logs no moves, so its hold time is the evidence", () => {
  const contacts = classifyContacts([line('01:30:20.827', 'touching'), line('01:30:21.714', 'none')]);
  assert.equal(describeDelivery(contacts, { needsMovement: true }), '1 contact, 1 finger, held 887ms');
});

test("baguette's default swipe logs every move as one held contact", () => {
  const moves = ['25.844', '25.869', '25.893', '25.916', '25.940', '25.965', '25.990', '26.014', '26.034', '26.059', '26.083'];
  const contacts = classifyContacts([...moves.map((s) => line(`23:57:${s}`, 'touching')), line('23:57:26.105', 'none')]);
  assert.deepEqual(contacts, [{ finger: 0, ms: 261 }]);
});

test('a pinch is two fingers, not one merged contact', () => {
  const lines = [
    line('01:30:40.084', 'touching', 0),
    line('01:30:40.085', 'touching', 1),
    line('01:30:40.612', 'none', 0),
    line('01:30:40.613', 'none', 1),
  ];
  assert.equal(describeDelivery(classifyContacts(lines), { needsMovement: true }), '2 contacts, 2 fingers, held 528ms');
});

test('contacts before the call window belong to someone else', () => {
  const since = Date.parse('2026-09-22T23:43:46.000');
  const contacts = classifyContacts([line('23:43:45.748', 'touching'), line('23:43:45.799', 'none')], since);
  assert.equal(describeDelivery(contacts), 'nothing reached the digitizer');
});

test('a sample screen with nothing focused', async () => {
  const tree = JSON.parse(await readFile(new URL('./fixtures/describe-ui-sample.json', import.meta.url), 'utf8'));
  assert.deepEqual(focusSummary(tree), { focused: null, keyboard: 'down' });
});

test('a focused code field with the number pad up', () => {
  const keys = [...'1234567890'].map((label) => ({ role: 'AXButton', label, children: [] }));
  const field = {
    role: 'AXTextField',
    identifier: 'code',
    label: 'Verification code',
    value: '4821',
    focused: true,
    frame: { x: 12, y: 332, width: 416, height: 20 },
  };
  const summary = focusSummary({ role: 'AXApplication', focused: true, children: [field, ...keys] });
  assert.equal(summary.focused.testID, 'code');
  assert.equal(summary.keyboard, 'up, 10 keys');
  assert.equal(typedCheck(summary.focused, '4821'), 'matches');
});

test('typing that never landed is reported, not assumed', () => {
  assert.equal(typedCheck({ role: 'AXTextField', value: '' }, '4821'), 'field reads ""');
  assert.match(typedCheck(null, '4821'), /no field has focus/);
});

test("baguette's network status lines", () => {
  assert.equal(parseNetworkStatus('[baguette] iPhone 17 Pro Max: no network conditioning applied.'), 'none');
  assert.equal(parseNetworkStatus('[baguette] iPhone 17 Pro Max network: 1 ms latency'), '1 ms latency');
  assert.equal(parseNetworkStatus('[baguette] iPhone 17 Pro Max network: offline'), 'offline');
});

test("baguette's record summary line", () => {
  const log = '[baguette] Recorded 2955 frames · 297.67s · 660×1434 → /tmp/demo.mp4';
  assert.deepEqual(parseRecordSummary(log), { frames: 2955, seconds: 297.67, size: '660x1434' });
});

test('a story id cannot escape the screenshots folder', async () => {
  await assert.rejects(nextPath('../../etc', 'x'), /story must look like ABC-123/);
});

// Stands in for `baguette record` reaching its --duration: it logs its summary, writes the file and exits.
const FAKE_BAGUETTE = [
  '#!/bin/sh',
  'while [ $# -gt 0 ]; do [ "$1" = -o ] && out=$2; shift; done',
  'sleep 1',
  'echo "[baguette] Recorded 30 frames · 1.00s · 660×1434 → $out" >&2',
  'printf mp4 > "$out"',
].join('\n');

// Polls rather than sleeping a fixed time, so a loaded machine cannot fail it. Rethrows the last error.
async function until(probe, deadline = Date.now() + 10_000) {
  for (;;) {
    try {
      return await probe();
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await sleep(100);
    }
  }
}

test('a recording that ends on its own frees the slot, and stop still returns its file', async (t) => {
  const bin = await mkdtemp(join(tmpdir(), 'fake-baguette-'));
  await writeFile(join(bin, 'baguette'), FAKE_BAGUETTE, { mode: 0o755 });
  const { PATH } = process.env;
  process.env.PATH = `${bin}:${PATH}`;
  t.after(() => {
    process.env.PATH = PATH;
  });

  const first = await recordStart('sim-1');
  const second = await until(() => recordStart('sim-1'));
  assert.notEqual(second.recording, first.recording);
  await until(() => stat(second.recording));
  assert.deepEqual(await recordStop('sim-1'), { path: second.recording, frames: 30, seconds: 1, size: '660x1434', mb: 0 });
});

test('an unlabeled button is flagged and a labeled one is not', () => {
  const button = (AXLabel) => ({
    type: 'Button',
    AXLabel,
    AXUniqueId: AXLabel ?? 'nameless',
    enabled: true,
    frame: { x: 0, y: 0, width: 48, height: 48 },
  });
  const { findings } = auditLayout([button(null), button('Close')]);
  assert.deepEqual(
    findings.map((f) => `${f.rule}:${f.element}`),
    ['unlabeled:nameless'],
  );
});
