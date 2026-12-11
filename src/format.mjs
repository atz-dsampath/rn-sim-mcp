/**
 * Tool result formatting.
 *
 * Applies the AXI output standards to every response: TOON on the wire, minimal default schemas,
 * pre-computed totals, definitive empty states, truncation with an escape hatch, and structured errors
 * that name the command that fixes them.
 *
 * The rule these all serve: the expensive token cost is not a longer response, it is the follow-up call
 * an agent makes because the first response did not let it decide what to do next.
 */

import { toToon } from './toon.mjs';

const TRUNCATE_AT = 1200;

const frame = (text, isError = false) => ({
  content: [{ type: 'text', text }],
  ...(isError ? { isError: true } : {}),
});

export const result = (payload, help = []) => frame(toToon(help.length ? { ...payload, help } : payload));

/**
 * Errors are structured like normal output so the agent can read and act on them, and every one names
 * a concrete next command rather than pointing at documentation.
 */
export const failure = (message, help) => frame(toToon(help ? { error: message, help } : { error: message }), true);

/**
 * Never drop a large field. Show a preview, state the true size, and offer the escape hatch only when
 * something was actually cut.
 */
export function truncate(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (text == null) return { value: null };
  if (text.length <= TRUNCATE_AT) return { value: text };
  return {
    value: `${text.slice(0, TRUNCATE_AT)}... (truncated)`,
    truncated: `${text.length} chars total`,
  };
}

/**
 * Turns "nothing matched" into an explicit statement. An ambiguous empty response makes agents re-run
 * the same call with different flags just to confirm the zero is real.
 */
export const empty = (subject, context) => `0 ${subject}${context ? ` (${context})` : ''}`;

// Upstreams and child processes can reject with non-Error values; reading .message off those would throw.
export const errorMessage = (error) => (error instanceof Error ? error.message : String(error));
