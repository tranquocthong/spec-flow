/**
 * Tests for hooks/sd-drift-detect.sh — the PreToolUse advisory that warns when the
 * file you are editing is linked to an untested FR or a review/blocked task.
 *
 * The hook used to read only the global .spec-flow/trace.json, which is an
 * active-feature MIRROR: with two features in play it graded whichever one another
 * session built last, so an edit inside feature A matched nothing while A's trace
 * sat right there on disk. It now scans every specs/<feature>/trace.json.
 *
 * Contract under test stays: advisory only — always exit 0, warnings on stderr.
 *
 * Run:  node --test test/sd-drift-hook.test.cjs
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HOOK = path.join(__dirname, '..', 'hooks', 'sd-drift-detect.sh');

function tmpProject() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sf-drifthook-'));
}

/** Write a per-feature trace linking `file` to an FR that has no test case. */
function writeFeatureTrace(dir, feature, file, frId) {
  const d = path.join(dir, '.spec-flow', 'specs', feature);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'trace.json'), JSON.stringify({
    feature,
    nodes: { fr: [{ id: frId, text: `requirement for ${feature}` }], tasks: [] },
    links: [{ type: 'fr-file', from: frId, to: file }],   // no fr-tc → drift signal
  }));
}

/** Run the hook for an Edit of `file`; return { code, stderr }. */
function runHook(dir, file) {
  const ev = JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: file } });
  const r = spawnSync('bash', [HOOK], { cwd: dir, input: ev, encoding: 'utf8' });
  return { code: r.status, stderr: (r.stderr || '') + (r.stdout || '') };
}

test('warns for the feature that owns the file even when the mirror points elsewhere', () => {
  const dir = tmpProject();
  writeFeatureTrace(dir, 'alpha', 'src/Alpha.java', 'FR-001');
  writeFeatureTrace(dir, 'beta', 'src/Beta.java', 'FR-002');
  // A concurrent session left the shared mirror pointing at beta.
  fs.writeFileSync(path.join(dir, '.spec-flow', 'trace.json'),
    fs.readFileSync(path.join(dir, '.spec-flow', 'specs', 'beta', 'trace.json')));

  const r = runHook(dir, 'src/Alpha.java');
  assert.equal(r.code, 0, 'hook is advisory — always exit 0');
  assert.match(r.stderr, /FR-001/, "alpha's FR is found despite the mirror holding beta");
  assert.match(r.stderr, /alpha/, 'the owning feature is named in the warning');
  assert.doesNotMatch(r.stderr, /FR-002/, "beta's FR must not colour an alpha edit");
});

test('stays silent for a file no feature trace links', () => {
  const dir = tmpProject();
  writeFeatureTrace(dir, 'alpha', 'src/Alpha.java', 'FR-001');
  const r = runHook(dir, 'src/Unrelated.java');
  assert.equal(r.code, 0);
  assert.equal(r.stderr.trim(), '', 'untracked file → no noise');
});

test('falls back to the global mirror for a project with no per-feature traces', () => {
  const dir = tmpProject();
  fs.mkdirSync(path.join(dir, '.spec-flow'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.spec-flow', 'trace.json'), JSON.stringify({
    feature: 'legacy',
    nodes: { fr: [{ id: 'FR-009', text: 'legacy requirement' }], tasks: [] },
    links: [{ type: 'fr-file', from: 'FR-009', to: 'src/Legacy.java' }],
  }));
  const r = runHook(dir, 'src/Legacy.java');
  assert.equal(r.code, 0);
  assert.match(r.stderr, /FR-009/, 'pre-per-feature projects keep working');
});

// trace-build persists only SD-derived links; trace-link writes file-links.json and
// task status lives in tasks.json. The hook read raw trace.json, so after
// 3cd5c4e it matched no implemented file at all. These cases use the real shape.
const FLOW = path.join(__dirname, '..', 'bin', 'flow-tools.cjs');
function flow(dir, args) {
  const r = spawnSync(process.execPath, [FLOW, ...args], { cwd: dir, encoding: 'utf8', env: { ...process.env, CLAUDECODE: '' } });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  return JSON.parse(r.stdout);
}
function persistedTrace(dir, feature, frs, tcLinks = []) {
  const d = path.join(dir, '.spec-flow', 'specs', feature);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'trace.json'), JSON.stringify({
    feature, nodes: { fr: frs.map(id => ({ id, text: `requirement ${id}` })), tc: [] }, links: tcLinks,
  }));
}

test('finds a file recorded by trace-link (file-links.json), not only links inside trace.json', () => {
  const dir = tmpProject();
  flow(dir, ['init-project', '--stack', 'node']);
  persistedTrace(dir, 'alpha', ['FR-001']);              // FR-001 has no TC
  flow(dir, ['trace-link', '--feature', 'alpha', '--task', '1', '--fr', 'FR-001', '--files', 'src/a.js']);
  const r = runHook(dir, 'src/a.js');
  assert.equal(r.code, 0);
  assert.match(r.stderr, /FR-001/, 'trace-link evidence must reach the hook');
  assert.match(r.stderr, /no linked test cases/);
});

test('warns for a task in review using its status from tasks.json', () => {
  const dir = tmpProject();
  flow(dir, ['init-project', '--stack', 'node']);
  persistedTrace(dir, 'alpha', ['FR-001'], [{ type: 'fr-tc', from: 'FR-001', to: 'TC-001' }]);
  const task = flow(dir, ['task-add', '--tag', 'alpha', '--title', 'Build A']).data.id;
  flow(dir, ['task-set-status', '--tag', 'alpha', '--id', String(task), '--status', 'review']);
  flow(dir, ['trace-link', '--feature', 'alpha', '--task', String(task), '--fr', 'FR-001', '--files', 'src/a.js']);
  const r = runHook(dir, 'src/a.js');
  assert.equal(r.code, 0);
  assert.match(r.stderr, new RegExp(`task #${task} "Build A" \\[review\\]`));
});

test('no .spec-flow directory → silent, exit 0', () => {
  const dir = tmpProject();
  const r = runHook(dir, 'src/Anything.java');
  assert.equal(r.code, 0);
  assert.equal(r.stderr.trim(), '');
});
