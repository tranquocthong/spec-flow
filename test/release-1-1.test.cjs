/**
 * 1.1.0 — field feedback on 1.0.0:
 *   - negative code facts (`!ref`) checked by the engine
 *   - drift-shipped without a ship record: inferred anchor, warning, review[]
 *   - active feature per branch / worktree; no global mirror in git
 *   - repo order inside a feature (trace-repos --uses / --publish, repo-plan, wave-plan)
 *   - epic contracts and --depends-on
 *
 * Run:  node --test test/release-1-1.test.cjs
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseFacts } = require('../lib/sd-context.cjs');

const ENGINE = path.join(__dirname, '..', 'bin', 'flow-tools.cjs');
let clock = Date.parse('2026-01-01T00:00:00Z');
const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };

function run(args, cwd) {
  let out;
  try { out = execFileSync('node', [ENGINE, ...args], { cwd, encoding: 'utf8', env: GIT_ENV }); }
  catch (e) { if (e.stdout) out = String(e.stdout); else throw e; }
  return JSON.parse(out.trim().split('\n').pop());
}
function git(cwd, ...args) {
  clock += 60_000;
  const d = new Date(clock).toISOString();
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...GIT_ENV, GIT_AUTHOR_DATE: d, GIT_COMMITTER_DATE: d } }).trim();
}
function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-11-'));
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 't@example.com');
  git(dir, 'config', 'user.name', 't');
  git(dir, 'config', 'commit.gpgsign', 'false');
  assert.equal(run(['init-project', '--stack', 'node'], dir).ok, true);
  return dir;
}
function write(dir, rel, text) {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
}
const sdWith = (rows) => [
  '# Solution Design: x', '',
  '## 5. Requirements', '', '### 5.1 Functional Requirements', '',
  '| ID | Requirement | Priority |', '| --- | --- | --- |',
  '| FR-001 | publish status | Must Have |', '| FR-002 | consume status | Must Have |', '',
  '## 6. Architecture Overview', '', '### 6.4 Code Baseline & Facts', '',
  '| ID | Repo | Ref | Fact | Affects |', '| --- | --- | --- | --- | --- |',
  ...rows, '',
  '## 13. Testing Strategy', '', '### 13.2 Test Cases', '',
  '| TC ID | Flow | Test Case | Expected Result | FR | Level |', '| --- | --- | --- | --- | --- | --- |',
  '| TC-001 | a | b | c | FR-001 | unit |', '| TC-002 | a | b | c | FR-002 | unit |', '',
].join('\n');

// ---- negative facts -----------------------------------------------------------

test('parseFacts: `!` marks a negative fact; `repo:` names the repo inline; dotted text is not a path', () => {
  const f = parseFacts(sdWith([
    '| CF-01 | | `!party-ms:event.v1` | nobody publishes to event.v1 | FR-001 |',
    '| CF-02 | wallet-ms | `!src/Applier.java#outbox.save` | applier no longer writes the outbox | FR-002 |',
  ]));
  assert.deepEqual([f[0].negated, f[0].repo, f[0].name, f[0].path], [true, 'party-ms', 'event.v1', null]);
  assert.deepEqual([f[1].negated, f[1].path, f[1].symbol], [true, 'src/Applier.java', 'outbox.save']);
});

test('sd-facts-check: a negative fact holds while absent, fails when present, and goes stale when it appears later', () => {
  const dir = repo();
  write(dir, 'src/publisher.js', 'const topic = "status.event.INSERTED";\n');
  write(dir, 'docs/plan.md', 'publishes to status.event.v1\n'); // prose is not evidence
  git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', 'base');
  write(dir, '.spec-flow/specs/f/SD.md', sdWith([
    '| CF-01 | . | `!status.event.v1` | nobody publishes to event.v1 | FR-001 |',
    '| CF-02 | . | `!src/publisher.js#INSERTED` | publisher no longer uses INSERTED | FR-001 |',
  ]));
  run(['sd-baseline', '--feature', 'f', '--write'], dir);
  let r = run(['sd-facts-check', '--feature', 'f'], dir);
  const by = (id) => r.data.results.find((x) => x.id === id);
  assert.equal(by('CF-01').status, 'holds', 'absent from code; the SD and docs do not count');
  assert.equal(by('CF-02').status, 'false-at-baseline');
  assert.equal(by('CF-02').reason, 'present');
  assert.match(by('CF-02').where, /^src\/publisher\.js:1$/);

  write(dir, 'src/publisher.js', 'const topic = "status.event.v1";\n');
  git(dir, 'commit', '-q', '-am', 'publish v1');
  r = run(['sd-facts-check', '--feature', 'f'], dir);
  assert.equal(r.data.results.find((x) => x.id === 'CF-01').status, 'stale-on-base');
});

// ---- drift-shipped without a ship record ----------------------------------------

test('drift-shipped: no ship.json → inferred anchor, NO_SHIP_RECORD, and a removal inside a surviving file shows in review[]', () => {
  const dir = repo();
  write(dir, 'src/applier.js', 'function apply() {\n  writeOutbox("UPDATED");\n}\n');
  write(dir, '.spec-flow/specs/p1/SD.md', sdWith([]));
  git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', 'base');
  assert.equal(run(['trace-link', '--task', '1', '--feature', 'p1', '--fr', 'FR-001', '--files', 'src/applier.js'], dir).ok, true);
  // Make the link older than the landing commit.
  const fl = path.join(dir, '.spec-flow/specs/p1/file-links.json');
  const store = JSON.parse(fs.readFileSync(fl, 'utf8'));
  store.links.forEach((l) => { l.ts = new Date(clock + 1000).toISOString(); });
  fs.writeFileSync(fl, JSON.stringify(store));
  write(dir, 'src/applier.js', 'function apply() {\n  writeOutbox("UPDATED"); // FR-001\n}\n');
  git(dir, 'commit', '-q', '-am', 'p1 lands');
  write(dir, 'src/applier.js', 'function apply() {\n}\n');
  git(dir, 'commit', '-q', '-am', 'drop outbox write');

  const r = run(['drift-shipped', '--feature', 'p1'], dir);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(r.data.warnings.some((w) => w.startsWith('NO_SHIP_RECORD')), JSON.stringify(r.data.warnings));
  assert.equal(r.data.anchors[0].source, 'first-commit-after-last-trace-link');
  const rv = r.data.review.find((x) => x.fr === 'FR-001');
  assert.ok(rv, 'FR-001 is listed for review');
  assert.match(rv.files[0], /src\/applier\.js \(1 commit\(s\): \w+ \S+ drop outbox write\)/);
  assert.ok(r.data.warnings.some((w) => w.startsWith('CHANGED_SINCE_SHIP')));
});

// ---- active feature per branch / worktree ------------------------------------------

test('git repo: trace-build writes no global mirror; the branch, then the worktree pointer, picks the feature', () => {
  const dir = repo();
  write(dir, '.spec-flow/specs/a/SD.md', sdWith([]));
  write(dir, '.spec-flow/specs/b/SD.md', sdWith([]));
  git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', 'specs');
  assert.equal(run(['trace-build', '--sd', '.spec-flow/specs/a/SD.md', '--feature', 'a'], dir).ok, true);
  const rb = run(['trace-build', '--sd', '.spec-flow/specs/b/SD.md', '--feature', 'b'], dir);
  assert.equal(rb.ok, true);
  assert.equal(fs.existsSync(path.join(dir, '.spec-flow', 'trace.json')), false, 'no global mirror in git');
  assert.match(rb.data.activePointer, /spec-flow-active$/);
  assert.ok(rb.data.warnings.some((w) => w.startsWith('ACTIVE FEATURE SWITCHED (this worktree)')));
  assert.equal(run(['status-report'], dir).data.feature, 'b', 'pointer in this worktree');

  // A second session works on feature a in its own worktree, on feat/a.
  const wt = path.join(path.dirname(dir), `${path.basename(dir)}-wt`);
  git(dir, 'worktree', 'add', '-q', '-b', 'feat/a', wt);
  const sa = run(['status-report'], wt);
  assert.equal(sa.data.feature, 'a');
  assert.equal(sa.data.featureSource, 'branch');
  // Building b again in the main worktree does not move the other session.
  run(['trace-build', '--sd', '.spec-flow/specs/b/SD.md', '--feature', 'b'], dir);
  assert.equal(run(['status-report'], wt).data.feature, 'a');
  run(['state-update', '--feature', 'a'], wt);
  assert.equal(fs.existsSync(path.join(wt, '.spec-flow', 'STATE.md')), false, 'no global STATE.md either');
  assert.equal(run(['status-report'], dir).data.feature, 'b', 'the other worktree is untouched');
});

test('outside git the legacy mirror is kept (config.state.globalMirror defaults to on there)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-11-nogit-'));
  run(['init-project', '--stack', 'node'], dir);
  write(dir, '.spec-flow/specs/a/SD.md', sdWith([]));
  assert.equal(run(['trace-build', '--sd', '.spec-flow/specs/a/SD.md', '--feature', 'a'], dir).ok, true);
  assert.equal(fs.existsSync(path.join(dir, '.spec-flow', 'trace.json')), true);
});

// ---- repo order inside a feature --------------------------------------------------

function multiRepo() {
  const dir = repo();
  for (const r of ['payment-sdk', 'wallet-ms', 'ledger-ms']) fs.mkdirSync(path.join(dir, r));
  const cfgPath = path.join(dir, '.spec-flow', 'config.json');
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  cfg.repos = { 'payment-sdk': 'payment-sdk', 'wallet-ms': 'wallet-ms', 'ledger-ms': 'ledger-ms' };
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
  write(dir, '.spec-flow/specs/p5/SD.md', sdWith([]));
  write(dir, '.taskmaster/tasks/tasks.json', JSON.stringify({ p5: { tasks: [
    { id: 1, title: 'Add field to the SDK (payment-sdk)', status: 'pending', dependencies: [] },
    { id: 2, title: 'Consume field (wallet-ms)', status: 'pending', dependencies: [] },
    { id: 3, title: 'Consume field (ledger-ms)', status: 'pending', dependencies: [] },
  ] } }));
  return dir;
}

test('trace-repos --uses/--publish → repo-plan orders providers first; wave-plan holds consumers until built and published', () => {
  const dir = multiRepo();
  assert.equal(run(['trace-repos', '--feature', 'p5', '--set', 'wallet-ms,ledger-ms,payment-sdk'], dir).ok, true);
  const u = run(['trace-repos', '--feature', 'p5', '--uses', 'wallet-ms:payment-sdk,ledger-ms:payment-sdk'], dir);
  assert.equal(u.ok, true, JSON.stringify(u));
  assert.equal(run(['trace-repos', '--feature', 'p5', '--publish', 'payment-sdk=./gradlew publishToMavenLocal'], dir).ok, true);

  const p = run(['repo-plan', '--feature', 'p5'], dir);
  assert.deepEqual(p.data.order, ['payment-sdk', 'wallet-ms', 'ledger-ms']);
  assert.deepEqual(p.data.waves, [['payment-sdk'], ['wallet-ms', 'ledger-ms']]);
  assert.deepEqual(p.data.byRepo['wallet-ms'].map((t) => t.id), ['2']);
  assert.equal(p.data.publishSteps[0].command, './gradlew publishToMavenLocal');

  let w = run(['wave-plan', '--feature', 'p5', '--max', '5'], dir);
  assert.deepEqual(w.data.ready.map((t) => String(t.id)), ['1']);
  assert.deepEqual(w.data.repoBlocked.map((b) => b.id).sort(), ['2', '3']);

  // SDK task done, but not published yet → still held.
  const tm = path.join(dir, '.taskmaster/tasks/tasks.json');
  const j = JSON.parse(fs.readFileSync(tm, 'utf8'));
  j.p5.tasks[0].status = 'done';
  fs.writeFileSync(tm, JSON.stringify(j));
  w = run(['wave-plan', '--feature', 'p5', '--max', '5'], dir);
  assert.deepEqual(w.data.ready, []);
  assert.match(w.data.repoBlocked[0].waitingOn[0], /artifact not published/);

  assert.equal(run(['repo-publish', '--feature', 'p5', '--repo', 'payment-sdk', '--version', '1.4.0'], dir).ok, true);
  w = run(['wave-plan', '--feature', 'p5', '--max', '5'], dir);
  assert.deepEqual(w.data.ready.map((t) => String(t.id)).sort(), ['2', '3']);

  // Declared contracts survive a trace-build.
  run(['trace-build', '--sd', '.spec-flow/specs/p5/SD.md', '--feature', 'p5'], dir);
  assert.deepEqual(run(['trace-repos', '--feature', 'p5'], dir).data.uses['wallet-ms'], ['payment-sdk']);
  assert.deepEqual(run(['rollout-order', '--feature', 'p5'], dir).data.mergeOrder, ['payment-sdk', 'wallet-ms', 'ledger-ms']);
});

test('trace-repos --uses rejects a repo not in config.repos', () => {
  const dir = multiRepo();
  const r = run(['trace-repos', '--feature', 'p5', '--uses', 'wallet-ms:nope-sdk'], dir);
  assert.equal(r.ok, false);
  assert.match(r.error, /REPO_NOT_CONFIGURED/);
});

// ---- epic contracts -------------------------------------------------------------------

test('epic: --depends-on blocks a phase until its provider ships; a contract breaks when the provider FR code is gone', () => {
  const dir = repo();
  write(dir, 'src/outbox.js', 'function writeUpdated() {}\n');
  write(dir, '.spec-flow/specs/p1/SD.md', sdWith(['| CF-01 | . | `src/outbox.js#writeUpdated` | p1 writes UPDATED | FR-001 |']));
  write(dir, '.spec-flow/specs/p5/SD.md', sdWith([]));
  git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', 'base');
  assert.equal(run(['epic-new', '--name', 're-ekyc'], dir).ok, true);
  assert.equal(run(['epic-attach', '--epic', 're-ekyc', '--feature', 'p1'], dir).ok, true);
  const a = run(['epic-attach', '--epic', 're-ekyc', '--feature', 'p5', '--depends-on', 'p1'], dir);
  assert.equal(a.ok, true, JSON.stringify(a));
  assert.deepEqual(a.data.dependsOn, ['p1']);

  let show = run(['epic-show', '--epic', 're-ekyc'], dir);
  assert.deepEqual(show.data.blocked, [{ feature: 'p5', blockedBy: ['p1'] }]);

  const c = run(['epic-contract', '--epic', 're-ekyc', '--id', 'C-01', '--provider', 'p1', '--consumers', 'p5', '--frs', 'FR-001', '--desc', 'outbox UPDATED on pass'], dir);
  assert.equal(c.ok, true, JSON.stringify(c));
  assert.equal(run(['epic-contracts', '--epic', 're-ekyc', '--check'], dir).data.contracts[0].status, 'pending');

  // p1 ships with evidence.
  run(['trace-link', '--task', '1', '--feature', 'p1', '--fr', 'FR-001', '--files', 'src/outbox.js'], dir);
  run(['sd-baseline', '--feature', 'p1', '--write'], dir);
  fs.writeFileSync(path.join(dir, '.spec-flow/specs/p1/ship.json'), JSON.stringify({ feature: 'p1', shippedAt: 'x', ref: git(dir, 'rev-parse', 'HEAD') }));
  show = run(['epic-show', '--epic', 're-ekyc'], dir);
  assert.deepEqual(show.data.blocked, []);
  assert.deepEqual(show.data.subs.find((s) => s.feature === 'p5').consumes, ['C-01']);
  assert.equal(run(['epic-contracts', '--epic', 're-ekyc', '--check'], dir).data.contracts[0].status, 'holds');

  // A later commit removes the code inside the surviving file.
  write(dir, 'src/outbox.js', 'function other() {}\n');
  git(dir, 'commit', '-q', '-am', 'remove UPDATED');
  const r = run(['epic-contracts', '--epic', 're-ekyc', '--feature', 'p5', '--check'], dir);
  assert.equal(r.data.contracts[0].status, 'broken');
  assert.ok(r.data.warnings.some((w) => w.startsWith('CONTRACT_BROKEN: C-01')));
});

test('epic-depends refuses a cycle and a phase outside the epic', () => {
  const dir = repo();
  write(dir, '.spec-flow/specs/p1/SD.md', sdWith([]));
  write(dir, '.spec-flow/specs/p2/SD.md', sdWith([]));
  run(['epic-new', '--name', 'e'], dir);
  run(['epic-attach', '--epic', 'e', '--feature', 'p1'], dir);
  run(['epic-attach', '--epic', 'e', '--feature', 'p2', '--depends-on', 'p1'], dir);
  assert.match(run(['epic-depends', '--epic', 'e', '--feature', 'p1', '--on', 'p2'], dir).error, /DEPENDS_CYCLE/);
  assert.match(run(['epic-depends', '--epic', 'e', '--feature', 'p1', '--on', 'zz'], dir).error, /NOT_IN_EPIC/);
});

// ---- 1.1.1: drift-shipped attribution and history ------------------------------------

test('drift-shipped: a file linked under a sibling FR is still attributed to every FR of its task (FR-035 case)', () => {
  const dir = repo();
  write(dir, 'src/PassApplier.java', 'class PassApplier {\n  void apply() { outbox.save("UPDATED"); }\n}\n');
  write(dir, '.spec-flow/specs/p1/SD.md', sdWith([]));
  write(dir, '.taskmaster/tasks/tasks.json', JSON.stringify({ p1: { tasks: [
    { id: 7, title: 'Pass applier', details: 'Implements FR-001 and FR-035 (outbox UPDATED on pass).', status: 'done' },
  ] } }));
  git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', 'p1');
  const ship = git(dir, 'rev-parse', 'HEAD');
  // trace-link recorded only the first FR.
  run(['trace-link', '--task', '7', '--feature', 'p1', '--fr', 'FR-001', '--files', 'src/PassApplier.java'], dir);
  fs.writeFileSync(path.join(dir, '.spec-flow/specs/p1/ship.json'), JSON.stringify({ feature: 'p1', shippedAt: 'x', ref: ship }));
  write(dir, 'src/PassApplier.java', 'class PassApplier {\n  void apply() { }\n}\n');
  git(dir, 'commit', '-q', '-am', 'remove UPDATED outbox');

  const r = run(['drift-shipped', '--feature', 'p1', '--fr', 'FR-035'], dir);
  const rv = r.data.review.find((x) => x.fr === 'FR-035');
  assert.ok(rv, JSON.stringify(r.data.review));
  assert.match(rv.files[0], /remove UPDATED outbox/);
  assert.equal(r.data.explain.files[0].via, 'task 7 (task-text)');
});

test('drift-shipped: a commit hidden by a merge that kept the other side is still listed (--full-history)', () => {
  const dir = repo();
  write(dir, 'src/A.java', 'a\nb\nc\n');
  write(dir, '.spec-flow/specs/p1/SD.md', sdWith([]));
  git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', 'base');
  const ship = git(dir, 'rev-parse', 'HEAD');
  run(['trace-link', '--task', '1', '--feature', 'p1', '--fr', 'FR-001', '--files', 'src/A.java'], dir);
  fs.writeFileSync(path.join(dir, '.spec-flow/specs/p1/ship.json'), JSON.stringify({ feature: 'p1', shippedAt: 'x', ref: ship }));
  git(dir, 'checkout', '-q', '-b', 'epic');
  write(dir, 'src/A.java', 'a\nb\nc\nepic\n');
  git(dir, 'commit', '-q', '-am', 'epic squash');
  git(dir, 'checkout', '-q', 'main');
  write(dir, 'src/A.java', 'a\nc\n');
  git(dir, 'commit', '-q', '-am', 'drop b on main');
  // Merge keeping the epic side for this file: TREESAME to the second parent.
  try { git(dir, 'merge', '-q', '--no-ff', '--no-commit', 'epic'); } catch { /* a conflict is fine */ }
  write(dir, 'src/A.java', 'a\nb\nc\nepic\n');
  git(dir, 'add', 'src/A.java');
  git(dir, 'commit', '-q', '-m', 'merge epic');
  const hidden = git(dir, 'log', '--format=%s', `${ship}..HEAD`, '--', 'src/A.java');
  assert.doesNotMatch(hidden, /drop b on main/, 'precondition: default simplification hides it');

  const r = run(['drift-shipped', '--feature', 'p1'], dir);
  const rv = r.data.review.find((x) => x.fr === 'FR-001');
  assert.match(rv.files[0], /drop b on main/);
  assert.match(rv.files[0], /epic squash/);
});

test('rollout-order: an ops step (backfill, flag flip) is kept as a step but never becomes a repo', () => {
  const dir = multiRepo();
  const sd = sdWith([]) + [
    '', '## 14. Rollout', '',
    '| ID | Repo | Change | Flag | Affects |', '| --- | --- | --- | --- | --- |',
    '| RO-01 | payment-sdk | publish | — | FR-001 |',
    '| RO-02 | wallet-ms | consume, flag off | x | FR-002 |',
    '| RO-03 | ops | backfill + flip flag | x | FR-002 |',
    '| RO-04 | ledger-mss | typo repo | — | FR-002 |', '',
  ].join('\n');
  write(dir, '.spec-flow/specs/p5/SD.md', sd);
  const r = run(['rollout-order', '--feature', 'p5'], dir);
  assert.deepEqual(r.data.repos, ['payment-sdk', 'wallet-ms']);
  assert.deepEqual(r.data.mergeOrder, ['payment-sdk', 'wallet-ms']);
  assert.deepEqual(r.data.opsSteps, ['RO-03', 'RO-04']);
  assert.equal(r.data.steps.find((s) => s.id === 'RO-03').kind, 'ops');
  assert.ok(r.data.warnings.some((w) => w.startsWith('ROLLOUT_UNKNOWN_REPO: RO-04')));
  assert.ok(!r.data.warnings.some((w) => w.includes('RO-03')));
});

test('sd-lint: a caller row left unguarded on purpose (cites a risk, or a risk names it) is not CALLER_NO_FR', () => {
  const { lintSd } = require('../lib/sd-context.cjs');
  const base = sdWith([]) + [
    '', '## 11. Caller Matrix', '',
    '| ID | Entry point | Guard | Affects | Notes |', '| --- | --- | --- | --- | --- |',
    '| CM-21 | `admin batch` | none | | accepted, see RK-04 |',
    '| CM-22 | `legacy job` | none | | |',
    '| CM-23 | `cron` | none | | |', '',
    '### 12.6 Known Risks', '',
    '| ID | Risk | Mitigation | Affects |', '| --- | --- | --- | --- |',
    '| RK-04 | admin batch bypasses the guard | ops-only, audited | FR-001 |',
    '| RK-05 | CM-22 stays unguarded until it is retired | retire in Q1 | FR-002 |', '',
  ].join('\n');
  const w = lintSd(base).warnings.join('\n');
  assert.doesNotMatch(w, /CALLER_NO_FR: CM-21/);
  assert.doesNotMatch(w, /CALLER_NO_FR: CM-22/);
  assert.match(w, /CALLER_NO_FR: CM-23/);
});
