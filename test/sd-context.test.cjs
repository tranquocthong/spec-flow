/**
 * sd-context — design context bound to FRs (1.0.0).
 *   - lib/sd-context.cjs: anchors (D / CF / EV / CM / RK / RO / Q / AR), binding, lint
 *   - lib/sd-slice.cjs: the slice carries bound context, not just FR/TC rows
 *   - flow-tools: sd-lint, sd-facts-check, sd-baseline, rollout-order, drift-shipped
 *
 * Run:  node --test test/sd-context.test.cjs
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseAnchors, bindAnchors, lintSd, parseFacts, parseBaseline } = require('../lib/sd-context.cjs');
const { sliceSd } = require('../lib/sd-slice.cjs');

const ENGINE = path.join(__dirname, '..', 'bin', 'flow-tools.cjs');

const SD = [
  '# Solution Design: demo',
  '',
  '## 1. Overview',
  '',
  '### 1.1 Related Artifacts',
  '',
  '| ID | Path | Affects | Why |',
  '| --- | --- | --- | --- |',
  '| AR-01 | `docs/flags.md` | FR-002 | flag naming |',
  '| AR-02 | `docs/global.md` | all | house rules |',
  '',
  '## 5. Requirements',
  '',
  '### 5.1 Functional Requirements',
  '',
  '| ID | Requirement | Priority |',
  '| --- | --- | --- |',
  '| FR-001 | Producer publishes the status event (see D3) | Must Have |',
  '| FR-002 | Consumer stores the status | Must Have |',
  '| FR-003 | Admin endpoint blocks expired documents | Must Have |',
  '',
  '## 6. Architecture Overview',
  '',
  '### 6.3 Decisions',
  '',
  '- **D1: Reason column written by its own UPDATE** — never through save(), because the entity',
  '  is loaded by a hand-listed SELECT.',
  '  Affects: FR-002.',
  '- **D2: All timestamps are UTC** — because services run in two zones. Affects: all.',
  '- **D3: Envelope carries occurredAt** — the producer stamps it at commit.',
  '- **D4: Orphan decision** — nobody is bound to this.',
  '',
  '### 6.4 Code Baseline & Facts',
  '',
  '| Repo | Commit | Ref | Fetched |',
  '| --- | --- | --- | --- |',
  '| . | abc123 | HEAD | 2026-11-29 |',
  '',
  '| ID | Repo | Ref | Fact | Affects |',
  '| --- | --- | --- | --- | --- |',
  '| CF-01 | . | `src/events.js#topicPrefix` | topic = prefix + type | FR-001 |',
  '',
  '## 8. Event Contracts',
  '',
  '| ID | Topic | Key | Producer → Consumer | Affects |',
  '| --- | --- | --- | --- | --- |',
  '| EV-01 | `status.v1` | `customerId` | a → b | FR-001, FR-002 |',
  '',
  '## 11. Caller Matrix',
  '',
  '| ID | Entry point | Guard | Affects |',
  '| --- | --- | --- | --- |',
  '| CM-01 | `POST /admin/x` | blocks expired | FR-003 |',
  '| CM-02 | `nightly job` | blocks expired | |',
  '',
  '## 12. Error Handling',
  '',
  '### 12.6 Known Risks',
  '',
  '| ID | Risk | Mitigation | Affects |',
  '| --- | --- | --- | --- |',
  '| RK-01 | replay overwrites newer state | same transaction + row lock | FR-002 |',
  '',
  '## 13. Testing Strategy',
  '',
  '### 13.2 Test Cases',
  '',
  '| TC ID | Flow | Test Case | Expected Result | FR | Level |',
  '| --- | --- | --- | --- | --- | --- |',
  '| TC-001 | Publish | event shape | envelope | FR-001 | unit |',
  '| TC-002 | Consume | stores | row | FR-002 | it |',
  '| TC-003 | Admin | expired | 409 | FR-003 | slice |',
  '',
  '## 14. Rollout',
  '',
  '| ID | Repo | Change | Flag | Affects |',
  '| --- | --- | --- | --- | --- |',
  '| RO-02 | producer-svc | publish | — | FR-001 |',
  '| RO-01 | consumer-svc | consume, flag off | `x.enabled` | FR-002 |',
  '| RO-03 | consumer-svc | flip flag | `x.enabled` | FR-002 |',
  '',
  '## 15. Open Questions',
  '',
  '| ID | Question | Status | Default | Blocking | Affects | Decision |',
  '| --- | --- | --- | --- | --- | --- | --- |',
  '| Q-01 | Expired by a day or by a second? | Open | by day | no | FR-003 | — |',
  '| Q-02 | Who can override? | Open | — | yes | FR-003 | — |',
  '| Q-03 | Retention? | Resolved | — | no | FR-002 | 90 days |',
  '',
].join('\n');

// ---- parsing ----------------------------------------------------------------

test('parseAnchors: every kind, from tables, list items and continuation lines', () => {
  const items = parseAnchors(SD);
  const ids = items.map((i) => i.id);
  for (const id of ['AR-01', 'AR-02', 'D1', 'D2', 'D3', 'D4', 'CF-01', 'EV-01', 'CM-01', 'CM-02', 'RK-01', 'RO-01', 'RO-02', 'RO-03', 'Q-01', 'Q-02', 'Q-03']) {
    assert.ok(ids.includes(id), `${id} parsed`);
  }
  const d1 = items.find((i) => i.id === 'D1');
  assert.equal(d1.end - d1.start, 3, 'a multi-line decision is one item');
  assert.deepEqual(d1.frs, ['FR-002'], 'Affects on a continuation line binds');
  assert.equal(items.find((i) => i.id === 'D2').all, true);
  assert.equal(items.find((i) => i.id === 'AR-02').all, true, '`all` in the Affects column');
  assert.deepEqual(items.find((i) => i.id === 'EV-01').frs, ['FR-001', 'FR-002']);
});

test('parseAnchors: the bold-paragraph decision form most shipped SDs use', () => {
  const sd = '### 6.3\n\n**D1: Keep names** — no alias. Rationale: wiring. Affects: FR-004.\n\n**D2: Other** — x.\n';
  const items = parseAnchors(sd);
  assert.deepEqual(items.map((i) => i.id), ['D1', 'D2']);
  assert.deepEqual(items[0].frs, ['FR-004']);
});

test('parseAnchors: ids inside fenced code are not anchors', () => {
  const items = parseAnchors('```\n- **D1: not real** — x\n| D2 | y |\n```\n');
  assert.equal(items.length, 0);
});

test('bindAnchors: by FR, by `all`, and by reference from a kept row', () => {
  const items = parseAnchors(SD);
  const ids = (b) => b.map((i) => i.id).sort();
  const b2 = ids(bindAnchors(items, ['FR-002']));
  assert.deepEqual(b2, ['AR-01', 'AR-02', 'D1', 'D2', 'EV-01', 'Q-03', 'RK-01', 'RO-01', 'RO-03'].sort());
  const b1 = ids(bindAnchors(items, ['FR-001'], '| FR-001 | Producer publishes the status event (see D3) |'));
  assert.ok(b1.includes('D3'), 'referenced by the kept FR row');
  assert.ok(b1.includes('CF-01') && b1.includes('EV-01') && b1.includes('RO-02'));
  assert.ok(!b1.includes('D1') && !b1.includes('D4'));
});

// ---- the slice ----------------------------------------------------------------

test('sliceSd: an FR-by-FR task now receives the decisions, risks, contracts and artifacts bound to it', () => {
  const s = sliceSd(SD, ['FR-002']);
  const md = s.markdown;
  assert.match(md, /D1: Reason column written by its own UPDATE/);
  assert.match(md, /is loaded by a hand-listed SELECT/, 'the whole multi-line decision, not one line of it');
  assert.match(md, /D2: All timestamps are UTC/, '`Affects: all` reaches every task');
  assert.match(md, /RK-01 \| replay overwrites newer state/);
  assert.match(md, /EV-01 \| `status.v1`/);
  assert.match(md, /RO-01 \| consumer-svc/);
  assert.doesNotMatch(md, /D4: Orphan/);
  assert.doesNotMatch(md, /CM-01/);
  assert.deepEqual(s.artifacts.map((a) => a.path).sort(), ['docs/flags.md', 'docs/global.md']);
  assert.deepEqual(s.bound.decision, ['D1', 'D2']);
});

test('sliceSd: a chore task with no FR still gets the `all` decisions', () => {
  const s = sliceSd(SD, []);
  assert.match(s.markdown, /D2: All timestamps are UTC/);
  assert.doesNotMatch(s.markdown, /D1:/);
});

test('sliceSd: open-question defaults reach the task they affect', () => {
  const md = sliceSd(SD, ['FR-003']).markdown;
  assert.match(md, /Q-01 \| Expired by a day or by a second\? \| Open \| by day/);
  assert.match(md, /CM-01 \| `POST \/admin\/x`/);
});

// ---- lint ---------------------------------------------------------------------

test('lintSd: blocking open question is a blocker; unbound / untested context is a warning', () => {
  const r = lintSd(SD);
  assert.equal(r.blockers.length, 1);
  assert.match(r.blockers[0], /^BLOCKING_QUESTION: Q-02/);
  const w = r.warnings.join('\n');
  assert.match(w, /UNANCHORED_DECISION: D4/);
  assert.doesNotMatch(w, /UNANCHORED_DECISION: D3/, 'D3 is referenced by the FR-001 row, so it reaches that executor');
  assert.match(w, /CALLER_NO_FR: CM-02/);
  assert.doesNotMatch(w, /EVENT_NO_IT_TC/, 'FR-002 has an it TC');
  assert.doesNotMatch(w, /QUESTION_NO_DEFAULT: Q-01/);
});

test('lintSd: an event contract whose FRs have no `it` TC is flagged', () => {
  const sd = SD.replace('| TC-002 | Consume | stores | row | FR-002 | it |', '| TC-002 | Consume | stores | row | FR-002 | unit |');
  assert.match(lintSd(sd).warnings.join('\n'), /EVENT_NO_IT_TC: EV-01/);
});

test('lintSd: an undefined anchor reference is DANGLING; an open blocking design-review finding blocks', () => {
  const sd = SD.replace('(see D3)', '(see D3, D9)');
  assert.match(lintSd(sd).warnings.join('\n'), /DANGLING_ANCHOR: D9/);
  const dr = '| ID | Repo | Class | Verdict | Finding | Evidence | Blocking | Affects | Status |\n| --- | --- | --- | --- | --- | --- | --- | --- | --- |\n| DR-01 | a | facts | false-fact | x | y | yes | FR-001 | open |\n| DR-02 | a | ordering | risk | x | y | yes | FR-001 | resolved |\n';
  const r = lintSd(SD, { designReview: dr });
  assert.ok(r.blockers.some((b) => b.startsWith('BLOCKING_REVIEW_FINDING: DR-01')));
  assert.ok(!r.blockers.some((b) => b.includes('DR-02')));
});

test('lintSd: an SD without anchors (pre-1.0.0) has no blockers and no new warnings', () => {
  const legacy = SD.split('## 1. Overview')[0] + SD.slice(SD.indexOf('## 5. Requirements'), SD.indexOf('## 6. Architecture'));
  const r = lintSd(legacy);
  assert.deepEqual(r.blockers, []);
  assert.deepEqual(r.warnings, []);
});

test('parseFacts / parseBaseline', () => {
  const f = parseFacts(SD);
  assert.equal(f.length, 1);
  assert.equal(f[0].path, 'src/events.js');
  assert.equal(f[0].symbol, 'topicPrefix');
  const b = parseBaseline(SD);
  assert.deepEqual(b.rows.map((r) => [r.repo, r.commit]), [['.', 'abc123']]);
});

// ---- commands -------------------------------------------------------------------

function run(args, cwd) {
  let out;
  try { out = execFileSync('node', [ENGINE, ...args], { cwd, encoding: 'utf8' }); }
  catch (e) { if (e.stdout) out = String(e.stdout); else throw e; }
  return JSON.parse(out.trim().split('\n').pop());
}
const sh = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function seedRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-sd-context-'));
  sh(dir, 'init', '-q', '-b', 'main');
  sh(dir, 'config', 'user.email', 't@example.com');
  sh(dir, 'config', 'user.name', 't');
  assert.equal(run(['init-project', '--stack', 'node'], dir).ok, true);
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'src', 'events.js'), 'const topicPrefix = "status.";\nmodule.exports = { topicPrefix };\n');
  fs.mkdirSync(path.join(dir, 'docs'));
  fs.writeFileSync(path.join(dir, 'docs', 'flags.md'), '# flags\n');
  sh(dir, 'add', '-A');
  sh(dir, 'commit', '-q', '-m', 'base');
  const sdDir = path.join(dir, '.spec-flow', 'specs', 'demo');
  fs.mkdirSync(sdDir, { recursive: true });
  // No baseline row yet: sd-baseline writes it.
  fs.writeFileSync(path.join(sdDir, 'SD.md'), SD.replace('| . | abc123 | HEAD | 2026-11-29 |\n', '').replace(/\| Repo \| Commit \| Ref \| Fetched \|\n\| --- \| --- \| --- \| --- \|\n\n/, ''));
  return { dir, sdPath: path.join(sdDir, 'SD.md') };
}

test('sd-baseline --write records the commit; sd-facts-check holds, then goes stale when the base branch moves', () => {
  const { dir, sdPath } = seedRepo();
  const head = sh(dir, 'rev-parse', 'HEAD');
  const b = run(['sd-baseline', '--feature', 'demo', '--write'], dir);
  assert.equal(b.ok, true, JSON.stringify(b));
  assert.equal(b.data.written, true);
  assert.equal(b.data.rows[0].commit, head.slice(0, 12));
  assert.match(fs.readFileSync(sdPath, 'utf8'), new RegExp(`\\| \\. \\| ${head.slice(0, 12)} \\|`));

  let r = run(['sd-facts-check', '--feature', 'demo'], dir);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.data.clean, true, JSON.stringify(r.data.results));
  assert.match(r.data.results[0].where, /^src\/events\.js:1$/);

  // main moves on: the symbol is renamed.
  fs.writeFileSync(path.join(dir, 'src', 'events.js'), 'const prefix = "status.";\nmodule.exports = { prefix };\n');
  sh(dir, 'commit', '-q', '-am', 'rename');
  r = run(['sd-facts-check', '--feature', 'demo'], dir);
  assert.equal(r.data.clean, false);
  assert.equal(r.data.problems[0].status, 'stale-on-base');
  assert.ok(r.data.warnings.some((w) => w.startsWith('BASELINE_BEHIND')));

  const doc = run(['doctor', '--feature', 'demo'], dir);
  const checks = doc.data.checks || doc.data;
  assert.ok(checks.find((c) => c.name === 'sd-baseline' && c.status === 'warn'), 'doctor flags the moved baseline');
});

test('sd-facts-check: a fact that was never true is false-at-baseline', () => {
  const { dir, sdPath } = seedRepo();
  fs.writeFileSync(sdPath, fs.readFileSync(sdPath, 'utf8').replace('src/events.js#topicPrefix', 'src/events.js#envelopeOccurredAt'));
  run(['sd-baseline', '--feature', 'demo', '--write'], dir);
  const r = run(['sd-facts-check', '--feature', 'demo'], dir);
  assert.equal(r.data.problems[0].status, 'false-at-baseline');
  assert.equal(r.data.problems[0].reason, 'symbol-missing');
});

test('sd-lint: ready=false with the blocking question; resolving it opens the gate', () => {
  const { dir, sdPath } = seedRepo();
  let r = run(['sd-lint', '--feature', 'demo'], dir);
  assert.equal(r.data.ready, false);
  assert.ok(r.data.blockers.some((b) => b.startsWith('BLOCKING_QUESTION: Q-02')));
  assert.ok(r.data.warnings.some((w) => w.startsWith('ARTIFACT_MISSING: AR-02')), 'docs/global.md does not exist');
  fs.writeFileSync(sdPath, fs.readFileSync(sdPath, 'utf8').replace('| Q-02 | Who can override? | Open | — | yes |', '| Q-02 | Who can override? | Resolved | — | yes |'));
  r = run(['sd-lint', '--feature', 'demo'], dir);
  assert.equal(r.data.ready, true, JSON.stringify(r.data.blockers));
});

test('sd-slice (command): bound context in data.bound and a "Read before coding" list', () => {
  const { dir } = seedRepo();
  const tmDir = path.join(dir, '.taskmaster', 'tasks');
  fs.mkdirSync(tmDir, { recursive: true });
  fs.writeFileSync(path.join(tmDir, 'tasks.json'), JSON.stringify({ demo: { tasks: [{ id: 1, title: 'Consumer', details: 'FR-002', status: 'pending' }] } }));
  const r = run(['sd-slice', '--feature', 'demo', '--task', '1'], dir);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.data.bound.decision, ['D1', 'D2']);
  assert.match(r.data.markdown, /## Read before coding/);
  assert.match(r.data.markdown, /AR-01: `docs\/flags\.md`\n/);
  assert.match(r.data.markdown, /AR-02: `docs\/global\.md` \(NOT FOUND/);
  assert.match(r.data.markdown, /Bound design context is included/);
});

test('rollout-order: steps sorted by id, repos in first-step order', () => {
  const { dir } = seedRepo();
  const r = run(['rollout-order', '--feature', 'demo'], dir);
  assert.deepEqual(r.data.steps.map((s) => s.id), ['RO-01', 'RO-02', 'RO-03']);
  assert.deepEqual(r.data.repos, ['consumer-svc', 'producer-svc']);
  assert.equal(r.data.steps[0].flag, 'x.enabled');
});

test('drift-shipped: a file an FR was built in that is gone from the base branch is drift', () => {
  const { dir } = seedRepo();
  run(['sd-baseline', '--feature', 'demo', '--write'], dir);
  assert.equal(run(['trace-link', '--task', '1', '--feature', 'demo', '--fr', 'FR-001', '--files', 'src/events.js'], dir).ok, true);
  fs.writeFileSync(path.join(dir, '.spec-flow', 'specs', 'demo', 'ship.json'), JSON.stringify({ feature: 'demo', shippedAt: 'x', ref: sh(dir, 'rev-parse', 'HEAD') }));
  let r = run(['drift-shipped', '--feature', 'demo'], dir);
  assert.equal(r.data.clean, true, JSON.stringify(r.data));

  sh(dir, 'rm', '-q', 'src/events.js');
  sh(dir, 'commit', '-q', '-m', 'drop events');
  r = run(['drift-shipped', '--feature', 'demo'], dir);
  assert.equal(r.data.clean, false);
  assert.ok(r.data.drift.some((d) => d.type === 'file-gone' && d.fr === 'FR-001'));
  assert.ok(r.data.drift.some((d) => d.type === 'fact-gone' && d.fact === 'CF-01'));
});
