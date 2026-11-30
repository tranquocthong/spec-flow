/**
 * verify.cjs — the verification gate commands: verify-collect (consume the
 * checklist runner's JSON into VERIFICATION truths) and verify-code (the
 * automated quality gate: tests, coverage, forbidden patterns, secret scan).
 * Extracted from bin/flow-tools.cjs; behaviour and CLI contract are unchanged.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const {
  PATHS, SKIP_SCAN_DIRS, TODO, ok, err, readJsonSafe, readTrace, resolveActiveFeature,
  resolveRepos, resolveRepoVerify, fileLinksPathFor, ensureDir, mdCell,
} = require('./core.cjs');
const { evaluateRules } = require('./code-rules.cjs');

// config.verify.closeoutSuite: "ci" delegates the full-suite close-out to CI; "local",
// absent, or any other value is the default local behavior.
const closeoutSuiteOf = (cfg) => (cfg && cfg.verify && cfg.verify.closeoutSuite) === 'ci' ? 'ci' : 'local';

// Per-suite / per-evidence counts for VERIFICATION.md's `## Summary`, built from the
// runner's optional `tests` array ({id, suite, suiteName, status, evidence}).
// The passed/failed/notVerified lists stay authoritative for STATUS: a test's own
// `status` is used only when its id is in none of them, and an id that appears in a
// list but not in `tests` is still counted (suite unknown) — so a disagreement is
// visible in the table and in `mismatches`, never a crash and never a silent drop.
// Returns null when `tests` is absent, which keeps the old output byte-for-byte.
const UNKNOWN_SUITE = '(no suite)';
const UNLABELLED = '(unlabelled)';
function buildSummary(tests, passed, failed, notVerified) {
  if (!Array.isArray(tests)) return null;
  const listStatus = new Map();
  for (const id of passed) listStatus.set(id, 'passed');
  for (const f of failed) listStatus.set(f.id, 'failed');
  for (const n of notVerified) listStatus.set(n.id, 'not_verified');
  const normStatus = (s) => {
    const v = String(s || '').toLowerCase().replace(/[\s-]+/g, '_');
    return v === 'passed' || v === 'failed' || v === 'not_verified' ? v : null;
  };

  // De-duplicate by id (a merged last-result.json can repeat an id; last row wins).
  const rows = new Map();
  for (const t of tests) {
    if (!t || typeof t !== 'object' || t.id == null) continue;
    const id = String(t.id);
    const evidence = t.evidence == null || String(t.evidence).trim() === '' ? null : String(t.evidence).trim();
    rows.set(id, {
      id,
      suite: t.suite == null || String(t.suite).trim() === '' ? null : String(t.suite),
      suiteName: t.suiteName == null || String(t.suiteName).trim() === '' ? null : String(t.suiteName),
      ownStatus: normStatus(t.status),
      evidence,
    });
  }
  const mismatches = [];
  for (const r of rows.values()) {
    const fromList = listStatus.get(r.id);
    if (fromList) {
      if (r.ownStatus && r.ownStatus !== fromList) mismatches.push({ id: r.id, issue: `tests says ${r.ownStatus}, result lists say ${fromList}` });
      r.status = fromList;
    } else {
      mismatches.push({ id: r.id, issue: 'in tests but in none of passed/failed/notVerified' });
      r.status = r.ownStatus || 'not_verified';
    }
  }
  for (const [id, status] of listStatus) {
    if (rows.has(id)) continue;
    mismatches.push({ id, issue: `in ${status === 'not_verified' ? 'notVerified' : status} but missing from tests` });
    rows.set(id, { id, suite: null, suiteName: null, ownStatus: null, evidence: null, status });
  }

  const blank = () => ({ passed: 0, failed: 0, notVerified: 0, total: 0 });
  const bump = (c, status) => {
    if (status === 'passed') c.passed++;
    else if (status === 'failed') c.failed++;
    else c.notVerified++;
    c.total++;
  };
  const bySuiteMap = new Map();
  const byEvidenceMap = new Map();
  const total = blank();
  for (const r of rows.values()) {
    const suiteKey = r.suite || UNKNOWN_SUITE;
    if (!bySuiteMap.has(suiteKey)) {
      bySuiteMap.set(suiteKey, { suite: r.suite, suiteName: r.suiteName,
        label: r.suite ? (r.suiteName ? `${r.suite} — ${r.suiteName}` : r.suite) : UNKNOWN_SUITE, ...blank() });
    }
    const s = bySuiteMap.get(suiteKey);
    if (!s.suiteName && r.suiteName && r.suite) { s.suiteName = r.suiteName; s.label = `${r.suite} — ${r.suiteName}`; }
    bump(s, r.status);
    const evKey = r.evidence || UNLABELLED;
    if (!byEvidenceMap.has(evKey)) byEvidenceMap.set(evKey, { evidence: r.evidence, label: evKey, ...blank() });
    bump(byEvidenceMap.get(evKey), r.status);
    bump(total, r.status);
  }
  const labelled = [...rows.values()].some(r => r.evidence !== null);
  return {
    bySuite: [...bySuiteMap.values()],
    byEvidence: labelled ? [...byEvidenceMap.values()] : null,
    total,
    mismatches,
  };
}

function summaryTable(firstHeader, groups, total) {
  const row = (label, c) => `| ${label} | ${c.passed} | ${c.failed} | ${c.notVerified} | ${c.total} |`;
  return [
    `| ${firstHeader} | Passed | Failed | Not verified | Total |`,
    '| --- | ---: | ---: | ---: | ---: |',
    ...groups.map(g => row(mdCell(g.label), g)),
    row('**Total**', total),
  ];
}

function summaryLines(summary) {
  if (!summary) return [];
  const out = ['', '## Summary', '', '### By suite', '', ...summaryTable('Suite', summary.bySuite, summary.total)];
  if (summary.byEvidence) out.push('', '### By evidence', '', ...summaryTable('Evidence', summary.byEvidence, summary.total));
  if (summary.mismatches.length) {
    out.push('', `> ${summary.mismatches.length} test id(s) disagree between \`tests\` and the passed/failed/notVerified lists;`
      + ' the lists decided their status: '
      + summary.mismatches.map(m => `${m.id} (${m.issue})`).join('; ') + '.');
  }
  return out;
}

module.exports = {
  // -----------------------------------------------------------------------
  // verify-collect  --results <file>
  // Consume the runner's JSON result and produce truths[] for VERIFICATION.md.
  // The runner (run-checklist.sh --json) emits a final line:
  //   {"passed":["TC-001",...],"failed":[{"id":"TC-002","reason":"..."}],
  //    "notVerified":[{"id":"TC-003","reason":"..."}]}
  // Accepts a whole-file JSON object too. Run the runner with --json.
  // -----------------------------------------------------------------------
  'verify-collect'(args) {
    const resultsArg = args.results;
    if (!resultsArg) return err('MISSING_ARG: --results <file-or-inline-json>');
    const feature = args.feature;
    if (!feature) return err('MISSING_ARG: --feature <f> — VERIFICATION.md is written per-feature (specs/<feature>/VERIFICATION.md); never inferred from the active-feature mirror, which a concurrent session can point elsewhere.');

    const looksLikeResults = (o) => o && typeof o === 'object' && !Array.isArray(o) && (o.passed || o.failed);

    // Accept the JSON result line INLINE as the arg value, not only a file path —
    // commands/manual-test.md's own worked example passes
    // `--results <json-result-line>` directly (the runner's final --json line),
    // which the file-only contract rejected as NOT_FOUND (a JSON blob is never an
    // existing path).
    let raw = resultsArg;
    let data = null;
    if (String(resultsArg).trim().startsWith('{')) {
      try { const o = JSON.parse(resultsArg); if (looksLikeResults(o)) data = o; } catch {}
    }
    if (!data) {
      if (!fs.existsSync(resultsArg)) {
        return err(`NOT_FOUND: ${resultsArg} — pass either a file containing the runner's JSON output, or the JSON result line itself (starting with "{").`);
      }
      try { raw = fs.readFileSync(resultsArg, 'utf8'); } catch (e) { return err(`READ_FAILED: ${e.message}`); }
      // Whole-file JSON, else the last line that parses as a results object (the
      // runner prints its human summary first, then a final JSON line under --json).
      data = readJsonSafe(resultsArg, null);
      if (!looksLikeResults(data)) {
        data = null;
        const lines = raw.split(/\r?\n/);
        for (let i = lines.length - 1; i >= 0; i--) {
          const t = lines[i].trim();
          if (!t.startsWith('{')) continue;
          try { const o = JSON.parse(t); if (looksLikeResults(o)) { data = o; break; } } catch {}
        }
      }
    }
    if (!data) {
      return err('NO_JSON_RESULTS: no {passed,failed} JSON found — run the checklist with `run-checklist.sh ... --json` so the runner emits a machine-readable result line, then pass that file (or the line itself) to --results.');
    }

    const passed = (data.passed || []).map(String);
    const failed = (data.failed || []).map(f =>
      typeof f === 'string' ? { id: f, reason: 'unknown' } : { id: String(f.id || f), reason: String(f.reason || 'unknown') });

    // Tests the runner selected but could not execute (no request, no assertion,
    // no executing setup step). They are NOT evidence of anything, so they never
    // become a `verified` truth, and their presence holds the status at
    // `incomplete` — deliberately NOT `verified-adhoc`, which flow-tools'
    // VERIFIED_STATUS_RE accepts as shippable because it asserts a human DID
    // verify out of loop. Here nobody has yet. `incomplete` matches no gate, so
    // the ship guard stays shut until a human runs those cases, records the
    // evidence, and sets `verified-adhoc` themselves.
    const notVerified = (data.notVerified || []).map(n =>
      typeof n === 'string' ? { id: n, reason: 'not executed' } : { id: String(n.id || n), reason: String(n.reason || 'not executed') });

    const status = failed.length > 0 ? 'failed'
      : notVerified.length > 0 ? 'incomplete'
      : 'passed';
    const truths = passed.map(id => `${id}: verified`);
    const teardownWarnings = Array.isArray(data.teardownWarnings) ? data.teardownWarnings : [];
    // Optional per-test rows (suite, evidence label): drive the `## Summary` tables so
    // the PASS/FAIL/NOT VERIFIED counts are computed here instead of hand-counted.
    const summary = buildSummary(data.tests, passed, failed, notVerified);

    // Actually WRITE VERIFICATION.md. Pre-fix this command computed status/truths
    // and returned them as JSON only — nothing ever landed on disk, even though
    // commands/manual-test.md's own step 4 says "This writes VERIFICATION.md" and
    // status-report / maintenance's verify-integrity check / task-baseline all read
    // that file (`status:\s*passed`, `- TC-xxx: verified`) to decide whether the
    // feature is verified. Result: a full 68/68 pass reported status:"passed" here
    // while the feature stayed "not verified" forever and the ship gate never opened.
    const outPath = args.out || path.join(PATHS.specs, feature, 'VERIFICATION.md');
    const md = [
      `# VERIFICATION — ${feature}`,
      '',
      `status: ${status}`,
      '',
      // verify.closeoutSuite "ci" (test-level-discipline FR-017): the full suite is
      // owned by CI, so the record says so. The CHECKLIST regression gate (close-out
      // 1b) is unaffected — its results are what this file's truths[] come from.
      ...(closeoutSuiteOf(readJsonSafe(PATHS.config, null)) === 'ci' ? ['Full test suite: delegated to CI', ''] : []),
      `> Recorded by \`verify-collect\` from the checklist runner's result: ${passed.length} passed, ${failed.length} failed`
        + (notVerified.length ? `, ${notVerified.length} NOT verified (nothing to execute).` : '.'),
      // Only when it is true: with failures as well the status is `failed`, and this
      // note used to claim `incomplete` anyway.
      ...(notVerified.length && status === 'incomplete' ? ['',
        `> \`status\` is \`incomplete\`, not \`passed\`: ${notVerified.length} test case(s) below were never executed,`,
        '> so this run is not evidence that they hold. Run them by hand, replace each line under',
        '> "Not verified" with what you observed, then set `status: verified-adhoc` yourself.',
        '> Do not mark them verified on the runner\'s word — it has none to give.'] : []),
      ...summaryLines(summary),
      '',
      '## must_haves',
      '',
      '### truths',
      '',
      ...(passed.length ? passed.map(id => `- ${id}: verified`) : ['(none passed)']),
      ...(failed.length ? ['', '## Failures', '', ...failed.map(f => `- ${f.id}: FAILED — ${f.reason}`)] : []),
      ...(notVerified.length ? ['', '## Not verified (never executed — needs a hand-run)', '',
        ...notVerified.map(n => `- ${n.id}: NOT VERIFIED — ${n.reason}`)] : []),
      // Teardown warnings are NOT test failures (the test's own result was already
      // recorded before its teardown ran) — but a failed recovery/cleanup step can
      // leave dirty state that breaks a LATER test in a confusing, seemingly-unrelated
      // way. Record them so that later failure isn't investigated blind.
      ...(teardownWarnings.length ? ['', '## Teardown warnings (state may be dirty for later tests)', '',
        ...teardownWarnings.map(w => `- ${w.id}: ${w.warning}`)] : []),
      '',
    ].join('\n');
    ensureDir(path.dirname(outPath));
    try { fs.writeFileSync(outPath, md); } catch (e) { return err(`WRITE_FAILED: ${e.message}`); }

    return ok({ feature, verification: outPath, status, passed, failed, notVerified, truths, teardownWarnings, summary });
  },

  // -----------------------------------------------------------------------
  // verify-code  [--feature <f>]
  //
  // Generic, config-driven quality gate. Reads .spec-flow/config.json →
  // verify block. If no config or no verify block → all checks skipped
  // gracefully (never fails for unconfigured projects).
  //
  // verify block shape:
  //   { testCommand, coverageThreshold, coverageCommand,
  //     forbiddenPatterns, rules, scanPath, secretScan }
  //
  // Multi-repo: every key above is resolved PER ROOT (core.resolveRepoVerify) —
  // config.repos["x"] = { path, stack, verify:{...} } overrides it for that repo,
  // and a root whose inherited testCommand provably cannot run there falls back
  // to its auto-detected build tool. A hub of Gradle services plus one Maven
  // gateway therefore needs no config flipping between features.
  //
  // Checks: tests · coverage · forbidden-patterns · code-rules · secret-scan
  //
  // code-rules (SD code-rules-gate FR-004..FR-006): `config.verify.rules`, evaluated
  // by lib/code-rules.cjs against the diff vs `config.branching.base` (default scope
  // "diff" per rule). Separate mechanism from forbiddenPatterns above, which keeps
  // its whole-scanPath behavior byte-for-byte (D2/NFR-001) — this is the opt-in
  // replacement for teams who want new rules to bite only on new/changed code.
  // --task/--files scoping (below) never narrows code-rules: it always evaluates
  // the full diff for this root, per FR-004.
  // Returns ok({ checks, summary, gate }) — NEVER throws.
  // -----------------------------------------------------------------------
  'verify-code'(args) {
    const { spawnSync } = require('child_process');
    // --expect fail: RED-phase mode — test must FAIL before implementation.
    // Inverts pass/fail logic for the test check and skips the other checks.
    const expectFail = args.expect === 'fail';

    // --- helper: one check entry -----------------------------------------
    const makeCheck = (name, status, detail, fix) =>
      ({ name, status: status || 'skipped', detail: detail || null, fix: fix || null });

    // --- read config -------------------------------------------------------
    const cfg = readJsonSafe(PATHS.config, null);
    const verifyCfg = cfg && cfg.verify ? cfg.verify : null;

    // If no config at all or no verify block → skip everything gracefully
    if (!verifyCfg) {
      const checks = [
        makeCheck('tests', 'skipped', 'No verify block in .spec-flow/config.json', 'Run /sf:init to seed a verify preset, or add a "verify" block manually.'),
        makeCheck('coverage', 'skipped', 'No verify block in .spec-flow/config.json', null),
        makeCheck('forbidden-patterns', 'skipped', 'No verify block in .spec-flow/config.json', null),
        makeCheck('code-rules', 'skipped', 'No verify block in .spec-flow/config.json', null),
        makeCheck('secret-scan', 'skipped', 'No verify block in .spec-flow/config.json', null),
      ];
      const summary = { ok: 0, warn: 0, fail: 0, skipped: 5 };
      // gate: 'skipped' — NOT 'pass'. A no-op gate must not masquerade as a passed
      // gate (transparency): nothing was actually verified. The caller treats
      // 'skipped' distinctly (warn, do not claim the code was verified).
      return ok({ checks, summary, gate: 'skipped', note: 'verify not configured — nothing checked. Re-run /sf:init with --stack <stack> to seed a real verify preset.' });
    }


    // Multi-repo: run the checks inside EACH code root (config.repos) so a feature
    // whose code lives in sibling service repos is actually scanned. Single-repo →
    // one root at cwd (backward compat). Check names are repo-prefixed in multi mode.
    const roots = resolveRepos(cfg);

    // Per-root effective config (cached: resolution touches the filesystem).
    const effCache = new Map();
    const effFor = (rp) => {
      const key = rp.name || '';
      if (!effCache.has(key)) effCache.set(key, resolveRepoVerify(cfg, rp));
      return effCache.get(key);
    };

    // Scope (multi-repo): a change usually touches only SOME of config.repos, but the
    // gate is worst-wins across all of them — so an unrelated repo's red WIP poisons a
    // clean feature's gate. Narrow to the repos the feature targets, by precedence:
    //   1. --repos "a,b"  → explicit filter.
    //   2. trace.json.repos (declared via trace-repos) → stated intent.
    //   3. --feature X    → auto from X's file-links.json repo prefixes (evidence).
    // No filter, single-repo (name null), or no match → scan all (full backward compat).
    let scopedRoots = roots;
    let scopeNote = null;
    // Flags this command reads. A misspelt flag used to be dropped without a word, so
    // `--repo party-ms` (singular) quietly scanned every declared repo, full suite.
    const VC_FLAGS = new Set(['feature', 'tag', 'task', 'files', 'expect', 'repos']);
    const unknownFlags = Object.keys(args).filter((k) => k !== '_' && !VC_FLAGS.has(k));
    if (unknownFlags.includes('repo')) {
      return err('UNKNOWN_FLAG: --repo is not a verify-code flag — did you mean --repos "<name>[,<name>]"? Nothing was run.');
    }
    const scopeWarnings = [];
    for (const k of unknownFlags) scopeWarnings.push(`UNKNOWN_FLAG: --${k} is not a verify-code flag and was ignored (known: --${[...VC_FLAGS].join(', --')}).`);
    // --repos given but empty (`--repos ""`, or a shell that did not split the list)
    // must not fall back to "every declared repo": that is the opposite of what the
    // caller asked for. Names split on commas or whitespace.
    let explicitRepos = null;
    if (args.repos !== undefined) {
      const names = typeof args.repos === 'string' ? args.repos.split(/[\s,]+/).map(s => s.trim()).filter(Boolean) : [];
      if (!names.length) return err('EMPTY_REPOS: --repos was passed without a repo name (an empty shell variable?). Pass --repos "<name>[,<name>]", or drop the flag to use the feature\'s declared repos. Nothing was run.');
      const known = roots.map(r => r.name).filter(Boolean);
      const unknown = known.length ? names.filter(n => !known.includes(n)) : [];
      if (unknown.length) return err(`REPO_NOT_CONFIGURED: --repos [${unknown.join(', ')}] matches no config.repos entry (known: ${known.join(', ')}). Nothing was run.`);
      explicitRepos = new Set(names);
    }
    const { feature: vcFeature, source: vcFeatureSource } = resolveActiveFeature(args.feature);
    // Declared subset (intent stated up front, ABOVE file-links evidence).
    let declaredRepos = null;
    if (!explicitRepos && vcFeature) {
      const tr = readTrace(vcFeature);
      if (tr && Array.isArray(tr.repos) && tr.repos.length) declaredRepos = new Set(tr.repos);
    }
    // File-links inference (what the feature actually wrote to).
    let touchedRepos = null;
    if (!explicitRepos && vcFeature) {
      const flPath = fileLinksPathFor(vcFeature);
      if (fs.existsSync(flPath)) {
        const names = new Set(roots.map(r => r.name).filter(Boolean));
        const seen = new Set(((readJsonSafe(flPath, { links: [] }).links) || [])
          .map(l => String(l.file || '').split('/')[0]).filter(seg => names.has(seg)));
        if (seen.size) touchedRepos = seen;
      }
    }
    // Consistency cross-check: a declared repo with zero file-links → possibly forgotten
    // work. Surfaces drift; does NOT fail the gate.
    if (declaredRepos && touchedRepos) {
      for (const r of declaredRepos) if (!touchedRepos.has(r)) scopeWarnings.push(`declared repo "${r}" has no file-links yet — forgotten work?`);
    }
    const repoFilter = explicitRepos || declaredRepos || touchedRepos;
    const filterVia = explicitRepos ? '--repos' : declaredRepos ? `feature ${vcFeature} (declared)` : `feature ${vcFeature} (file-links)`;
    if (repoFilter) {
      const narrowed = roots.filter(r => !r.name || repoFilter.has(r.name));
      if (narrowed.length) {
        scopedRoots = narrowed;
        scopeNote = `scoped to [${[...repoFilter].join(', ')}] via ${filterVia}`;
      }
    }
    // Multi-repo with NO scope signal → we are about to scan every configured repo.
    // That is the documented fallback, but it is a bad silent outcome: on a 16-repo hub
    // it produces 64 check rows, mostly failures from repos this feature never touched,
    // with scope:null and no hint. It happens whenever `trace-repos --set` was skipped
    // AND trace-link stored bare paths (no --repo), which is the default if the flow's
    // multi-repo steps are not followed. Name the fix instead of shrugging.
    if (!repoFilter && roots.length > 1) {
      scopeWarnings.push(
        `UNSCOPED: no repo scope for this run, so all ${roots.length} configured repos will be checked — `
        + `an unrelated repo's red WIP can fail this feature's gate. Declare the target repos once with `
        + `\`trace-repos --feature ${vcFeature || '<feature>'} --set "repo-a,repo-b"\`, or pass \`--repos "repo-a,repo-b"\` for this run. `
        + `(Scoping also works from file-links when trace-link is given \`--repo <name>\`.)`
      );
    }

    // --- per-task test scoping (opt-in via --task/--files) ------------------
    // Running the FULL suite on every task close is the single biggest cost in
    // a multi-task phase. When the caller identifies which files THIS task
    // touched, scope the "tests" check to just their test files instead — the
    // full suite still runs, but once, at phase close-out (regression sweep).
    // Backward compatible: no --task/--files → unscoped, exactly the old behavior.
    const rawFilesArg = (typeof args.files === 'string' && args.files.trim()) ? args.files.split(',').map(s => s.trim()).filter(Boolean) : [];
    let taskFiles = [...rawFilesArg];
    if (args.task && vcFeature) {
      const flPath = fileLinksPathFor(vcFeature);
      const links = (readJsonSafe(flPath, { links: [] }).links || []).filter(l => String(l.task) === String(args.task));
      taskFiles.push(...links.map(l => l.file));
    }
    taskFiles = [...new Set(taskFiles)];

    // verify.closeoutSuite "ci" (test-level-discipline FR-015/FR-016, SD D4): only
    // the FULL-suite run is handed to CI. A scoped run (--task/--files) keeps the
    // task-level TDD feedback local, and --expect fail (RED) must really execute the
    // test to see it fail. Any value other than exactly "ci" behaves as "local".
    const delegateFullSuite = closeoutSuiteOf(cfg) === 'ci'
      && !args.task && rawFilesArg.length === 0 && !expectFail;

    // Group scoping files by which repo root they belong to (multi-repo files are
    // stored "<repo>/<path>" by trace-link; single-repo files are bare paths).
    // A path without the "<repo>/" prefix (an executor that cd'd into the repo and
    // passed root-relative paths) is placed by: absolute path under a root → that root;
    // a single scoped repo → that repo; else the one scoped repo where the file exists.
    // A path that fits no repo is an error, never "run the full suite everywhere".
    const multi = roots.some(r => r.name);
    const scopeFilesByRoot = new Map(); // key: rp.name || '' -> string[] (root-relative)
    const unplaced = [];
    for (const f of taskFiles) {
      let key = '';
      let rel = f;
      if (multi) {
        const pref = roots.find(r => r.name && f.startsWith(r.name + '/'));
        const abs = !pref && path.isAbsolute(f) ? roots.find(r => r.name && (f + path.sep).startsWith(r.root + path.sep)) : null;
        if (pref) { key = pref.name; rel = f.slice(pref.name.length + 1); }
        else if (abs) { key = abs.name; rel = path.relative(abs.root, f); }
        else {
          const named = scopedRoots.filter(r => r.name);
          const hit = named.length === 1 ? named : named.filter(r => fs.existsSync(path.join(r.root, f)));
          if (hit.length === 1) key = hit[0].name;
          else { unplaced.push(hit.length ? `${f} (exists in ${hit.map(r => r.name).join(', ')})` : f); continue; }
        }
      }
      if (!scopeFilesByRoot.has(key)) scopeFilesByRoot.set(key, []);
      scopeFilesByRoot.get(key).push(rel);
    }
    if (unplaced.length) {
      return err(`FILES_REPO_UNKNOWN: cannot tell which repo ${unplaced.join('; ')} belongs to. Prefix each path with "<repo>/", pass an absolute path, or narrow with --repos "<repo>". Nothing was run.`);
    }
    const testScopeRequested = taskFiles.length > 0;

    // Java (Gradle/Maven): "src/test/(java|kotlin)/a/b/CFoo.java" -> FQCN "a.b.CFoo".
    const toJavaFqcn = (relPath) => {
      const m = String(relPath).replace(/\\/g, '/').match(/(?:^|\/)src\/test\/(?:java|kotlin)\/(.+)\.(?:java|kt)$/);
      return m ? m[1].replace(/\//g, '.') : null;
    };

    // Go: "internal/places/repo_test.go" -> "./internal/places" (deduped).
    // The task's *_test.go files decide the scope. Only when it names none (the
    // executor's GREEN step passes the source files it changed) do the packages of
    // its other .go files stand in, so a source-only call runs those packages'
    // tests instead of falling back to the whole module.
    const toGoPackages = (relPaths) => {
      const goFiles = relPaths.map(f => String(f).replace(/\\/g, '/')).filter(f => f.endsWith('.go'));
      const testFiles = goFiles.filter(f => f.endsWith('_test.go'));
      return [...new Set((testFiles.length ? testFiles : goFiles).map(f => {
        const d = path.posix.dirname(f).replace(/^\.\//, '');
        return d === '.' ? '.' : `./${d}`;
      }))];
    };
    // Rewrite a plain `go test [flags] [pkgs]` into the same flags + the given
    // packages. Leading `NAME=value` env assignments are kept as they are (DB-backed
    // suites are often switched on that way: `APP_TEST_DB=1 go test ./...`).
    // Anything else (make/script wrappers, shell operators, quoting) has its own
    // argument contract — return null and let the caller fall back.
    const goScopedTestCommand = (base, pkgs) => {
      const cmd = String(base || '').trim();
      if (!cmd || /[|&;<>()$`"'\\]/.test(cmd)) return null;
      const all = cmd.split(/\s+/);
      let envCount = 0;
      while (envCount < all.length && /^[A-Za-z_][A-Za-z0-9_]*=\S*$/.test(all[envCount])) envCount++;
      const env = all.slice(0, envCount);
      const toks = all.slice(envCount);
      if (toks.length < 2 || path.basename(toks[0]) !== 'go' || toks[1] !== 'test') return null;
      // Drop the base's own package patterns ("./...", "."); keep every flag.
      const kept = toks.filter((t, i) => i < 2 || !(t === '.' || t.includes('...')));
      return [...env, ...kept, ...pkgs].join(' ');
    };

    // Build a scoped test command for one root, or null if scoping isn't possible
    // (no matching test files, or the stack has no known filter syntax) — caller
    // falls back to the full, unscoped testCommand.
    const buildScopedTestCommand = (rp, eff) => {
      const files = scopeFilesByRoot.get(rp.name || '') || [];
      if (!files.length) return null;
      const base = eff.verify.testCommand;
      if (!base) return null;
      // Gradle and Maven both filter by FQCN — only the flag syntax differs. The
      // stack is the ROOT's, not the project's: a Maven repo inside a Gradle hub
      // must get -Dtest=, or the scoped run dies on an unknown --tests flag.
      if (eff.stack === 'java-spring' || eff.stack === 'java-maven') {
        const fqcns = files.map(toJavaFqcn).filter(Boolean);
        if (!fqcns.length) return null;
        const filter = eff.stack === 'java-maven'
          ? `-Dtest=${fqcns.join(',')}`
          : fqcns.map(f => `--tests "${f}"`).join(' ');
        return { command: `${base} ${filter}`, targets: fqcns };
      }
      // Other stacks: no validated filter syntax yet — scope by explicit opt-in
      // only (config.verify.taskTestCommand, a template with a {files} placeholder).
      if (eff.verify.taskTestCommand) {
        return { command: String(eff.verify.taskTestCommand).replace('{files}', files.map(f => `"${f}"`).join(' ')), targets: files };
      }
      // Go: the package is the unit `go test` runs, so a task's tests are the
      // packages holding its *_test.go files. Without this a Go project re-ran
      // `go test ./...` (often DB-backed) on every task close.
      const goPkgs = toGoPackages(files);
      if (goPkgs.length) {
        const goCmd = goScopedTestCommand(base, goPkgs);
        if (goCmd) return { command: goCmd, targets: goPkgs };
      }
      return null;
    };

    // Build the check list for ONE repo root. `rootDir` scopes both the test/
    // coverage commands' cwd and the forbidden/secret filesystem scans.
    const runChecksInRoot = (rp) => {
      const rootDir = rp.root;
      const eff = effFor(rp);
      const {
        testCommand = null,
        coverageThreshold = null,
        coverageCommand = null,
        forbiddenPatterns = [],
        rules: codeRules = [],
        scanPath: rawScanPath = null,
        secretScan = true,
      } = eff.verify;

      // Resolve scanPath per root: explicit → src if exists → '.'
      let scanPath = rawScanPath || null;
      if (!scanPath) {
        scanPath = fs.existsSync(path.join(rootDir, 'src')) ? 'src' : '.';
      }
      // An explicit scanPath that does not exist scans zero files. Report that as a
      // warning, never as a clean "no hits" ok: a green scan of nothing hides it.
      const scanPathMissing = !fs.existsSync(path.isAbsolute(scanPath) ? scanPath : path.join(rootDir, scanPath));
      const missingScanCheck = (name) => makeCheck(name, 'warn',
        `scanPath "${scanPath}" does not exist in ${rootDir} — nothing was scanned`,
        'Set config.verify.scanPath to a directory that exists (for example ".").');

      const checks = [];
      let testOutput = '';

      const scoped = buildScopedTestCommand(rp, eff);
      const effectiveTestCommand = scoped ? scoped.command : testCommand;
      // Never let an auto-resolved command run unannounced — the config says one
      // thing, the gate ran another; the report has to carry that.
      const effNote = eff.note ? ` [${eff.note}]` : '';
      // Where the user should go to change THIS root's command.
      const cmdConfigPath = rp.name
        ? `config.repos["${rp.name}"].verify.testCommand (or config.verify.testCommand)`
        : 'config.verify.testCommand';

    // ---- a. tests ---------------------------------------------------------
    if (delegateFullSuite) {
      // Not run, not failed: CI owns the verdict. Static checks below still run.
      checks.push(makeCheck('tests', 'delegated', 'full suite delegated to CI', null));
    } else if (!testCommand) {
      checks.push(makeCheck('tests', 'skipped', 'testCommand not set', null));
    } else if (multi && testScopeRequested && !(scopeFilesByRoot.get(rp.name || '') || []).length) {
      // Scoping was asked for and this repo holds none of the task's files. Running
      // its full suite here is exactly the per-task cost --task exists to avoid; the
      // full suite runs once per repo at phase close-out.
      checks.push(makeCheck('tests', 'skipped', 'no file of this task in this repo — its full suite runs at phase close-out (verify-code without --task/--files)', null));
      checks[checks.length - 1].outOfScope = true;
    } else {
      let testStatus = 'ok';
      let testDetail = '';
      let testFix = null;
      try {
        const result = spawnSync(effectiveTestCommand, {
          shell: true,
          cwd: rootDir,
          timeout: 600000,
          encoding: 'utf8',
          stdio: 'pipe',
        });
        const combined = (result.stdout || '') + (result.stderr || '');
        testOutput = combined;
        const exitCode = result.status;
        const scopeTag = scoped ? ` [scoped to ${scoped.targets.length} test(s): ${scoped.targets.join(', ')}]` : '';
        if (result.error) {
          // spawn-level error (command not found, timeout, etc.)
          testStatus = 'fail';
          testDetail = `Command error: ${result.error.message}${effNote}`;
          testFix = `Check ${cmdConfigPath} in .spec-flow/config.json — ran: "${effectiveTestCommand}"`;
        } else if (expectFail) {
          // RED-phase: test must fail before production code exists
          if (exitCode !== 0) {
            testStatus = 'ok';
            testDetail = `RED confirmed — test fails (exit ${exitCode}).${scopeTag} Implement now.`;
          } else {
            testStatus = 'fail';
            testDetail = `RED not confirmed — tests pass (exit 0) before any production code was written.${scopeTag} The test is trivially green or the behavior already exists.`;
            testFix = 'Write a more specific test that exercises the new behavior. Check: is this FR already implemented?';
          }
        } else if (exitCode !== 0) {
          testStatus = 'fail';
          const lines = combined.split(/\r?\n/).filter(Boolean);
          const tail = lines.slice(-15).join('\n');
          testDetail = `Exit ${exitCode}.${scopeTag}${effNote} Last output:\n${tail}`;
          testFix = `Fix failing tests before proceeding. Command: ${effectiveTestCommand}`;
        } else {
          testStatus = 'ok';
          testDetail = `Command exited 0: ${effectiveTestCommand}${scopeTag}${effNote}`;
        }
      } catch (e) {
        testStatus = 'fail';
        testDetail = `Unexpected error running tests: ${e && e.message ? e.message : String(e)}`;
        testFix = `Check ${cmdConfigPath} in .spec-flow/config.json`;
      }
      checks.push(makeCheck('tests', testStatus, testDetail, testFix));
      if (scoped) checks[checks.length - 1].scoped = true;
      if (eff.note) checks[checks.length - 1].resolvedCommand = effectiveTestCommand;
    }
    // RED-phase: skip implementation-phase checks (production code doesn't exist yet)
    if (expectFail) {
      ['coverage', 'forbidden-patterns', 'code-rules', 'secret-scan'].forEach(n =>
        checks.push(makeCheck(n, 'skipped', 'RED-phase — not applicable pre-implementation', null)));
      return checks;
    }

    // ---- b. coverage ------------------------------------------------------
    if (coverageThreshold === null || coverageThreshold === undefined) {
      checks.push(makeCheck('coverage', 'skipped', 'coverageThreshold not set', null));
    } else {
      let covStatus = 'skipped';
      let covDetail = null;
      let covFix = null;
      // Source text: run coverageCommand if set, else reuse testOutput
      let covText = testOutput;
      if (coverageCommand) {
        try {
          const cr = spawnSync(coverageCommand, {
            shell: true, cwd: rootDir, timeout: 120000, encoding: 'utf8', stdio: 'pipe',
          });
          covText = (cr.stdout || '') + (cr.stderr || '');
        } catch (e) {
          covText = '';
        }
      }
      // Prefer a coverage-labelled line; else take the LAST percentage. Never the
      // first: build tools print progress like "Executing tasks [80%]" BEFORE the
      // real coverage number, so a first-match would read the progress bar as coverage.
      const labelled = covText.split(/\r?\n/).filter(l => /coverage|total|lines?|instructions?/i.test(l) && /\d+(?:\.\d+)?\s*%/.test(l));
      const pctSource = labelled.length ? labelled[labelled.length - 1] : covText;
      const allPct = [...pctSource.matchAll(/(\d+(?:\.\d+)?)\s*%/g)];
      const pctMatch = allPct.length ? allPct[allPct.length - 1] : null;
      if (!pctMatch) {
        covStatus = 'warn';
        covDetail = `Could not parse a coverage percentage from output. Threshold is ${coverageThreshold}%.`;
        covFix = 'Ensure your test/coverage command prints a percentage like "80%" or "Coverage: 75.3%".';
      } else {
        const pct = parseFloat(pctMatch[1]);
        if (pct >= coverageThreshold) {
          covStatus = 'ok';
          covDetail = `Coverage ${pct}% >= threshold ${coverageThreshold}%`;
        } else {
          covStatus = 'fail';
          covDetail = `Coverage ${pct}% < threshold ${coverageThreshold}%`;
          covFix = `Increase test coverage to at least ${coverageThreshold}%.`;
        }
      }
      checks.push(makeCheck('coverage', covStatus, covDetail, covFix));
    }

    // ---- c. forbidden-patterns --------------------------------------------
    if (!Array.isArray(forbiddenPatterns) || forbiddenPatterns.length === 0) {
      checks.push(makeCheck('forbidden-patterns', 'skipped', 'forbiddenPatterns is empty', null));
    } else {
      let fpStatus = 'ok';
      const hits = [];

      // Recursive file walk (pure Node — no child_process grep dependency)
      const walkDir = (dir, depth) => {
        if (depth > 20) return; // safety cap
        let entries;
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const ent of entries) {
          const fullPath = path.join(dir, ent.name);
          if (ent.isDirectory()) {
            // Skip obvious noise dirs
            if (SKIP_SCAN_DIRS.has(ent.name)) continue;
            walkDir(fullPath, depth + 1);
          } else if (ent.isFile()) {
            // Skip prose/doc files — forbiddenPatterns (console.log(, debugger;, .only() are
            // JS code smells; markdown commonly embeds a literal snippet (e.g. a `node -e
            // "console.log(...)"` CLI example) that legitimately contains the pattern text
            // without being leftover debug code. Scanning doc prose for source-code smells
            // produces false positives, not real findings.
            if (/\.mdx?$/i.test(ent.name)) continue;
            let content;
            try { content = fs.readFileSync(fullPath, 'utf8'); } catch { continue; }
            const lines = content.split(/\r?\n/);
            for (const rawPat of forbiddenPatterns) {
              if (!rawPat) continue;
              let re;
              try { re = new RegExp(rawPat); } catch { re = new RegExp(rawPat.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')); }
              for (let i = 0; i < lines.length; i++) {
                if (re.test(lines[i])) {
                  hits.push({ pattern: rawPat, file: path.relative(process.cwd(), fullPath), line: i + 1, text: lines[i].trim().slice(0, 120) });
                  if (hits.length >= 10) return; // cap hits
                }
              }
              if (hits.length >= 10) return;
            }
          }
        }
      };

      const absScanPath = path.isAbsolute(scanPath) ? scanPath : path.join(rootDir, scanPath);
      if (fs.existsSync(absScanPath)) {
        walkDir(absScanPath, 0);
      }

      if (hits.length > 0) {
        fpStatus = 'fail';
        const hitSummary = hits.slice(0, 5).map(h => `${h.file}:${h.line} [${h.pattern}] → ${h.text}`).join('\n');
        checks.push(makeCheck('forbidden-patterns', fpStatus,
          `${hits.length} forbidden pattern hit(s):\n${hitSummary}`,
          `Remove the flagged patterns. See config.verify.forbiddenPatterns.`));
      } else if (scanPathMissing) {
        checks.push(missingScanCheck('forbidden-patterns'));
      } else {
        checks.push(makeCheck('forbidden-patterns', 'ok',
          `No forbidden patterns found in ${scanPath} (checked ${forbiddenPatterns.length} pattern(s))`, null));
      }
    }

    // ---- d. code-rules ------------------------------------------------------
    // config.verify.rules (SD code-rules-gate FR-004..FR-006): diff-scoped rule
    // engine, separate from forbiddenPatterns above (which stays byte-identical —
    // D2/NFR-001). No rules configured -> skipped, never fail. A rule that fails
    // to validate or a diff that can't be resolved becomes a warning surfaced in
    // this check's detail — it NEVER fails the gate by itself (D4/NFR-003).
    if (!Array.isArray(codeRules) || codeRules.length === 0) {
      checks.push(makeCheck('code-rules', 'skipped',
        'config.verify.rules is empty — add diff-scoped rules there (see config.verify.rules).', null));
    } else {
      const base = (cfg.branching && cfg.branching.base) || 'main';
      const result = evaluateRules({ rootDir, scanPath, rules: codeRules, base });
      const warnSuffix = (result.warnings && result.warnings.length) ? `\nwarnings: ${result.warnings.join('; ')}` : '';
      if (result.skippedReason) {
        const reasonText = result.skippedReason === 'NO_VALID_RULES'
          ? 'no valid rules — every rule in config.verify.rules failed validation'
          : 'no applicable rules — diff scope unavailable and no scope: "all" rule configured';
        checks.push(makeCheck('code-rules', 'skipped', `${reasonText}.${warnSuffix}`, null));
      } else if (result.violations.length > 0) {
        const shown = result.violations.slice(0, 10).map((v) => `${v.file}:${v.line} [${v.rule}] ${v.message}`);
        let detail = `${result.violations.length} violation(s):\n${shown.join('\n')}`;
        if (result.violations.length > 10) detail += `\n... ${result.violations.length} total`;
        if (result.preexisting > 0) detail += `\npreexisting: ${result.preexisting}`;
        detail += warnSuffix;
        checks.push(makeCheck('code-rules', 'fail', detail,
          'Fix the flagged violations, or adjust the matching rule in config.verify.rules.'));
      } else if (scanPathMissing) {
        checks.push(missingScanCheck('code-rules'));
      } else {
        let detail = `No in-scope violations (checked ${codeRules.length} rule(s) in ${scanPath})`;
        if (result.preexisting > 0) detail += ` — preexisting: ${result.preexisting}`;
        detail += warnSuffix;
        checks.push(makeCheck('code-rules', 'ok', detail, null));
      }
    }

    // ---- e. secret-scan ---------------------------------------------------
    if (secretScan === false) {
      checks.push(makeCheck('secret-scan', 'skipped', 'secretScan disabled in config', null));
    } else {
      // Generic: look for common secret-like key=value patterns (case-insensitive)
      const SECRET_PATTERNS = [
        /password\s*=/i,
        /api_key\s*=/i,
        /apikey\s*=/i,
        /secret\s*=/i,
        /token\s*=/i,
      ];
      // Exclude common placeholders so we don't cry wolf on config templates
      const PLACEHOLDER_RE = /\$\{|\{\{|<.*?>|CHANGEME|TODO|PLACEHOLDER|your[-_]|example[-_]/i;

      const secretHits = [];

      const walkForSecrets = (dir, depth) => {
        if (depth > 20 || secretHits.length >= 10) return;
        let entries;
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const ent of entries) {
          if (secretHits.length >= 10) return;
          const fullPath = path.join(dir, ent.name);
          if (ent.isDirectory()) {
            if (SKIP_SCAN_DIRS.has(ent.name)) continue;
            walkForSecrets(fullPath, depth + 1);
          } else if (ent.isFile()) {
            // Skip binary-ish extensions
            const ext = path.extname(ent.name).toLowerCase();
            if (['.png', '.jpg', '.jpeg', '.gif', '.ico', '.woff', '.woff2', '.eot', '.ttf', '.otf', '.pdf', '.zip', '.jar', '.class'].includes(ext)) continue;
            // Skip test files (they legitimately use fake secrets)
            if (/test|spec|mock|fixture|example/i.test(ent.name)) continue;
            let content;
            try { content = fs.readFileSync(fullPath, 'utf8'); } catch { continue; }
            const lines = content.split(/\r?\n/);
            for (let i = 0; i < lines.length; i++) {
              const line = lines[i];
              for (const re of SECRET_PATTERNS) {
                if (re.test(line) && !PLACEHOLDER_RE.test(line)) {
                  secretHits.push({ file: path.relative(process.cwd(), fullPath), line: i + 1, text: line.trim().slice(0, 80) });
                  if (secretHits.length >= 10) break;
                }
              }
              if (secretHits.length >= 10) break;
            }
          }
        }
      };

      const absScanPath = path.isAbsolute(scanPath) ? scanPath : path.join(rootDir, scanPath);
      if (fs.existsSync(absScanPath)) {
        walkForSecrets(absScanPath, 0);
      }

      if (secretHits.length > 0) {
        const hitSummary = secretHits.slice(0, 5).map(h => `${h.file}:${h.line} → ${h.text}`).join('\n');
        checks.push(makeCheck('secret-scan', 'warn',
          `${secretHits.length} potential secret pattern(s) found:\n${hitSummary}`,
          'Review and replace hardcoded credentials with environment variables or vault references.'));
      } else if (scanPathMissing) {
        checks.push(missingScanCheck('secret-scan'));
      } else {
        checks.push(makeCheck('secret-scan', 'ok',
          `No secret patterns found in ${scanPath}`, null));
      }
      }
      return checks;
    };

    // Aggregate across all code roots. In multi-repo mode prefix each check name
    // with its repo so a failing check is traceable to the right service.
    const checks = [];
    for (const rp of scopedRoots) {
      const got = runChecksInRoot(rp);
      if (rp.name) got.forEach((c) => { c.name = `[${rp.name}] ${c.name}`; c.repo = rp.name; });
      checks.push(...got);
    }

    // ---- summary + gate ---------------------------------------------------
    const summary = { ok: 0, warn: 0, fail: 0, skipped: 0 };
    for (const c of checks) summary[c.status] = (summary[c.status] || 0) + 1;
    // 'skipped' when nothing actually ran (all checks skipped) — don't let a no-op
    // gate read as 'pass'. 'fail' on any failure (worst-wins across repos); else
    // 'pass' if at least one real check ran in any repo.
    // 'delegated' (closeoutSuite ci) is neither a pass nor a failure: it is not
    // counted in `ran` (nothing was verified locally by it), so it can never fail
    // the gate, but it also cannot turn a no-op run into a 'pass' on its own.
    const ran = summary.ok + summary.warn + summary.fail;
    const gate = summary.fail > 0 ? 'fail' : (ran === 0 ? 'skipped' : (expectFail ? 'red-confirmed' : 'pass'));

    const result = { checks, summary, gate, feature: vcFeature, featureSource: vcFeatureSource, repos: scopedRoots.map((r) => r.name).filter(Boolean), scope: scopeNote };
    if (scopeWarnings.length) result.scopeWarnings = scopeWarnings;
    const repoNotes = scopedRoots.map((rp) => effFor(rp).note).filter(Boolean);
    if (repoNotes.length) result.repoResolution = repoNotes;
    const testScoped = checks.some((c) => c.scoped);
    result.testsScoped = testScoped;
    const skippedRepos = checks.filter((c) => c.outOfScope).map((c) => c.repo);
    if (skippedRepos.length) result.testsSkippedRepos = skippedRepos;
    if (!testScoped && taskFiles.length) {
      result.scopeNoteTests = 'requested test scoping (--task/--files) but could not derive a filter for this stack/these files — ran the full suite.';
    }
    return ok(result);
  },
};
