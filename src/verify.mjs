/**
 * Proof that input reached the app.
 *
 * Every simulator input tool acks before the event is delivered, and Device Hub can drop events after
 * the ack. backboardd logs each finger contact it actually receives, so that log is the ground truth.
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';

const run = promisify(execFile);
const PRESENCE = /^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d+).*contact (\d+) presence: (touching|none)/;

const pad = (n) => String(n).padStart(2, '0');
const logTime = (d) =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;

export async function contactsSince(udid, since) {
  const { stdout } = await run(
    'xcrun',
    [
      'simctl',
      'spawn',
      udid,
      'log',
      'show',
      '--start',
      logTime(since),
      '--style',
      'compact',
      '--predicate',
      'process == "backboardd" AND category == "TouchEvents" AND eventMessage CONTAINS "presence"',
    ],
    { maxBuffer: 8 * 1024 * 1024 },
  );
  return stdout.split('\n');
}

/**
 * One entry per finger. idb logs no moves for a drag, so a held contact reads as its duration, and a
 * contact that lifts in the same millisecond is a tap to a button but invisible to a swipe recognizer.
 */
export function classifyContacts(lines, sinceMs = 0) {
  const contacts = [];
  const open = new Map();
  for (const line of lines) {
    const match = PRESENCE.exec(line);
    if (!match) continue;
    const at = Date.parse(match[1].replace(' ', 'T'));
    if (at < sinceMs) continue;
    const [, , finger, presence] = match;
    if (presence === 'touching') {
      if (!open.has(finger)) open.set(finger, at);
    } else if (open.has(finger)) {
      contacts.push({ finger: Number(finger), ms: at - open.get(finger) });
      open.delete(finger);
    }
  }
  return contacts;
}

export function describeDelivery(contacts, { needsMovement = false } = {}) {
  if (!contacts.length) return 'nothing reached the digitizer';
  const longest = Math.max(...contacts.map((c) => c.ms));
  const fingers = new Set(contacts.map((c) => c.finger)).size;
  if (needsMovement && longest === 0) return 'a zero-length contact, which swipes and pinches ignore';
  return `${contacts.length} contact${contacts.length > 1 ? 's' : ''}, ${fingers} finger${fingers > 1 ? 's' : ''}, held ${longest}ms`;
}

export const treeHash = (tree) => createHash('sha1').update(JSON.stringify(tree)).digest('hex');
