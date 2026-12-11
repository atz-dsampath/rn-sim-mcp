import assert from 'node:assert/strict';
import { test } from 'node:test';

import { auditLayout, checkAlignment } from '../src/capture.mjs';
import { errorMessage } from '../src/format.mjs';

const button = (overrides) => ({ type: 'Button', enabled: true, frame: { x: 0, y: 0, width: 24, height: 24 }, ...overrides });

test('hitSlop is found by testID even when the element also has a label', () => {
  const tree = [button({ AXUniqueId: 'close-button', AXLabel: 'Close' })];
  const slop = { 'close-button': { top: 10, bottom: 10, left: 10, right: 10 } };
  assert.deepEqual(auditLayout(tree, { hitSlop: slop }).findings, []);
});

test("an unidentified element's label cannot borrow another testID's hitSlop", () => {
  const tree = [button({ AXLabel: 'close-button' })];
  const slop = { 'close-button': { top: 10, bottom: 10, left: 10, right: 10 } };
  const [finding] = auditLayout(tree, { hitSlop: slop }).findings;
  assert.equal(finding.rule, 'tap-target');
  assert.match(finding.detail, /no hitSlop/);
});

test('alignment resolves an element by testID or by label', () => {
  const tree = [
    button({ AXUniqueId: 'promo-apply', AXLabel: 'Apply', frame: { x: 0, y: 100, width: 60, height: 44 } }),
    button({ AXUniqueId: 'promo-input', AXLabel: 'Promo code', frame: { x: 70, y: 100.5, width: 200, height: 44 } }),
  ];
  const check = checkAlignment(tree, { ids: ['promo-apply', 'Promo code'] });
  assert.equal(check.aligned, true);
  assert.deepEqual(check.missing, []);
});

test('an id that is not on screen leaves the alignment unanswered', () => {
  const tree = [
    button({ AXUniqueId: 'promo-apply', frame: { x: 0, y: 100, width: 60, height: 44 } }),
    button({ AXUniqueId: 'promo-input', frame: { x: 70, y: 100, width: 200, height: 44 } }),
  ];
  const check = checkAlignment(tree, { ids: ['promo-apply', 'promo-input', 'promo-remove'] });
  assert.equal(check.aligned, null);
  assert.deepEqual(check.missing, ['promo-remove']);
});

test('overflow uses the root width unless screenWidth is passed, and skips scrolled-out content', () => {
  const banner = { type: 'StaticText', AXUniqueId: 'promo-banner', frame: { x: 0, y: 100, width: 420, height: 20 } };
  const nextTab = { type: 'StaticText', AXUniqueId: 'size-chart-tab', frame: { x: 410, y: 300, width: 90, height: 44 } };
  const root = { type: 'Application', AXLabel: 'Sample', frame: { x: 0, y: 0, width: 402, height: 874 }, children: [banner, nextTab] };
  const audit = auditLayout([root]);
  assert.equal(audit.screenWidth, 402);
  assert.deepEqual(
    audit.findings.map((f) => `${f.rule}:${f.element}`),
    ['horizontal-overflow:promo-banner'],
  );
  assert.deepEqual(auditLayout([root], { screenWidth: 500 }).findings, []);
  assert.equal(auditLayout([banner]).screenWidth, null);
});

test('a non-Error rejection still yields a readable message', () => {
  assert.equal(errorMessage(new Error('spawn npx ENOENT')), 'spawn npx ENOENT');
  assert.equal(errorMessage('exited with code 1'), 'exited with code 1');
  assert.equal(errorMessage(undefined), 'undefined');
});
