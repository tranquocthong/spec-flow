#!/usr/bin/env node
/**
 * flow-tools.cjs — deterministic engine for spec-flow.
 *
 * Contract: NEVER throws, NEVER prints partial output. Every command returns a
 * single JSON Result on stdout: { ok: boolean, data?: any, error?: string }.
 * AI is only invoked (by the calling skill) for reasoning sections; everything
 * here is pure, testable, ~0 token.
 *
 * Usage:  node flow-tools.cjs <command> [--key value ...]
 *
 * Commands: init, srs-snapshot, sd-skeleton, route, checklist-gen, trace-build, trace-impact,
 *           trace-repos, trace-link, srs-diff, state-update, worktree-info, verify-collect, verify-code, wave-plan, sd-slice,
 *           review-scope, review-collect, review-accept, code-rules-list,
 *           task-baseline, taskmaster-model-plan, taskmaster-model-check,
 *           epic-new, epic-attach, epic-list, epic-show, epic-close, bug-new, bug-list, branch-ensure,
 *           backlog-new, backlog-list, backlog-set,
 *           sd-lint, sd-facts-check, sd-baseline, rollout-order, drift-shipped,
 *           repo-plan, repo-publish, epic-depends, epic-contract, epic-contracts,
 *           learn, doctor, status-report
 */
'use strict';
const fs = require('fs');
const path = require('path');
const {
  STATE_DIR, PATHS, PLUGIN_ROOT, STATE_FILE, SKIP_SCAN_DIRS, SD_COLS, ok, err, parseArgs, readJsonSafe, traceFileFor, readTrace, hydrateTrace, resolveActiveFeature, writeActivePointer, globalMirrorEnabled, stateFileFor, stateFeatureOf, shipFileFor, worktreeInfo, ensureDir, slugify, pad3, readTmTasks, fileLinksPathFor, resolveRepos, parseReposArg, langPack, kwRe, cleanHeading, parseHeadings, bodyOf, classifyHeading, findHeading, findTableByHeader, parseFirstTable, parseAllTables, splitRow, resolveCols, tableShapeWarnings, parseUserStories, trimOrNull, extractBulletsAfter, inferDesignType, parseSrs, parseProseBullets, TODO, countSdTodos, mdCell, moscowFor, genSd, SD_DETAILS, sdDetailOf, readSdTables, scoreComplexity, routeFor, tcIdsForReq, resolveTemplate
} = require('../lib/core.cjs');
const maintenance = require('../lib/maintenance.cjs');
const backlog = require('../lib/backlog.cjs');
const drift = require('../lib/drift.cjs');
const taskCore = require('../lib/task-core.cjs');
const tagManager = require('../lib/tag-manager.cjs');
const dependencyManager = require('../lib/dependency-manager.cjs');
const subtaskManager = require('../lib/subtask-manager.cjs');
const { expandHook } = require('../lib/expand-hook.cjs');
const trace = require('../lib/trace.cjs');
const verify = require('../lib/verify.cjs');
const review = require('../lib/review.cjs');
const taskCli = require('../lib/task-cli.cjs');
const sdSlice = require('../lib/sd-slice.cjs');
const sdGates = require('../lib/sd-gates.cjs');
const repoPlan = require('../lib/repo-plan.cjs');
const epicContracts = require('../lib/epic-contracts.cjs');

// =====================================================================
//  COMMANDS (workflow). Static commands live in lib/maintenance.cjs; the
//  semantic drift-check in lib/drift.cjs; traceability in lib/trace.cjs;
//  the verification gates in lib/verify.cjs; the OPTIONAL pre-ship code-review
//  gate in lib/review.cjs; the task CLI in lib/task-cli.cjs.
//  All are spread below — one flat command table, one dispatcher.
// =====================================================================
/**
 * A VERIFICATION.md counts as verified only when its own `status:` LINE says so.
 *
 * This used to be a regex tested against the WHOLE file, i.e. a substring match: any
 * document that merely MENTIONED the phrase read as verified -- including one whose
 * status line says `failed` and whose prose says "this must not be recorded as
 * status: passed". The ship guard (G3: do not ship unless VERIFICATION reads
 * status: passed) could therefore be opened by a file explicitly forbidding the ship.
 *
 * `verified-adhoc` is accepted alongside `passed` because /sf:phase close-out step 4
 * treats it as shippable (an out-of-loop live verify) — it asserts a human DID
 * verify, just not through the runner.
 *
 * `incomplete` (written by verify-collect when the runner reports notVerified test
 * cases) deliberately matches NEITHER: nothing executed those cases and nobody has
 * yet claimed otherwise. Running them by hand and setting `verified-adhoc` is the
 * way out — which is a person putting their name on the evidence, not a default.
 */
const VERIFIED_STATUS_RE = /^[ \t]*status:[ \t]*(?:passed|verified-adhoc)\b/im;

// --- epic record helpers (epic-show, epic-close) -------------------------------
// EPIC.md header fields are `key: value` lines; the first match wins, which is the
// header block (it precedes every `##` section).
function epicField(content, key) {
  const m = content.match(new RegExp(`^${key}:\\s*(.+)$`, 'm'));
  return m ? m[1].trim() : null;
}
// Bare `- slug` bullets under `## Sub-features` (legacy `- **name**` rows skipped).
// The section ends at the next heading or at end of file.
function epicSubSlugs(content) {
  const m = content.match(/^## Sub-features[ \t]*$([\s\S]*?)(?=^#|(?![\s\S]))/m);
  if (!m) return [];
  const slugs = [];
  for (const line of m[1].split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('- ')) continue;
    const rest = trimmed.slice(2).trim();
    if (rest.length > 0 && !rest.startsWith('**')) slugs.push(rest);
  }
  return slugs;
}
// Body lines of the first heading matching `headingRe`, up to the next heading of the
// same or a higher level. Returns null when the heading is absent.
function mdSectionLines(text, headingRe) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex(l => headingRe.test(l));
  if (start < 0) return null;
  const level = (lines[start].match(/^(#+)/) || ['', '#'])[1].length;
  const body = [];
  for (let i = start + 1; i < lines.length; i++) {
    const h = lines[i].match(/^(#+)\s/);
    if (h && h[1].length <= level) break;
    body.push(lines[i]);
  }
  return body;
}
// Per-phase counts for epic-close, from MACHINE-WRITTEN sources only, in order:
//   1. the `## Summary` Total row verify-collect writes (from the runner's tests[]);
//   2. the bullets of a verify-collect file (`> Recorded by \`verify-collect\``):
//      `- X: verified` truths, `## Failures`, `## Not verified ...`;
//   3. the runner's merged result next to the checklist (specs/<f>/run/last-result.json).
// A hand-written VERIFICATION.md (tables, prose) is never bullet-counted: its bullets
// list a few notable cases, not the run, and summing them printed "0 verified" for a
// phase that passed 146 tests. No machine source -> counts are null ("—"), not 0.
function verificationCounts(text, runResultPath) {
  const bullets = (body) => (body || []).filter(l => /^\s*[-*]\s+\S/.test(l));
  const summary = mdSectionLines(text, /^##\s+Summary\s*$/);
  const totalRow = (summary || []).find(l => /^\|\s*\*\*Total\*\*\s*\|/.test(l));
  if (totalRow) {
    const c = totalRow.split('|').map(x => x.trim()).filter(Boolean).slice(1, 4).map(Number);
    if (c.length === 3 && c.every(Number.isFinite)) {
      return { verified: c[0], failed: c[1], notVerified: c[2], countsFrom: 'summary' };
    }
  }
  if (/^> Recorded by `verify-collect`/m.test(text)) {
    const truths = bullets(mdSectionLines(text, /^#{1,6}\s*truths\b/i)).filter(l => /:\s*verified\b/i.test(l));
    return {
      verified: truths.length,
      failed: bullets(mdSectionLines(text, /^#{1,6}\s*failures\b/i)).length,
      notVerified: bullets(mdSectionLines(text, /^#{1,6}\s*not[- ]verified\b/i)).length,
      countsFrom: 'verify-collect',
    };
  }
  const run = runResultPath ? readJsonSafe(runResultPath, null) : null;
  if (run && Array.isArray(run.tests)) {
    const n = (st) => run.tests.filter(t => t && t.status === st).length;
    return { verified: n('passed'), failed: n('failed'), notVerified: n('not_verified'), countsFrom: 'run-result' };
  }
  return { verified: null, failed: null, notVerified: null, countsFrom: null };
}

// Linked worktrees for cwd and every config.repos root, de-duplicated by path. A repo
// root that is a main checkout contributes nothing. Best-effort: a git failure on one
// root drops that root, it never fails the calling command.
function collectWorktrees() {
  const cfg = readJsonSafe(PATHS.config, {});
  const roots = [{ name: null, root: process.cwd() }];
  try { for (const r of resolveRepos(cfg)) if (r.name) roots.push({ name: r.name, root: r.root }); } catch {}
  const seen = new Set();
  const out = [];
  for (const { name, root } of roots) {
    const w = worktreeInfo(root);
    if (!w || seen.has(w.path)) continue;
    seen.add(w.path);
    out.push({ ...w, repo: name });
  }
  return out;
}
function worktreeReminder(worktrees) {
  const lines = worktrees.map((w) => `  - ${w.path}${w.sizeMb != null ? ` (${w.sizeMb} MB)` : ''}${w.branch ? ` on ${w.branch}` : ''}: ${w.removeCommand}`);
  return `WORKTREE CLEANUP: ${worktrees.length} linked git worktree(s) are still on disk. Each is a full checkout, and nothing removes it automatically. Once the PR is merged, run from the main worktree (not from inside the one being removed), then delete the merged branch:\n${lines.join('\n')}`;
}

const commands = {
  ...maintenance,
  ...drift,
  ...trace,
  ...verify,
  ...review,
  ...taskCli,
  ...sdGates.commands,
  ...repoPlan.commands,
  ...epicContracts.commands,
  'srs-snapshot'(args) {
    const src = args.srs;
    if (!src) return err('MISSING_ARG: --srs <path>');
    if (!fs.existsSync(src)) return err(`NOT_FOUND: ${src}`);
    ensureDir(PATHS.snapshots);
    const fromContent = (fs.readFileSync(src, 'utf8').match(/Feature:\s*([^\n#]+)/i) || [])[1];
    const feature = args.feature || slugify(fromContent || path.basename(src, path.extname(src)));
    const warnings = [];
    // A slug derived from the SRS FILENAME (no `Feature:` line, no explicit --feature)
    // is a guess, not a stated intent — it silently adopts whatever the file happened
    // to be named/downloaded as, which can drift from this project's feature-slug
    // convention (e.g. a file named "phase-3-agentgw-client.md" producing that exact
    // slug when the project's convention is "<service>-p<phase>-*"). The old check
    // only warned on a date-prefixed filename ("2026-01-01-..."); any OTHER filename
    // shape was adopted with zero signal. Warn on every filename-derived slug —
    // cheap, and the one case it's wrong to warn on (the filename IS the intended
    // slug) costs nothing to dismiss.
    if (!args.feature && !fromContent) {
      warnings.push(`slug "${feature}" was derived from the SRS filename (no "Feature:" line found, no --feature passed) — check it matches this project's feature-slug convention before it propagates into SD/checklist paths, trace.json, and branch names. Add a "Feature: <name>" line to the SRS, or pass --feature <slug> explicitly.`);
    }
    const existing = fs.readdirSync(PATHS.snapshots).filter(f => f.startsWith(feature + '-')).length;
    // Zero-pad version so files sort in order (login-002.md before login-010.md).
    const dest = path.join(PATHS.snapshots, `${feature}-${pad3(existing + 1)}.md`);
    try { fs.copyFileSync(src, dest); } catch (e) { return err(`COPY_FAILED: ${e.message}`); }
    return ok({ feature, snapshot: dest, version: existing + 1, warnings });
  },

  'sd-skeleton'(args) {
    const src = args.srs;
    if (!src) return err('MISSING_ARG: --srs <path>');
    if (!fs.existsSync(src)) return err(`NOT_FOUND: ${src}`);
    let md; try { md = fs.readFileSync(src, 'utf8'); } catch (e) { return err(`READ_FAILED: ${e.message}`); }
    const srs = parseSrs(md);
    const feature = args.feature || slugify(srs.featureName || path.basename(src, path.extname(src)));
    const outPath = args.out || path.join(PATHS.specs, feature, 'SD.md');
    // Detail level: --detail / --full > the level of the SD being re-harvested
    // (/sf:resync --force must not flip it) > config.sd.detail > lean.
    // An existing SD with no recorded level predates lean, so it was full.
    if (args.detail != null && !SD_DETAILS.includes(args.detail)) {
      return err(`INVALID_DETAIL: --detail must be one of ${SD_DETAILS.join('|')}, got "${args.detail}"`);
    }
    let detail = args.full ? 'full' : args.detail;
    let detailFrom = detail ? 'flag' : null;
    if (!detail && fs.existsSync(outPath)) {
      try { detail = sdDetailOf(fs.readFileSync(outPath, 'utf8')) || 'full'; detailFrom = 'existing-sd'; } catch (_) { /* fall through */ }
    }
    if (!detail) {
      const cfgDetail = ((readJsonSafe(PATHS.config, {}) || {}).sd || {}).detail;
      if (SD_DETAILS.includes(cfgDetail)) { detail = cfgDetail; detailFrom = 'config'; }
    }
    if (!detail) { detail = 'lean'; detailFrom = 'default'; }
    const { sd, stats, warnings } = genSd(srs, { type: args.type, feature, detail });
    stats.detailFrom = detailFrom;
    if (args['dry-run']) return ok({ feature, stats, warnings, preview: sd.slice(0, 1200) + '\n...[truncated]' });
    // Clobber guard: a fresh harvest would overwrite an SD that sd-author/human
    // already cleaned (e.g. re-running /sf:ingest after a mid-ingest exit). On
    // resume, SKIP skeleton — don't re-run it. Pass --force to deliberately re-derive (resync).
    if (!args.force && fs.existsSync(outPath)) {
      return err(`SD_EXISTS: ${outPath} already exists — resume should SKIP skeleton (continue from the first missing artifact). Pass --force only to deliberately re-harvest.`);
    }
    ensureDir(path.dirname(outPath));
    try { fs.writeFileSync(outPath, sd); } catch (e) { return err(`WRITE_FAILED: ${e.message}`); }
    return ok({ feature, sd: outPath, stats, warnings });
  },

  // Adaptive router — the bit Task Master lacks. Score each FR -> fast|expand|deep.
  route(args) {
    const sd = args.sd;
    if (!sd) return err('MISSING_ARG: --sd <SD.md>');
    if (!fs.existsSync(sd)) return err(`NOT_FOUND: ${sd}`);
    const { fr } = readSdTables(sd);
    if (!fr) return err('NO_FR_TABLE: SD §5.1 Functional Requirements not found');
    const c = resolveCols(fr, SD_COLS.fr);
    const items = fr.rows.map(r => {
      const req = r[c.text];
      const score = scoreComplexity(req || '');
      return { id: r[c.id], requirement: req, priority: r[c.priority], source: r[c.source], score, route: routeFor(score) };
    });
    const summary = items.reduce((a, it) => { a[it.route] = (a[it.route] || 0) + 1; return a; }, {});
    // A shape-broken §5.1 routes on a truncated Requirement and reads the priority
    // from the wrong cell, so say so rather than returning a confident wrong route.
    const shape = tableShapeWarnings(fr, 'SD §5.1 FR table');
    // Transparent: an FR table that parsed to zero rows is a real signal (empty/malformed
    // §5.1), not a successful "nothing to route" — say so rather than a silent count:0.
    if (!items.length) return ok({ count: 0, summary: {}, items: [], note: 'FR table found but parsed 0 rows — check SD §5.1 formatting.', warnings: shape });
    return ok({ count: items.length, summary, items, warnings: shape });
  },

  // SD §13.2 Test Cases -> manual-test CHECKLIST.yaml scaffold (TODO markers gate on lint).
  'checklist-gen'(args) {
    const sd = args.sd;
    if (!sd) return err('MISSING_ARG: --sd <SD.md>');
    if (!fs.existsSync(sd)) return err(`NOT_FOUND: ${sd}`);
    const { tc } = readSdTables(sd);
    if (!tc || !tc.rows.length) return err('NO_TC_TABLE: SD §13.2 Test Cases not found');
    const feature = args.feature || slugify(path.basename(path.dirname(path.resolve(sd))) || 'feature');

    // Design type → decide HTTP-stub vs live-e2e scaffold. A library/internal/event-driven
    // feature has NO synchronous HTTP surface, so a `GET /api/v1/TODO` stub is wrong (forces
    // the user to rewrite every test). Read the SD preamble's `Design type: **...**`, or
    // `--type`, or fall back to whether the SD has a §9 API section.
    const sdText = fs.readFileSync(sd, 'utf8');
    const dtMatch = sdText.match(/Design type:\s*\*\*([^*]+)\*\*/i);
    // `\.?` after the optional sub-number: the template's own top heading is
    // `## 9. API Design`, which the stricter form missed (it only matched via the
    // `### 9.2 API Endpoints` subsection) — an SD with §9 but no §9.x subsection
    // silently classified as `internal` and got the live-e2e scaffold.
    const apiHeading = sdText.match(/^#{2,3}\s*9(\.\d+)?\.?\s+API.*$/im);
    let hasApiSection = !!apiHeading;
    if (hasApiSection) {
      // The template keeps the `## 9. API Design` heading even for a feature with no
      // HTTP endpoint, with a body like "Không áp dụng — internal CLI engine". Counting
      // that heading alone overrode an explicit `Design type: **internal**` and scaffolded
      // a fake `GET /api/v1/TODO` stub per test. A §9 whose body says it does not apply is
      // not an API section.
      const afterApi = sdText.slice(sdText.indexOf(apiHeading[0]) + apiHeading[0].length);
      const nextHeading = afterApi.search(/^#{2,3}\s+\S/m);
      const apiBody = (nextHeading >= 0 ? afterApi.slice(0, nextHeading) : afterApi);
      const apiBodyAscii = String(apiBody).normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/gi, 'd').toLowerCase();
      if (/\bn\/a\b|not applicable|\bkhong ap dung\b|\bno (new )?(http )?(endpoint|api)/.test(apiBodyAscii.trim().slice(0, 200))) {
        hasApiSection = false;
      }
    }
    const designType = String(args.type || (dtMatch && dtMatch[1]) || (hasApiSection ? 'api' : 'internal')).trim().toLowerCase();
    const httpSurface = designType === 'api' || designType === 'hybrid' || hasApiSection;
    const q = (s) => '"' + String(s || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';

    // Persistence → whether to scaffold config.db/config.redis + cleanup at all. The
    // template's own convention (sd-template.md §7) is "no DB change → delete §7
    // entirely", so no §7 heading is a real, common "no persistence" signal, not a
    // missing section to warn about. When §7 IS present, it can still explicitly say
    // there is none (a library/pure-transform/internal feature with no schema change) —
    // scaffolding db/redis/cleanup regardless meant EVERY checklist got Postgres +
    // Redis config blocks and a DELETE-rows cleanup stub even when SD §7 said plainly
    // there's no database or cache, busywork the fill-in step then has to notice and
    // strip by hand.
    const stripDiacritics = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '');
    const dbHeadingMatch = sdText.match(/^##\s*7\.?\s+.+$/m);
    let hasPersistence = !!dbHeadingMatch;
    if (hasPersistence) {
      const afterHeading = sdText.slice(sdText.indexOf(dbHeadingMatch[0]) + dbHeadingMatch[0].length);
      const nextH2 = afterHeading.search(/^##\s+\S/m);
      const body = stripDiacritics(nextH2 >= 0 ? afterHeading.slice(0, nextH2) : afterHeading).toLowerCase();
      const noPersistence = /\bn\/a\b|not applicable|stateless|no persistence/.test(body)
        || /\bno\b[^.\n]{0,40}\b(database|db|persistence|cache)\b/.test(body)
        || /\bkhong\b[^.\n]{0,40}\b(database|db|co so du lieu|cache)\b/.test(body);
      if (noPersistence) hasPersistence = false;
    }

    // Auth scaffold. `X-Userinfo` (the `payload:` token form) is a Summer/APISIX-SPECIFIC
    // convention — it is NOT a safe default. `Authorization: Bearer <token>` is what
    // everything else on the wire uses, so ONLY an explicitly-detected `summer` project
    // gets the payload form; every other classification (including `unknown`) scaffolds
    // `bearer:`. Defaulting the other way meant an unclassified project (e.g. Node +
    // custom Bearer API-key, which no dependency fingerprint catches) silently got an
    // X-Userinfo scaffold and 401'd EVERY generated test — a confusing failure that reads
    // like an app bug, versus an unfilled bearer token which 401s with an obvious fix.
    // Reuse detect-auth.sh (same heuristic the manual-test skill uses for reference-doc
    // routing) rather than re-deriving it here.
    // --auth overrides detection; any detection failure falls back to 'unknown'.
    const genWarnings = [];
    // IT budget (test-level-discipline FR-009): same shared check trace-build uses.
    // No Level column -> hasLevel false -> nothing counted, nothing warned (FR-019).
    // The same levels map drives the no-verify emission for `it` TCs below (FR-011).
    const tcLv = trace.parseTcLevels(tc, resolveCols(tc, SD_COLS.tc).id);
    {
      const budgetWarn = tcLv.hasLevel ? trace.itBudgetWarning(tcLv.levels, readJsonSafe(PATHS.config, {})) : null;
      if (budgetWarn) genWarnings.push(budgetWarn);
    }
    let authType = String(args.auth || '').trim().toLowerCase();
    if (!authType) {
      // Multi-repo hub: detect-auth.sh's own hub-reconciliation classifies EVERY
      // repo in config.repos and majority-votes across them — a feature scoped to
      // ONE repo (declared via trace-repos, or inferred from its file-links) gets
      // whichever classification wins hub-wide, not its own repo's. A feature
      // touching only a no-auth/HMAC-internal repo in a hub of 10 Summer/APISIX
      // services got the Summer X-Userinfo scaffold and 401'd every generated
      // test. Resolve the feature's own repo scope first (same --repos >
      // trace.json.repos > file-links precedence verify-code uses) and run
      // detect-auth.sh directly on that ONE repo when it resolves unambiguously;
      // otherwise fall back to the hub-wide scan (ambiguous / single-repo / no
      // feature context — unchanged prior behavior).
      let authRoot = process.cwd();
      try {
        const cfg = readJsonSafe(PATHS.config, {});
        const roots = resolveRepos(cfg);
        if (roots.length > 1 && roots.some(r => r.name)) {
          let scoped = null;
          let scopeVia = null;
          const explicitRepos = (typeof args.repos === 'string' && args.repos.trim())
            ? new Set(args.repos.split(',').map(s => s.trim()).filter(Boolean)) : null;
          if (explicitRepos) { scoped = explicitRepos; scopeVia = '--repos'; }
          if (!scoped && feature) {
            const tr = readTrace(feature);
            if (tr && Array.isArray(tr.repos) && tr.repos.length) { scoped = new Set(tr.repos); scopeVia = `feature ${feature} (declared)`; }
          }
          if (!scoped && feature) {
            const flPath = fileLinksPathFor(feature);
            if (fs.existsSync(flPath)) {
              const names = new Set(roots.map(r => r.name).filter(Boolean));
              const seen = new Set(((readJsonSafe(flPath, { links: [] }).links) || [])
                .map(l => String(l.file || '').split('/')[0]).filter(seg => names.has(seg)));
              if (seen.size) { scoped = seen; scopeVia = `feature ${feature} (file-links)`; }
            }
          }
          if (scoped && scoped.size === 1) {
            const rp = roots.find(r => scoped.has(r.name));
            if (rp) {
              authRoot = rp.root;
              genWarnings.push(`auth detection scoped to repo "${rp.name}" via ${scopeVia} (hub has ${roots.length} repos) — pass --auth <type> to override.`);
            }
          } else if (!scoped) {
            genWarnings.push(`auth detection scanned all ${roots.length} config.repos (no --repos, no declared/inferred repo scope for "${feature}") — this can pick the WRONG classification for a feature scoped to one repo. Declare it with \`trace-repos --feature ${feature} --set <repo>\`, or pass --auth <type> explicitly.`);
          }
        }
      } catch (e) { /* scoping is best-effort; fall through to hub-wide detection at cwd */ }
      try {
        const { execFileSync } = require('child_process');
        // detect-auth.sh prints rich diagnostics (stack detected, quick-probe hints,
        // "grep for the header here") to ITS OWN stderr by design — useful for a human
        // running it directly. execFileSync's default stdio INHERITS the child's
        // stderr straight into this process's own stderr, so those lines came out on
        // fd 2 right before this command's one-line JSON on fd 1. The engine's own
        // contract ("NEVER prints partial output... a single JSON Result on stdout")
        // held on stdout alone, but any caller that merges the two streams (2>&1, a
        // tool wrapper that captures combined output) saw the diagnostic prose land
        // BEFORE the JSON and failed to parse it — even though the command had
        // already succeeded and written the checklist file. Capture and discard
        // detect-auth.sh's stderr explicitly instead of inheriting it.
        authType = execFileSync(
          path.join(PLUGIN_ROOT, 'skills', 'manual-test', 'scripts', 'detect-auth.sh'),
          [authRoot],
          { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }
        ).trim();
      } catch (e) {
        authType = 'unknown';
      }
    }
    const isSummer = authType === 'summer';

    // Resolve columns by HEADER NAME, not position. sd-skeleton emits 4 cols
    // (TC ID | Flow | Test Case | Expected); sd-author commonly enriches §13.2 to
    // 6 cols (TC ID | Flow | Test Case | Input/Condition | Expected Result | FR).
    // Positional parsing grabbed "Input/Condition" as the expected value on the
    // richer table — header lookup makes it robust to either shape.
    const H = (tc.headers || []).map(h => String(h || '').toLowerCase());
    const col = (re, fallback) => { const i = H.findIndex(h => re.test(h)); return i >= 0 ? i : fallback; };
    const idIdx = col(/tc\s*id|^id$/, 0);
    const flowIdx = col(/flow/, 1);
    const caseIdx = col(/test\s*case/, 2);
    const expIdx = col(/expected/, H.length >= 5 ? 4 : 3); // "Expected Result" (rich) or "Expected" (skeleton)

    // group TC rows by Flow (US name)
    const byFlow = {};
    for (const r of tc.rows) {
      const tcId = r[idIdx], flow = r[flowIdx], testCase = r[caseIdx], expected = r[expIdx];
      const key = (flow || 'general').trim();
      (byFlow[key] = byFlow[key] || []).push({ tcId, testCase, expected, isEdge: /^edge:/i.test(testCase || '') });
    }

    const L = [];
    L.push('# Auto-generated by spec-flow checklist-gen from SD §13.2.');
    L.push('# Fill each test before running (lint-checklist.sh gates on remaining TODO markers):');
    L.push('#   request: method/path/token from SD §9.2 (event-driven: §10 Internal Process Design).');
    L.push('#     token: <name> must match a key under `tokens:` below.');
    L.push('#     unauthenticated test (expect 401 / public endpoint): `token: none`, or drop the line.');
    L.push('#   assertion — pick ONE by feature type:');
    L.push('#     read / transform (e.g. masking): expect.body field(s) == the SD Expected value.');
    L.push('#     mutation (writes a row/event):    add a verify: SQL block asserting the DB/Redis delta.');
    L.push('#     pure unit transform (no endpoint): not a manual test — tag [no-verify] or move to BUILD unit tests.');
    // Block mappings (not flow `{...}`) + quoted ${VAR}: a flow mapping containing
    // `${DB_NAME}` is INVALID YAML (the `{` opens a nested map) and crashes both
    // lint-checklist.sh and _checklist_runner.py, which yaml.safe_load the raw file
    // and expand ${VAR} only afterwards. Quoting keeps the var literal for that pass.
    L.push('config:');
    L.push('  base_url: "http://localhost:${SERVER_PORT:-8080}"');
    if (hasPersistence) {
      L.push('  db:');
      L.push('    host: localhost');
      L.push('    port: 5432');
      L.push('    database: "${DB_NAME}"');
      L.push('    username: "${DB_USER:-postgres}"');
      L.push('    password: "${DB_PASS:-postgres}"');
      L.push('  redis:');
      L.push('    host: localhost');
      L.push('    port: 6379');
    } else {
      genWarnings.push(dbHeadingMatch
        ? 'SD §7 declares no database/cache — skipped config.db/redis and the cleanup block.'
        : 'SD has no §7 Data Model section — skipped config.db/redis and the cleanup block (per the template convention: delete §7 entirely when there is no DB change). Pass --sd with a §7 section if this feature DOES have persistence.');
    }
    L.push('tokens:');
    L.push('  user_token:');
    if (isSummer) {
      L.push("    payload: '{\"iat\":1772680061,\"exp\":2088040061,\"sub\":\"${USER_ID}\"}'");
    } else {
      L.push('    bearer: "${TOKEN}"   # TODO: supply the real Bearer token — see references/auth-jwt-basic.md (login endpoint / IDP ROPC / static secret / API key)');
      if (authType !== 'jwt-basic') {
        L.push(`    # detected auth: ${authType} — scaffolded the standard Authorization: Bearer form.`);
        L.push('    # Summer/APISIX project instead? replace with: payload: \'{"iat":...,"exp":...,"sub":"${USER_ID}"}\'  (sent as X-Userinfo)');
      }
    }
    if (hasPersistence) {
      L.push('cleanup:');
      L.push("  all: | # TODO: DELETE test rows (LIKE 'TEST-%')");
    }
    L.push('suites:');
    let s = 0;
    for (const flow of Object.keys(byFlow)) {
      s++;
      // Smoke is the HAPPY-PATH SPINE, not the whole suite. Tagging every non-`Edge:`
      // test `smoke` made `--tag smoke` run the full set, collapsing the smoke →
      // regression escalation the skill promises: an SD whose §13.2 doesn't use the
      // `Edge:` naming convention (most of them) produced an all-smoke checklist.
      // Rule: the FIRST non-edge TC of each flow is that flow's smoke test; every
      // other TC — edge or not — is regression. One smoke test per user story.
      // A Level `it` TC is proven by an integration test, not curl-able: it is emitted
      // as no-verify and never takes the smoke slot (FR-011) — the smoke test is the
      // first non-edge TC that is NOT `it`. SDs without a Level column have no `it` TCs.
      const tests = byFlow[flow];
      const isIt = (t) => tcLv.hasLevel && tcLv.levels[String(t.tcId || '').trim()] === 'it';
      const smokeIdx = tests.findIndex(t => !t.isEdge && !isIt(t));
      const suiteTags = [];
      if (smokeIdx >= 0) suiteTags.push('smoke');
      if (tests.some((t, ti) => ti !== smokeIdx && !isIt(t))) suiteTags.push('regression');
      if (suiteTags.length === 0) suiteTags.push('no-verify');
      L.push(`  - id: suite-${s}`);
      L.push(`    name: ${q(flow)}`);
      L.push(`    tags: [${suiteTags.join(', ')}]`);
      L.push('    tests:');
      for (let ti = 0; ti < tests.length; ti++) {
        const t = tests[ti];
        const tag = ti === smokeIdx ? 'smoke' : 'regression';
        // Expected goes in a COMMENT (free SD prose — never inside a YAML value,
        // which would break the parser on backticks/quotes). The lint tripwire is
        // the clean `path: /api/v1/TODO` + `_assert: TODO` tokens.
        const expTxt = String(t.expected || '').replace(/\s+/g, ' ').trim().slice(0, 110) || '(see SD §13.2)';
        L.push(`      - id: ${t.tcId}`);
        L.push(`        name: ${q(t.testCase)}`);
        if (isIt(t)) {
          // No request/expect scaffold: checklist-status and lint-checklist classify the
          // test as no-verify from this tags list, so it never counts as a TODO stub.
          L.push('        tags: [no-verify]');
          L.push(`        # SD Expected Result: ${expTxt}`);
          L.push('        # proven by IT (Level: it) — retag regression to also check it live');
        } else if (httpSurface) {
          L.push(`        tags: [${tag}]`);
          L.push(`        # SD Expected Result: ${expTxt}`);
          L.push('        request:    # method/path/token from SD §9.2 (event-driven: §10) — GET for read/masking, POST/PUT/DELETE if mutating');
          L.push('          method: GET');
          L.push('          path: /api/v1/TODO');
          L.push('          token: user_token');
          L.push('        expect:');
          L.push(`          status: ${t.isEdge ? 422 : 200}   # confirm vs SD §9.3 / §12.2`);
          L.push('          body:     # read/transform: assert the response field(s) above. MUTATION: replace this body with a verify: SQL delta block.');
          L.push('            _assert: TODO');
        } else {
          // No HTTP surface (design-type: internal/library/event-driven) → live-e2e scaffold,
          // NOT a fake HTTP stub. Tagged live-e2e so checklist-status/lint treat it as verified
          // by a live run (surfaced as a VERIFICATION live gap). Retag [no-verify] if it's a
          // pure unit transform owned by BUILD.
          L.push(`        tags: [${tag}, live-e2e]`);
          L.push(`        # SD Expected Result: ${expTxt}`);
          L.push(`        # [live-e2e] design-type ${designType}: no synchronous HTTP surface — verify by a live`);
          L.push('        # run / observe the event or side-effect, then record it as a VERIFICATION live gap.');
          L.push('        # If this is a pure unit transform (a util case, no integration), retag [no-verify].');
        }
      }
    }
    // Suite granularity: suites are grouped by the §13.2 "Flow" column verbatim — if
    // every TC row carries its own distinct Flow value (no shared user-story/flow
    // label), grouping degenerates to one test per suite. That is silently a TRAP,
    // not just noisy: a single-test suite's lone test is always tagged `smoke` (the
    // "first non-edge TC is smoke, the rest are regression" rule needs ≥2 tests to
    // ever produce a `regression` tag) — so `--tag regression` skips it entirely and
    // silently, with no error, no "0 tests matched" — it just reports fewer PASS/FAIL
    // than TCs exist.
    const flowKeys = Object.keys(byFlow);
    const singletonSuites = flowKeys.filter(k => byFlow[k].length === 1).length;
    if (flowKeys.length > 1 && singletonSuites === flowKeys.length) {
      genWarnings.push(`all ${flowKeys.length} suites are single-test (every TC row in SD §13.2 has a distinct "Flow" value) — every suite's lone test is tagged smoke and NONE are regression, so \`--tag regression\` silently skips all ${tc.rows.length} tests. If these TCs share a user story/flow, give them the same Flow label in the SD so they group into one suite with a real smoke/regression split.`);
    } else if (flowKeys.length > 3 && singletonSuites > flowKeys.length / 2) {
      genWarnings.push(`${singletonSuites}/${flowKeys.length} suites are single-test — check that SD §13.2's Flow column groups related test cases under one shared label; a single-test suite's only test is always tagged smoke, never regression.`);
    }

    const yaml = L.join('\n') + '\n';
    const outPath = args.out || path.join(PATHS.specs, feature, 'CHECKLIST.yaml');
    const todoCount = (yaml.match(/TODO/g) || []).length;
    if (args['dry-run']) return ok({ feature, suites: s, tests: tc.rows.length, todo: todoCount, warnings: genWarnings, preview: yaml.slice(0, 900) + '\n...[truncated]' });
    if (!args.force && fs.existsSync(outPath)) {
      return err(`CHECKLIST_EXISTS: ${outPath} already exists — pass --force to regenerate (destructive: overwrites filled assertions). Use \`/sf:manual-test ${feature}\` to run the existing checklist.`);
    }
    ensureDir(path.dirname(outPath));
    try { fs.writeFileSync(outPath, yaml); } catch (e) { return err(`WRITE_FAILED: ${e.message}`); }
    return ok({ feature, checklist: outPath, suites: s, tests: tc.rows.length, todo: todoCount, warnings: genWarnings });
  },

  // -----------------------------------------------------------------------
  // checklist-status  [--feature <f>] [--file <path>]
  // Classify each test in a CHECKLIST.yaml so you don't have to eyeball the file
  // to know what's ready: filled / scaffold (still has the gen tripwires
  // `path: /api/v1/TODO` or `_assert: TODO`) / no-verify / live-e2e (tagged).
  // Returns ok({ total, counts, byStatus, ready }). Zero-dep line parse (no YAML lib).
  // -----------------------------------------------------------------------
  'checklist-status'(args) {
    const { feature, source: featureSource } = resolveActiveFeature(args.feature);
    const file = args.file || (feature ? path.join(PATHS.specs, feature, 'CHECKLIST.yaml') : null);
    if (!file) return err('MISSING_ARG: --feature <f> or --file <path>');
    if (!fs.existsSync(file)) return err(`NOT_FOUND: ${file}`);
    let raw; try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { return err(`READ_FAILED: ${e.message}`); }
    // Split into test blocks: each begins at `- id: <X>` where X is not a `suite-` id.
    const tests = [];
    let cur = null;
    for (const ln of raw.split(/\r?\n/)) {
      const m = ln.match(/^\s*-\s*id:\s*(\S+)/);
      if (m) {
        if (/^suite-/i.test(m[1])) { cur = null; continue; } // suite header, not a test
        cur = { id: m[1], body: [] };
        tests.push(cur);
      } else if (cur) cur.body.push(ln);
    }
    const classify = (t) => {
      // Drop full-line comments first — checklist-gen's own scaffold hints (e.g.
      // "retag [no-verify]") mention both carve-out tags in prose, so scanning
      // comment text made every scaffolded test misclassify regardless of its
      // actual tags: line. Only real YAML content should drive classification.
      const bodyNoComments = t.body.filter((ln) => !/^\s*#/.test(ln)).join('\n');
      const blob = t.id + '\n' + bodyNoComments;
      // Match the bare token (word-boundary) so BOTH a tags-list entry (`tags: [smoke, no-verify]`)
      // AND a bracketed-name marker (`[no-verify]`) are recognized — same source of truth as
      // lint-checklist (which reads the tags list). Avoids the "mark it in two places" trap.
      if (/\bno-verify\b/i.test(blob)) return 'no-verify';
      if (/\blive-e2e\b/i.test(blob)) return 'live-e2e';
      if (/\/api\/v1\/TODO|_assert:\s*TODO/.test(blob)) return 'scaffold';
      return 'filled';
    };
    const byStatus = { filled: [], scaffold: [], 'no-verify': [], 'live-e2e': [] };
    for (const t of tests) byStatus[classify(t)].push(t.id);
    const counts = Object.fromEntries(Object.entries(byStatus).map(([k, v]) => [k, v.length]));
    const ready = counts.scaffold === 0;
    return ok({
      feature, featureSource, file, total: tests.length, counts, byStatus, ready,
      note: ready
        ? 'no scaffold stubs left — fillable tests are filled or explicitly tagged; ready to run/lint.'
        : `${counts.scaffold} scaffold test(s) still have TODO stubs — fill from the SD, or tag [no-verify] / [live-e2e].`,
    });
  },

  // -----------------------------------------------------------------------
  // -----------------------------------------------------------------------
  // checkpoint-write  --feature <f> --task <id-or-title>
  //                   [--phase <RED|GREEN|REFACTOR|CHECKLIST|VERIFY>]
  //                   [--done <csv-of-files>] [--next <what-to-do>]
  //                   [--decision <key-decisions>]
  //
  // Writes (overwrites) .spec-flow/specs/<feature>/checkpoint.md — a single
  // file capturing mid-task state so a fresh agent can resume without re-deriving.
  // Cleared by checkpoint-clear when task reaches done.
  // -----------------------------------------------------------------------
  'checkpoint-write'(args) {
    const feature = args.feature;
    if (!feature) return err('MISSING_ARG: --feature');
    const task = args.task;
    if (!task) return err('MISSING_ARG: --task (task id or title)');
    const lines = [
      `# Checkpoint — ${feature}`,
      `task: ${task}`,
      args.phase ? `phase: ${args.phase}` : '',
      '',
      '## Done this session',
      args.done || '(none recorded)',
      '',
      '## Next',
      args.next || '(see SD)',
      '',
    ];
    if (args.decision) lines.push('## Decisions', args.decision, '');
    const content = lines.join('\n') + '\n';
    const outPath = path.join(PATHS.specs, feature, 'checkpoint.md');
    ensureDir(path.dirname(outPath));
    try { fs.writeFileSync(outPath, content); } catch (e) { return err(`WRITE_FAILED: ${e.message}`); }
    return ok({ feature, checkpoint: outPath, task, phase: args.phase || null });
  },

  // -----------------------------------------------------------------------
  // checkpoint-clear  --feature <f>
  // Remove checkpoint.md after task reaches done.
  // -----------------------------------------------------------------------
  'checkpoint-clear'(args) {
    const feature = args.feature;
    if (!feature) return err('MISSING_ARG: --feature');
    const p = path.join(PATHS.specs, feature, 'checkpoint.md');
    if (!fs.existsSync(p)) return ok({ feature, cleared: false });
    try { fs.unlinkSync(p); } catch (e) { return err(`DELETE_FAILED: ${e.message}`); }
    return ok({ feature, cleared: true });
  },

  // -----------------------------------------------------------------------
  // srs-diff  --new <srs.md> [--old <snapshot.md>]
  // Best-effort diff between two SRS versions using parseSrs(). Outputs
  // CHANGESET { added, changed, removed } each {kind, text, ...}.
  // NOTE: SRS is free-form — this is best-effort. The SD is the authoritative
  // controlled artifact; treat this output as a hint for sd-author.
  // -----------------------------------------------------------------------
  'srs-diff'(args) {
    const newPath = args.new;
    if (!newPath) return err('MISSING_ARG: --new <srs.md>');
    if (!fs.existsSync(newPath)) return err(`NOT_FOUND: ${newPath}`);

    // Resolve old snapshot: explicit --old, else the latest snapshot OF THIS FEATURE.
    // Feature = --feature, else the SRS basename (snapshots are `<feature>-NNN.md`).
    // Pick by NAME (the NNN version), not mtime — a touch/copy of an old file must not
    // win, and we must never diff against another feature's snapshot (mtime did both).
    let oldPath = args.old || null;
    if (!oldPath && fs.existsSync(PATHS.snapshots)) {
      const feature = args.feature || slugify(path.basename(newPath).replace(/\.md$/i, ''));
      const featRe = new RegExp(`^${feature.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-\\d+\\.md$`);
      let snaps = fs.readdirSync(PATHS.snapshots).filter(f => featRe.test(f));
      // Fallback: if none match this feature (older un-prefixed snapshots), use all .md.
      if (!snaps.length) snaps = fs.readdirSync(PATHS.snapshots).filter(f => f.endsWith('.md'));
      snaps.sort();  // lexicographic → `<feature>-001` < `-002` < ... → last = latest
      if (snaps.length) oldPath = path.join(PATHS.snapshots, snaps[snaps.length - 1]);
    }
    if (!oldPath || !fs.existsSync(oldPath)) {
      return err('NO_OLD_SRS: provide --old <snapshot.md> or run srs-snapshot first');
    }

    let newMd, oldMd;
    try { newMd = fs.readFileSync(newPath, 'utf8'); } catch (e) { return err(`READ_FAILED (new): ${e.message}`); }
    try { oldMd = fs.readFileSync(oldPath, 'utf8'); } catch (e) { return err(`READ_FAILED (old): ${e.message}`); }

    const newSrs = parseSrs(newMd);
    const oldSrs = parseSrs(oldMd);

    const added = [], changed = [], removed = [];

    // Helper: normalize text for comparison. `.normalize('NFC')` matters for a Vietnamese
    // (or any diacritic-heavy) SRS: the SAME visible text can be encoded as precomposed
    // characters (NFC, one codepoint per glyph) or decomposed ones (NFD, base letter +
    // combining marks) depending on which editor/OS last touched the file — common when
    // a snapshot copy and the working SRS pass through different tools. Two byte-different
    // but visually-identical strings compared without normalizing read as a real edit:
    // every affected row/bullet shows up as a phantom removed+added pair, so an SRS with
    // no actual content change can round-trip against its own snapshot as dozens of
    // "changes" — which is exactly what defeats the `emptyChangeset` wrong-input guard.
    const norm = (s) => String(s || '').normalize('NFC').replace(/\s+/g, ' ').toLowerCase().trim();

    // Diff user stories (by id)
    const newUsMap = Object.fromEntries((newSrs.stories || []).map(s => [s.id, s]));
    const oldUsMap = Object.fromEntries((oldSrs.stories || []).map(s => [s.id, s]));
    for (const [id, story] of Object.entries(newUsMap)) {
      if (!oldUsMap[id]) {
        added.push({ kind: 'us', id, text: story.name, name: story.name });
        // also flag new ACs
        for (const ac of story.acceptance || []) added.push({ kind: 'ac', usId: id, text: ac });
      } else {
        const old = oldUsMap[id];
        if (norm(story.name) !== norm(old.name)) {
          changed.push({ kind: 'us', id, text: story.name, oldText: old.name });
        }
        // AC diff by text
        const newAcs = new Set((story.acceptance || []).map(norm));
        const oldAcs = new Set((old.acceptance || []).map(norm));
        for (const ac of (story.acceptance || [])) { if (!oldAcs.has(norm(ac))) added.push({ kind: 'ac', usId: id, text: ac }); }
        for (const ac of (old.acceptance || [])) { if (!newAcs.has(norm(ac))) removed.push({ kind: 'ac', usId: id, text: ac }); }
      }
    }
    for (const id of Object.keys(oldUsMap)) {
      if (!newUsMap[id]) {
        removed.push({ kind: 'us', id, text: oldUsMap[id].name });
        for (const ac of oldUsMap[id].acceptance || []) removed.push({ kind: 'ac', usId: id, text: ac });
      }
    }

    // Diff NFR rows (by first cell text)
    const diffTableRows = (oldT, newT, kind) => {
      const oldRows = (oldT && oldT.rows) ? oldT.rows : [];
      const newRows = (newT && newT.rows) ? newT.rows : [];
      const oldSet = new Map(oldRows.map(r => [norm(r[0]), r]));
      const newSet = new Map(newRows.map(r => [norm(r[0]), r]));
      for (const [k, r] of newSet) {
        if (!oldSet.has(k)) added.push({ kind, text: r[0], row: r });
        else {
          const oldR = oldSet.get(k);
          if (r.map(norm).join('|') !== oldR.map(norm).join('|')) changed.push({ kind, text: r[0], row: r, oldRow: oldR });
        }
      }
      for (const [k, r] of oldSet) { if (!newSet.has(k)) removed.push({ kind, text: r[0], row: r }); }
    };
    diffTableRows(oldSrs.nfr, newSrs.nfr, 'nfr');
    diffTableRows(oldSrs.businessLogic, newSrs.businessLogic, 'bl');
    diffTableRows(oldSrs.stateTable, newSrs.stateTable, 'state');
    // ID-prefixed FR-/TC-/NFR- tables (parseSrs's language-independent fallback harvest,
    // used when the SRS has no keyword-headed table or user-story structure — exactly
    // the shape genSd falls back to §5.1/§5.2/§13.2 from). These were never diffed here:
    // a real edit to an FR row's requirement text, an error-code mapping, a validation
    // limit, or a TC row read as 0 changes — srs-diff was blind to the one table shape
    // this project's own SRS actually uses.
    diffTableRows(oldSrs.frTable, newSrs.frTable, 'fr');
    diffTableRows(oldSrs.tcTable, newSrs.tcTable, 'tc');
    diffTableRows(oldSrs.nfrTable, newSrs.nfrTable, 'nfr');

    const changeset = { added, changed, removed };
    const counts = { added: added.length, changed: changed.length, removed: removed.length };
    const anchorEmpty = counts.added + counts.changed + counts.removed === 0;

    // Prose fallback — an SRS written as prose bullets (no US-/anchored-id rows, no
    // keyword tables) is invisible to the anchor diff above, so a heavily-edited
    // revision would read 0/0/0 ("parser-blind", NOT "no change"). Diff bullets per
    // section so a real revision never reads as an empty changeset.
    const oldProse = parseProseBullets(oldMd);
    const newProse = parseProseBullets(newMd);
    const proseAdded = [], proseRemoved = [];
    const allTitles = new Set([...oldProse.keys(), ...newProse.keys()]);
    for (const title of allTitles) {
      const o = oldProse.get(title) || [], n = newProse.get(title) || [];
      const oSet = new Set(o.map(norm)), nSet = new Set(n.map(norm));
      for (const b of n) if (!oSet.has(norm(b))) proseAdded.push({ kind: 'prose', section: title, text: b.slice(0, 240) });
      for (const b of o) if (!nSet.has(norm(b))) proseRemoved.push({ kind: 'prose', section: title, text: b.slice(0, 240) });
    }
    const prose = { added: proseAdded, removed: proseRemoved };
    const proseCounts = { added: proseAdded.length, removed: proseRemoved.length };
    const proseEmpty = proseCounts.added + proseCounts.removed === 0;
    const proseSections = [...new Set([...proseAdded, ...proseRemoved].map(e => e.section))];

    // Diagnostics: how many anchor-diffable items each side actually had. old=0 AND
    // new=0 means the anchor diff never stood a chance — its 0/0/0 says nothing.
    const rowsOf = (t) => (t && t.rows) ? t.rows.length : 0;
    const anchorCount = (s) => (s.stories || []).length + rowsOf(s.nfr) + rowsOf(s.businessLogic) + rowsOf(s.stateTable)
      + rowsOf(s.frTable) + rowsOf(s.tcTable) + rowsOf(s.nfrTable);
    const anchors = { old: anchorCount(oldSrs), new: anchorCount(newSrs) };

    // emptyChangeset is the resync wrong-input gate: only true when BOTH layers saw
    // nothing. Anchor-empty + prose-changes = a genuine revision of an anchor-free SRS.
    const empty = anchorEmpty && proseEmpty;
    const hint = empty
      ? `0 changes vs snapshot "${path.basename(oldPath)}" — this doc may not be a revision of the tracked feature. If it's a new/different feature use /sf:ingest; for a spec tweak use /sf:change. Only continue resync if you expected an empty delta.`
      : (anchorEmpty && !proseEmpty)
        ? `anchor-level diff found nothing (diffable anchors: old=${anchors.old}, new=${anchors.new}) but prose-level diff found ${proseCounts.added} added / ${proseCounts.removed} removed bullet(s) in section(s): ${proseSections.slice(0, 6).join(' · ')}. This IS a revision — feed data.prose to sd-author; trace-impact accepts this result file directly via --changeset (it harvests FR-/TC-/ERR_ ids mentioned in the changed text).`
        : null;
    return ok({
      changeset, counts,
      prose, proseCounts, proseSections,
      anchors,
      emptyChangeset: empty,
      hint,
      note: 'best-effort: SRS is free-form; treat as hint for sd-author. The SD is the authoritative controlled artifact.',
    });
  },

  // -----------------------------------------------------------------------
  // state-update  [--feature f] [--note "..."]
  // Write/refresh .spec-flow/STATE.md — a <100-line living index.
  // -----------------------------------------------------------------------
  'state-update'(args) {
    const feature = args.feature || null;
    const note = args.note || null;
    const now = new Date().toISOString();
    // --shipped records the ship in specs/<feature>/ship.json. It needs its own
    // file: STATE.md is regenerated wholesale on every run, so a marker written
    // into it would not survive the next update. Requires an explicit --feature
    // for the same reason trace-link does — it is a per-feature write.
    if (args.shipped && !feature) return err('MISSING_ARG: --feature <f> required with --shipped');

    // Try to read trace for task counts and feature name (per-feature durable copy
    // when --feature is given, else the active-feature mirror).
    // D3: state-update reports task counts from nodes.tasks, which is DERIVED and
    // no longer persisted in trace.json — hydrate before reading it.
    const rawTrace = readTrace(feature);
    const trace = rawTrace ? hydrateTrace(feature, rawTrace) : rawTrace;
    const traceTasks = (trace && trace.nodes && trace.nodes.tasks) || [];
    const featureName = feature || (trace && trace.feature) || 'unknown';

    // Also try Task Master tasks.json
    const tmCandidates = [
      path.join(process.cwd(), '.taskmaster', 'tasks', 'tasks.json'),
    ];
    let tmTasks = null;
    for (const c of tmCandidates) {
      if (fs.existsSync(c)) { tmTasks = readJsonSafe(c, null); break; }
    }

    // Count tasks by status
    let taskCountsByStatus = {};
    let totalTasks = 0;
    if (tmTasks) {
      const rawTasks = readTmTasks(tmTasks, featureName === 'unknown' ? undefined : featureName);
      totalTasks = rawTasks.length;
      for (const t of rawTasks) {
        const s = t.status || 'unknown';
        taskCountsByStatus[s] = (taskCountsByStatus[s] || 0) + 1;
      }
    } else if (traceTasks.length) {
      totalTasks = traceTasks.length;
      for (const t of traceTasks) {
        const s = t.status || 'unknown';
        taskCountsByStatus[s] = (taskCountsByStatus[s] || 0) + 1;
      }
    }

    // Compute rough "current position"
    const done = taskCountsByStatus.done || 0;
    const inProgress = taskCountsByStatus['in-progress'] || taskCountsByStatus.inprogress || 0;
    const pending = taskCountsByStatus.pending || taskCountsByStatus.todo || 0;
    const review = taskCountsByStatus.review || 0;

    let position = 'No tasks tracked';
    if (totalTasks > 0) {
      const pct = Math.round((done / totalTasks) * 100);
      position = `${done}/${totalTasks} tasks done (${pct}%)`;
      if (inProgress > 0) position += ` · ${inProgress} in-progress`;
      if (review > 0) position += ` · ${review} in-review`;
    }

    // Derive blockers (tasks in review state hint at potential blockers)
    const blockers = [];
    if (tmTasks) {
      const rawTasks = readTmTasks(tmTasks, featureName === 'unknown' ? undefined : featureName);
      for (const t of rawTasks) {
        if (t.status === 'review' || t.status === 'blocked') {
          blockers.push(`task #${t.id} "${t.title || ''}" [${t.status}]`);
        }
      }
    }

    // Counts from trace
    const trFr = (trace && trace.nodes && trace.nodes.fr) ? trace.nodes.fr.length : 0;
    const trTc = (trace && trace.nodes && trace.nodes.tc) ? trace.nodes.tc.length : 0;
    const trLinks = (trace && trace.links) ? trace.links.length : 0;

    const statusLines = Object.entries(taskCountsByStatus)
      .map(([s, n]) => `  ${s}: ${n}`)
      .join('\n') || '  (none)';

    // ---- Deterministic NEXT STEP (re-orients the agent after context loss) ----
    // Decision ladder driven purely by artifacts on disk — no AI, no guessing.
    const shipPath = featureName !== 'unknown' ? shipFileFor(featureName) : null;
    if (args.shipped && shipPath) {
      ensureDir(path.join(PATHS.specs, featureName));
      const prevShip = readJsonSafe(shipPath, null);
      const shipRec = {
        feature: featureName,
        // Keep the FIRST ship time; a re-run records the latest instead of
        // rewriting history (a feature ships once, then gets revised).
        shippedAt: (prevShip && prevShip.shippedAt) || now,
        lastShipUpdate: now,
        ref: args.ref || (prevShip && prevShip.ref) || null,
        note: note || (prevShip && prevShip.note) || null,
      };
      try { fs.writeFileSync(shipPath, JSON.stringify(shipRec, null, 2) + '\n'); }
      catch (e) { return err(`WRITE_FAILED: ${e.message}`); }
    }
    const shipped = shipPath ? readJsonSafe(shipPath, null) : null;
    const sdPath = path.join(process.cwd(), PATHS.specs, featureName, 'SD.md');
    const checklistPath = path.join(process.cwd(), PATHS.specs, featureName, 'CHECKLIST.yaml');
    const verificationPath = path.join(process.cwd(), PATHS.specs, featureName, 'VERIFICATION.md');
    let nextStep;
    if (featureName === 'unknown' || !fs.existsSync(sdPath)) {
      nextStep = 'No SD — run `/sf:ingest <srs>`.';
    } else {
      let sdTodos = 0;
      let sdOtherBlockers = [];
      try {
        const sdText = fs.readFileSync(sdPath, 'utf8');
        sdTodos = countSdTodos(sdText);
        sdOtherBlockers = sdGates.sdGate(sdText, { sdPath }).blockers.filter((b) => !b.startsWith('TODO_MANUAL_REVIEW'));
      } catch {}
      if (sdTodos > 0) {
        nextStep = `SD has ${sdTodos} \`TODO:MANUAL-REVIEW\` — clear + approve, then \`/sf:checklist ${featureName}\` (no \`parse_prd\` until 0).`;
      } else if (sdOtherBlockers.length && totalTasks === 0) {
        nextStep = `SD has ${sdOtherBlockers.length} blocker(s) (blocking question or design-review finding) — \`sd-lint --feature ${featureName}\` lists them; resolve before \`parse_prd\`.`;
      } else if (!fs.existsSync(checklistPath)) {
        nextStep = `SD clean — \`/sf:checklist ${featureName}\`.`;
      } else if (totalTasks === 0) {
        nextStep = `\`/sf:phase ${featureName}\` — it seeds tasks (parse-prd, agent-run) then implements.`;
      } else if (pending + inProgress > 0) {
        nextStep = `\`/sf:phase ${featureName}\` — ${pending} pending · ${inProgress} wip${review ? ` · ${review} review (\`/sf:phase\` re-drives these first)` : ''}.`;
      } else if (review > 0) {
        nextStep = `${review} task(s) in \`review\` — \`/sf:phase ${featureName}\` picks them up first (re-run smoke → close if passed, re-attempt if failed). next_task alone skips review, so re-running the loop is correct, not a no-op.`;
      } else {
        let verified = false;
        try { verified = VERIFIED_STATUS_RE.test(fs.readFileSync(verificationPath, 'utf8')); } catch {}
        // Shipped is the ladder's terminal rung. Without it `verified` was the last
        // one, so a feature that had already shipped kept being told to ship — the
        // re-anchor hook repeated that instruction every turn, forever, with no
        // artifact on disk able to contradict it.
        if (shipped) {
          const when = String(shipped.shippedAt || '').slice(0, 10);
          nextStep = `Shipped${when ? ` ${when}` : ''}${shipped.ref ? ` (${shipped.ref})` : ''} — nothing pending. Revise it with \`/sf:change ${featureName}\`, or start the next feature with \`/sf:ingest\`.`;
          // FR-023: the re-anchor hook prints this line every turn, so it is where an
          // open backlog is actually seen after a ship. No open items → unchanged (FR-024).
          const openBacklog = backlog.readRecords(PATHS.backlog)
            .filter((i) => i.status === 'open')
            .sort(backlog.compareItems);
          if (openBacklog.length) {
            nextStep += ` Backlog: ${openBacklog.length} open — top: ${openBacklog[0].id} "${openBacklog[0].title}" (\`backlog-list\`).`;
          }
        } else {
          nextStep = verified
            ? 'Done + verified — ship: stage, then `commit` skill (push).'
            : `Done — \`/sf:manual-test ${featureName}\` (runs smoke + regression + records VERIFICATION).`;
        }
      }
    }

    const L = [];
    L.push(`# STATE — ${featureName}`);
    L.push('');
    L.push(`> Generated: ${now}`);
    L.push('');
    L.push('## Position');
    L.push('');
    L.push(`- Feature: **${featureName}**`);
    L.push(`- Progress: ${position}`);
    if (shipped) L.push(`- Shipped: ${shipped.shippedAt}${shipped.ref ? ` · ${shipped.ref}` : ''}`);
    if (note) L.push(`- Note: ${note}`);
    L.push('');
    L.push('## Next Step');
    L.push('');
    L.push(`- ${nextStep}`);
    L.push('');
    L.push('## Task Counts by Status');
    L.push('');
    L.push(statusLines);
    L.push('');
    if (trFr || trTc) {
      L.push('## Trace Coverage');
      L.push('');
      L.push(`- FR: ${trFr} · TC: ${trTc} · Links: ${trLinks}`);
      L.push('');
    }
    if (blockers.length) {
      L.push('## Blockers');
      L.push('');
      for (const b of blockers) L.push(`- ${b}`);
      L.push('');
    } else {
      L.push('## Blockers');
      L.push('');
      L.push('- (none)');
      L.push('');
    }
    L.push('## Last Activity');
    L.push('');
    L.push(`- ${now}${note ? ' — ' + note : ''}`);
    L.push('');

    // Keep under ~100 lines — truncate task counts if huge
    const stateContent = L.join('\n');
    const lineCount = L.length;

    ensureDir(PATHS.stateDir);
    // Durable per-feature copy + active-feature mirror — the same split trace-build
    // uses. Before this, STATE.md was a lone global: a state-update for feature B
    // erased feature A's position with nothing to restore from, and the session
    // re-anchor hook (which reads the mirror) silently re-anchored a parallel
    // session onto the wrong feature. Now `state-update --feature A` regenerates
    // A's view from A's durable trace at any time.
    // 1.1.0: in a git repo STATE.md is written per feature only, and this
    // worktree's active pointer is updated; the global mirror is written only
    // outside git or with config.state.globalMirror: true (see trace-build).
    const mirrorOn = globalMirrorEnabled();
    let prevMirrorFeature = null;
    if (mirrorOn) { try { prevMirrorFeature = stateFeatureOf(fs.readFileSync(STATE_FILE, 'utf8')); } catch {} }
    let switchedFrom = (prevMirrorFeature && prevMirrorFeature !== featureName) ? prevMirrorFeature : null;
    const stateWarnings = [];
    const perFeatureState = featureName !== 'unknown' ? stateFileFor(featureName) : null;
    let pointer = null;
    try {
      if (perFeatureState) {
        ensureDir(path.join(PATHS.specs, featureName));
        fs.writeFileSync(perFeatureState, stateContent); // durable per-feature source of truth
      }
      if (mirrorOn) fs.writeFileSync(STATE_FILE, stateContent); // legacy active-feature mirror
      if (perFeatureState) pointer = writeActivePointer(featureName);
      if (!mirrorOn && pointer && pointer.previous && pointer.previous !== featureName) switchedFrom = pointer.previous;
    } catch (e) { return err(`WRITE_FAILED: ${e.message}`); }
    // A switch away from a feature with no ship record — the case where it may
    // still be open — is a warning, not an inert field.
    if (switchedFrom && !fs.existsSync(shipFileFor(switchedFrom))) {
      stateWarnings.push(mirrorOn
        ? `ACTIVE FEATURE SWITCHED: the global .spec-flow/STATE.md mirror moved from "${switchedFrom}" to "${featureName}", and "${switchedFrom}" has no ship record — if it is still in-progress, its position is no longer reflected by the global mirror. Its durable state survives at .spec-flow/specs/${switchedFrom}/STATE.md; re-run \`state-update --feature ${switchedFrom}\` before resuming that feature.`
        : `ACTIVE FEATURE SWITCHED (this worktree): bare commands here now resolve to "${featureName}" instead of "${switchedFrom}", which has no ship record. Other worktrees and feature branches are unaffected. Resume "${switchedFrom}" on its feature branch, or pass --feature ${switchedFrom}.`);
    }

    // Epic field — only when feature has a reverse-link file (FR-023)
    let epicField = {};
    if (featureName && featureName !== 'unknown') {
      const epicLinkPath = path.join(PATHS.specs, featureName, 'EPIC');
      if (fs.existsSync(epicLinkPath)) {
        try {
          const epicId = fs.readFileSync(epicLinkPath, 'utf8').trim();
          const epicMdPath = path.join(STATE_DIR, 'epics', epicId, 'EPIC.md');
          let epicProgress = { done: 0, total: 0, shipped: 0 };
          if (fs.existsSync(epicMdPath)) {
            const epicMd = fs.readFileSync(epicMdPath, 'utf8');
            const subMatch = epicMd.match(/##\s+Sub-features\s*\n([\s\S]*?)(?=\n##|$)/);
            const subs = subMatch ? subMatch[1].match(/^-\s+(\S+)/gm) || [] : [];
            const subSlugs = subs.map(l => l.replace(/^-\s+/, ''));
            epicProgress.total = subSlugs.length;
            for (const sub of subSlugs) {
              if (fs.existsSync(path.join(PATHS.specs, sub, 'ship.json'))) epicProgress.shipped++;
              const subTasks = tmTasks ? readTmTasks(tmTasks, sub) : [];
              if (subTasks.length > 0 && subTasks.every(t => String(t.status || '') === 'done')) epicProgress.done++;
            }
          }
          epicField = { epic: { id: epicId, progress: epicProgress } };
        } catch {}
      }
    }
    // A ship is the moment the user is looking at the result, so it is where a leftover
    // linked worktree gets named — each one is a full checkout that nothing else removes.
    const wtField = args.shipped ? { worktrees: collectWorktrees() } : {};
    if (args.shipped && wtField.worktrees.length) stateWarnings.push(worktreeReminder(wtField.worktrees));
    return ok({ state: mirrorOn ? STATE_FILE : perFeatureState, perFeatureState, activePointer: pointer ? pointer.path : null, switchedFrom, shipped: shipped ? { shippedAt: shipped.shippedAt, ref: shipped.ref } : null, lines: lineCount, nextStep, warnings: stateWarnings, ...wtField, ...epicField });
  },

  // -----------------------------------------------------------------------
  // worktree-info
  // Lists the linked git worktrees this project is running in (cwd plus every
  // config.repos root) with size and the exact removal command. Read-only: it never
  // removes anything — run the command from the main worktree once the PR is merged.
  // Returns ok({ worktrees:[{path,mainWorktree,branch,sizeMb,removeCommand,repo}], reminder }).
  // -----------------------------------------------------------------------
  'worktree-info'() {
    const worktrees = collectWorktrees();
    return ok({ worktrees, reminder: worktrees.length ? worktreeReminder(worktrees) : null });
  },

  // -----------------------------------------------------------------------
  // wave-plan  [--max <n>]
  // Dependency-aware visibility: which pending tasks are workable NOW.
  // Reads .taskmaster/tasks/tasks.json (tagged or flat) and returns the READY
  // SET — pending tasks whose every dependency is already done — capped at
  // --max (default 3). Pure, no AI. A planning/visibility helper; the agent may
  // also use it as a correctness check before working tasks concurrently.
  // Returns ok({ ready:[{id,title,deps}], readyCount, blockedCount, inProgressCount, doneCount, total, max }).
  // -----------------------------------------------------------------------
  // sd-slice — the part of the SD one task needs, for the executor spawn prompt.
  // ids = --ids + FR/TC ids named in the task text (title/description/details/
  // testStrategy, subtasks) + trace fr-task links for the task; each FR then
  // brings its fr-tc TCs. Output: verbatim rows + a line-numbered outline of the
  // rest, so the executor reads other sections by range instead of the whole SD.
  'sd-slice'(args) {
    const { feature } = resolveActiveFeature(args.feature || args.tag);
    if (!feature) return err('NO_FEATURE: pass --feature <feature>');
    const sdPath = args.sd || path.join(STATE_DIR, 'specs', feature, 'SD.md');
    if (!fs.existsSync(sdPath)) return err(`SD_NOT_FOUND: ${sdPath}`);
    if (!args.task && !args.ids) return err('USAGE: sd-slice --feature <feature> (--task <id> | --ids FR-001,TC-002) [--sd <path>] [--out <file>]');

    const ids = new Set(sdSlice.idsFromText(args.ids || ''));
    const via = [];
    if (args.ids) via.push('--ids');
    let taskTitle = null;
    if (args.task) {
      const tmPath = path.join(process.cwd(), '.taskmaster', 'tasks', 'tasks.json');
      const tasks = readTmTasks(readJsonSafe(tmPath, null), feature);
      const [parentId, subId] = String(args.task).split('.');
      const parent = tasks.find((t) => String(t.id) === parentId);
      if (!parent) return err(`ERR_TASK_NOT_FOUND: task ${args.task} in tag ${feature}`);
      const textOf = (t) => [t.title, t.description, t.details, t.testStrategy].filter(Boolean).join('\n');
      const subs = Array.isArray(parent.subtasks) ? parent.subtasks : [];
      const picked = subId ? [taskCore.findSubtask(subs, parentId, subId)].filter(Boolean) : subs;
      if (subId && !picked.length) return err(`ERR_TASK_NOT_FOUND: subtask ${args.task} in tag ${feature}`);
      taskTitle = (subId ? picked[0].title : parent.title) || null;
      const fromText = sdSlice.idsFromText([textOf(parent), ...picked.map(textOf)].join('\n'));
      if (fromText.length) via.push('task text');
      fromText.forEach((i) => ids.add(i));

      const raw = readTrace(feature);
      const tr = raw ? hydrateTrace(feature, raw) : null;
      const links = (tr && tr.links) || [];
      // A link's `from` can hold several ids in one string ("FR-084,FR-001") when
      // trace-link was given a comma list for --fr — split it, never trust it raw.
      const linked = links.filter((l) => l.type === 'fr-task' && String(l.to) === parentId).flatMap((l) => sdSlice.idsFromText(l.from));
      if (linked.length) via.push('trace fr-task');
      linked.forEach((i) => ids.add(i));
      const frs = [...ids].filter((i) => i.startsWith('FR-'));
      const tcs = links.filter((l) => l.type === 'fr-tc' && frs.includes(String(l.from).toUpperCase())).map((l) => String(l.to).toUpperCase());
      if (tcs.length) via.push('trace fr-tc');
      tcs.forEach((i) => ids.add(i));
    }

    const sdText = fs.readFileSync(sdPath, 'utf8');
    const s = sdSlice.sliceSd(sdText, ids);
    const rel = path.relative(process.cwd(), sdPath) || sdPath;
    // Sections written for a human reader only (background, goals, the §6.1
    // diagram, revision history, glossary): flagged in the outline so the
    // executor does not spend a read on them.
    const HUMAN_ONLY_RE = /^(2\.?\s|2\.\d|3\.1\b|3\.3\b|6\.1\b|revision history|appendix|glossary)/i;
    const outlineMd = s.outline
      .filter((h) => h.level >= 2) // the H1 title spans the whole file — no information
      .map((h) => `${'  '.repeat(h.level - 2)}- L${h.from}-${h.to} ${h.title}${HUMAN_ONLY_RE.test(h.title) ? ' (human-only, skip)' : ''}`)
      .join('\n');
    const boundKinds = Object.entries(s.bound || {});
    const boundLine = boundKinds.length
      ? ` Bound design context is included and is just as binding: ${boundKinds.map(([k, v]) => `${k} ${v.join(', ')}`).join('; ')}.`
      : '';
    const head = ids.size
      ? `> SD slice for ${args.task ? `task ${args.task}` : 'ids'}: ${[...ids].join(', ')} — from ${rel} (${s.sdLines} lines). These rows are the binding spec for this task.${boundLine} For any other section (sequence/state diagrams, data model) read ${rel} by the line range in the outline below — do not read the whole file.`
      : `> No FR/TC id found for ${args.task ? `task ${args.task}` : 'this request'} (chore task, or the task text names none).${boundLine} Use the outline to read only the sections the task touches in ${rel}.`;
    const artifactsMd = (s.artifacts || []).length
      ? ['## Read before coding', '', 'Artifacts the SD binds to this task. Open each one before writing code; they carry rules the rows above only point at.', '', ...s.artifacts.map((a) => `- ${a.id}: \`${a.path}\`${/^https?:/i.test(a.path) || fs.existsSync(path.resolve(process.cwd(), a.path)) ? '' : ' (NOT FOUND — report it)'}`)].join('\n')
      : '';
    const markdown = [head, '', s.markdown, '', artifactsMd, '', `## SD outline (${rel})`, '', outlineMd, ''].join('\n').replace(/\n{3,}/g, '\n\n');
    if (args.out) { ensureDir(path.dirname(args.out)); fs.writeFileSync(args.out, markdown); }

    const warnings = [];
    if (s.missing.length) warnings.push(`IDS_NOT_IN_SD: ${s.missing.join(', ')} — named by the task but not found in ${rel}; check the task text or run /sf:change`);
    return ok({
      feature,
      task: args.task || null,
      title: taskTitle,
      sd: rel,
      ids: [...ids],
      via,
      expanded: s.ids.filter((i) => !ids.has(i)),
      errorCodes: s.errorCodes,
      bound: s.bound,
      artifacts: s.artifacts,
      sdLines: s.sdLines,
      sliceLines: markdown.split('\n').length,
      out: args.out || null,
      warnings,
      markdown,
    });
  },

  'wave-plan'(args) {
    const tmPath = path.join(process.cwd(), '.taskmaster', 'tasks', 'tasks.json');
    // Per-feature tag isolation (same as status-report/state-update): read the
    // active feature's own task space, not master's. --feature/--tag, else trace.json.
    const { feature: wpFeature, source: featureSource } = resolveActiveFeature(args.feature || args.tag);
    const feature = wpFeature || undefined;
    const tasks = readTmTasks(readJsonSafe(tmPath, null), feature);
    if (!tasks.length) return ok({ feature: feature || null, featureSource, ready: [], readyCount: 0, blockedCount: 0, inProgressCount: 0, doneCount: 0, total: 0, max: 0, note: 'no tasks (run parse-prd first)' });

    const max = Math.max(1, parseInt(args.max, 10) || 3);

    const norm = (s) => String(s || '').toLowerCase();
    const isDone = (s) => norm(s) === 'done';
    const doneIds = new Set(tasks.filter((t) => isDone(t.status)).map((t) => String(t.id)));

    let doneCount = 0, inProgressCount = 0, pendingCount = 0;
    const readyAll = [];
    // Repo order (trace-repos --uses): a consumer repo's task waits for its
    // provider's tasks and published artifact, whatever its task dependencies say.
    const repoBlocked = repoPlan.blockedTasks(feature, tasks);
    for (const t of tasks) {
      const s = norm(t.status);
      if (s === 'done') { doneCount++; continue; }
      if (s === 'in-progress' || s === 'inprogress') inProgressCount++;
      if (s === 'pending' || s === 'todo' || s === '') {
        pendingCount++;
        const deps = (t.dependencies || []).map(String);
        if (deps.every((d) => doneIds.has(d)) && !repoBlocked.has(String(t.id))) {
          readyAll.push({ id: t.id, title: t.title || '', deps });
        }
      }
    }
    const ready = readyAll.slice(0, max);
    return ok({
      feature: feature || null,
      featureSource,
      ready,
      readyCount: ready.length,
      readyTotal: readyAll.length,
      blockedCount: pendingCount - readyAll.length,
      inProgressCount,
      doneCount,
      total: tasks.length,
      max,
      repoBlocked: [...repoBlocked.entries()].map(([id, b]) => ({ id, ...b })),
    });
  },

  // -----------------------------------------------------------------------
  // task-baseline  --feature <f>  [--apply]
  //
  // Backfill bridge. A feature implemented BEFORE its SD was ingested has no
  // task-status ledger: parse-prd seeds everything as `pending` and an executor
  // could re-implement (or overwrite) already-shipped scope. This marks tasks
  // `done` from EVIDENCE only — a task qualifies iff its evidence set (the TCs
  // of every FR it implements, plus TCs named in its own text) is non-empty and
  // every one of them is recorded `verified` in VERIFICATION.md (the
  // /sf:manual-test gate output). SD prose / status labels are NEVER consulted:
  // done means evidence, not claim. No VERIFICATION.md → nothing baselines —
  // the manual-test gate stays the only door to `done`.
  //
  // Task→FR mapping, strongest first:
  //   1. fr-task links in trace.json (recorded via trace-link during /sf:phase)
  //   2. fallback: FR-/TC- ids mentioned in the task's own title/description/
  //      details/testStrategy (deterministic text scan — parse-prd tasks carry
  //      the SD's FR ids). The report says which source mapped each task.
  //
  // Dry-run by default (proposal for human review); --apply writes tasks.json
  // (status=done + an evidence note in details). Only `pending` tasks move.
  // -----------------------------------------------------------------------
  'task-baseline'(args) {
    // --apply MUTATES tasks.json (statuses -> done). Same rule as trace-link: a
    // write never infers its scope from the shared global mirror, or a concurrent
    // session's trace-build silently baselines the wrong feature's tasks. The
    // dry-run proposal is read-only, so it may still fall back (reporting source).
    const { feature, source: featureSource } = resolveActiveFeature(args.feature);
    if (!feature) return err('MISSING_ARG: --feature <feature>');
    if (args.apply && featureSource !== 'explicit') {
      return err('MISSING_ARG: --feature <f> required with --apply — task-baseline writes task statuses, and the global trace.json mirror is shared across concurrent sessions (it can point at another feature).');
    }
    // D3: task-baseline walks fr-task links (derived from file-links.json) —
    // hydrate or every task resolves to zero FRs and nothing ever baselines.
    const rawBaseTrace = readTrace(feature);
    const trace = rawBaseTrace ? hydrateTrace(feature, rawBaseTrace) : rawBaseTrace;
    if (!trace) return err('NO_TRACE: run trace-build first');

    const verPath = path.join(STATE_DIR, 'specs', feature, 'VERIFICATION.md');
    if (!fs.existsSync(verPath)) {
      return ok({
        feature, applied: false, baselined: [], skipped: [], verifiedTcs: [],
        note: 'no VERIFICATION.md — run /sf:manual-test first; task-baseline only trusts recorded evidence',
      });
    }
    const verifiedTcs = new Set();
    for (const m of fs.readFileSync(verPath, 'utf8').matchAll(/^\s*-\s*(TC-\d+)\s*:\s*verified\b/gim)) {
      verifiedTcs.add(m[1].toUpperCase());
    }

    const frToTcs = new Map();   // FR → Set(TC)
    const taskToFrs = new Map(); // task id → Set(FR) (from trace fr-task links)
    for (const l of trace.links || []) {
      if (l.type === 'fr-tc') {
        if (!frToTcs.has(l.from)) frToTcs.set(l.from, new Set());
        frToTcs.get(l.from).add(String(l.to).toUpperCase());
      }
      if (l.type === 'fr-task') {
        const t = String(l.to);
        if (!taskToFrs.has(t)) taskToFrs.set(t, new Set());
        taskToFrs.get(t).add(l.from);
      }
    }

    const tmPath = path.join(process.cwd(), '.taskmaster', 'tasks', 'tasks.json');
    const tmRaw = readJsonSafe(tmPath, null);
    const tasks = readTmTasks(tmRaw, feature);
    if (!tasks.length) return err('NO_TASKS: seed tasks first (parse-prd --tag <feature>), then baseline');

    const baselined = [], skipped = [];
    for (const t of tasks) {
      const id = String(t.id);
      const status = String(t.status || '').toLowerCase();
      if (status !== 'pending') { skipped.push({ id, reason: `status=${status} (only pending tasks baseline)` }); continue; }

      let frs = [...(taskToFrs.get(id) || [])];
      let mappedVia = frs.length ? 'trace fr-task link' : null;
      const text = [t.title, t.description, t.details, t.testStrategy].filter(Boolean).join(' ');
      if (!frs.length) {
        frs = [...new Set((text.match(/\bFR-\d+\b/gi) || []).map(s => s.toUpperCase()))];
        if (frs.length) mappedVia = 'task text mention';
      }
      const tcSet = new Set(frs.flatMap(fr => [...(frToTcs.get(fr) || [])]));
      for (const m of text.match(/\bTC-\d+\b/gi) || []) tcSet.add(m.toUpperCase());
      const tcs = [...tcSet];
      if (!tcs.length) { skipped.push({ id, reason: 'no evidence set (no fr-task link, no FR/TC id in task text)' }); continue; }
      const unverified = tcs.filter(tc => !verifiedTcs.has(tc));
      if (unverified.length) { skipped.push({ id, reason: `unverified TCs: ${unverified.join(', ')}` }); continue; }
      baselined.push({ id, title: t.title || '', frs, tcs, mappedVia });
    }

    if (args.apply && baselined.length) {
      const stamp = new Date().toISOString().slice(0, 10);
      const byId = new Map(tasks.map(t => [String(t.id), t]));
      for (const b of baselined) {
        const t = byId.get(b.id);
        t.status = 'done';
        const note = `baselined from VERIFICATION ${stamp} (evidence: ${b.tcs.join(', ')})`;
        t.details = t.details ? `${t.details}\n${note}` : note;
      }
      fs.writeFileSync(tmPath, JSON.stringify(tmRaw, null, 2));
    }

    return ok({
      feature,
      applied: !!(args.apply && baselined.length),
      verifiedTcs: [...verifiedTcs],
      baselined, skipped,
      note: args.apply ? null : 'dry-run — review the proposal, then re-run with --apply',
    });
  },

  // -----------------------------------------------------------------------
  // epic-new  --name <epic-name>  [--subs "subA,subB,subC"]
  //
  // Write .spec-flow/epics/<slug>.md describing the epic and its sub-features.
  // Idempotent: if the file already exists, report alreadyExists (never overwrite).
  // Returns ok({ epic, path, subs }) or ok({ alreadyExists: true, epic, path }).
  // -----------------------------------------------------------------------
  'epic-new'(args) {
    const name = args.name;
    if (!name) return err('MISSING_ARG: --name <epic-name>');

    // Compute raw slug without fallback to detect invalid input (FR-007)
    const rawSlug = String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
    if (!rawSlug) return err(`INVALID_SLUG: '${name}' slugifies to an empty or invalid slug`);
    const epicSlug = rawSlug;

    const epicsDir = path.join(STATE_DIR, 'epics');
    ensureDir(epicsDir);

    // Directory-workspace layout (FR-001)
    const epicDir = path.join(epicsDir, epicSlug);
    const epicPath = path.join(epicDir, 'EPIC.md');

    // Idempotency: if directory already exists, return alreadyExists (FR-004)
    if (fs.existsSync(epicDir)) {
      return ok({ alreadyExists: true, epic: epicSlug, path: epicPath, dir: epicDir });
    }

    // Create directory and subdirectories with .gitkeep (FR-001, FR-002)
    ensureDir(epicDir);
    for (const subdir of ['srs', 'decisions', 'state', 'assets']) {
      const subdirPath = path.join(epicDir, subdir);
      ensureDir(subdirPath);
      try { fs.writeFileSync(path.join(subdirPath, '.gitkeep'), ''); } catch (e) { return err(`WRITE_FAILED: ${e.message}`); }
    }

    // Parse sub-feature names (FR-003)
    const rawSubs = args.subs ? String(args.subs).split(',').map(s => s.trim()).filter(Boolean) : [];
    const subSlugs = rawSubs.map(subName => {
      const subRaw = String(subName).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
      return `${epicSlug}-${subRaw}`;
    });

    // Build EPIC.md content (FR-002)
    const now = new Date().toISOString();
    const lines = [];
    lines.push('<!-- spec-flow epic record -->');
    lines.push(`id: ${epicSlug}`);
    lines.push(`name: ${name}`);
    lines.push(`created: ${now}`);
    lines.push(`status: active`);
    lines.push('');
    lines.push('## Sub-features');
    lines.push('');
    for (const subSlug of subSlugs) {
      lines.push(`- ${subSlug}`);
    }
    lines.push('');
    lines.push('## Layout');
    lines.push('');
    lines.push('- `srs/` — SRS slice per phase');
    lines.push('- `decisions/` — Cross-phase decisions');
    lines.push('- `state/` — Environment state (SIT/UAT/prod)');
    lines.push('- `assets/` — Mocks, scripts, non-spec resources');

    const content = lines.join('\n');
    try { fs.writeFileSync(epicPath, content); } catch (e) { return err(`WRITE_FAILED: ${e.message}`); }

    // FR-005: return shape
    return ok({ epic: epicSlug, path: epicPath, dir: epicDir, subs: subSlugs });
  },

  // -----------------------------------------------------------------------
  // epic-attach  --epic <slug>  --feature <feature-slug>
  //
  // Link an existing feature to a directory-workspace epic.
  //   - Writes `- <feature>` into the `## Sub-features` section of EPIC.md
  //   - Writes `.spec-flow/specs/<feature>/EPIC` with the epic slug
  // Idempotent: if both links already exist, returns alreadyAttached:true.
  // FR-008..015, FR-033, FR-035
  // -----------------------------------------------------------------------
  'epic-attach'(args) {
    const slug = args.epic;
    const feature = args.feature;

    // FR-014: validate required args
    if (!slug || !feature) {
      return err('MISSING_ARG: --epic <slug> and --feature <feature-slug>');
    }

    const epicsDir = path.join(STATE_DIR, 'epics');
    const epicDir = path.join(epicsDir, slug);
    const legacyFile = path.join(epicsDir, `${slug}.md`);
    const epicMdPath = path.join(epicDir, 'EPIC.md');

    // FR-015, FR-012: find the epic
    if (fs.existsSync(epicDir) && fs.statSync(epicDir).isDirectory()) {
      // directory workspace — proceed
    } else if (fs.existsSync(legacyFile) && fs.statSync(legacyFile).isFile()) {
      // FR-012: legacy single-file epic
      return err(`EPIC_LEGACY: epic '${slug}' is a legacy single-file epic. Convert it to a directory first: mkdir epics/${slug}/ && mv epics/${slug}.md epics/${slug}/EPIC.md`);
    } else {
      // FR-012: not found
      return err(`EPIC_NOT_FOUND: no epic '${slug}' in .spec-flow/epics/`);
    }

    // FR-035, FR-013: check reverse link
    const specsFeatureDir = path.join(PATHS.specs, feature);
    const epicLinkFile = path.join(specsFeatureDir, 'EPIC');
    let epicLinkExists = false;

    if (fs.existsSync(epicLinkFile)) {
      let existingSlug;
      try { existingSlug = fs.readFileSync(epicLinkFile, 'utf8').trim(); } catch (e) { return err(`READ_FAILED: ${e.message}`); }

      if (existingSlug === slug) {
        // Feature already points to this epic — check if EPIC.md also has the entry
        epicLinkExists = true;
        let epicMdContent;
        try { epicMdContent = fs.existsSync(epicMdPath) ? fs.readFileSync(epicMdPath, 'utf8') : ''; } catch (e) { return err(`READ_FAILED: ${e.message}`); }
        const alreadyInMd = epicMdContent.split('\n').some(line => line.trim() === `- ${feature}`);
        if (alreadyInMd) {
          return ok({ epic: slug, feature, alreadyAttached: true });
        }
        // Partial state: EPIC file correct but not in EPIC.md — fall through to re-add
      } else {
        // Feature belongs to a different epic
        return err(`EPIC_CONFLICT: feature '${feature}' already belongs to epic '${existingSlug}'. Remove specs/${feature}/EPIC first.`);
      }
    }

    // FR-010: ensure specs/<feature>/ directory exists
    ensureDir(specsFeatureDir);

    // FR-008: update EPIC.md — insert `- <feature>` in ## Sub-features section
    let epicMdContent;
    try { epicMdContent = fs.existsSync(epicMdPath) ? fs.readFileSync(epicMdPath, 'utf8') : ''; } catch (e) { return err(`READ_FAILED: ${e.message}`); }

    // Find the ## Sub-features heading and insert after existing entries
    const lines = epicMdContent.split('\n');
    const headingIdx = lines.findIndex(l => l.trim() === '## Sub-features');
    if (headingIdx === -1) {
      // No section found — append one at the end
      const newLines = lines.concat(['', '## Sub-features', '', `- ${feature}`, '']);
      try { fs.writeFileSync(epicMdPath, newLines.join('\n')); } catch (e) { return err(`WRITE_FAILED: ${e.message}`); }
    } else {
      // Find the last `- ` entry under ## Sub-features (stop at next `## ` heading or end)
      let insertIdx = headingIdx + 1;
      // Skip blank line(s) right after heading
      while (insertIdx < lines.length && lines[insertIdx].trim() === '') insertIdx++;
      // Skip existing list entries
      while (insertIdx < lines.length && lines[insertIdx].startsWith('- ')) insertIdx++;
      // insertIdx now points to the line after the last list entry (blank or next heading)
      lines.splice(insertIdx, 0, `- ${feature}`);
      try { fs.writeFileSync(epicMdPath, lines.join('\n')); } catch (e) { return err(`WRITE_FAILED: ${e.message}`); }
    }

    // FR-009: write reverse link
    try { fs.writeFileSync(epicLinkFile, `${slug}\n`); } catch (e) { return err(`WRITE_FAILED: ${e.message}`); }

    // FR-011: return result
    return ok({ epic: slug, feature, alreadyAttached: false });
  },

  // -----------------------------------------------------------------------
  // epic-list
  // Scan .spec-flow/epics/ for both directory-workspace epics and legacy .md epics.
  // Returns ok({ epics: [{ id, name, status, subCount, progress, legacy, [EPIC_DUPLICATE?] }] }).
  // FR-016..019, FR-036, FR-037
  // -----------------------------------------------------------------------
  'epic-list'(args) {
    const epicsDir = path.join(STATE_DIR, 'epics');
    ensureDir(epicsDir);

    let entries;
    try { entries = fs.readdirSync(epicsDir); }
    catch (e) { return err(`READ_FAILED: ${e.message}`); }

    // Collect directory slugs and legacy .md slugs
    const dirSlugs = new Set();
    const legacySlugs = new Set();
    for (const entry of entries) {
      const fullPath = path.join(epicsDir, entry);
      try {
        const stat = fs.statSync(fullPath);
        if (stat.isDirectory()) {
          dirSlugs.add(entry);
        } else if (entry.endsWith('.md')) {
          legacySlugs.add(entry.slice(0, -3));
        }
      } catch { /* skip unreadable entries */ }
    }

    // Union of all unique slugs
    const allSlugs = new Set([...dirSlugs, ...legacySlugs]);

    // Load tasks.json once for all progress lookups (FR-036: graceful if missing)
    const tmPath = path.join(process.cwd(), '.taskmaster', 'tasks', 'tasks.json');
    const tmData = readJsonSafe(tmPath, null);

    // Parse fields from content using simple key: value format
    const parseField = (content, key) => {
      const m = content.match(new RegExp(`^${key}:\\s*(.+)$`, 'm'));
      return m ? m[1].trim() : null;
    };

    // Parse sub-feature slugs from content (FR-016)
    // Directory format: bare "- slug" lines under ## Sub-features (NOT "- **")
    // Legacy format: "- **name**" lines OR bare "- slug" lines
    const parseSubSlugs = (content, isLegacy) => {
      // `\Z` is not an end-of-input anchor in JS (it matches a literal Z), so a
      // Sub-features section LAST in the file listed nothing. `(?![\s\S])` is.
      const subSectionMatch = content.match(/^## Sub-features\s*$([\s\S]*?)(?=^##|(?![\s\S]))/m);
      if (!subSectionMatch) return [];
      const subSection = subSectionMatch[1];
      const slugs = [];
      for (const line of subSection.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('- ')) continue;
        const rest = trimmed.slice(2).trim();
        if (rest.startsWith('**')) {
          // Legacy bold format: "- **name**" — extract name and slugify
          const boldMatch = rest.match(/^\*\*(.+?)\*\*$/);
          if (boldMatch) {
            slugs.push(slugify(boldMatch[1]));
          }
        } else if (rest.length > 0) {
          // Bare slug format: "- slug"
          slugs.push(rest);
        }
      }
      return slugs;
    };

    // Compute progress for a list of sub-feature slugs (FR-017, FR-018, FR-036)
    const computeProgress = (subSlugs) => {
      let done = 0;
      let shipped = 0;
      const total = subSlugs.length;
      for (const subSlug of subSlugs) {
        // Check shipped: specs/<subSlug>/ship.json exists
        const shipPath = path.join(STATE_DIR, 'specs', subSlug, 'ship.json');
        if (fs.existsSync(shipPath)) shipped++;
        // Check done: all tasks for subSlug have status 'done' (FR-036: graceful if missing)
        const subTasks = readTmTasks(tmData, subSlug);
        const totalTasks = subTasks.length;
        const doneTasks = subTasks.filter(t => t.status === 'done').length;
        if (totalTasks > 0 && doneTasks === totalTasks) done++;
      }
      return { done, total, shipped };
    };

    const epics = [];
    for (const slug of [...allSlugs].sort()) {
      const isDir = dirSlugs.has(slug);
      const isLegacy = legacySlugs.has(slug);
      const isDuplicate = isDir && isLegacy;

      // Read content from the primary source (directory takes precedence for duplicates)
      let content = '';
      let legacy = false;
      if (isDir) {
        const epicMdPath = path.join(epicsDir, slug, 'EPIC.md');
        try { content = fs.readFileSync(epicMdPath, 'utf8'); } catch { content = ''; }
        legacy = false;
      } else {
        const legacyPath = path.join(epicsDir, `${slug}.md`);
        try { content = fs.readFileSync(legacyPath, 'utf8'); } catch { content = ''; }
        legacy = true;
      }

      const subSlugs = parseSubSlugs(content, legacy);
      const subCount = subSlugs.length;
      const progress = computeProgress(subSlugs);

      const entry = {
        id: parseField(content, 'id') || slug,
        name: parseField(content, 'name') || slug,
        status: parseField(content, 'status') || 'unknown',
        subCount,
        progress,
        legacy,
      };

      // FR-019: flag duplicate (both dir and .md exist)
      if (isDuplicate) {
        entry.EPIC_DUPLICATE = `both epics/${slug}/ and epics/${slug}.md exist; directory takes precedence`;
      }

      epics.push(entry);
    }

    return ok({ epics });
  },

  // -----------------------------------------------------------------------
  // epic-show  --epic <slug>
  //
  // Show detailed information for a single directory-workspace epic.
  // Returns ok({ id, name, status, subCount, progress, legacy, subs, files })
  // or err if --epic missing or epic directory not found.
  // FR-020, FR-021, FR-022, FR-034
  // -----------------------------------------------------------------------
  'epic-show'(args) {
    const slug = args.epic;
    if (!slug) return err('MISSING_ARG: --epic <slug>');

    const epicsDir = path.join(STATE_DIR, 'epics');
    const epicDir = path.join(epicsDir, slug);

    // FR-022: check epic directory exists
    if (!fs.existsSync(epicDir) || !fs.statSync(epicDir).isDirectory()) {
      return err(`EPIC_NOT_FOUND: no epic '${slug}' in .spec-flow/epics/`);
    }

    // Read EPIC.md content
    const epicMdPath = path.join(epicDir, 'EPIC.md');
    let content = '';
    try { content = fs.readFileSync(epicMdPath, 'utf8'); } catch { content = ''; }

    // Parse key: value fields and the ## Sub-features list (shared with epic-close)
    const parseField = epicField;
    const subSlugs = epicSubSlugs(content);
    const subCount = subSlugs.length;

    // Load tasks.json once for progress lookups (FR-036: graceful if missing)
    const tmPath = path.join(process.cwd(), '.taskmaster', 'tasks', 'tasks.json');
    const tmData = readJsonSafe(tmPath, null);

    // Compute aggregate progress (FR-020)
    let progressDone = 0;
    let progressShipped = 0;
    const progressTotal = subCount;

    // Build per-sub detail array (FR-020)
    const subs = subSlugs.map(subSlug => {
      const sdPath = path.join(PATHS.specs, subSlug, 'SD.md');
      const hasSd = fs.existsSync(sdPath);

      const subTasks = readTmTasks(tmData, subSlug);
      const totalTasks = subTasks.length;
      const doneTasks = subTasks.filter(t => t.status === 'done').length;

      const shipPath = path.join(STATE_DIR, 'specs', subSlug, 'ship.json');
      const shipped = fs.existsSync(shipPath);
      let shippedAt = null;
      if (shipped) {
        const shipData = readJsonSafe(shipPath, {});
        shippedAt = shipData.shippedAt || null;
      }

      // Update aggregate progress
      if (shipped) progressShipped++;
      if (totalTasks > 0 && doneTasks === totalTasks) progressDone++;

      return {
        feature: subSlug,
        hasSd,
        tasks: { done: doneTasks, total: totalTasks },
        shipped,
        shippedAt,
      };
    });

    // FR-021: recursively list all files in epic directory, relative to epic dir root
    const listFilesRecursive = (dir, base) => {
      const results = [];
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
      catch { return results; }
      for (const entry of entries) {
        const rel = base ? `${base}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          results.push(...listFilesRecursive(path.join(dir, entry.name), rel));
        } else {
          results.push(rel);
        }
      }
      return results;
    };

    const files = listFilesRecursive(epicDir, '').sort();

    return ok({
      id: parseField(content, 'id') || slug,
      name: parseField(content, 'name') || slug,
      status: parseField(content, 'status') || 'unknown',
      subCount,
      progress: { done: progressDone, total: progressTotal, shipped: progressShipped },
      legacy: false,
      subs,
      files,
    });
  },

  // -----------------------------------------------------------------------
  // epic-close  --epic <slug>  [--dry-run]
  //
  // Close an epic once every sub-feature (phase) is verified. Each sub-feature's
  // specs/<feature>/VERIFICATION.md must exist and carry a status the ship gate
  // accepts (VERIFIED_STATUS_RE: passed | verified-adhoc). ALL blockers are
  // collected and reported together; with any blocker nothing is written.
  //
  // On success EPIC.md gets a `## Close-out` section (replaced on re-run, never
  // duplicated) with a per-phase table of the VERIFICATION counts, and its header
  // becomes `status: closed` + `closed: <ISO>`. Re-running on a closed epic is
  // allowed and refreshes both. --dry-run computes the same result, writes nothing.
  // Returns ok({ epic, status:'closed', phases, totals, dryRun, alreadyClosed, path }).
  // -----------------------------------------------------------------------
  'epic-close'(args) {
    const slug = args.epic;
    if (!slug || slug === true) return err('MISSING_ARG: --epic <slug>');
    const dryRun = args['dry-run'] === true || args['dry-run'] === 'true';

    const epicsDir = path.join(STATE_DIR, 'epics');
    const epicDir = path.join(epicsDir, slug);
    const epicMdPath = path.join(epicDir, 'EPIC.md');
    if (!fs.existsSync(epicDir) || !fs.statSync(epicDir).isDirectory()) {
      if (fs.existsSync(path.join(epicsDir, `${slug}.md`))) {
        return err(`EPIC_LEGACY: epic '${slug}' is a legacy single-file epic. Convert it to a directory first: mkdir epics/${slug}/ && mv epics/${slug}.md epics/${slug}/EPIC.md`);
      }
      return err(`EPIC_NOT_FOUND: no epic '${slug}' in .spec-flow/epics/`);
    }
    let content;
    try { content = fs.readFileSync(epicMdPath, 'utf8'); }
    catch { return err(`EPIC_NOT_FOUND: epic '${slug}' has no EPIC.md at ${epicMdPath}`); }

    const subSlugs = epicSubSlugs(content);
    if (subSlugs.length === 0) {
      return err(`EPIC_NO_SUBFEATURES: epic '${slug}' lists no sub-features under "## Sub-features" in EPIC.md — nothing to close. Attach phases with epic-attach first.`);
    }

    const blockers = [];
    const phases = subSlugs.map((feature) => {
      const verification = path.join(PATHS.specs, feature, 'VERIFICATION.md');
      let text = null;
      try { text = fs.readFileSync(verification, 'utf8'); } catch {}
      if (text === null) {
        blockers.push({ feature, reason: 'VERIFICATION.md missing', verification });
        return null;
      }
      const statusMatch = text.match(/^[ \t]*status:[ \t]*(\S+)/im);
      const status = statusMatch ? statusMatch[1] : null;
      if (!VERIFIED_STATUS_RE.test(text)) {
        blockers.push({ feature, reason: `VERIFICATION status is ${status ? `'${status}'` : 'missing'} (the ship gate accepts passed or verified-adhoc)`, status, verification });
        return null;
      }
      const runResult = path.join(PATHS.specs, feature, 'run', 'last-result.json');
      return { feature, status, ...verificationCounts(text, runResult), verification };
    });

    if (blockers.length) {
      const list = blockers.map(b => `${b.feature}: ${b.reason}`).join('; ');
      return Object.assign(
        err(`EPIC_NOT_CLOSABLE: ${blockers.length} of ${subSlugs.length} phase(s) of epic '${slug}' are not verified — ${list}. Nothing was written.`),
        { data: { epic: slug, blockers, dryRun } });
    }

    // Totals add up the phases whose counts are machine-readable; the others are
    // named (uncounted) instead of silently contributing zeros.
    const counted = phases.filter(p => p.countsFrom);
    const uncounted = phases.filter(p => !p.countsFrom).map(p => p.feature);
    const totals = counted.reduce((t, p) => ({
      verified: t.verified + p.verified, failed: t.failed + p.failed, notVerified: t.notVerified + p.notVerified,
    }), { verified: 0, failed: 0, notVerified: 0 });
    totals.uncounted = uncounted;
    const num = (v) => (v === null || v === undefined ? '—' : v);
    const alreadyClosed = /^closed$/i.test(epicField(content, 'status') || '');
    const closedAt = new Date().toISOString();

    const section = [
      '## Close-out',
      '',
      `Closed by \`epic-close\` on ${closedAt}. Counts come from each phase's verify-collect summary, its verify-collect record, or the runner's run/last-result.json.`,
      '',
      '| Phase | VERIFICATION status | Verified | Failed | Not verified | Counts from |',
      '| --- | --- | ---: | ---: | ---: | --- |',
      ...phases.map(p => `| ${mdCell(p.feature)} | ${mdCell(p.status)} | ${num(p.verified)} | ${num(p.failed)} | ${num(p.notVerified)} | ${p.countsFrom || '—'} |`),
      `| **Total** | ${phases.length} phase(s) | ${totals.verified} | ${totals.failed} | ${totals.notVerified} | ${counted.length} of ${phases.length} counted |`,
      ...(uncounted.length ? ['',
        `Not counted (hand-written VERIFICATION.md, no run/last-result.json): ${uncounted.join(', ')}. `
        + 'Re-record them with `verify-collect --results specs/<feature>/run/last-result.json` to include their numbers.'] : []),
    ];

    // Header block = everything before the first `## ` section.
    const lines = content.split('\n');
    let headerEnd = lines.findIndex(l => /^##\s/.test(l));
    if (headerEnd < 0) headerEnd = lines.length;
    const header = lines.slice(0, headerEnd);
    let rest = lines.slice(headerEnd);
    const statusIdx = header.findIndex(l => /^status:/.test(l));
    if (statusIdx >= 0) header[statusIdx] = 'status: closed';
    const closedIdx = header.findIndex(l => /^closed:/.test(l));
    if (closedIdx >= 0) header[closedIdx] = `closed: ${closedAt}`;
    else {
      let at = statusIdx >= 0 ? statusIdx + 1 : header.length;
      if (statusIdx < 0) {
        while (at > 0 && header[at - 1].trim() === '') at--;
        header.splice(at++, 0, 'status: closed');
      }
      header.splice(at, 0, `closed: ${closedAt}`);
    }

    // Drop any previous `## Close-out` section (up to the next `## ` heading or EOF),
    // then append the fresh one at the end.
    const coStart = rest.findIndex(l => /^## Close-out\s*$/.test(l));
    if (coStart >= 0) {
      let coEnd = rest.findIndex((l, i) => i > coStart && /^##\s/.test(l));
      if (coEnd < 0) coEnd = rest.length;
      rest = [...rest.slice(0, coStart), ...rest.slice(coEnd)];
    }
    while (rest.length && rest[rest.length - 1].trim() === '') rest.pop();
    const updated = [...header, ...rest, '', ...section, ''].join('\n');

    if (!dryRun) {
      try { fs.writeFileSync(epicMdPath, updated); } catch (e) { return err(`WRITE_FAILED: ${e.message}`); }
    }
    return ok({
      epic: slug,
      status: 'closed',
      closedAt,
      phases,
      totals,
      dryRun,
      alreadyClosed,
      path: epicMdPath,
      ...(alreadyClosed ? { note: `epic '${slug}' was already closed; the Close-out section and closed: date were ${dryRun ? 'recomputed (dry run, not written)' : 'refreshed'}.` } : {}),
    });
  },

  // -----------------------------------------------------------------------
  // bug-new  --desc "<text>" [--severity low|med|high|critical]
  //          [--repro "<steps>"] [--expected "<>"] [--actual "<>"]
  //          [--feature <f>]
  // Create a new bug record at .spec-flow/bugs/<NNN>-bug-<slug>.md (id stays bug-NNN).
  // Returns ok({ id, path, severity }).
  // -----------------------------------------------------------------------
  'bug-new'(args) {
    const desc = args.desc;
    if (!desc) return err('MISSING_ARG: --desc "<description>"');

    const VALID_SEVERITIES = ['low', 'med', 'high', 'critical'];
    const severity = VALID_SEVERITIES.includes(args.severity) ? args.severity : 'med';
    const feature = args.feature || null;
    const repro = args.repro || null;
    const expected = args.expected || null;
    const actual = args.actual || null;

    ensureDir(PATHS.bugs);

    // Assign id bug-NNN from the highest existing numeric prefix + 1 (not a file count —
    // a count collides whenever the working tree is missing a file an unmerged branch
    // already claimed, e.g. bug-004 created on an unmerged MR while this branch still
    // only has 3 files locally).
    // Filename is NNN-bug-<slug>.md — number-first so files sort in creation order,
    // plus a short slug from --desc so the file is recognisable at a glance.
    // The internal `id` stays bug-NNN (short, stable handle for traceability refs).
    let maxNum = 0;
    try {
      for (const f of fs.readdirSync(PATHS.bugs)) {
        const m = /^(\d+)-bug-/.exec(f);
        if (m) maxNum = Math.max(maxNum, parseInt(m[1], 10));
      }
    } catch {}
    const num = String(maxNum + 1).padStart(3, '0');
    const id = `bug-${num}`;
    const shortSlug = slugify(desc).split('-').slice(0, 6).join('-') || 'bug';
    const bugPath = path.join(PATHS.bugs, `${num}-bug-${shortSlug}.md`);

    const now = new Date().toISOString();
    const lines = [];
    lines.push(`# Bug Report: ${id}`);
    lines.push('');
    lines.push('<!-- spec-flow bug record — do not edit id/created fields manually -->');
    lines.push(`id: ${id}`);
    lines.push(`created: ${now}`);
    lines.push(`severity: ${severity}`);
    lines.push(`status: open`);
    lines.push(`feature: ${feature || 'TBD'}`);
    lines.push('');
    lines.push('## Description');
    lines.push('');
    lines.push(desc);
    lines.push('');
    lines.push('## Repro Steps');
    lines.push('');
    lines.push(repro || '> TODO: fill in reproduction steps');
    lines.push('');
    lines.push('## Expected Behaviour');
    lines.push('');
    lines.push(expected || '> TODO: what should happen');
    lines.push('');
    lines.push('## Actual Behaviour');
    lines.push('');
    lines.push(actual || '> TODO: what actually happens');
    lines.push('');
    lines.push('## Triage (code-bug | spec-bug | srs-level): TBD');
    lines.push('');
    lines.push('> Decide: is the SD correct and the code wrong (code-bug)?');
    lines.push('> Or is the SD itself wrong/incomplete (spec-bug → hand off to /sf:change)?');
    lines.push('> Or is this a product/requirement misunderstanding (srs-level → hand off to /sf:resync)?');
    lines.push('');
    lines.push('## Linked (FR/TC/file): TBD');
    lines.push('');
    lines.push('> Populate after running: flow-tools trace-impact --keywords "<terms>"');
    lines.push('');
    lines.push('## Resolution log:');
    lines.push('');
    lines.push('> Record each fix attempt with timestamp, what was changed, and whether the repro test passed.');
    lines.push('');

    const content = lines.join('\n');
    try { fs.writeFileSync(bugPath, content); } catch (e) { return err(`WRITE_FAILED: ${e.message}`); }

    return ok({ id, path: bugPath, severity });
  },

  // -----------------------------------------------------------------------
  // branch-ensure --kind sd|bug|change [--name <feature>] [--id <id>]
  //               [--slug <slug>] [--type fix|enhance] [--repos "a,b"]
  // Deterministic branch policy for spec-flow lifecycle events.
  // Reads config.branching. Creates/switches a feature branch ONLY when the
  // current branch is the configured base — otherwise it is a safe no-op
  // (never switches away from an existing feature branch or a dirty tree).
  // Templates live in config (VCS-agnostic DATA); engine just substitutes.
  // Returns ok({ branch, action, base, mode }) where action ∈
  //   created | switched | already-on | kept   (or { skipped:true } when off).
  // -----------------------------------------------------------------------
  'branch-ensure'(args) {
    const { execSync } = require('child_process');

    const cfg = readJsonSafe(PATHS.config, null);
    const branching = cfg && cfg.branching;
    if (!branching || branching.mode === 'off') {
      return ok({ skipped: true, reason: branching ? 'mode=off' : 'no branching config', mode: branching ? branching.mode : null });
    }

    const VALID_KINDS = ['sd', 'bug', 'change'];
    const kind = args.kind;
    if (!VALID_KINDS.includes(kind)) return err('MISSING_ARG: --kind sd|bug|change');

    const tpl = (branching.templates || {})[kind];
    if (!tpl) return err(`NO_TEMPLATE: config.branching.templates.${kind} not set`);

    // Substitute template vars; slugify values, keep template separators.
    const vars = {
      feature: args.name ? slugify(args.name) : '',
      id: args.id ? slugify(args.id) : '',
      slug: args.slug ? slugify(args.slug) : '',
      type: args.type ? slugify(args.type) : 'fix',
    };
    // Guard required identity per kind BEFORE substituting — else a missing --name
    // collapses `feat/{feature}` → `feat/` → tidy → `feat`, silently branching `feat`
    // (the tidy step strips the trailing slash so the endsWith('/') guard misses it).
    const REQUIRED = { sd: ['feature'], bug: ['id', 'slug'], change: ['id'] };
    for (const need of (REQUIRED[kind] || [])) {
      if (!vars[need]) {
        const flag = need === 'feature' ? '--name' : `--${need}`;
        return err(`MISSING_ARG: ${flag} required for kind=${kind}`);
      }
    }
    let target = tpl.replace(/\{(feature|id|slug|type)\}/g, (_, k) => vars[k]);
    // Tidy any empty segments left by missing vars (e.g. "fix/-cart" → "fix/cart").
    target = target.replace(/-{2,}/g, '-').replace(/\/-+/g, '/').replace(/-+\//g, '/').replace(/-+$/g, '').replace(/\/+$/, '');
    if (!target || target.endsWith('/')) return err(`BAD_BRANCH_NAME: resolved "${target}" from template "${tpl}"`);

    const base = branching.base || 'main';

    // Ensure the branch in ONE repo root (cwd-scoped git). Same policy everywhere:
    // create/switch only when on base; never switch away from a feature branch.
    const ensureIn = (rootDir) => {
      const git = (cmd) => execSync(`git ${cmd}`, { cwd: rootDir, stdio: ['pipe', 'pipe', 'pipe'], timeout: 5000 }).toString().trim();
      let current;
      try { current = git('rev-parse --abbrev-ref HEAD'); }
      catch (e) {
        if (/ambiguous argument 'HEAD'|unknown revision/i.test(e.message)) return { error: 'NO_COMMITS' };
        return { error: 'NOT_A_GIT_REPO' };
      }
      if (current === target) return { branch: target, action: 'already-on' };
      if (current !== base) return { branch: current, action: 'kept', note: `not on base (${base})` };
      let exists = false;
      try { git(`show-ref --verify --quiet refs/heads/${target}`); exists = true; } catch { exists = false; }
      try {
        git(exists ? `checkout ${target}` : `checkout -b ${target}`);
        return { branch: target, action: exists ? 'switched' : 'created' };
      } catch (e) { return { error: `CHECKOUT_FAILED: ${e.message}` }; }
    };

    // Multi-repo: branch each code repo (one feat/<feature> per service → clean
    // PR-per-service). Single-repo: just cwd (backward compat, flat result shape).
    const roots = resolveRepos(cfg);

    // Scope (multi-repo): a feature usually targets only SOME of config.repos. Without
    // a filter, branching fans out to ALL — creating stray feat/<feature> branches on
    // unrelated services and missing the one the feature actually targets. Resolve a
    // filter from (highest precedence first):
    //   1. --repos "a,b"  → comma-separated repo NAMES (same name-filter semantics as
    //                       verify-code's --repos; NOT the name=path form).
    //   2. the feature's declared repo subset (trace.json.repos, set via trace-repos) —
    //      the only signal available at branch time, before any code/file-links exist.
    // No filter at all → all repos (full backward compat). Single-repo (name null) is
    // always kept, so a filter on a single-repo project is a harmless no-op.
    let repoFilter = (typeof args.repos === 'string' && args.repos.trim())
      ? new Set(args.repos.split(',').map((s) => s.trim()).filter(Boolean)) : null;
    let filterSource = repoFilter ? '--repos' : null;
    if (!repoFilter) {
      const feat = resolveActiveFeature(args.feature || (kind === 'sd' ? args.name : null)).feature;
      if (feat) {
        const tr = readTrace(feat);
        if (tr && Array.isArray(tr.repos) && tr.repos.length) { repoFilter = new Set(tr.repos); filterSource = `feature ${feat}`; }
      }
    }
    const scopedRoots = repoFilter ? roots.filter((r) => !r.name || repoFilter.has(r.name)) : roots;
    if (repoFilter && !scopedRoots.length) {
      const known = roots.map((r) => r.name).filter(Boolean).join(', ') || '(none)';
      return err(`REPO_NOT_CONFIGURED: [${[...repoFilter].join(', ')}] (via ${filterSource}) matches no config.repos entry (known: ${known}). Add it to config.repos first.`);
    }

    if (scopedRoots.length === 1 && !scopedRoots[0].name) {
      const r = ensureIn(scopedRoots[0].root);
      if (r.error === 'NO_COMMITS') return err('NO_COMMITS: git repo has no commits yet — make an initial commit before branching');
      if (r.error === 'NOT_A_GIT_REPO') return err('NOT_A_GIT_REPO');
      if (r.error) return err(r.error);
      return ok({ ...r, base, mode: branching.mode });
    }
    const results = scopedRoots.map((rp) => ({ repo: rp.name, ...ensureIn(rp.root) }));
    // Failures must speak: if EVERY repo errored, this is a hard failure (not ok:true
    // with errors buried in the array). If only some errored, stay ok but surface them.
    const errored = results.filter((r) => r.error);
    if (errored.length === results.length) {
      return err(`BRANCH_ENSURE_FAILED (all repos): ${errored.map((r) => `${r.repo}:${r.error}`).join('; ')}`);
    }
    const out = { branch: target, base, mode: branching.mode, repos: results };
    if (errored.length) out.warnings = errored.map((r) => `${r.repo}: ${r.error}`);
    return ok(out);
  },
  // -----------------------------------------------------------------------
  // bug-list
  // List .spec-flow/bugs/*.md with id + status + severity.
  // Returns ok({ bugs: [{ id, status, severity, feature, desc }] }).
  // -----------------------------------------------------------------------
  'bug-list'(args) {
    ensureDir(PATHS.bugs);
    let files;
    try { files = fs.readdirSync(PATHS.bugs).filter(f => f.endsWith('.md')).sort(); }
    catch (e) { return err(`READ_FAILED: ${e.message}`); }

    const bugs = [];
    for (const f of files) {
      const bugPath = path.join(PATHS.bugs, f);
      let content = '';
      try { content = fs.readFileSync(bugPath, 'utf8'); } catch { continue; }
      // Parse simple frontmatter-ish fields (lines like "key: value" near top)
      const field = (key) => {
        const m = content.match(new RegExp(`^${key}:\\s*(.+)$`, 'm'));
        return m ? m[1].trim() : null;
      };
      // Grab first non-empty line after "## Description"
      const descMatch = content.match(/##\s+Description\s*\n+([^\n#][^\n]*)/);
      const desc = descMatch ? descMatch[1].trim() : null;
      bugs.push({
        id: field('id') || path.basename(f, '.md'),
        status: field('status') || 'unknown',
        severity: field('severity') || 'unknown',
        feature: field('feature') || null,
        desc,
      });
    }

    return ok({ bugs });
  },

  // -----------------------------------------------------------------------
  // backlog-new --title <text> --priority high|medium|low
  //             [--desc <text>] [--feature <f>] [--epic <e>]
  // Create a new backlog record at .spec-flow/backlog/<NNN>-bl-<slug>.md
  // (id stays bl-NNN). Priority is REQUIRED — no silent default (CONTEXT
  // C-2), unlike bug-new's severity default.
  // Returns ok({ id, path, priority }).
  // SD §5.1 FR-001..FR-009, FR-026; §10.2.
  // -----------------------------------------------------------------------
  'backlog-new'(args) {
    const title = args.title && args.title !== true ? args.title : null;
    if (!title) return err('MISSING_ARG: --title "<text>"');

    const priority = args.priority && args.priority !== true ? args.priority : null;
    if (!priority) return err('MISSING_ARG: --priority high|medium|low');
    if (!backlog.BACKLOG_VALID_PRIORITIES.includes(priority)) {
      return err(`INVALID_PRIORITY: ${backlog.BACKLOG_VALID_PRIORITIES.join('|')}`);
    }

    const desc = args.desc && args.desc !== true ? args.desc : null;
    const feature = args.feature && args.feature !== true ? args.feature : null;
    const epic = args.epic && args.epic !== true ? args.epic : null;

    ensureDir(PATHS.backlog);

    // Same id-assignment fix as bug-new (commit 97c71df): max numeric prefix
    // among files matching /^(\d+)-bl-/, plus one — NOT a file count, so a
    // gap in the working tree (e.g. 003 present, 001/002 missing) never
    // recollides with a number an unmerged branch already claimed.
    const num = backlog.nextNum(PATHS.backlog);
    const id = `bl-${num}`;
    const slug = slugify(title).split('-').slice(0, 6).join('-') || 'backlog';
    const backlogPath = path.join(PATHS.backlog, `${num}-bl-${slug}.md`);

    const now = new Date().toISOString();
    const lines = [];
    lines.push(`# ${title}`);
    lines.push('');
    lines.push(backlog.BACKLOG_MARKER);
    lines.push(`id: ${id}`);
    lines.push(`created: ${now}`);
    lines.push(`priority: ${priority}`);
    lines.push(`status: open`);
    lines.push(`feature: ${feature || 'TBD'}`);
    lines.push(`epic: ${epic || 'none'}`);
    lines.push('');
    lines.push('## Description');
    lines.push('');
    if (desc) { lines.push(desc); lines.push(''); }
    lines.push('## Notes');
    lines.push('');

    const content = lines.join('\n');
    try { fs.writeFileSync(backlogPath, content); } catch (e) { return err(`WRITE_FAILED: ${e.message}`); }

    return ok({ id, path: backlogPath, priority });
  },

  // -----------------------------------------------------------------------
  // backlog-list [--status open|done|dropped|all] [--epic <e>] [--feature <f>]
  // Read-only list/sort/filter over .spec-flow/backlog/*.md, including legacy
  // (unmarked) files (CONTEXT C-4, NFR-003) — NEVER writes, moves, or renames
  // anything, and never even ensureDir's backlog/ (a missing dir is a normal,
  // error-free empty result, not a reason to create the dir as a side effect
  // of a read).
  // Returns ok({ items, counts: { high, medium, low, unset } }).
  // SD §5.1 FR-010..FR-016; §10.3.
  // -----------------------------------------------------------------------
  'backlog-list'(args) {
    const status = args.status && args.status !== true ? args.status : 'open';
    const epicFilter = args.epic && args.epic !== true ? args.epic : null;
    const featureFilter = args.feature && args.feature !== true ? args.feature : null;

    let items = backlog.readRecords(PATHS.backlog);
    if (status !== 'all') items = items.filter((i) => i.status === status);
    if (epicFilter) items = items.filter((i) => i.epic === epicFilter);
    if (featureFilter) items = items.filter((i) => i.feature === featureFilter);

    items.sort(backlog.compareItems);

    // Counts are computed AFTER filtering (FR-013), not over the whole dir.
    const counts = { high: 0, medium: 0, low: 0, unset: 0 };
    for (const it of items) counts[it.priority]++;

    return ok({ items, counts });
  },

  // -----------------------------------------------------------------------
  // backlog-set --id <bl-NNN|legacy-slug> [--priority high|medium|low]
  //             [--status open|done|dropped]
  // Edit priority/status in place on a single backlog file (marker OR
  // legacy), rewriting ONLY the matching field line — the rest of the file
  // stays byte-for-byte (D5). A legacy file missing the field line gets it
  // inserted right under the first `#` heading rather than being rejected.
  // --id resolves against: the record's canonical id (bl-NNN), the file's
  // full name minus .md (legacy files, FR-015's id), or — for numbered
  // records — the slug portion after "<NNN>-bl-" (so `--id foo` matches
  // 001-bl-foo.md the same way `--id bl-001` does).
  // Returns ok({ id, priority, status }) with post-update values.
  // SD §5.1 FR-017..FR-021; §10.5.
  // -----------------------------------------------------------------------
  'backlog-set'(args) {
    const id = args.id && args.id !== true ? args.id : null;
    if (!id) return err('MISSING_ARG: --id <bl-NNN|legacy-slug>');

    const priorityArg = args.priority && args.priority !== true ? args.priority : null;
    const statusArg = args.status && args.status !== true ? args.status : null;
    if (!priorityArg && !statusArg) return err('MISSING_ARG: --priority or --status (at least one required)');

    if (priorityArg && !backlog.BACKLOG_VALID_PRIORITIES.includes(priorityArg)) {
      return err(`INVALID_PRIORITY: ${backlog.BACKLOG_VALID_PRIORITIES.join('|')}`);
    }
    if (statusArg && !backlog.BACKLOG_VALID_STATUSES.includes(statusArg)) {
      return err(`INVALID_STATUS: ${backlog.BACKLOG_VALID_STATUSES.join('|')}`);
    }

    let files;
    try { files = fs.readdirSync(PATHS.backlog).filter((f) => f.endsWith('.md')); }
    catch { files = []; }

    const matches = [];
    for (const f of files) {
      const p = path.join(PATHS.backlog, f);
      let content;
      try { content = fs.readFileSync(p, 'utf8'); } catch { continue; }
      const rec = backlog.parseRecord(f, content);
      const stem = f.replace(/\.md$/, '');
      const numberedSlug = /^\d+-bl-(.+)$/.exec(stem);
      const candidates = new Set([rec.id, stem]);
      if (numberedSlug) candidates.add(numberedSlug[1]);
      if (candidates.has(id)) matches.push({ file: f, path: p, content, rec });
    }

    if (matches.length === 0) return err(`NOT_FOUND: no backlog item matches --id ${id}`);
    if (matches.length > 1) {
      return err(`AMBIGUOUS_ID: ${matches.length} files match --id ${id}: ${matches.map((m) => m.file).join(', ')}`);
    }

    const { path: filePath, content, rec } = matches[0];
    let updated = content;

    const setField = (key, value) => {
      const fieldRe = new RegExp(`^${key}:\\s*.*$`, 'm');
      if (fieldRe.test(updated)) {
        updated = updated.replace(fieldRe, `${key}: ${value}`);
      } else {
        // Legacy file with no existing field line — insert right after the
        // first `#` heading; everything else stays untouched (D5).
        const headingRe = /^#[^\n]*/m;
        const m = headingRe.exec(updated);
        if (m) {
          const insertAt = m.index + m[0].length;
          updated = `${updated.slice(0, insertAt)}\n${key}: ${value}${updated.slice(insertAt)}`;
        } else {
          updated = `${key}: ${value}\n${updated}`;
        }
      }
    };

    const newPriority = priorityArg || rec.priority;
    const newStatus = statusArg || rec.status;
    if (priorityArg) setField('priority', priorityArg);
    if (statusArg) setField('status', statusArg);

    try { fs.writeFileSync(filePath, updated); } catch (e) { return err(`WRITE_FAILED: ${e.message}`); }

    return ok({ id, priority: newPriority, status: newStatus });
  },

  // -----------------------------------------------------------------------
  // status-report  [--feature <f>]
  // Pure read — no disk writes. Aggregates project status from existing files.
  // Returns ok({ project, branch, feature, sd, tasks, trace, ready, verified,
  //              bugsOpen, changesOpen, latestSnapshot, nextStep }).
  // -----------------------------------------------------------------------
  'status-report'(args) {
    const { execSync } = require('child_process');

    // Config
    const cfg = readJsonSafe(PATHS.config, {});
    const project = cfg.project || path.basename(process.cwd());
    let branch = null;
    try { branch = execSync('git branch --show-current', { stdio: 'pipe', timeout: 3000 }).toString().trim(); } catch {}

    // Feature — from arg, else branch / worktree pointer / legacy mirror.
    const globalTrace = readJsonSafe(PATHS.trace, null);
    const activeRes = resolveActiveFeature(args.feature);
    let featureName = activeRes.feature || null;
    // Fallback: an SD on disk with no trace.json yet (ingest interrupted before
    // trace-build) — detect the feature from specs/ so /sf:status can still resume it.
    if (!featureName && fs.existsSync(PATHS.specs)) {
      try {
        const sdDirs = fs.readdirSync(PATHS.specs).filter(d => fs.existsSync(path.join(PATHS.specs, d, 'SD.md')));
        if (sdDirs.length) featureName = sdDirs[sdDirs.length - 1];
      } catch {}
    }
    // Read THE FEATURE's durable trace — the global mirror may reflect a different
    // last-built feature, so resolve per-feature once featureName is known.
    const trace = readTrace(featureName) || (globalTrace && (!featureName || globalTrace.feature === featureName) ? globalTrace : null);

    // SD info
    const sdPath = featureName ? path.join(PATHS.specs, featureName, 'SD.md') : null;
    let sdTodos = null;
    let sdExists = false;
    if (sdPath && fs.existsSync(sdPath)) {
      sdExists = true;
      try { sdTodos = countSdTodos(fs.readFileSync(sdPath, 'utf8')); } catch {}
    }

    // Trace counts
    const frCount  = trace ? (trace.nodes && trace.nodes.fr  ? trace.nodes.fr.length  : 0) : null;
    const tcCount  = trace ? (trace.nodes && trace.nodes.tc  ? trace.nodes.tc.length  : 0) : null;
    const nfrCount = trace ? (trace.nodes && trace.nodes.nfr ? trace.nodes.nfr.length : 0) : null;
    const links    = trace ? (trace.links ? trace.links.length : 0) : null;

    // Task counts
    const tmPath = path.join(process.cwd(), '.taskmaster', 'tasks', 'tasks.json');
    const tmRaw  = fs.existsSync(tmPath) ? readJsonSafe(tmPath, null) : null;
    const tmTasks = tmRaw ? readTmTasks(tmRaw, featureName) : [];
    const taskCounts = { done: 0, inProgress: 0, pending: 0, review: 0, blocked: 0, total: tmTasks.length };
    const doneIds = new Set();
    for (const t of tmTasks) {
      const s = String(t.status || '').toLowerCase();
      if (s === 'done') { taskCounts.done++; doneIds.add(String(t.id)); }
      else if (s === 'in-progress' || s === 'inprogress') taskCounts.inProgress++;
      else if (s === 'pending' || s === 'todo' || s === '') taskCounts.pending++;
      else if (s === 'review') taskCounts.review++;
      else if (s === 'blocked') taskCounts.blocked++;
    }

    // Ready-now tasks (dep-unblocked pending tasks, capped at 3)
    const ready = [];
    for (const t of tmTasks) {
      if (ready.length >= 3) break;
      const s = String(t.status || '').toLowerCase();
      if (s === 'pending' || s === 'todo' || s === '') {
        const deps = (t.dependencies || []).map(String);
        if (deps.every(d => doneIds.has(d))) ready.push({ id: t.id, title: t.title || '' });
      }
    }

    // Verification status + any declared live gaps. Transparent: a verified-adhoc
    // ship with open "not verified live" items must be VISIBLE in /sf:status, not
    // buried in VERIFICATION prose (else it's forgotten at merge). Convention: bullet
    // lines under a "Deferred / Not verified live / Live gaps" heading.
    const verifPath = featureName ? path.join(process.cwd(), PATHS.specs, featureName, 'VERIFICATION.md') : null;
    let verified = null;
    let verifiedGaps = [];
    if (verifPath && fs.existsSync(verifPath)) {
      try {
        const vc = fs.readFileSync(verifPath, 'utf8');
        verified = VERIFIED_STATUS_RE.test(vc);
        const gm = vc.match(/^#{1,6}\s*(?:deferred|not[- ]verified[- ]live|live gaps?)\b.*$/im);
        if (gm) {
          const after = vc.slice(vc.indexOf(gm[0]) + gm[0].length);
          const stop = after.search(/^#{1,6}\s/m);
          verifiedGaps = (stop >= 0 ? after.slice(0, stop) : after)
            .split(/\r?\n/).map(l => l.match(/^\s*[-*]\s+(.*\S)\s*$/)).filter(Boolean).map(m => m[1].slice(0, 80));
        }
      } catch {}
    }

    // Optional pre-ship code review (config.phase.codeReview). Surfaced so an
    // unresolved `blocking` verdict cannot be forgotten between sessions — the
    // review is optional, but once it HAS run its result is disk truth like any
    // other gate. null = the gate never ran for this feature.
    let codeReview = null;
    if (featureName) {
      const existingReview = review.internals.readExistingReview(featureName);
      if (existingReview) {
        codeReview = {
          status: existingReview.status,
          accepted: existingReview.accepted,
          counts: existingReview.counts,
          reviewedAt: existingReview.reviewedAt,
          // Stale = HEAD moved since the review; its verdict no longer covers the tip.
          stale: !!(existingReview.head && existingReview.head !== (() => {
            try { return execSync('git rev-parse HEAD', { stdio: 'pipe', timeout: 3000 }).toString().trim(); } catch { return null; }
          })()),
        };
      }
    }

    // Latest SRS snapshot
    let latestSnapshot = null;
    if (featureName && fs.existsSync(PATHS.snapshots)) {
      const snaps = fs.readdirSync(PATHS.snapshots)
        .filter(f => f.startsWith(featureName + '-') && f.endsWith('.md'))
        .sort();
      if (snaps.length) latestSnapshot = path.join(PATHS.snapshots, snaps[snaps.length - 1]);
    }

    // Open bugs (status: open) and changes (status: active) — exclude done/closed.
    // Returns [{ id, desc }] so /sf:status can list what's open, not just a count.
    const collectOpenMd = (dir, openStatus) => {
      if (!fs.existsSync(dir)) return [];
      return fs.readdirSync(dir).filter(f => f.endsWith('.md')).map(f => {
        try {
          const content = fs.readFileSync(path.join(dir, f), 'utf8');
          const sm = content.match(/^status:\s*(\S+)/m);
          if (!sm || sm[1] !== openStatus) return null;
          const idm = content.match(/^id:\s*(\S+)/m);
          let desc = '';
          const dm = content.match(/^##\s*Description\s*$\n+([^\n]+)/m) || content.match(/^description:\s*(.+)$/m);
          if (dm) desc = dm[1].trim().replace(/^>+\s*/, '');
          if (!desc || /^TODO/i.test(desc)) desc = f.replace(/^\d+-(bug|change)-/, '').replace(/\.md$/, '').replace(/-/g, ' ');
          return { id: idm ? idm[1] : f.replace(/\.md$/, ''), desc: desc.slice(0, 70) };
        } catch { return null; }
      }).filter(Boolean);
    };
    const bugsOpenList   = collectOpenMd(PATHS.bugs,    'open');
    const changesOpenList = collectOpenMd(PATHS.changes, 'active');
    const bugsOpen   = bugsOpenList.length;
    const changesOpen = changesOpenList.length;

    // Open backlog items (FR-022, SD §10.6). `/sf:status` renders THIS Result
    // (commands/status.md), not state-update's STATE.md text, so the "## Backlog
    // section" the SD describes is represented here the same way bugs/changes
    // already are: an always-present count + a top-N list, not a markdown block.
    // Read-only — reuses backlog-list's own parse + sort (lib/backlog.cjs) so
    // ordering matches `backlog-list` exactly.
    const backlogOpenAll = backlog.readRecords(PATHS.backlog)
      .filter((i) => i.status === 'open')
      .sort(backlog.compareItems);
    const backlogOpen = backlogOpenAll.length;
    const backlogOpenList = backlogOpenAll.slice(0, 3).map((i) => ({ id: i.id, title: i.title }));

    // Checkpoint — surface if mid-task context was saved
    let checkpoint = null;
    if (featureName) {
      const cpPath = path.join(process.cwd(), PATHS.specs, featureName, 'checkpoint.md');
      if (fs.existsSync(cpPath)) {
        try {
          const cpText = fs.readFileSync(cpPath, 'utf8');
          const taskM = cpText.match(/^task:\s*(.+)$/m);
          const phaseM = cpText.match(/^phase:\s*(.+)$/m);
          const nextM = cpText.match(/^## Next\s*\n([\s\S]*?)(?=\n##|$)/m);
          checkpoint = {
            task: taskM ? taskM[1].trim() : '(unknown)',
            phase: phaseM ? phaseM[1].trim() : null,
            next: nextM ? nextM[1].trim().slice(0, 120) : null,
          };
        } catch {}
      }
    }

    // Checklist status — quick scan without reusing checklist-status command to avoid coupling.
    // Reports: absent | scaffold (N TODO) | ready | (n/a — no feature)
    let checklistStatus = null; // null = no feature/SD context
    const checklistPath = featureName ? path.join(process.cwd(), PATHS.specs, featureName, 'CHECKLIST.yaml') : null;
    if (checklistPath) {
      if (!fs.existsSync(checklistPath)) {
        checklistStatus = 'absent';
      } else {
        try {
          const clText = fs.readFileSync(checklistPath, 'utf8');
          // Strip comments before counting — both full-line ("# Fill each test...") and
          // trailing ("all: | # TODO: DELETE test rows...") mention "TODO" in scaffold
          // hint prose, which is not an unfilled test. A `#` starts a comment when it's
          // at line-start or preceded by whitespace (same rule real YAML uses).
          const clNoComments = clText.split(/\r?\n/).map((ln) => ln.replace(/(^|\s)#.*$/, '$1')).join('\n');
          const clTodos = (clNoComments.match(/\bTODO\b/g) || []).length;
          checklistStatus = clTodos > 0 ? `scaffold (${clTodos} TODO)` : 'ready';
        } catch { checklistStatus = 'unreadable'; }
      }
    }

    // Next Step (same decision ladder as state-update, read-only)
    let nextStep;
    if (!featureName || !sdExists) {
      nextStep = 'No SD — run `/sf:ingest <srs>`.';
    } else if (sdTodos > 0) {
      nextStep = `SD has ${sdTodos} \`TODO:MANUAL-REVIEW\` — clear + approve, then \`/sf:checklist ${featureName}\`.`;
    } else {
      if (!trace) {
        nextStep = `SD clean but no \`trace.json\` — ingest didn't finish: run \`trace-build --sd .spec-flow/specs/${featureName}/SD.md --feature ${featureName}\`.`;
      } else if (checklistStatus === 'absent') {
        nextStep = `SD clean — \`/sf:checklist ${featureName}\`.`;
      } else if (checklistStatus && checklistStatus.startsWith('scaffold')) {
        nextStep = `Checklist has unfilled tests — fill from SD then \`/sf:phase ${featureName}\` (or \`/sf:manual-test ${featureName}\` if implementation is already done).`;
      } else if (taskCounts.total === 0) {
        nextStep = `\`/sf:phase ${featureName}\` — it seeds tasks (parse-prd, agent-run) then implements.`;
      } else if (taskCounts.pending + taskCounts.inProgress > 0) {
        nextStep = `\`/sf:phase ${featureName}\` — ${taskCounts.pending} pending · ${taskCounts.inProgress} wip${taskCounts.review ? ` · ${taskCounts.review} review (\`/sf:phase\` re-drives these first)` : ''}.`;
      } else if (taskCounts.review > 0) {
        nextStep = `${taskCounts.review} task(s) in \`review\` — \`/sf:phase ${featureName}\` picks them up first: re-runs each task's smoke → passed closes it, failed re-attempts (or halts to ask). \`next_task\` alone skips \`review\`, which is why re-running the loop is the right move, not a no-op.`;
      } else {
        const gapTail = verifiedGaps.length ? ` ${verifiedGaps.length} live gap(s) NOT verified live — confirm acceptable before merge.` : '';
        nextStep = verified
          ? `Done + verified — ship: stage, then \`commit\` skill (push).${gapTail}`
          : `Done — \`/sf:manual-test ${featureName}\` (runs smoke + regression + records VERIFICATION).${gapTail}`;
      }
    }

    // Shipped + open backlog → nextStep ends with a hint naming the top-1 item
    // (FR-023, CONTEXT C-8: only once the feature has actually shipped — a still
    // in-flight feature's backlog is reported above but must not distract from
    // the ladder's current instruction). NOTE: unlike state-update, status-report's
    // ladder above has no dedicated "shipped — nothing pending" rung of its own
    // (that terminal text lives only in state-update's STATE.md ladder); this hint
    // is appended onto whatever nextStep the ladder produced instead of onto a
    // "nothing pending" string that does not exist here.
    const shipped = featureName ? readJsonSafe(shipFileFor(featureName), null) : null;
    if (shipped && backlogOpen > 0) {
      const top = backlogOpenList[0];
      nextStep = `${nextStep} Backlog: ${backlogOpen} open — top: ${top.id} "${top.title}" (\`backlog-list\`).`;
    }

    // Checkpoint overrides nextStep when mid-task state was saved
    if (checkpoint && taskCounts.inProgress > 0) {
      const phasePart = checkpoint.phase ? ` [${checkpoint.phase}]` : '';
      nextStep = `Resume checkpoint: task ${checkpoint.task}${phasePart} — read \`.spec-flow/specs/${featureName}/checkpoint.md\` then continue. Or \`/sf:phase ${featureName}\` to let it re-drive.`;
    }

    // An unaccepted blocking review outranks whatever the ladder decided. It is the
    // whole point of the gate: the verdict must survive a context reset and keep
    // asking, wherever the feature happens to sit in the flow. Advisory and clean
    // verdicts, and one the user explicitly accepted, stay silent.
    if (codeReview && codeReview.status === 'blocking' && !codeReview.accepted) {
      nextStep = `Code review is BLOCKING (${codeReview.counts.critical} critical · ${codeReview.counts.high} high) — read \`.spec-flow/specs/${featureName}/CODE-REVIEW.md\`, then fix, or accept with \`review-accept --feature ${featureName} --note "<why>"\`. Then: ${nextStep}`;
    }

    // In-flight resume hints take priority — surface started-but-open bug/change
    // work with the exact resume command (id from the record → no guessing).
    const resume = [];
    if (bugsOpen) resume.push(bugsOpen === 1 ? `\`/sf:bug --resume ${bugsOpenList[0].id}\`` : `\`/sf:bug --resume <id>\` (${bugsOpen} open — see list)`);
    if (changesOpen) resume.push(changesOpen === 1 ? `\`/sf:change --resume ${changesOpenList[0].id}\`` : `\`/sf:change --resume <id>\` (${changesOpen} open)`);
    if (resume.length) nextStep = `Resume in-flight → ${resume.join(' · ')} — or: ${nextStep}`;

    // Epic field — only when feature has a reverse-link file (FR-023)
    let epicField = {};
    if (featureName) {
      const epicLinkPath = path.join(PATHS.specs, featureName, 'EPIC');
      if (fs.existsSync(epicLinkPath)) {
        try {
          const epicId = fs.readFileSync(epicLinkPath, 'utf8').trim();
          const epicMdPath = path.join(STATE_DIR, 'epics', epicId, 'EPIC.md');
          let epicProgress = { done: 0, total: 0, shipped: 0 };
          if (fs.existsSync(epicMdPath)) {
            const epicMd = fs.readFileSync(epicMdPath, 'utf8');
            const subMatch = epicMd.match(/##\s+Sub-features\s*\n([\s\S]*?)(?=\n##|$)/);
            const subs = subMatch ? subMatch[1].match(/^-\s+(\S+)/gm) || [] : [];
            const subSlugs = subs.map(l => l.replace(/^-\s+/, ''));
            epicProgress.total = subSlugs.length;
            for (const sub of subSlugs) {
              if (fs.existsSync(path.join(PATHS.specs, sub, 'ship.json'))) epicProgress.shipped++;
              const subTasks = readTmTasks(tmRaw || {}, sub);
              if (subTasks.length > 0 && subTasks.every(t => String(t.status || '') === 'done')) epicProgress.done++;
            }
          }
          epicField = { epic: { id: epicId, progress: epicProgress } };
        } catch {}
      }
    }
    return ok({
      project,
      branch,
      feature: featureName,
      featureSource: activeRes.feature && activeRes.feature === featureName ? activeRes.source : (featureName ? 'specs-scan' : 'none'),
      sd: sdExists ? { path: sdPath, todos: sdTodos } : null,
      trace: trace ? { fr: frCount, tc: tcCount, nfr: nfrCount, links } : null,
      checkpoint,
      checklist: checklistStatus,
      shipped,
      tasks: taskCounts.total > 0 ? taskCounts : null,
      ready: ready.length > 0 ? ready : null,
      verified,
      verifiedGaps,
      codeReview,
      latestSnapshot,
      bugsOpen,
      changesOpen,
      bugsOpenList,
      changesOpenList,
      backlogOpen,
      backlogOpenList,
      nextStep,
      ...epicField,
    });
  },

  // -----------------------------------------------------------------------
  // taskmaster-model-plan  --role <main|research>
  //
  // Pure decision engine: reads .spec-flow/config.json and .taskmaster/config.json,
  // compares the configured model override against the current Task Master model,
  // and returns a decision object. NO subprocess calls, NO network calls.
  //
  // Returns one of:
  //   ok({needsChange: false})                          — configured null/absent/empty OR .taskmaster/config.json missing
  //   ok({needsChange: false, reason: "already-set"})  — configured === previous
  //   ok({needsChange: true, configured, previous})     — override needed
  //   err("INVALID_ROLE: ...")                          — bad --role argument
  // -----------------------------------------------------------------------
  'taskmaster-model-plan'(args) {
    const role = args.role;
    // Validate role: only 'main' or 'research' are allowed (§12.2 ERR_TM_PLAN_INVALID_ROLE).
    if (role !== 'main' && role !== 'research') {
      return err("INVALID_ROLE: must be 'main' or 'research'");
    }

    // Read .spec-flow/config.json → models.taskmaster.<role>
    const sfConfig = readJsonSafe(PATHS.config, {}) || {};
    const taskmasterModels = (sfConfig.models && sfConfig.models.taskmaster) || {};
    const configured = taskmasterModels[role];

    // FR-001: null, undefined, or empty/whitespace-only string → early return, never read TM config.
    if (configured == null || String(configured).trim() === '') {
      return ok({ needsChange: false });
    }

    // Read .taskmaster/config.json → models.<role>.modelId (FR-005: graceful on missing/unparseable)
    const tmConfigPath = path.join(process.cwd(), '.taskmaster', 'config.json');
    let tmConfig;
    try {
      const raw = fs.readFileSync(tmConfigPath, 'utf8');
      tmConfig = JSON.parse(raw);
    } catch (_e) {
      // File missing or unparseable → graceful (FR-005)
      return ok({ needsChange: false });
    }

    const previous = (tmConfig && tmConfig.models && tmConfig.models[role])
      ? tmConfig.models[role].modelId
      : undefined;

    // FR-002: configured === previous → no-op
    if (configured === previous) {
      return ok({ needsChange: false, reason: 'already-set' });
    }

    // FR-003: override needed
    return ok({ needsChange: true, configured, previous });
  },

  // ---------------------------------------------------------------------------
  // task-core wrappers (Task #9 — additive only; no existing command modified)
  //
  // Each wrapper: parse args with the existing parseArgs result, map to taskCore
  // function params, call inside try/catch, convert thrown Error with .code into
  // the err(message) result shape, and return ok(data) on success.
  //
  // HARD CONSTRAINTS: additive only — no existing command, the dispatcher, or any
  // existing behavior is changed. Existing callers behave identically.
  // ---------------------------------------------------------------------------

  // Preflight: does every Task Master role (main/research/fallback) have what it
  // needs to actually run? A role on a keyed provider (anthropic, perplexity, ...)
  // with no matching key in env/.env will fail (or silently no-op as "fallback")
  // the first time an AI-op reaches it — this catches that BEFORE the per-task
  // loop burns a task on it. `claude-code`/`ollama` are keyless — never flagged.
  'taskmaster-model-check'() {
    const KEY_ENV = {
      anthropic: 'ANTHROPIC_API_KEY',
      perplexity: 'PERPLEXITY_API_KEY',
      openai: 'OPENAI_API_KEY',
      google: 'GOOGLE_API_KEY',
      groq: 'GROQ_API_KEY',
      xai: 'XAI_API_KEY',
      openrouter: 'OPENROUTER_API_KEY',
      mistral: 'MISTRAL_API_KEY',
      azure: 'AZURE_OPENAI_API_KEY',
    };

    const tmConfigPath = path.join(process.cwd(), '.taskmaster', 'config.json');
    let tmConfig;
    try {
      tmConfig = JSON.parse(fs.readFileSync(tmConfigPath, 'utf8'));
    } catch (_e) {
      return ok({ checked: false, note: '.taskmaster/config.json not found or unparseable — nothing to check yet.' });
    }

    // Approximate what the CLI subprocess will see: process env + a hand-parsed .env
    // (best-effort — not a full dotenv parser, just KEY=VALUE lines).
    const envKeys = new Set(Object.keys(process.env));
    const envPath = path.join(process.cwd(), '.env');
    if (fs.existsSync(envPath)) {
      try {
        for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
          const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.+?)\s*$/);
          if (m && m[2].trim()) envKeys.add(m[1]);
        }
      } catch (_e) { /* best-effort */ }
    }

    const models = (tmConfig && tmConfig.models) || {};
    const problems = [];
    for (const role of ['main', 'research', 'fallback']) {
      const r = models[role];
      if (!r || !r.provider) continue;
      const requiredKey = KEY_ENV[r.provider];
      if (requiredKey && !envKeys.has(requiredKey)) {
        problems.push(`${role}: provider "${r.provider}" (model "${r.modelId || '?'}") needs ${requiredKey} — not found in env or .env. This role will fail at the first AI op that reaches it.`);
      }
    }
    return ok({ checked: true, clean: problems.length === 0, problems });
  },
};

// epic-attach --depends-on / epic-show dependencies + contracts (lib/epic-contracts.cjs).
{
  const attach = commands['epic-attach'];
  commands['epic-attach'] = (args) => {
    const r = attach(args);
    const on = args['depends-on'];
    if (!r.ok || on == null || on === true) return r;
    const d = epicContracts.setDepends(args.epic, args.feature, on);
    return d.ok ? ok({ ...r.data, dependsOn: d.data.dependsOn }) : d;
  };
  const show = commands['epic-show'];
  commands['epic-show'] = (args) => {
    const r = show(args);
    if (!r.ok) return r;
    const subs = epicContracts.annotateSubs(args.epic, r.data.subs || []);
    return ok({ ...r.data, subs, blocked: subs.filter((s) => s.blockedBy.length).map((s) => ({ feature: s.feature, blockedBy: s.blockedBy })), contracts: epicContracts.load(args.epic).contracts });
  };
}

function main() {
  const [, , cmd, ...rest] = process.argv;
  const args = parseArgs(rest);
  let result;
  if (!cmd) result = err('NO_COMMAND: usage: flow-tools.cjs <command> [--key value]');
  else if (!commands[cmd]) result = err(`UNKNOWN_COMMAND: ${cmd}`);
  else { try { result = commands[cmd](args); } catch (e) { result = err(`INTERNAL: ${e && e.message ? e.message : String(e)}`); } }
  // Exit only once the write has drained. stdout to a PIPE is async in Node:
  // exiting right after write() cut every result above 64 KB (a pipe buffer)
  // mid-JSON, which is exactly how an agent's Bash tool reads this engine.
  const code = result.ok ? 0 : 1;
  process.stdout.write(JSON.stringify(result) + '\n', () => process.exit(code));
}
main();
