# Contributing

Thanks for looking. This is a small, dependency-free project, so it is easy to get into.

Questions count as contributions. If something is unclear, open an issue and say so, because that is usually a
documentation bug rather than a you problem.

## Getting set up

```bash
git clone https://github.com/atz-dsampath/rn-sim-mcp.git
cd rn-sim-mcp
npm test
```

There is no install step, no build, and no dependencies. `npm test` runs on any machine with Node 22 or newer.

Only the simulator-facing work needs macOS with Xcode:

```bash
npm run smoke
```

## What the tests cover

| Command | Needs a simulator | What it proves |
| ------- | ----------------- | -------------- |
| `npm test` | no | The server speaks MCP correctly, exposes the expected tools, and errors the way it promises. Also stands up a fake Metro to prove a silent debug socket rejects on its own deadline, and runs the unit tests in `test/` with stub `baguette`, `maestro`, `xcodebuild` and package manager binaries. |
| `npm run smoke` | yes | The full composed surface against a real booted simulator, including the upstream servers. |

`npm test` gates every pull request, so keep it passing. If you are adding behaviour that can be proven without
a simulator, add a `node:test` file under `test/`, or a protocol check to `scripts/contract.mjs`. If it can only be
seen against a real device, `scripts/smoke.mjs` is the place.

Write the failing test first and commit it on its own, then the change that turns it green.

## Tour of the code

All in `src/`, all plain `.mjs`:

| File | What it does |
| ---- | ------------ |
| `index.mjs` | The server. Declares this package's own tools, routes calls, and falls through to the upstreams. Start here. |
| `jsonrpc.mjs` | MCP over stdio, both directions. Server and client. |
| `upstream.mjs` | Spawns XcodeBuildMCP and ios-simulator-mcp, and the allowlist deciding which of their tools are exposed. |
| `cdp.mjs` | The Chrome DevTools Protocol bridge to the running app. Everything `rn_` rides this. |
| `capture.mjs` | Screenshots via `simctl`, plus the geometry maths behind `ui_layout_audit` and `ui_check_alignment`. |
| `baguette.mjs` | The baguette CLI sidecar: network conditioning, recording, focus, pinch and live view. |
| `verify.mjs` | Proof that input reached the app, read from backboardd's touch log. |
| `config.mjs` | Reads `rn-sim-mcp.json`, and the git-derived keys that say whether dependencies or native code moved. |
| `pool.mjs` | The simulator pool: pure lease and reap decisions first, then the state file, lock and simctl calls. |
| `launch.mjs` | `sim_launch`: dependencies, native build, Metro on the slot's port, and the app pointed at it. |
| `build-slot.mjs` | The fixed-path checkout every native build runs in, with its self-heal retries and failure logs. |
| `maestro.mjs` | Runs and syntax-checks Maestro flows, and finds Java 17. |
| `format.mjs` | Response shaping: results, errors, empty states, truncation. |
| `toon.mjs` | The TOON encoder. |
| `meta.mjs` | Name and version, read from `package.json`. |

## House rules

**No project specifics.** App names, bundle ids, ports and paths belong in the project's `rn-sim-mcp.json`, never in `src/`.

**No runtime dependencies.** This is deliberate, not an oversight. It means `npx` fetches one small tarball, there is
no build step, and nothing can drift out of date. A pull request that adds a dependency needs to argue why the
alternative is worse, and the bar is high. Node's built-ins have covered everything so far, including the
WebSocket client and the MCP transport itself.

**Nothing writes to stdout except protocol frames.** stdout is the MCP channel. Diagnostics go to stderr. A
stray `console.log` in `src/` will corrupt the session in a way that is annoying to debug.

**Responses are for an agent to read, not a human.** Tool output is the largest token cost in an agent session,
so `src/format.mjs` exists to keep responses small and specific. Before adding a field to a response, ask
whether an agent would act differently for having it. Things that have proven to matter:

- Prefer TOON over JSON for collections. Field names once per collection, not once per row.
- Report true totals, not just the page: `count: 50 of 171 total`.
- Empty states should be definitive. `0 layout issues found (15 elements inspected)` rather than `[]`, so
  nobody re-runs the call to check the zero was real.
- Errors should name the fix. `error: testID is required` followed by `help: Run rn_component_tree to list the
  testIDs on screen` is worth far more than a stack trace.

**Comments should explain why, not what.** The code says what it does. A comment earns its place by capturing a
constraint, a subtle invariant, or the reason an obvious approach was rejected.

## Pull requests

- Keep `npm test` passing. CI runs it on Node 22 and 24.
- One concern per pull request, where practical.
- Describe what you observed, not just what you changed. For simulator-facing work, the React Native version
  and device you tested on is useful.
- If you fixed a bug, a test that fails without the fix is the most convincing thing you can include.

Bug reports are most useful with your React Native version, Node version, Xcode version, and whether the app
was attached to Metro at the time. The issue template asks for exactly this.

## Reporting security issues

Do not open a public issue. See [SECURITY.md](SECURITY.md).
