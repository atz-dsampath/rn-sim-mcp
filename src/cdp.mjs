/**
 * Chrome DevTools Protocol bridge to the running React Native app.
 *
 * Metro's inspector proxy already exposes a CDP socket per connected app. Everything here rides that
 * socket, so it needs a dev build with Metro running. There is no native counterpart, which is exactly
 * why this is the part worth owning: no published MCP server reaches the React tree.
 */

/**
 * Metro's default port. Override with METRO_URL when the dev server runs elsewhere; it must still be
 * a local origin, see assertLocalMetro.
 */
const DEFAULT_METRO = process.env.METRO_URL ?? 'http://localhost:8081';
const EVAL_TIMEOUT_MS = 10_000;

/**
 * Metro's inspector proxy answers /json/list in well under 100ms once warm, but the first request
 * after it starts can take the better part of ten seconds. A tight ceiling here fails the first rn_
 * call of every session, and since this is a ceiling rather than a delay, warm calls pay nothing.
 */
const TARGETS_TIMEOUT_MS = 20_000;

/**
 * Metro only ever binds locally. Refusing anything else keeps a malicious tool argument from turning
 * this into a request forger against internal hosts.
 */
function assertLocalMetro(metroUrl) {
  const { hostname, protocol } = new URL(metroUrl);
  const isLocal = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
  if (!isLocal || protocol !== 'http:') {
    throw new Error(`Refusing to connect to non-local Metro origin: ${metroUrl}`);
  }
}

export async function listTargets(metroUrl = DEFAULT_METRO) {
  assertLocalMetro(metroUrl);

  let res;
  try {
    res = await fetch(`${metroUrl}/json/list`, { signal: AbortSignal.timeout(TARGETS_TIMEOUT_MS) });
  } catch {
    // A refused connection and a timeout both mean the same thing to the caller, and the raw cause
    // ("operation was aborted due to timeout") names neither Metro nor the fix.
    throw new Error(`No Metro dev server reachable at ${metroUrl}.`);
  }

  if (!res.ok) throw new Error(`Metro at ${metroUrl} responded ${res.status}.`);
  return res.json();
}

/**
 * Prefers the Fusebox-capable page, which is the one modern React Native tooling attaches to.
 */
async function resolveDebuggerUrl(metroUrl, bundleId) {
  const targets = await listTargets(metroUrl);
  if (!targets.length) {
    throw new Error('Metro is running but no app is connected. Launch the app first.');
  }
  const matching = bundleId ? targets.filter((t) => (t.title ?? '').includes(bundleId)) : targets;
  const pool = matching.length ? matching : targets;
  const preferred = pool.find((t) => t.reactNative?.capabilities?.prefersFuseboxFrontend) ?? pool[0];
  if (!preferred?.webSocketDebuggerUrl) {
    throw new Error('No webSocketDebuggerUrl on the resolved target.');
  }
  return preferred.webSocketDebuggerUrl;
}

/**
 * Opens a short-lived CDP session, evaluates one expression, and closes. Deliberately not pooled:
 * a persistent socket would silently go stale across app reloads, which is the common case here.
 */
export async function evaluate(expression, { metroUrl = DEFAULT_METRO, bundleId, awaitPromise = false } = {}) {
  const wsUrl = await resolveDebuggerUrl(metroUrl, bundleId);
  const ws = new WebSocket(wsUrl);
  let messageId = 0;
  const pending = new Map();

  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++messageId;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`${method} timed out after ${EVAL_TIMEOUT_MS}ms on the Metro debug socket.`));
      }, EVAL_TIMEOUT_MS);

      pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });

      ws.send(JSON.stringify({ id, method, params }));
    });

  /**
   * Every request carries its own deadline, and a dropped socket rejects whatever is still in flight.
   * Without both, an app that disconnects between /json/list and the socket open leaves the caller
   * hanging until the agent's own timeout, with nothing said about why.
   */
  const settleAll = (reason) => {
    for (const [id, entry] of pending) {
      pending.delete(id);
      entry.reject(new Error(reason));
    }
  };

  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out opening the CDP socket.')), EVAL_TIMEOUT_MS);
      ws.onopen = () => {
        clearTimeout(timer);
        resolve();
      };
      ws.onerror = () => {
        clearTimeout(timer);
        reject(new Error(`Could not open the CDP socket at ${wsUrl}`));
      };
    });

    ws.onmessage = (event) => {
      const message = JSON.parse(event.data);
      const entry = message.id && pending.get(message.id);
      if (entry) {
        pending.delete(message.id);
        entry.resolve(message);
      }
    };
    ws.onclose = () => settleAll('The app closed the Metro debug socket. It may have reloaded or been backgrounded.');
    ws.onerror = () => settleAll('The Metro debug socket errored while the app was being inspected.');

    await send('Runtime.enable');
    const response = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise });

    const thrown = response?.result?.exceptionDetails;
    if (thrown) {
      throw new Error(`App threw: ${thrown.exception?.description ?? thrown.text}`);
    }
    return response?.result?.result?.value;
  } finally {
    ws.onclose = null;
    ws.onerror = null;
    try {
      ws.close();
    } catch {
      /* socket already gone */
    }
  }
}

/**
 * Runs inside the app. Walks React fiber roots via the DevTools hook that React installs in dev builds.
 *
 * The hook and the fiber shape are internals, so a React major can move them. The shape is checked before
 * the walk starts and the walk itself is guarded, because one that quietly finds nothing reads exactly
 * like an empty screen.
 *
 * Styles created through StyleSheet.create arrive as opaque registered IDs rather than objects. Those
 * are surfaced as `registeredStyleId` instead of being silently dropped, so a caller can tell the
 * difference between "no style" and "style we could not resolve from here".
 */
const INSPECT_SOURCE = `(() => {
  const hook = globalThis.__REACT_DEVTOOLS_GLOBAL_HOOK__;
  const fail = (code, error) => JSON.stringify({ code, error });
  const unsupported = (detail) =>
    fail('unsupported_react_internals', 'The fiber walk does not understand this React version: ' + detail + '.');

  if (!hook) return fail('no_devtools_hook', 'React DevTools hook missing. Is this a dev build?');

  const flattenStyle = (style) => {
    if (style == null || style === false) return null;
    if (Array.isArray(style)) {
      return style.map(flattenStyle).filter(Boolean).reduce((acc, s) => Object.assign(acc, s), {});
    }
    if (typeof style === 'number') return { registeredStyleId: style };
    if (typeof style === 'object') return style;
    return null;
  };

  const nameOf = (fiber) => {
    const type = fiber.type ?? fiber.elementType;
    if (typeof type === 'string') return type;
    if (typeof type === 'function') return type.displayName || type.name || 'Anonymous';
    if (type && typeof type === 'object') return type.displayName || type.name || 'Memo/ForwardRef';
    return null;
  };

  const SKIP_PROPS = new Set(['children', 'style']);
  const serializableProps = (props) => {
    const out = {};
    for (const key of Object.keys(props ?? {})) {
      if (SKIP_PROPS.has(key)) continue;
      const value = props[key];
      const kind = typeof value;
      if (value == null || kind === 'string' || kind === 'number' || kind === 'boolean') out[key] = value;
      else if (kind === 'function') out[key] = '[function]';
      else out[key] = '[' + kind + ']';
    }
    return out;
  };

  // The named checks below say which field moved. This catch is the backstop for the ones that cannot
  // be named in advance, so no shape change reaches the caller as a bare TypeError from inside the app.
  try {
    if (typeof hook.getFiberRoots !== 'function') return unsupported('the hook has no getFiberRoots');
    if (!hook.renderers || typeof hook.renderers.keys !== 'function') return unsupported('the hook has no renderers map');

    const rendererIds = [...hook.renderers.keys()];
    if (!rendererIds.length) return fail('no_renderer', 'No React renderer has registered with the DevTools hook.');

    const roots = [];
    for (const rendererId of rendererIds) {
      for (const root of hook.getFiberRoots(rendererId) ?? []) {
        if (!root || !root.current) return unsupported('a fiber root has no current fiber');
        roots.push(root.current);
      }
    }
    if (!roots.length) return fail('no_fiber_root', 'A React renderer is registered but nothing is mounted.');

    // \`in\` rather than truthiness: a root fiber's type and props are legitimately null.
    const FIBER_FIELDS = ['child', 'sibling', 'memoizedProps', 'type', 'elementType'];
    for (const root of roots) {
      const missing = FIBER_FIELDS.filter((field) => !(field in root));
      if (missing.length) return unsupported('the root fiber has no ' + missing.join(', '));
    }

    const results = [];
    const MAX_NODES = __MAX_NODES__;
    let visited = 0;

    for (const root of roots) {
      const stack = [{ fiber: root, depth: 0, path: [] }];
      while (stack.length && visited < MAX_NODES) {
        const { fiber, depth, path } = stack.pop();
        visited++;
        const name = nameOf(fiber);
        const props = fiber.memoizedProps ?? {};
        const testID = typeof props.testID === 'string' ? props.testID : null;
        const nextPath = name ? [...path, name].slice(-8) : path;

        __COLLECT__

        if (fiber.sibling) stack.push({ fiber: fiber.sibling, depth, path });
        if (fiber.child) stack.push({ fiber: fiber.child, depth: depth + 1, path: nextPath });
      }
    }

    return JSON.stringify({ visited, count: results.length, results });
  } catch (e) {
    return unsupported('the walk threw ' + ((e && e.message) || 'an unknown error'));
  }
})()`;

// Exported so scripts/contract.mjs can run the walk against fixture fiber trees, without a simulator.
export function buildInspectExpression(collectBody, maxNodes) {
  return INSPECT_SOURCE.replace('__COLLECT__', collectBody).replace('__MAX_NODES__', String(maxNodes));
}

export async function componentTree(options = {}) {
  const { maxNodes = 25_000, onlyTestIds = true } = options;
  const collect = onlyTestIds
    ? `if (testID) results.push({ testID, component: name, depth, path: nextPath.join(' > ') });`
    : `if (name) results.push({ testID, component: name, depth, path: nextPath.join(' > ') });`;
  const raw = await evaluate(buildInspectExpression(collect, maxNodes), options);
  const parsed = JSON.parse(raw);

  if (!onlyTestIds || parsed.error) return parsed;

  // A testID lands on both the React component and its host view, so the same id shows up several
  // times. Depth-first order visits the outermost first, which is the one a developer means.
  const seen = new Map();
  for (const entry of parsed.results ?? []) {
    if (!seen.has(entry.testID)) seen.set(entry.testID, entry);
  }
  const results = [...seen.values()];
  return { visited: parsed.visited, truncated: parsed.visited >= maxNodes, count: results.length, results };
}

/**
 * A view can be visually small and still meet the tap-target minimum through hitSlop. Auditing frames
 * alone reports those as violations, and an audit that cries wolf gets switched off. This pulls the
 * hitSlop of every testID so the geometry check can account for it.
 */
export async function hitSlopMap(options = {}) {
  const { maxNodes = 25_000 } = options;
  const collect = `
      if (testID && props.hitSlop != null) {
        const hs = props.hitSlop;
        const box = typeof hs === 'number'
          ? { top: hs, bottom: hs, left: hs, right: hs }
          : { top: hs.top || 0, bottom: hs.bottom || 0, left: hs.left || 0, right: hs.right || 0 };
        results.push({ testID, box });
      }`;
  const parsed = JSON.parse(await evaluate(buildInspectExpression(collect, maxNodes), options));
  // An empty hitSlop map is a legitimate answer, so a failed walk has to throw rather than return one.
  if (parsed.error) throw Object.assign(new Error(parsed.error), { code: parsed.code });

  const map = {};
  for (const { testID, box } of parsed.results ?? []) {
    const existing = map[testID];
    // Keep the most generous slop found for an id, since any one of them enlarges the touch area.
    if (!existing || box.top + box.bottom > existing.top + existing.bottom) map[testID] = box;
  }
  return map;
}

export async function stylesFor(testID, options = {}) {
  const { maxNodes = 25_000 } = options;
  const collect = `
      if (testID === ${JSON.stringify(testID)}) {
        results.push({
          testID,
          component: name,
          depth,
          path: nextPath.join(' > '),
          style: flattenStyle(props.style),
          props: serializableProps(props),
        });
      }`;
  const raw = await evaluate(buildInspectExpression(collect, maxNodes), options);
  return JSON.parse(raw);
}
