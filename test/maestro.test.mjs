import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { checkFlows, findJavaHome, findMaestro, runFlows } from '../src/maestro.mjs';

// A stub maestro that records its arguments, and on `test` writes Maestro's own debug layout.
const STUB = `#!/bin/sh
echo "$@" > "$(dirname "$0")/args"
if [ "$1" = check-syntax ]; then grep -q tapOnn "$2" && { echo "Invalid Command: tapOnn at /syntax-checker:3:9"; exit 1; }; echo OK; exit 0; fi
out=""; while [ $# -gt 0 ]; do [ "$1" = --test-output-dir ] && out="$2"; shift; done
out="$out/2026-01-01_000000"
if [ -n "$STUB_CRASH" ]; then
  mkdir -p "$out/crash-flow"
  echo '[{"command":{"tapOnElement":{"selector":{"idRegex":"\${output.shared.addButton}"}}},"metadata":{"status":"RUNNING","depth":0}}]' > "$out/crash-flow/commands.json"
  echo "Tap on id: \\\${output.shared.addButton}...maestro.js.JsEvaluationException: TypeError: Cannot read property 'addButton' of undefined"
  echo "	at maestro.Orchestra.run(Orchestra.kt:1)"
  exit 1
fi
mkdir -p "$out/sample-flow/screenshots"
printf png > "$out/sample-flow/screenshots/step-003-tapOnElement-todo-add.png"
cat > "$out/sample-flow/commands.json" <<'JSON'
[{"command":{"defineVariablesCommand":{"env":{}}},"metadata":{"status":"COMPLETED","depth":0,"duration":1}},
 {"command":{"launchAppCommand":{"appId":"com.example.sample"}},"metadata":{"status":"COMPLETED","depth":0,"duration":900}},
 {"command":{"assertConditionCommand":{}},"metadata":{"status":"WARNED","depth":0,"duration":3000}},
 {"command":{"runFlowCommand":{}},"metadata":{"status":"FAILED","depth":0,"duration":5000,"error":{"message":"Element not found: Id matching regex: todo-add"},"artifacts":[{"type":"SCREENSHOT","path":"screenshots/step-002-runFlow.png"}]}},
 {"command":{"tapOnElement":{"selector":{"idRegex":"todo-add"}}},"metadata":{"status":"FAILED","depth":1,"duration":5000,"error":{"message":"Element not found: Id matching regex: todo-add"},"evaluatedCommand":{"tapOnElement":{"selector":{"idRegex":"todo-add"}}},"artifacts":[{"type":"SCREENSHOT","path":"screenshots/step-003-tapOnElement-todo-add.png"}]}}]
JSON
exit 1
`;

function fixture(t) {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'rn-sim-mcp-maestro-')));
  const bin = join(tmp, 'bin');
  const java = join(tmp, 'jdk');
  mkdirSync(bin);
  mkdirSync(join(java, 'bin'), { recursive: true });
  writeFileSync(join(java, 'bin', 'java'), '#!/bin/sh\n', { mode: 0o755 });
  writeFileSync(join(bin, 'maestro'), STUB, { mode: 0o755 });
  mkdirSync(join(tmp, 'flows', 'nested'), { recursive: true });
  writeFileSync(join(tmp, 'flows', 'good.yaml'), 'appId: com.example.sample\n---\n- tapOn:\n    id: todo-add\n');
  writeFileSync(join(tmp, 'flows', 'nested', 'bad.yaml'), 'appId: com.example.sample\n---\n- tapOnn: todo-add\n');
  writeFileSync(join(tmp, 'flows', 'config.yaml'), 'flows:\n  - "*"\n');
  const saved = { ...process.env };
  Object.assign(process.env, { PATH: `${bin}:/usr/bin:/bin`, HOME: tmp, JAVA_HOME: java });
  t.after(() => {
    process.env = saved;
    rmSync(tmp, { recursive: true, force: true });
  });
  return { tmp, bin, java };
}

test('Java 17 is found from JAVA_HOME or Homebrew, and its absence names the fix', (t) => {
  const { tmp, java } = fixture(t);
  assert.equal(findJavaHome({ JAVA_HOME: java }), java);
  assert.equal(findJavaHome({}, [join(tmp, 'missing'), java]), java);
  assert.throws(() => findJavaHome({}, [join(tmp, 'missing')]), /brew install openjdk@17/);
});

test('a missing maestro binary names the install command', (t) => {
  const { bin } = fixture(t);
  rmSync(join(bin, 'maestro'));
  assert.throws(() => findMaestro(), /Maestro is not installed/);
});

test('a run is bound to the given simulator, passes env, and reports each step with the failing screenshot', async (t) => {
  const { tmp, bin } = fixture(t);
  const run = await runFlows({ udid: 'SIM-1', flow: join(tmp, 'flows', 'good.yaml'), cwd: tmp, env: { USER_EMAIL: 'qa@example.com' } });
  const { readFileSync } = await import('node:fs');
  const args = readFileSync(join(bin, 'args'), 'utf8');
  assert.match(args, /--device SIM-1/);
  assert.match(args, /-e USER_EMAIL=qa@example\.com/);
  assert.equal(run.passed, false);
  const [flow] = run.flows;
  assert.equal(flow.flow, 'sample-flow');
  assert.deepEqual(flow.counts, { completed: 1, warned: 1, failed: 2 });
  assert.deepEqual(flow.steps.map((s) => `${s.status} ${s.step}`), ['COMPLETED launchApp', 'WARNED assertCondition', 'FAILED runFlow']);
  assert.equal(flow.failure.step, 'tapOnElement todo-add');
  assert.match(flow.failure.error, /Element not found/);
  assert.ok(flow.failure.screenshot.endsWith('step-003-tapOnElement-todo-add.png'));
});

test('a step Maestro crashed in is reported with the error from its output', async (t) => {
  const { tmp } = fixture(t);
  process.env.STUB_CRASH = '1';
  const run = await runFlows({ udid: 'SIM-1', flow: join(tmp, 'flows', 'good.yaml'), cwd: tmp });
  const [flow] = run.flows;
  assert.equal(flow.failure.step, 'tapOnElement ${output.shared.addButton}');
  assert.match(flow.failure.error, /^maestro\.js\.JsEvaluationException: TypeError: Cannot read property 'addButton' of undefined$/);
});

test('a syntax check covers every flow in a folder and skips config.yaml', async (t) => {
  const { tmp } = fixture(t);
  const checked = await checkFlows(join(tmp, 'flows'));
  assert.deepEqual(checked.map((c) => [c.file, c.ok]), [['good.yaml', true], ['nested/bad.yaml', false]]);
  assert.match(checked[1].error, /tapOnn/);
});
