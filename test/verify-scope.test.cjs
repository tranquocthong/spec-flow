/**
 * verify-code scoping on a multi-repo hub (1.1.3).
 *
 * Field report: a phase over five declared repos ran the FULL suite in every repo on
 * every task close. Causes: (1) `--task` scoped tests only in the repo holding the
 * task's files and fell back to the full suite in the other declared repos;
 * (2) `--repos ""` (an empty shell variable) and `--repo` (singular) were silently
 * ignored, falling back to every declared repo; (3) root-relative `--files` paths
 * fit no repo and fell back to the full suite everywhere.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ENGINE = path.join(__dirname, '..', 'bin', 'flow-tools.cjs');
function run(args, cwd) {
  let out;
  try { out = execFileSync('node', [ENGINE, ...args], { cwd, encoding: 'utf8' }); }
  catch (e) { if (e.stdout) out = String(e.stdout); else throw e; }
  return JSON.parse(out.trim().split('\n').pop());
}
const CAPTURE = `bash -c 'printf "%s\\n" "$@" > CMDLINE.txt' _`;
const ran = (dir) => fs.existsSync(path.join(dir, 'CMDLINE.txt'));
const cmdline = (dir) => fs.readFileSync(path.join(dir, 'CMDLINE.txt'), 'utf8').split('\n').filter(Boolean);

/** hub + svc-a/b/c, all declared for feature demo; task 9 touched svc-b only. */
function hub3() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-vscope-'));
  const hub = path.join(root, 'hub');
  for (const s of ['svc-a', 'svc-b', 'svc-c']) fs.mkdirSync(path.join(root, s, 'src', 'test', 'java', 'z'), { recursive: true });
  fs.writeFileSync(path.join(root, 'svc-b', 'src', 'test', 'java', 'z', 'ZTest.java'), 'class ZTest {}\n');
  fs.mkdirSync(hub, { recursive: true });
  assert.equal(run(['init-project', '--stack', 'java-spring', '--repos', 'svc-a=../svc-a,svc-b=../svc-b,svc-c=../svc-c'], hub).ok, true);
  const cfgPath = path.join(hub, '.spec-flow', 'config.json');
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  cfg.verify.testCommand = CAPTURE;
  cfg.verify.coverageThreshold = null; cfg.verify.forbiddenPatterns = []; cfg.verify.secretScan = false;
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
  assert.equal(run(['trace-repos', '--feature', 'demo', '--set', 'svc-a,svc-b,svc-c'], hub).ok, true);
  run(['trace-link', '--task', '9', '--feature', 'demo', '--fr', 'FR-001', '--repo', 'svc-b', '--files', 'src/test/java/z/ZTest.java'], hub);
  const dir = (s) => path.join(root, s);
  return { hub, dir };
}

test('--task on declared repos: only the task\'s repo runs tests; the others are skipped, not full-suite', () => {
  const { hub, dir } = hub3();
  const r = run(['verify-code', '--feature', 'demo', '--task', '9'], hub);
  assert.equal(r.ok, true);
  assert.deepEqual(r.data.repos, ['svc-a', 'svc-b', 'svc-c'], 'declared repos still scanned for static checks');
  assert.deepEqual(cmdline(dir('svc-b')), ['--tests', 'z.ZTest']);
  assert.equal(ran(dir('svc-a')), false, 'svc-a full suite must not run');
  assert.equal(ran(dir('svc-c')), false, 'svc-c full suite must not run');
  assert.deepEqual(r.data.testsSkippedRepos, ['svc-a', 'svc-c']);
  assert.equal(r.data.gate, 'pass');
  assert.equal(r.data.checks.find((c) => c.name === '[svc-a] tests').status, 'skipped');
});

test('no --task/--files: close-out still runs the full suite in every declared repo', () => {
  const { hub, dir } = hub3();
  const r = run(['verify-code', '--feature', 'demo'], hub);
  assert.equal(r.ok, true);
  for (const s of ['svc-a', 'svc-b', 'svc-c']) assert.deepEqual(cmdline(dir(s)), [], `${s} full suite runs`);
  assert.equal(r.data.testsSkippedRepos, undefined);
});

test('--repos "" (empty shell variable) is an error, not "every declared repo"', () => {
  const { hub, dir } = hub3();
  const r = run(['verify-code', '--feature', 'demo', '--repos', ''], hub);
  assert.equal(r.ok, false);
  assert.match(r.error, /EMPTY_REPOS/);
  for (const s of ['svc-a', 'svc-b', 'svc-c']) assert.equal(ran(dir(s)), false);
});

test('--repos with an unknown name is an error; a space-separated list is accepted', () => {
  const { hub, dir } = hub3();
  const bad = run(['verify-code', '--feature', 'demo', '--repos', 'svc-x'], hub);
  assert.equal(bad.ok, false);
  assert.match(bad.error, /REPO_NOT_CONFIGURED: --repos \[svc-x\].*known: svc-a, svc-b, svc-c/);
  const sp = run(['verify-code', '--feature', 'demo', '--repos', 'svc-a svc-c'], hub);
  assert.equal(sp.ok, true);
  assert.deepEqual(sp.data.repos, ['svc-a', 'svc-c']);
  assert.equal(ran(dir('svc-b')), false);
});

test('--repo (singular) is refused with a hint; other unknown flags warn', () => {
  const { hub, dir } = hub3();
  const r = run(['verify-code', '--feature', 'demo', '--repo', 'svc-b'], hub);
  assert.equal(r.ok, false);
  assert.match(r.error, /UNKNOWN_FLAG: --repo .*did you mean --repos/);
  for (const s of ['svc-a', 'svc-b', 'svc-c']) assert.equal(ran(dir(s)), false);
  const w = run(['verify-code', '--feature', 'demo', '--task', '9', '--verbose'], hub);
  assert.equal(w.ok, true);
  assert.ok(w.data.scopeWarnings.some((x) => /UNKNOWN_FLAG: --verbose/.test(x)));
});

test('--files with root-relative paths: placed in the one repo where the file exists', () => {
  const { hub, dir } = hub3();
  const r = run(['verify-code', '--feature', 'demo', '--files', 'src/test/java/z/ZTest.java'], hub);
  assert.equal(r.ok, true);
  assert.deepEqual(cmdline(dir('svc-b')), ['--tests', 'z.ZTest']);
  assert.equal(ran(dir('svc-a')), false);
  assert.equal(ran(dir('svc-c')), false);
});

test('--files placed by --repos when one repo is named, by absolute path otherwise; unplaceable is an error', () => {
  const { hub, dir } = hub3();
  const one = run(['verify-code', '--repos', 'svc-c', '--files', 'src/test/java/z/NewTest.java'], hub);
  assert.equal(one.ok, true);
  assert.deepEqual(cmdline(dir('svc-c')), ['--tests', 'z.NewTest']);
  fs.rmSync(path.join(dir('svc-c'), 'CMDLINE.txt'));
  const abs = run(['verify-code', '--feature', 'demo', '--files', path.join(dir('svc-a'), 'src/test/java/z/ATest.java')], hub);
  assert.equal(abs.ok, true);
  assert.deepEqual(cmdline(dir('svc-a')), ['--tests', 'z.ATest']);
  assert.equal(ran(dir('svc-c')), false);
  const none = run(['verify-code', '--feature', 'demo', '--files', 'src/test/java/z/Nowhere.java'], hub);
  assert.equal(none.ok, false);
  assert.match(none.error, /FILES_REPO_UNKNOWN: .*Nowhere\.java/);
});
