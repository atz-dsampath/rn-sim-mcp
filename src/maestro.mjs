/**
 * Maestro flows against the leased simulator: run them with a compact per-step result, or syntax-check
 * them without a device. Maestro needs Java 17, which is found rather than assumed on PATH.
 */

import { execFile, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const HOMEBREW_JDKS = ['/opt/homebrew/opt/openjdk@17', '/usr/local/opt/openjdk@17'];

export function findJavaHome(env = process.env, candidates = HOMEBREW_JDKS) {
  const home = [env.JAVA_HOME, ...candidates].find((dir) => dir && existsSync(join(dir, 'bin', 'java')));
  if (!home) throw new Error('Maestro needs Java 17 and none was found. Install it with: brew install openjdk@17');
  return home;
}

export function findMaestro() {
  const onPath = spawnSync('sh', ['-c', 'command -v maestro'], { encoding: 'utf8' }).stdout.trim();
  const found = onPath || [join(homedir(), '.maestro', 'bin', 'maestro')].find(existsSync);
  if (!found) throw new Error('Maestro is not installed. Install it with: curl -fsSL "https://get.maestro.mobile.dev" | bash');
  return found;
}

function maestro(args, options = {}) {
  const javaHome = findJavaHome();
  const env = { ...process.env, JAVA_HOME: javaHome, PATH: `${join(javaHome, 'bin')}:${process.env.PATH}`, MAESTRO_CLI_NO_ANALYTICS: '1' };
  return run(findMaestro(), args, { env, maxBuffer: 64 * 1024 * 1024, ...options }).then(
    (r) => ({ code: 0, ...r }),
    (error) => ({ code: error.code ?? 1, stdout: error.stdout ?? '', stderr: error.stderr ?? error.message }),
  );
}

const SKIP = new Set(['defineVariablesCommand', 'applyConfigurationCommand']);

function describe(entry) {
  const [kind] = Object.keys(entry.command ?? {});
  const body = (entry.metadata?.evaluatedCommand ?? entry.command)[kind] ?? {};
  const target = body.selector?.idRegex ?? body.selector?.textRegex ?? body.text ?? body.sourceDescription ?? '';
  return `${kind.replace(/Command$/, '')}${target ? ` ${target}` : ''}`;
}

// Top-level steps for the overview, the deepest failure for the cause: the outer runFlow only says "failed".
function summarize(dir, crash) {
  const entries = JSON.parse(readFileSync(join(dir, 'commands.json'), 'utf8')).filter((e) => !SKIP.has(Object.keys(e.command ?? {})[0]));
  const counts = {};
  for (const { metadata } of entries) counts[metadata.status.toLowerCase()] = (counts[metadata.status.toLowerCase()] ?? 0) + 1;
  // A step Maestro crashed in stays RUNNING, and its error is only in the CLI output.
  const failed =
    entries.filter((e) => e.metadata.status === 'FAILED').sort((a, b) => b.metadata.depth - a.metadata.depth)[0] ??
    entries.findLast((e) => e.metadata.status === 'RUNNING');
  const shot = failed?.metadata.artifacts?.find((a) => a.type === 'SCREENSHOT');
  return {
    counts,
    steps: entries.filter((e) => e.metadata.depth === 0).map((e) => ({ step: describe(e), status: e.metadata.status, ms: e.metadata.duration })),
    failure: failed ? { step: describe(failed), error: failed.metadata.error?.message ?? crash ?? 'failed', screenshot: shot ? join(dir, shot.path) : null } : null,
  };
}

export async function runFlows({ udid, flow, cwd, env = {}, outDir = mkdtempSync(join(tmpdir(), 'rn-sim-mcp-maestro-')) }) {
  const vars = Object.entries(env).flatMap(([key, value]) => ['-e', `${key}=${value}`]);
  const { code, stdout, stderr } = await maestro(['--device', udid, 'test', ...vars, '--test-output-dir', outDir, resolve(cwd, flow)], { cwd });
  // Skip Maestro's boxed Cloud banner and stack frames so the real error survives the cut.
  const lines = `${stdout}\n${stderr}`.split('\n').filter((l) => l.trim() && !/^[│╭╰]|^\s+at /.test(l));
  const crash = lines.find((l) => /Exception|Error:/.test(l))?.replace(/^.*?\.\.\./, '').trim();
  // Maestro writes <outDir>/<run timestamp>/<flow>/commands.json.
  const flows = readdirSync(outDir, { recursive: true })
    .filter((f) => basename(f) === 'commands.json')
    .sort()
    .map((f) => ({ flow: basename(dirname(join(outDir, f))), ...summarize(dirname(join(outDir, f)), crash) }));
  const output = lines.slice(-8).join('\n');
  return { passed: code === 0, outDir, flows, ...(flows.length ? {} : { output }) };
}

const isFlow = (name) => /\.ya?ml$/.test(name) && basename(name) !== 'config.yaml';

function flowFiles(path) {
  if (!statSync(path).isDirectory()) return [path];
  return readdirSync(path, { recursive: true }).filter(isFlow).sort().map((f) => join(path, f));
}

export async function checkFlows(path) {
  const root = statSync(path).isDirectory() ? path : join(path, '..');
  const checked = [];
  // ponytail: one JVM per file, about 10s each; batch through one maestro process if folders get large.
  for (const file of flowFiles(path)) {
    const { code, stdout, stderr } = await maestro(['check-syntax', file]);
    checked.push({ file: relative(root, file), ok: code === 0, ...(code === 0 ? {} : { error: `${stdout}${stderr}`.trim().split('\n').at(-1) }) });
  }
  return checked;
}
