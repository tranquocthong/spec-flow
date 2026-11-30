'use strict';
/**
 * sd-gates.cjs — commands over the SD's anchored context (lib/sd-context.cjs).
 *
 *   sd-lint         --feature <f> [--sd <path>]
 *       Blockers (open TODO:MANUAL-REVIEW, blocking open questions, blocking
 *       design-review findings) and warnings (decisions/risks bound to no FR,
 *       events with no `it` TC, entry points with no FR, missing artifacts, ...).
 *       `ready` is what the approval gate reads.
 *   sd-facts-check  --feature <f> [--sd <path>] [--fetch]
 *       Re-check every §6.4 code fact at its repo's baseline commit and on the
 *       base branch. A fact that holds at the baseline but not on the base
 *       branch is stale: the design was built on code that has since changed.
 *   sd-baseline     --feature <f> [--sd <path>] [--ref <ref>] [--write]
 *       The commit each repo the SD talks about is at, to record in §6.4.
 *   rollout-order   --feature <f> [--sd <path>]
 *       §14 rows in order → the repo order to merge / deploy in.
 *
 * All read-only on code. Only `sd-baseline --write` edits a file (the SD).
 */
const fs = require('fs');
const path = require('path');
const { STATE_DIR, PATHS, ok, err, readJsonSafe, resolveActiveFeature, countSdTodos, resolveRepos, readTrace } = require('./core.cjs');
const ctx = require('./sd-context.cjs');

function loadSd(args) {
  const { feature } = resolveActiveFeature(args.feature || args.tag);
  if (!feature && !args.sd) return { error: err('NO_FEATURE: pass --feature <feature> (or --sd <path>)') };
  const sdPath = args.sd || path.join(STATE_DIR, 'specs', feature, 'SD.md');
  if (!fs.existsSync(sdPath)) return { error: err(`SD_NOT_FOUND: ${sdPath}`) };
  return { feature: feature || null, sdPath, text: fs.readFileSync(sdPath, 'utf8') };
}

function cfg() { return readJsonSafe(PATHS.config, null) || {}; }
function baseBranch() { const c = cfg(); return (c.branching && c.branching.base) || 'main'; }

/** repo name in the SD → working tree root, or null. */
function repoRoot(name) {
  const c = cfg();
  const hasRepos = c.repos && typeof c.repos === 'object' && Object.keys(c.repos).length;
  if (!name || name === '.' || name === '-' || /^(this|hub|self)$/i.test(name)) return process.cwd();
  if (!hasRepos) return process.cwd();
  const hit = resolveRepos(c).find((r) => r.name === name);
  return hit ? hit.root : null;
}

/** The base-branch ref to compare against: origin/<base>, else <base>, else HEAD. */
function baseRef(root) {
  const b = baseBranch();
  for (const r of [`origin/${b}`, b, 'HEAD']) {
    const sha = ctx.resolveRef(root, r);
    if (sha) return { ref: r, sha };
  }
  return null;
}

/**
 * Full gate for one SD: TODO markers + anchored-context lint + design review.
 * Exported so status-report / doctor / parse-prd share one definition of "ready".
 */
function sdGate(sdText, { feature = null, sdPath = null } = {}) {
  const drPath = sdPath ? path.join(path.dirname(sdPath), 'DESIGN-REVIEW.md') : (feature ? path.join(STATE_DIR, 'specs', feature, 'DESIGN-REVIEW.md') : null);
  const designReview = drPath && fs.existsSync(drPath) ? fs.readFileSync(drPath, 'utf8') : null;
  const todos = countSdTodos(sdText);
  const lint = ctx.lintSd(sdText, {
    exists: (p) => fs.existsSync(path.resolve(process.cwd(), p)),
    designReview,
  });
  const blockers = [];
  if (todos) blockers.push(`TODO_MANUAL_REVIEW: ${todos} unresolved **TODO:MANUAL-REVIEW** marker(s).`);
  blockers.push(...lint.blockers);
  return {
    ready: blockers.length === 0,
    todos,
    blockers,
    warnings: lint.warnings,
    counts: lint.counts,
    designReview: designReview == null ? null : path.relative(process.cwd(), drPath),
  };
}

module.exports = {
  sdGate,
  commands: {
    'sd-lint'(args) {
      const s = loadSd(args);
      if (s.error) return s.error;
      const g = sdGate(s.text, { feature: s.feature, sdPath: s.sdPath });
      return ok({ feature: s.feature, sd: path.relative(process.cwd(), s.sdPath), ...g });
    },

    'sd-facts-check'(args) {
      const s = loadSd(args);
      if (s.error) return s.error;
      const facts = ctx.parseFacts(s.text);
      const baseline = ctx.parseBaseline(s.text);
      const baseOf = new Map(((baseline && baseline.rows) || []).map((r) => [r.repo, r.commit]));
      const results = [];
      const warnings = [];
      const fetched = new Set();
      const repos = new Map();
      for (const f of facts) {
        const name = f.repo || '.';
        if (!repos.has(name)) {
          const root = repoRoot(f.repo);
          if (!root || !ctx.isRepo(root)) { repos.set(name, null); }
          else {
            if (args.fetch && !fetched.has(root)) { ctx.git(root, ['fetch', '--quiet', 'origin', baseBranch()]); fetched.add(root); }
            const bl = baseOf.get(f.repo) || baseOf.get(name) || null;
            const blSha = bl ? ctx.resolveRef(root, bl) : null;
            if (bl && !blSha) warnings.push(`BASELINE_UNKNOWN: ${name}@${bl} is not in ${root} — fetch the repo, or re-record with sd-baseline.`);
            const base = baseRef(root);
            let behind = null;
            if (blSha && base) {
              const c = ctx.git(root, ['rev-list', '--count', `${blSha}..${base.sha}`]);
              behind = c.ok ? Number(c.out) : null;
            }
            repos.set(name, { root, baseline: blSha, baselineRef: bl, base, behind });
          }
        }
        const r = repos.get(name);
        if (!r) { results.push({ ...f, status: 'repo-unresolved' }); continue; }
        const atBaseline = r.baseline ? ctx.checkFactAt(r.root, r.baseline, f) : null;
        const atBase = r.base ? ctx.checkFactAt(r.root, r.base.sha, f) : null;
        let status;
        if (atBaseline && !atBaseline.holds) status = 'false-at-baseline';
        else if (atBase && !atBase.holds) status = atBaseline ? 'stale-on-base' : 'false-on-base';
        else status = 'holds';
        results.push({
          ...f,
          status,
          where: (atBase && atBase.where) || (atBaseline && atBaseline.where) || null,
          reason: (atBase && !atBase.holds && atBase.reason) || (atBaseline && !atBaseline.holds && atBaseline.reason) || null,
          checkedAt: { baseline: r.baseline, base: r.base ? `${r.base.ref}@${r.base.sha.slice(0, 12)}` : null },
        });
      }
      for (const [name, r] of repos) {
        if (!r) warnings.push(`REPO_UNRESOLVED: "${name}" is not a git working tree known to config.repos — its facts were not checked.`);
        else if (!r.baseline) warnings.push(`NO_BASELINE: ${name} has no recorded baseline commit; checked against ${r.base ? r.base.ref : 'nothing'} only. Run sd-baseline --write.`);
        else if (r.behind) warnings.push(`BASELINE_BEHIND: ${name} ${r.base.ref} is ${r.behind} commit(s) past the SD baseline ${String(r.baselineRef).slice(0, 12)} — re-check the design against what changed.`);
      }
      const bad = results.filter((x) => x.status !== 'holds');
      return ok({
        feature: s.feature,
        facts: results.length,
        holds: results.length - bad.length,
        problems: bad.map((x) => ({ id: x.id, repo: x.repo, ref: x.ref, negated: x.negated, status: x.status, reason: x.reason, where: x.where, line: x.line, frs: x.frs })),
        results,
        warnings,
        clean: results.length ? bad.length === 0 : null,
        note: results.length ? null : 'No §6.4 code facts (CF-xx rows) in this SD — nothing to check.',
      });
    },

    'sd-baseline'(args) {
      const s = loadSd(args);
      if (s.error) return s.error;
      const today = new Date().toISOString().slice(0, 10);
      const facts = ctx.parseFacts(s.text);
      const existing = ctx.parseBaseline(s.text);
      const names = new Set();
      facts.forEach((f) => names.add(f.repo || '.'));
      ((existing && existing.rows) || []).forEach((r) => names.add(r.repo));
      const tr = s.feature ? readTrace(s.feature) : null;
      ((tr && tr.repos) || []).forEach((r) => names.add(r));
      // --repos a,b (or --repos all): the repos to read code in BEFORE any fact or
      // trace-repos exists — /sf:ingest hands this to sd-author so it reads each
      // repo at a pinned commit, not whatever branch its working tree is on.
      if (args.repos && args.repos !== true) {
        const c = cfg();
        const list = args.repos === 'all' ? Object.keys((c.repos && typeof c.repos === 'object') ? c.repos : {}) : String(args.repos).split(',').map((x) => x.trim()).filter(Boolean);
        list.forEach((r) => names.add(r));
      }
      if (!names.size) names.add('.');
      const rows = [];
      const warnings = [];
      for (const name of names) {
        const root = repoRoot(name === '.' ? null : name);
        if (!root || !ctx.isRepo(root)) { warnings.push(`REPO_UNRESOLVED: ${name}`); continue; }
        let picked = null;
        if (args.ref && args.ref !== true) {
          const sha = ctx.resolveRef(root, args.ref);
          if (sha) picked = { ref: args.ref, sha };
          else warnings.push(`REF_UNKNOWN: ${args.ref} in ${name}; fell back to the base branch`);
        }
        picked = picked || baseRef(root);
        if (!picked) { warnings.push(`NO_COMMIT: ${name}`); continue; }
        const head = ctx.resolveRef(root, 'HEAD');
        const branch = ctx.git(root, ['branch', '--show-current']).out || null;
        rows.push({ repo: name, commit: picked.sha.slice(0, 12), ref: picked.ref, date: today, root, worktree: { branch, head: head ? head.slice(0, 12) : null, atBaseline: head === picked.sha } });
      }
      const table = ['| Repo | Commit | Ref | Fetched |', '| --- | --- | --- | --- |', ...rows.map((r) => `| ${r.repo} | ${r.commit} | ${r.ref} | ${r.date} |`)];
      for (const r of rows) {
        if (!r.worktree.atBaseline) warnings.push(`WORKTREE_NOT_AT_BASELINE: ${r.repo} is checked out at ${r.worktree.branch || 'a detached HEAD'} (${r.worktree.head}), not ${r.ref} (${r.commit}). Read its code with \`git -C ${path.relative(process.cwd(), r.root) || '.'} show ${r.commit}:<path>\` / \`git grep <pattern> ${r.commit}\`, not from the working tree.`);
      }
      let written = false;
      if (args.write) {
        const lines = s.text.split(/\r?\n/);
        if (existing) {
          lines.splice(existing.header, existing.end - existing.header, ...table);
        } else {
          let h = lines.findIndex((l) => /^###\s+6\.4\b/.test(l));
          if (h < 0) {
            const six = lines.findIndex((l) => /^##\s+6\.\s/.test(l));
            if (six < 0) return err('NO_SECTION_6: the SD has no `## 6. Architecture Overview` — add `### 6.4 Code Baseline & Facts` by hand first.');
            let next = lines.findIndex((l, i) => i > six && /^##\s/.test(l));
            if (next < 0) next = lines.length;
            while (next > six + 1 && /^(\s*|---)$/.test(lines[next - 1])) next--;
            lines.splice(next, 0, '', '### 6.4 Code Baseline & Facts', '');
            h = next + 1;
          }
          lines.splice(h + 1, 0, '', ...table);
        }
        fs.writeFileSync(s.sdPath, lines.join('\n'));
        written = true;
      }
      return ok({ feature: s.feature, rows, table: table.join('\n'), written, warnings });
    },

    // design-review-scope --feature <f>
    // What a --recheck design review has to redo: per repo, the checklist classes
    // that still have an open finding. A full review is ~45 min per repo; after the
    // SD is fixed, only those classes need a reviewer again. Also reports whether
    // the SD changed since the review (sd-hash in the DESIGN-REVIEW.md header).
    'design-review-scope'(args) {
      const s = loadSd(args);
      if (s.error) return s.error;
      const drPath = path.join(path.dirname(s.sdPath), 'DESIGN-REVIEW.md');
      const sdHash = require('crypto').createHash('sha256').update(s.text).digest('hex').slice(0, 16);
      if (!fs.existsSync(drPath)) return ok({ feature: s.feature, mode: 'full', sdHash, reviewedHash: null, sdChanged: null, recheck: {}, note: 'No DESIGN-REVIEW.md yet — run the full review.' });
      const text = fs.readFileSync(drPath, 'utf8');
      const reviewedHash = (/sd-hash:\s*([0-9a-f]{8,64})/i.exec(text) || [])[1] || null;
      const findings = ctx.designReviewFindings(text);
      const recheck = {};
      for (const f of findings) {
        if (!f.open) continue;
        const repo = f.repo || '.';
        const cls = f.cls || 'other';
        (recheck[repo] = recheck[repo] || []);
        if (!recheck[repo].includes(cls)) recheck[repo].push(cls);
      }
      const open = findings.filter((f) => f.open);
      return ok({
        feature: s.feature,
        mode: open.length ? 'recheck' : 'none',
        sdHash,
        reviewedHash,
        sdChanged: reviewedHash ? reviewedHash !== sdHash : null,
        recheck,
        openFindings: open.map((f) => ({ id: f.id, repo: f.repo, class: f.cls, blocking: f.blocking })),
        note: open.length
          ? `${open.length} open finding(s) in ${Object.keys(recheck).length} repo(s): re-run only those classes there. Classes always re-run by the engine: facts (sd-facts-check).`
          : 'No open finding. Nothing to recheck unless the SD changed in a way that adds new contracts, callers or rollout steps (then run the full review).',
      });
    },

    'rollout-order'(args) {
      const s = loadSd(args);
      if (s.error) return s.error;
      const cfgR = cfg();
      const tr = s.feature ? readTrace(s.feature) : null;
      const known = [...new Set([
        ...(cfgR.repos && typeof cfgR.repos === 'object' ? Object.keys(cfgR.repos) : []),
        ...((tr && Array.isArray(tr.repos)) ? tr.repos : []),
      ])];
      const steps = ctx.rolloutSteps(s.text, known).map(({ n, ...rest }) => rest);
      const warnings = steps.filter((st) => st.unknownRepo).map((st) => `ROLLOUT_UNKNOWN_REPO: ${st.id} names "${st.label}", which is not in config.repos — treated as an operational step. Write \`ops\` if that is intended, or fix the repo name.`);
      const repos = [];
      for (const st of steps) if (st.repo && !repos.includes(st.repo)) repos.push(st.repo);
      // Merge order: providers before consumers (trace-repos --uses), §14 order as
      // the tiebreak. Without declared uses it is the §14 order.
      let mergeOrder = repos;
      if (s.feature) {
        const rp = require('./repo-plan.cjs');
        const d = rp.declOf(s.feature);
        if (Object.keys(d.uses).length) mergeOrder = rp.orderRepos([...new Set([...repos, ...d.repos])], d.uses, repos).order;
      }
      return ok({
        feature: s.feature,
        steps,
        repos,
        mergeOrder,
        opsSteps: steps.filter((st) => st.kind === 'ops').map((st) => st.id),
        warnings,
        note: steps.length ? null : 'No §14 Rollout rows (RO-xx) — no cross-repo order declared.',
      });
    },
  },
};
