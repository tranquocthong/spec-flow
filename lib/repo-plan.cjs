'use strict';
/**
 * repo-plan.cjs — order and contracts between the repos of ONE feature.
 *
 * Why: a multi-repo feature often has a hard order. A shared SDK must be built
 * and published before the services that use it can compile; a consumer must be
 * deployed (flag off) before its producer starts publishing. `trace-repos --set`
 * only stored a list of names, and /sf:phase picked tasks by dependency alone,
 * so a consumer task could run against an SDK version that did not exist yet.
 *
 * Declared intent, stored in specs/<f>/trace.json (carried across trace-build):
 *   repoUses     { consumer: [provider, ...] }   trace-repos --uses "a:sdk,b:sdk"
 *   repoPublish  { provider: "<command>" }       trace-repos --publish "sdk=./gradlew publishToMavenLocal"
 *   repoPublished{ provider: {at, version, sha} } repo-publish --repo sdk
 *
 * Commands:
 *   repo-plan     --feature <f>   order, waves, tasks per repo, publish steps,
 *                                 tasks blocked on a provider
 *   repo-publish  --feature <f> --repo <r> [--version <v>]
 *                                 record that the provider's artifact is published
 * wave-plan uses blockedTasks() so a consumer task is not handed out early.
 */
const fs = require('fs');
const path = require('path');
const { STATE_DIR, PATHS, ok, err, readJsonSafe, readTmTasks, traceFileFor, fileLinksPathFor, resolveActiveFeature, resolveRepos, splitFrIds } = require('./core.cjs');
const ctx = require('./sd-context.cjs');

function declOf(feature) {
  const tr = readJsonSafe(traceFileFor(feature), null) || {};
  return {
    repos: Array.isArray(tr.repos) ? tr.repos : [],
    uses: tr.repoUses && typeof tr.repoUses === 'object' ? tr.repoUses : {},
    publish: tr.repoPublish && typeof tr.repoPublish === 'object' ? tr.repoPublish : {},
    published: tr.repoPublished && typeof tr.repoPublished === 'object' ? tr.repoPublished : {},
  };
}

/** §14 Rollout repos in step order (tiebreak for the dependency order). */
function rolloutRepos(feature) {
  const sdPath = path.join(STATE_DIR, 'specs', feature, 'SD.md');
  if (!fs.existsSync(sdPath)) return [];
  const cfg = readJsonSafe(PATHS.config, null) || {};
  const tr = readJsonSafe(traceFileFor(feature), null) || {};
  const known = [...new Set([...(cfg.repos && typeof cfg.repos === 'object' ? Object.keys(cfg.repos) : []), ...(Array.isArray(tr.repos) ? tr.repos : [])])];
  const out = [];
  for (const st of ctx.rolloutSteps(fs.readFileSync(sdPath, 'utf8'), known)) if (st.repo && !out.includes(st.repo)) out.push(st.repo);
  return out;
}

/** Providers first. Kahn by levels; within a level, §14 order then declared order. */
function orderRepos(repos, uses, tiebreak = []) {
  const nodes = [...new Set([...repos, ...Object.keys(uses), ...Object.values(uses).flat()])];
  const rank = (r) => {
    const t = tiebreak.indexOf(r);
    return t >= 0 ? t : tiebreak.length + Math.max(0, repos.indexOf(r)) + (repos.includes(r) ? 0 : nodes.length);
  };
  const deps = new Map(nodes.map((n) => [n, new Set((uses[n] || []).filter((p) => p !== n))]));
  const waves = [];
  const done = new Set();
  while (done.size < nodes.length) {
    const level = nodes.filter((n) => !done.has(n) && [...deps.get(n)].every((p) => done.has(p))).sort((a, b) => rank(a) - rank(b));
    if (!level.length) return { order: [...done, ...nodes.filter((n) => !done.has(n))], waves, cycle: nodes.filter((n) => !done.has(n)) };
    level.forEach((n) => done.add(n));
    waves.push(level);
  }
  return { order: waves.flat(), waves, cycle: null };
}

/** Which repo a task works in: its trace-link files first, then a repo named in its text. */
function taskRepoMap(feature, tasks, repoNames) {
  const store = readJsonSafe(fileLinksPathFor(feature), null);
  const links = (store && Array.isArray(store.links)) ? store.links : [];
  const byTask = new Map();
  for (const l of links) {
    const hit = repoNames.find((r) => String(l.file || '').startsWith(`${r}/`));
    if (hit && !byTask.has(String(l.task))) byTask.set(String(l.task), hit);
  }
  const names = [...repoNames].sort((a, b) => b.length - a.length);
  const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const map = new Map();
  for (const t of tasks) {
    const id = String(t.id);
    if (byTask.has(id)) { map.set(id, byTask.get(id)); continue; }
    const text = [t.title, t.description, t.details].filter(Boolean).join('\n');
    const hit = names.find((r) => new RegExp(`(^|[^A-Za-z0-9_-])${esc(r)}([^A-Za-z0-9_-]|$)`).test(text));
    if (hit) map.set(id, hit);
  }
  return map;
}

const isDone = (t) => String(t.status || '').toLowerCase() === 'done';

/**
 * Full plan. Pure over its inputs except reading the feature's trace / SD / file-links.
 * @returns {{ order, waves, cycle, byRepo, unassigned, publishSteps, blocked: Map<id,{repo, waitingOn[]}> }}
 */
function planFor(feature, tasks) {
  const d = declOf(feature);
  const repoNames = [...new Set([...d.repos, ...Object.keys(d.uses), ...Object.values(d.uses).flat(), ...rolloutRepos(feature)])];
  const { order, waves, cycle } = orderRepos(d.repos.length ? d.repos : repoNames, d.uses, rolloutRepos(feature));
  const tr = taskRepoMap(feature, tasks, repoNames);
  const byRepo = {};
  const unassigned = [];
  for (const t of tasks) {
    const r = tr.get(String(t.id));
    if (!r) { unassigned.push(String(t.id)); continue; }
    (byRepo[r] = byRepo[r] || []).push({ id: String(t.id), title: t.title || '', status: t.status || 'pending' });
  }
  const consumersOf = {};
  for (const [c, ps] of Object.entries(d.uses)) for (const p of ps) (consumersOf[p] = consumersOf[p] || []).push(c);
  const publishSteps = Object.keys(consumersOf).map((p) => ({
    repo: p,
    consumers: consumersOf[p],
    command: d.publish[p] || null,
    published: d.published[p] || null,
    providerTasksOpen: (byRepo[p] || []).filter((t) => t.status !== 'done').map((t) => t.id),
  }));
  const blocked = new Map();
  for (const t of tasks) {
    if (isDone(t)) continue;
    const r = tr.get(String(t.id));
    if (!r || !d.uses[r]) continue;
    const waitingOn = [];
    for (const p of d.uses[r]) {
      const open = (byRepo[p] || []).filter((x) => x.status !== 'done').map((x) => x.id);
      if (open.length) waitingOn.push(`${p}: task(s) ${open.join(', ')} not done`);
      else if (d.publish[p] && !d.published[p]) waitingOn.push(`${p}: artifact not published (run \`${d.publish[p]}\` in ${p}, then repo-publish --repo ${p})`);
    }
    if (waitingOn.length) blocked.set(String(t.id), { repo: r, waitingOn });
  }
  return { order, waves, cycle, byRepo, unassigned, publishSteps, blocked, declared: d };
}

function tasksOf(feature) {
  const tmPath = path.join(process.cwd(), '.taskmaster', 'tasks', 'tasks.json');
  return readTmTasks(readJsonSafe(tmPath, null), feature);
}

/** Task ids wave-plan must hold back: their repo uses a provider that is not ready. */
function blockedTasks(feature, tasks) {
  if (!feature) return new Map();
  const d = declOf(feature);
  if (!Object.keys(d.uses).length) return new Map();
  return planFor(feature, tasks).blocked;
}

module.exports = {
  orderRepos,
  planFor,
  blockedTasks,
  rolloutRepos,
  declOf,
  commands: {
    'repo-plan'(args) {
      const { feature } = resolveActiveFeature(args.feature || args.tag);
      if (!feature) return err('NO_FEATURE: pass --feature <feature>');
      const p = planFor(feature, tasksOf(feature));
      const warnings = [];
      if (p.cycle) warnings.push(`REPO_CYCLE: ${p.cycle.join(', ')} use each other — no build order exists. Fix trace-repos --uses.`);
      for (const s of p.publishSteps) if (!s.command) warnings.push(`NO_PUBLISH_COMMAND: ${s.repo} is used by ${s.consumers.join(', ')} but has no publish command — consumers are held only until its tasks are done. Declare one: trace-repos --feature ${feature} --publish "${s.repo}=<command>".`);
      if (p.unassigned.length && Object.keys(p.declared.uses).length) warnings.push(`TASK_REPO_UNKNOWN: task(s) ${p.unassigned.join(', ')} name no repo and touched no file yet — they are not ordered. Name the repo in the task title, e.g. "(wallet-ms)".`);
      return ok({
        feature,
        order: p.order,
        waves: p.waves,
        byRepo: p.byRepo,
        unassigned: p.unassigned,
        publishSteps: p.publishSteps,
        blocked: [...p.blocked.entries()].map(([id, b]) => ({ id, ...b })),
        warnings,
      });
    },

    'repo-publish'(args) {
      const feature = args.feature;
      if (!feature) return err('MISSING_ARG: --feature <feature> (a per-feature write)');
      if (!args.repo || args.repo === true) return err('MISSING_ARG: --repo <provider>');
      const tp = traceFileFor(feature);
      const tr = readJsonSafe(tp, null) || { feature };
      const cfg = readJsonSafe(PATHS.config, null) || {};
      const hit = resolveRepos(cfg).find((r) => r.name === args.repo);
      const sha = hit && ctx.isRepo(hit.root) ? ctx.resolveRef(hit.root, 'HEAD') : null;
      tr.repoPublished = Object.assign({}, tr.repoPublished, {
        [args.repo]: { at: new Date().toISOString(), version: args.version && args.version !== true ? String(args.version) : null, sha: sha ? sha.slice(0, 12) : null },
      });
      try { fs.mkdirSync(path.dirname(tp), { recursive: true }); fs.writeFileSync(tp, JSON.stringify(tr, null, 2)); }
      catch (e) { return err(`WRITE_FAILED: ${e.message}`); }
      return ok({ feature, repo: args.repo, published: tr.repoPublished[args.repo] });
    },
  },
  _test: { taskRepoMap, splitFrIds },
};
