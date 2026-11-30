/**
 * drift.cjs — Layer-2 SEMANTIC drift-check (SD-mismatch defense).
 *
 * The structural `sd-drift-detect` hook only checks file-in-trace / FR-has-TC. THIS is
 * the semantic layer: it diffs the error codes that ACTUALLY EXIST IN THE SOURCE against
 * what the SD SPECIFIES (§12.2, via the trace) — surfacing SD-mismatch BEFORE it ships.
 *
 * The primary source is the CODE (config.verify.scanPath), scanned deterministically with
 * no AI op and no dependence on what an agent chose to write down. Task logs from
 * `update-task --append` are merged in as a SECONDARY source when present, but they are
 * no longer required: that op is opt-in since config.phase.taskNotes landed, and it was
 * in fact broken for its entire life (the documented `--id=<id>` form was rejected by the
 * CLI), so a log-only drift-check answered clean:true having read nothing at all.
 * With NO source available the answer is clean:null (undetermined) — never a false clean.
 *
 * Scope (v1): §12.2 error codes — the high-signal, deterministically-extractable contract
 * element. §9.2 field names and §10.4 state transitions are left to future work: their
 * "actual" form in free-prose task logs is too noisy to diff deterministically without
 * false positives. Error codes (and the configured errorCodePattern) are precise tokens.
 *
 * HONEST framing: a code absent from the scanned source means "not found where we looked".
 * Multi-repo features and code outside scanPath are genuinely out of view, so the hint says
 * where it searched. Advisory only, never blocks.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { PATHS, SKIP_SCAN_DIRS, ok, err, readJsonSafe, readTrace, readTmTasks, resolveRepos } = require('./core.cjs');

/** Recursively collect text-file contents under `root`, skipping vendor/build dirs. */
function scanSource(root, maxBytes = 8 * 1024 * 1024) {
  const out = [];
  let budget = maxBytes;
  const skip = new Set(SKIP_SCAN_DIRS || []);
  const walk = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (budget <= 0) return;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { if (!skip.has(e.name) && !e.name.startsWith('.')) walk(full); continue; }
      if (!/\.(js|cjs|mjs|ts|tsx|jsx|java|kt|py|go|rb|cs|php|rs|scala|sql|ya?ml|json|properties|xml)$/i.test(e.name)) continue;
      try {
        const st = fs.statSync(full);
        if (st.size > budget) continue;
        out.push(fs.readFileSync(full, 'utf8'));
        budget -= st.size;
      } catch { /* unreadable: skip */ }
    }
  };
  walk(root);
  return out.join('\n');
}

module.exports = {
  // -----------------------------------------------------------------------
  // drift-check  [--feature <f>] [--tasks <tasks.json>]
  // Diff SD §12.2 error codes vs the executor's implementation logs in tasks.json.
  // Returns ok({ specifiedErrorCodes, evidencedErrorCodes, implOnlyErrorCodes, drift[], clean }).
  // NEVER blocks — drift[] is advisory (surfaced by /sf:phase before next_task).
  // -----------------------------------------------------------------------
  'drift-check'(args) {
    const feature = require('./core.cjs').resolveActiveFeature(args.feature).feature || null;
    const trace = readTrace(feature);
    if (!trace) return err('NO_TRACE: run trace-build first');
    const errorNodes = (trace.nodes && trace.nodes.errors) || [];

    // ---- Sources of "what actually exists" -------------------------------
    // PRIMARY: the code under config.verify.scanPath. Deterministic, no AI op, and
    // independent of whether any agent bothered to write a note.
    const cfg = readJsonSafe(PATHS.config, {}) || {};
    const scanPath = (cfg.verify && cfg.verify.scanPath) || '.';

    // SCOPE: prefer the files THIS feature actually wrote, recorded by trace-link in
    // file-links.json. Scanning the whole scanPath instead reports every error code in
    // the repo as "undocumented by this SD" — on spec-flow's own repo that produced 39
    // impl-not-specced entries belonging to other features. The log-based predecessor
    // was scoped by accident (it only ever read this feature's task notes); scoping by
    // file-links makes that explicit and keeps it accurate.
    const flPath = path.join(PATHS.specs, feature || '', 'file-links.json');
    const fl = feature && fs.existsSync(flPath) ? readJsonSafe(flPath, null) : null;
    const touched = fl && Array.isArray(fl.links)
      ? [...new Set(fl.links.map(l => String(l && l.file || '')).filter(Boolean))]
      : [];

    let narrowText = '';
    let scopeNote = '';
    if (touched.length) {
      // Multi-repo: trace-link stores paths repo-qualified ("svc-a/src/x.js") and the
      // code lives in a SIBLING checkout, so the first segment must be resolved through
      // config.repos. Without this every multi-repo feature scanned nothing and fell
      // back to task logs — the exact case that matters most, since a hub repo holds no
      // service code at all.
      const repoRoots = new Map();
      for (const r of resolveRepos(cfg)) { if (r.name) repoRoots.set(r.name, r.root); }
      const parts = [];
      for (const rel of touched) {
        const seg = rel.split('/');
        const cands = [];
        if (seg.length > 1 && repoRoots.has(seg[0])) {
          cands.push(path.resolve(repoRoots.get(seg[0]), seg.slice(1).join('/')));
        }
        cands.push(path.resolve(process.cwd(), rel));
        if (seg.length > 1) cands.push(path.resolve(process.cwd(), seg.slice(1).join('/')));
        for (const abs of cands) {
          try {
            if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
              parts.push(fs.readFileSync(abs, 'utf8'));
              break;
            }
          } catch { /* skip */ }
        }
      }
      narrowText = parts.join('\n');
      scopeNote = `${parts.length}/${touched.length} file(s) from file-links`;
    }

    // WIDE scope: scanPath in this repo plus every configured sibling repo. Used ONLY
    // to prove ABSENCE. The two drift directions need opposite scopes:
    //   spec-not-evidenced — "SD declares X, the code doesn't have it". Absence must be
    //     PROVEN, so a narrow search cannot decide it: file-links stores are routinely
    //     incomplete (verified on a shipped feature whose §12.2 code sat in 4 files that
    //     its own 28-entry file-links never recorded — narrow scope called it missing).
    //   impl-not-specced  — "the code has Y, the SD doesn't declare it". Only code THIS
    //     feature wrote is relevant, so a wide search would attribute every neighbouring
    //     feature's codes to this one (39 such entries on spec-flow's own repo).
    const wideRoots = [];
    const scanRootHere = path.resolve(process.cwd(), scanPath);
    if (fs.existsSync(scanRootHere)) wideRoots.push(scanRootHere);
    for (const r of resolveRepos(cfg)) {
      if (!r.name || !r.root) continue;
      for (const cand of [path.join(r.root, scanPath), r.root]) {
        if (fs.existsSync(cand)) { wideRoots.push(cand); break; }
      }
    }
    let wideText = '';
    for (const root of wideRoots) wideText += '\n' + scanSource(root);

    // With no file-links yet, the wide scan is the only source of "what exists".
    const sourceText = narrowText.trim() || wideText.trim();
    if (!narrowText.trim() && wideText.trim()) scopeNote = `scanPath "${scanPath}" (no file-links yet)`;

    // SECONDARY: task logs, when they happen to exist (taskNotes is opt-in).
    const tasksFile = args.tasks || path.join(process.cwd(), '.taskmaster', 'tasks', 'tasks.json');
    const tasks = readTmTasks(readJsonSafe(tasksFile, null), feature);
    // Read BOTH fields. `update-task --append` (the /sf:phase logging op) writes
    // `notes`; `task-baseline --apply` writes `details`. Reading only `details` made
    // this source structurally blind to every note the implement loop ever wrote.
    const logParts = [];
    const take = (o) => { for (const k of ['details', 'notes']) if (o && o[k]) logParts.push(String(o[k])); };
    for (const t of tasks) {
      take(t);
      for (const st of (t && t.subtasks) || []) take(st);
    }
    const implLog = logParts.join('\n');

    const lc = (x) => String(x).toLowerCase();
    // Narrow haystack: what THIS feature wrote (+ its own logs) -> impl-not-specced.
    const narrowLc = ((narrowText.trim() || wideText) + '\n' + implLog).toLowerCase();
    // Wide haystack: everything reachable -> decides spec-not-evidenced (absence).
    const wideLc = (wideText + '\n' + narrowText + '\n' + implLog).toLowerCase();
    const haystack = (narrowText.trim() || wideText) + '\n' + implLog;

    const sdCodes = errorNodes.map((n) => String(n.code || '').replace(/`/g, '').trim()).filter(Boolean);

    // NOTHING to compare against → UNDETERMINED, not clean. A log-only drift-check
    // used to answer clean:true here having read nothing, which is a false negative.
    if (!sourceText.trim() && !wideText.trim() && !implLog.trim()) {
      return ok({
        feature, specifiedErrorCodes: sdCodes, evidencedErrorCodes: [], implOnlyErrorCodes: [],
        drift: [], clean: null,
        note: `UNDETERMINED: nothing to scan — this feature has no file-links yet and config.verify.scanPath ("${scanPath}") holds no readable source. Implement some tasks first, or set scanPath.`,
      });
    }

    // Extract impl error-code tokens: the configured prefix (default ERR_), plus the
    // project's errorCodePattern when set (so non-ERR_ schemes like WALLET-4001 are caught).
    const conv = cfg.conventions || {};
    const esc = (x) => String(x).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const tokenRes = [new RegExp('\\b' + esc(conv.errorCodePrefix || 'ERR_') + '[A-Za-z0-9_]+\\b', 'g')];
    if (conv.errorCodePattern) { try { tokenRes.push(new RegExp(conv.errorCodePattern.replace(/^\^/, '').replace(/\$$/, ''), 'g')); } catch { /* invalid pattern: skip */ } }
    // impl-not-specced candidates come from the NARROW scope only.
    const narrowSrc = (narrowText.trim() || wideText) + '\n' + implLog;
    const implCodes = new Set();
    for (const re of tokenRes) { let m; while ((m = re.exec(narrowSrc)) !== null) implCodes.add(m[0]); }

    const sdLcSet = new Set(sdCodes.map(lc));
    const where = sourceText.trim()
      ? `scanned ${scopeNote || `scanPath "${scanPath}"`}${implLog.trim() ? ' + task logs' : ''}; absence checked against ${wideRoots.length} wide root(s)`
      : 'scanned task logs only (no source found)';
    const drift = [];
    // (1) SD-specified error code that exists nowhere we looked.
    for (const c of sdCodes) {
      if (!wideLc.includes(lc(c))) {
        drift.push({ type: 'spec-not-evidenced', code: c, hint: `SD §12.2 defines ${c} and it appears nowhere in ${wideRoots.length} scanned root(s) — implement it, or remove it from §12.2.` });
      }
    }
    // (2) Error code present in the code that §12.2 doesn't document.
    for (const c of implCodes) {
      if (!sdLcSet.has(lc(c))) {
        drift.push({ type: 'impl-not-specced', code: c, hint: `${c} appears in the code but SD §12.2 doesn't document it — add it to §12.2, or change the code to the spec'd one.` });
      }
    }

    return ok({
      feature,
      specifiedErrorCodes: sdCodes,
      evidencedErrorCodes: sdCodes.filter((c) => wideLc.includes(lc(c))),
      implOnlyErrorCodes: [...implCodes].filter((c) => !sdLcSet.has(lc(c))),
      drift,
      clean: drift.length === 0,
      source: sourceText.trim() ? (scopeNote.includes('file-links') ? 'code(file-links)' : 'code(scanPath)') + (implLog.trim() ? '+logs' : '') : 'logs',
      note: `Layer-2 error-code drift (advisory, ${where}). §9.2 field / §10.4 state drift not yet covered.`,
    });
  },

  // -----------------------------------------------------------------------
  // drift-shipped  --feature <f> [--ref <ref>] [--since <commit>] [--fr <FR-id>] [--landing <sha,...>] [--keep-landing]
  // Does the code a SHIPPED feature was built from still exist on the base
  // branch? For every file trace-link recorded (specs/<f>/file-links.json),
  // checks it exists at origin/<base> (else <base>, else HEAD) in its repo, and
  // counts commits since the ship ref that touched it. Then re-checks the SD's
  // §6.4 code facts on the same ref. Found the hard way: an FR of an earlier
  // phase was removed from main by a later commit while its SD still said
  // "done", and the next phase was designed on top of it.
  // Returns ok({ frs:[{fr, files, gone[], touched}], drift[], clean }). Advisory.
  // -----------------------------------------------------------------------
  'drift-shipped'(args) {
    const { resolveActiveFeature, fileLinksPathFor, splitFrIds, STATE_DIR } = require('./core.cjs');
    const ctx = require('./sd-context.cjs');
    const { feature } = resolveActiveFeature(args.feature || args.tag);
    if (!feature) return err('NO_FEATURE: pass --feature <feature>');
    const store = readJsonSafe(fileLinksPathFor(feature), null);
    const links = (store && Array.isArray(store.links)) ? store.links : [];
    const ship = readJsonSafe(path.join(STATE_DIR, 'specs', feature, 'ship.json'), null);
    const cfg = readJsonSafe(PATHS.config, null) || {};
    const base = (cfg.branching && cfg.branching.base) || 'main';
    const repos = resolveRepos(cfg).filter((r) => r.name);

    // file → { root, rel, repo }
    const locate = (file) => {
      const hit = repos.find((r) => file === r.name || file.startsWith(`${r.name}/`));
      if (hit) return { root: hit.root, rel: file.slice(hit.name.length + 1), repo: hit.name };
      return { root: process.cwd(), rel: file, repo: null };
    };
    const refCache = new Map();
    const refFor = (root) => {
      if (refCache.has(root)) return refCache.get(root);
      let r = null;
      if (ctx.isRepo(root)) {
        const cands = args.ref && args.ref !== true ? [args.ref] : [`origin/${base}`, base, 'HEAD'];
        for (const c of cands) { const sha = ctx.resolveRef(root, c); if (sha) { r = { ref: c, sha }; break; } }
      }
      refCache.set(root, r);
      return r;
    };

    // The point "since when" for `touched`. The ship record's ref when there is one.
    // Without it (a phase shipped before ship records existed, or shipped by hand)
    // the counts used to be silently empty, which is how a removal INSIDE a file
    // that still exists went unreported. Fall back, per repo, to the first commit on
    // the ref that touched the feature's files after its last trace-link (the
    // feature landing), and say so.
    const maxTs = links.map((l) => Date.parse(l.ts || '')).filter((n) => !Number.isNaN(n)).sort((x, y) => y - x)[0];
    const warnings = [];
    const anchorCache = new Map();
    const anchorFor = (root, ref, relFiles) => {
      if (anchorCache.has(root)) return anchorCache.get(root);
      let a = null;
      const sinceSha = args.since && args.since !== true ? ctx.resolveRef(root, args.since) : null;
      const shipSha = ship && ship.ref ? ctx.resolveRef(root, ship.ref) : null;
      if (sinceSha) a = { sha: sinceSha, source: '--since' };
      else if (shipSha) a = { sha: shipSha, source: 'ship-record' };
      else if (maxTs) {
        const since = new Date(maxTs).toISOString();
        const first = ctx.git(root, ['rev-list', '--reverse', `--since=${since}`, ref.sha, '--', ...relFiles]);
        const sha = first.ok && first.out ? first.out.split('\n')[0] : null;
        if (sha) a = { sha, source: 'first-commit-after-last-trace-link', at: since };
        else {
          const before = ctx.git(root, ['rev-list', '-1', `--before=${since}`, ref.sha]);
          if (before.ok && before.out) a = { sha: before.out, source: 'last-commit-before-last-trace-link', at: since };
        }
      }
      anchorCache.set(root, a);
      return a;
    };
    // Landing commits: the commits that brought the feature's own files onto the
    // base branch. When the anchor is inferred (no ship record) the feature's
    // squash / merge commit usually falls after it, and counting it made every FR
    // look changed after shipping (16 FRs listed, almost all for the landing
    // alone). Per file, the landing is the commit that ADDED it in anchor..ref
    // (--diff-filter=A); it and every earlier commit on that file are not "after
    // ship". The set of those add-commits is the landing for the whole repo, so a
    // pre-existing file the same commit modified (application.yml) is not counted
    // for it either. A file with no add-commit in range keeps the common anchor.
    // Commit messages are NOT used: later fixes on the same epic share its prefix.
    // --landing <sha,...> adds commits by hand; --keep-landing counts everything.
    const explicitLanding = String(args.landing && args.landing !== true ? args.landing : '').split(',').map((x) => x.trim()).filter(Boolean);
    const landingByRoot = new Map(); // root → Map(full sha → { sha, subject, reason, files: [] })
    const addedAt = new Map(); // `${root}\0${rel}` → full sha of the commit that added it
    const landingFor = (root, anchor, ref, relFiles) => {
      if (landingByRoot.has(root)) return landingByRoot.get(root);
      const out = new Map();
      if (!args['keep-landing'] && anchor) {
        for (const rel of relFiles) {
          const add = ctx.git(root, ['log', '--full-history', '--no-merges', '--diff-filter=A', '--format=%H%x09%s', `${anchor.sha}..${ref.sha}`, '--', rel]);
          const lines = add.ok && add.out ? add.out.split('\n') : [];
          if (!lines.length) continue;
          const [sha, subject] = lines[lines.length - 1].split('\t'); // the first add in range
          addedAt.set(`${root}\0${rel}`, sha);
          if (!out.has(sha)) out.set(sha, { sha: sha.slice(0, 12), subject: subject || '', reason: 'adds the feature\'s files', files: [] });
          out.get(sha).files.push(rel);
        }
        if (explicitLanding.length) {
          const all = ctx.git(root, ['log', '--full-history', '--no-merges', '--format=%H%x09%s', `${anchor.sha}..${ref.sha}`]);
          for (const l of (all.ok && all.out ? all.out.split('\n') : [])) {
            const [sha, subject] = l.split('\t');
            if (explicitLanding.some((x) => sha.startsWith(x)) && !out.has(sha)) out.set(sha, { sha: sha.slice(0, 12), subject: subject || '', reason: '--landing', files: [] });
          }
        }
      }
      landingByRoot.set(root, out);
      return out;
    };
    const filesByRoot = new Map();
    for (const l of links) {
      const f = String(l.file || '');
      if (!f) continue;
      const loc = locate(f);
      if (!filesByRoot.has(loc.root)) filesByRoot.set(loc.root, []);
      filesByRoot.get(loc.root).push(loc.rel);
    }

    // FR attribution. A link's own `fr` is not enough: trace-link may have been
    // called with one FR (or none) for a task that implements several, and a task's
    // FRs also come from its text in tasks.json. A file is attributed to every FR
    // of the task that touched it — attributing only the link's own `fr` is how an
    // FR whose file was linked under a sibling FR never showed up in review[].
    const taskFrs = new Map();
    const addTaskFr = (task, fr, how) => {
      if (task == null || !fr) return;
      const k = String(task);
      if (!taskFrs.has(k)) taskFrs.set(k, new Map());
      if (!taskFrs.get(k).has(fr)) taskFrs.get(k).set(fr, how);
    };
    for (const l of links) for (const fr of splitFrIds(l.fr)) addTaskFr(l.task, fr.toUpperCase(), 'sibling-link');
    {
      const { readTmTasks } = require('./core.cjs');
      const tm = readJsonSafe(path.join(process.cwd(), '.taskmaster', 'tasks', 'tasks.json'), null);
      for (const t of readTmTasks(tm, feature)) {
        const text = [t.title, t.description, t.details, t.testStrategy, ...(t.subtasks || []).map((x) => `${x.title || ''} ${x.details || ''}`)].filter(Boolean).join('\n');
        for (const m of text.match(/\b(?:FR|NFR)-\d+\b/gi) || []) addTaskFr(t.id, m.toUpperCase(), 'task-text');
      }
    }

    const byFr = new Map();
    const drift = [];
    const unchecked = [];
    const seenFile = new Map();
    for (const l of links) {
      const file = String(l.file || '');
      if (!file) continue;
      if (!seenFile.has(file)) {
        const loc = locate(file);
        const ref = refFor(loc.root);
        let gone = null;
        let touched = null;
        let commits = [];
        let landingOnly = false;
        if (!ref) { unchecked.push(file); }
        else {
          gone = !ctx.git(loc.root, ['cat-file', '-e', `${ref.sha}:${loc.rel}`]).ok;
          const anchor = anchorFor(loc.root, ref, filesByRoot.get(loc.root) || []);
          if (anchor) {
            // --full-history: with the default history simplification, a merge whose
            // result matches one parent for this path hides every commit on the other
            // parent — a removal on main followed by an epic merge vanished that way.
            const landing = landingFor(loc.root, anchor, ref, filesByRoot.get(loc.root) || []);
            const log = ctx.git(loc.root, ['log', '--full-history', '--no-merges', '--format=%H %h %ad %s', '--date=short', `${anchor.sha}..${ref.sha}`, '--', loc.rel]);
            const all = log.ok && log.out ? log.out.split('\n') : [];
            // Newest first. Everything from this file's own add-commit backwards is landing.
            const added = addedAt.get(`${loc.root}\0${loc.rel}`);
            const cut = added ? all.findIndex((l) => l.startsWith(added)) : -1;
            const after = cut >= 0 ? all.slice(0, cut) : all;
            commits = after.filter((l) => !landing.has(l.split(' ')[0])).map((l) => l.slice(l.indexOf(' ') + 1));
            landingOnly = all.length > 0 && commits.length === 0;
            touched = commits.length;
          }
        }
        seenFile.set(file, { gone, touched, commits, landingOnly, ref: ref ? ref.ref : null });
      }
      const st = seenFile.get(file);
      const own = splitFrIds(l.fr).map((x) => x.toUpperCase());
      const viaTask = [...((taskFrs.get(String(l.task)) || new Map()).keys())].filter((x) => !own.includes(x));
      const frs = [...own, ...viaTask];
      for (const fr of (frs.length ? frs : ['(no FR)'])) {
        if (!byFr.has(fr)) byFr.set(fr, { fr, files: [], gone: [], touched: [], via: {} });
        const e = byFr.get(fr);
        if (e.files.includes(file)) continue;
        e.files.push(file);
        e.via[file] = own.includes(fr) ? 'link' : `task ${l.task} (${(taskFrs.get(String(l.task)) || new Map()).get(fr)})`;
        if (st.gone) e.gone.push(file);
        if (st.touched) e.touched.push({ file, commits: st.touched, recent: st.commits.slice(0, 5) });
      }
    }
    for (const e of byFr.values()) {
      if (e.gone.length) drift.push({ type: 'file-gone', fr: e.fr, files: e.gone, hint: `${e.fr} was implemented in ${e.gone.join(', ')}, which no longer exist on the base branch. Check whether ${e.fr} still holds; if it was removed on purpose, record it with /sf:change.` });
    }

    // Code facts the SD was designed on, re-checked on the same ref.
    const sdPath = path.join(STATE_DIR, 'specs', feature, 'SD.md');
    let facts = [];
    if (fs.existsSync(sdPath)) {
      for (const f of ctx.parseFacts(fs.readFileSync(sdPath, 'utf8'))) {
        const hit = f.repo ? repos.find((r) => r.name === f.repo) : null;
        const root = hit ? hit.root : process.cwd();
        const ref = refFor(root);
        if (!ref) continue;
        const r = ctx.checkFactAt(root, ref.sha, f);
        facts.push({ id: f.id, repo: f.repo, ref: f.ref, holds: r.holds, where: r.where || null });
        if (!r.holds) drift.push({ type: 'fact-gone', fact: f.id, frs: f.frs, hint: `${f.id} (${f.ref}) no longer holds on ${ref.ref} — ${f.frs.join(', ') || 'the design'} relied on it.` });
      }
    }

    const frs = [...byFr.values()].map((e) => ({ ...e, touched: e.touched }));
    // Changed since the anchor: not drift by itself, but exactly where a removal
    // inside a surviving file hides. Every FR with such a file is listed for review.
    // review[]: every FR with at least one commit after its landing, whether or not
    // another of its files was deleted (file-gone in drift[] is a separate signal —
    // 1.1.1 dropped an FR from review[] as soon as one file was gone, hiding edits
    // in its surviving files). Most changed first; within a file, newest commit first.
    const review = frs.filter((e) => e.touched.length).map((e) => {
      const shas = new Set(e.touched.flatMap((t) => t.recent.map((c) => c.split(' ')[0])));
      return {
        fr: e.fr,
        commits: shas.size,
        gone: e.gone,
        files: e.touched.map((t) => `${t.file} (${t.commits} commit(s): ${t.recent.join(' | ')})`),
        recent: e.touched.map((t) => ({ file: t.file, commits: t.recent })),
        hint: `${e.fr}: ${e.touched.length} file(s) changed after it landed${e.gone.length ? `, ${e.gone.length} deleted` : ''}. Read those commits and check ${e.fr} still holds; record the code it depends on as a §6.4 fact (CF row, or a \`!\` fact for something that must stay absent) so the next run checks it.`,
      };
    }).sort((a, b) => b.commits - a.commits || a.fr.localeCompare(b.fr, undefined, { numeric: true }));
    const landingOnlyFrs = frs.filter((e) => !e.touched.length && e.files.some((f) => (seenFile.get(f) || {}).landingOnly)).map((e) => e.fr);
    const landing = [...landingByRoot.entries()].flatMap(([root, m]) => [...m.values()].map((x) => ({ root: path.relative(process.cwd(), root) || '.', sha: x.sha, subject: x.subject, reason: x.reason, files: x.files.length })));
    // --fr FR-035: everything needed to see why an FR is or is not reported.
    let explain = null;
    if (args.fr && args.fr !== true) {
      const want = String(args.fr).toUpperCase();
      const e = byFr.get(want);
      const tasks = [...taskFrs.entries()].filter(([, m]) => m.has(want)).map(([t, m]) => ({ task: t, how: m.get(want) }));
      explain = {
        fr: want,
        tasks,
        files: e ? e.files.map((f) => ({ file: f, via: e.via[f], ...seenFile.get(f), range: (() => { const loc = locate(f); const r = refFor(loc.root); const a = r && anchorCache.get(loc.root); return a && r ? `${String(a.sha).slice(0, 12)}..${r.ref}` : null; })() })) : [],
        note: e ? null : (tasks.length ? `${want} maps to task(s) ${tasks.map((t) => t.task).join(', ')}, but none of them has a trace-link file — nothing to check.` : `${want} is not linked to any file or task of ${feature}.`),
      };
    }
    const anchors = [...anchorCache.entries()].map(([root, a]) => ({ root: path.relative(process.cwd(), root) || '.', ...(a || { sha: null, source: 'none' }) }));
    if (links.length && !ship && !(args.since && args.since !== true)) {
      const none = anchors.filter((a) => !a.sha);
      warnings.push(none.length
        ? `NO_SHIP_ANCHOR: no ship.json and no commit could be inferred from the trace-link times — \`touched\` is not computed, so code removed inside a file that still exists is invisible. Record the ship (\`state-update --feature ${feature} --shipped --ref <commit>\`) or pass --since <commit>.`
        : `NO_SHIP_RECORD: no ship.json for ${feature}; \`touched\` counts from ${anchors.map((a) => `${a.root}@${String(a.sha).slice(0, 12)} (${a.source})`).join(', ')}, minus the commits that landed the feature's files (${landing.length} landing commit(s); ${landingOnlyFrs.length} FR(s) left out of review[] because their only changes were the landing${landingOnlyFrs.length ? `: ${landingOnlyFrs.join(', ')}` : ''}). Record the ship (\`state-update --feature ${feature} --shipped --ref <commit>\`) for an exact baseline.`);
    }
    if (review.length) warnings.push(`CHANGED_SINCE_SHIP: ${review.length} FR(s) have files changed or deleted after shipping — see review[]; drift inside a surviving file is only visible there or through §6.4 facts.`);
    if (landing.length) warnings.push(`LANDING_EXCLUDED: ${landing.length} commit(s) brought the feature's files onto the base branch and are not counted as changes after ship (${landing.map((x) => `${x.sha} ${x.subject}`).join('; ')}). --landing <sha,...> adds more, --keep-landing counts everything.`);
    return ok({
      feature,
      shippedAt: ship ? ship.shippedAt || null : null,
      shipRef: ship ? ship.ref || null : null,
      files: seenFile.size,
      frs,
      facts,
      drift,
      review,
      landing,
      anchors,
      ...(explain ? { explain } : {}),
      warnings,
      unchecked,
      clean: links.length || facts.length ? drift.length === 0 : null,
      note: links.length ? (ship ? null : 'No ship.json — `touched` counts are not computed.') : 'No file-links recorded for this feature (trace-link never ran) — nothing to check.',
    });
  },
};
