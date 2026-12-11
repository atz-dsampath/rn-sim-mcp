/**
 * Device-pixel capture and geometry auditing.
 *
 * The upstream screenshot tools return a downscaled JPEG (368x800 on an iPhone 17, roughly 1.09pt per
 * pixel). That is fine for "which screen am I on" and useless for "is this 2pt out". Anything here that
 * claims to answer a pixel question goes through simctl at native resolution instead.
 */

import { execFile } from 'node:child_process';
import { mkdtemp, open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

/**
 * Dimensions come back with the capture because scale is the whole point of this tool, and an agent
 * that has to shell out again to find them has paid for a round trip to learn one number.
 */
async function readPngSize(path) {
  const handle = await open(path, 'r');
  try {
    const { buffer } = await handle.read(Buffer.alloc(24), 0, 24, 0);
    if (buffer.toString('ascii', 12, 16) !== 'IHDR') return {};
    return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
  } finally {
    await handle.close();
  }
}

export async function screenshotHiRes({ outPath, simulatorId = 'booted', scale = 'native', pointSize } = {}) {
  if (scale !== 'points') {
    const target = outPath ?? join(await mkdtemp(join(tmpdir(), 'rn-sim-mcp-')), 'screen.png');
    await run('xcrun', ['simctl', 'io', simulatorId, 'screenshot', '--type=png', target]);
    return { path: target, ...(await readPngSize(target)) };
  }
  if (!pointSize?.width) throw new Error('Could not read the screen size in points from the accessibility tree.');
  const dir = await mkdtemp(join(tmpdir(), 'rn-sim-mcp-'));
  const png = join(dir, 'screen.png');
  const target = outPath ?? join(dir, 'screen-points.jpg');
  await run('xcrun', ['simctl', 'io', simulatorId, 'screenshot', '--type=png', png]);
  const { width, height } = pointSize;
  await run('sips', ['-z', String(height), String(width), '-s', 'format', 'jpeg', '-s', 'formatOptions', '80', png, '--out', target]);
  return { path: target, width, height, scale: '1px = 1pt, so accessibility frames map straight onto pixels' };
}

/**
 * The accessibility tree carries exact frames, so alignment and hit-target questions are arithmetic.
 * Reading them off a screenshot is guesswork; this exists so the agent never has to.
 */
/**
 * The accessibility dump is a nested tree, so it has to be flattened before any of this means anything.
 * Frames are absolute, which is what makes cross-branch alignment checks possible.
 */
export function flattenTree(node, out = []) {
  if (Array.isArray(node)) {
    for (const child of node) flattenTree(child, out);
    return out;
  }
  if (!node || typeof node !== 'object') return out;
  out.push(node);
  for (const child of node.children ?? []) flattenTree(child, out);
  return out;
}

function normalizeElements(raw) {
  return flattenTree(raw)
    .map((el) => {
      const frame = el.frame ?? {};
      const { x, y, width, height } = frame;
      if ([x, y, width, height].some((v) => typeof v !== 'number')) return null;
      return {
        id: el.AXUniqueId ?? el.AXLabel ?? el.type ?? 'unknown',
        // RN writes testID to accessibilityIdentifier, which idb reports as AXUniqueId.
        testID: el.AXUniqueId || null,
        label: el.AXLabel ?? null,
        type: el.type ?? el.role_description ?? null,
        enabled: el.enabled !== false,
        x,
        y,
        width,
        height,
      };
    })
    .filter(Boolean);
}

const INTERACTIVE_TYPES = new Set(['Button', 'Link', 'TextField', 'SecureTextField', 'Switch']);

/**
 * @param {unknown} describeAllOutput parsed output of the simulator accessibility dump
 * @param {{ minTapTarget?: number, screenWidth?: number, hitSlop?: Record<string, {top:number,bottom:number,left:number,right:number}> }} options
 */
export function auditLayout(describeAllOutput, options = {}) {
  const { minTapTarget = 44, hitSlop = {} } = options;
  const elements = normalizeElements(describeAllOutput);
  // The accessibility root spans the viewport, so overflow is checked even when no width is passed.
  const screenWidth = options.screenWidth ?? elements.find((el) => el.type === 'Application')?.width ?? null;
  const findings = [];

  for (const el of elements) {
    if (el.width <= 0 || el.height <= 0) {
      findings.push({ rule: 'zero-size', severity: 'error', element: el.id, detail: `${el.width}x${el.height}` });
      continue;
    }

    if (INTERACTIVE_TYPES.has(el.type) && el.enabled && !el.label) {
      findings.push({
        rule: 'unlabeled',
        severity: 'error',
        element: el.id,
        detail: `${el.type} with no accessibility label, so VoiceOver has nothing to announce`,
      });
    }

    if (INTERACTIVE_TYPES.has(el.type) && el.enabled) {
      // hitSlop is keyed by testID. Falling back to id would let a label that happens to equal some
      // other testID borrow that element's slop.
      const slop = el.testID ? hitSlop[el.testID] : undefined;
      const touchWidth = el.width + (slop ? slop.left + slop.right : 0);
      const touchHeight = el.height + (slop ? slop.top + slop.bottom : 0);
      const short = Math.min(touchWidth, touchHeight);
      if (short < minTapTarget) {
        findings.push({
          rule: 'tap-target',
          severity: 'warning',
          element: el.id,
          detail: slop
            ? `${el.width}x${el.height}pt plus hitSlop gives ${touchWidth}x${touchHeight}pt, short side ${short}pt is under the ${minTapTarget}pt minimum`
            : `${el.width}x${el.height}pt, short side ${short}pt is under the ${minTapTarget}pt minimum and there is no hitSlop`,
        });
      }
    }

    // Only an element the viewport edge cuts through counts. One wholly outside it is scrolled out of view, like the
    // rest of a tab row or the screen below the fold, and flagging that would train everyone to ignore this tool.
    const right = el.x + el.width;
    if (typeof screenWidth === 'number' && el.x < screenWidth && right > 0 && (el.x < 0 || right > screenWidth)) {
      findings.push({
        rule: 'horizontal-overflow',
        severity: 'error',
        element: el.id,
        detail: `spans ${el.x} to ${right} against a ${screenWidth}pt viewport`,
      });
    }
  }

  // The accessibility tree repeats an element across its wrapper views, so the same defect surfaces
  // several times. Report each defect once.
  const unique = new Map();
  for (const finding of findings) {
    unique.set(`${finding.rule}::${finding.element}`, finding);
  }

  return { inspected: elements.length, screenWidth, findings: [...unique.values()] };
}

/**
 * Answers "are these on the same line" without anyone squinting at a screenshot.
 */
export function checkAlignment(describeAllOutput, { ids = [], axis = 'y', tolerance = 1 } = {}) {
  // Callers pass whatever they have to hand, a testID or the visible label.
  const matches = (el, id) => id === el.id || id === el.testID || id === el.label;
  const elements = normalizeElements(describeAllOutput).filter((el) => ids.some((id) => matches(el, id)));
  const missing = ids.filter((id) => !elements.some((el) => matches(el, id)));
  // An id that did not resolve leaves the question unanswered, so it can never come back as aligned.
  if (elements.length < 2 || missing.length) {
    const reason = missing.length ? `Not on screen: ${missing.join(', ')}.` : 'Need at least two resolvable elements.';
    return { aligned: null, reason, missing, found: elements };
  }

  const edge = (el) => (axis === 'y' ? el.y : el.x);
  const values = elements.map(edge);
  const spread = Math.max(...values) - Math.min(...values);

  return {
    axis,
    tolerance,
    aligned: spread <= tolerance,
    spread: Number(spread.toFixed(2)),
    missing,
    elements: elements.map((el) => ({ id: el.id, x: el.x, y: el.y, width: el.width, height: el.height })),
  };
}
