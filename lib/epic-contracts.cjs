'use strict';
/**
 * epic-contracts.cjs — what one phase of an epic provides to another.
 *
 * Why: a later phase is designed on top of what an earlier one shipped (an event
 * it publishes, an outbox it writes, a column it fills). That contract lived as
 * prose in each phase's CONTEXT.md, so when a later commit removed the code an
 * earlier FR shipped, nothing connected the removal to the phase that relied on
 * it, and the next SD was designed on code that was no longer there.
 *
 * Stored per epic in .spec-flow/epics/<slug>/contracts.json:
 *   { "depends":   { "<phase>": ["<phase it builds on>", ...] },
 *     "contracts": [ { "id": "C-01", "provider": "<phase>", "consumers": ["<phase>"],
 *                      "frs": ["FR-035"], "desc": "..." } ] }
 *
 * Commands:
 *   epic-depends    --epic <e> --feature <f> --on "p1,p2"   (also epic-attach --depends-on)
 *   epic-contract   --epic <e> --id C-01 --provider <p> --consumers "a,b" [--frs FR-035] [--desc ...] [--remove]
 *   epic-contracts  --epic <e> [--feature <f>] [--check]
 *       --check runs drift-shipped on each provider and grades every contract:
 *       pending (provider not shipped) · broken (an FR's file or fact is gone) ·
 *       at-risk (an FR's files changed since ship) · unverified (no trace-link
 *       evidence for the FRs) · holds.
 * annotateSubs() adds dependsOn / blockedBy / contracts to epic-show.
 */
const fs = require('fs');
const path = require('path');
const { STATE_DIR, ok, err, readJsonSafe, ensureDir } = require('./core.cjs');

const epicDir = (slug) => path.join(STATE_DIR, 'epics', slug);
const storePath = (slug) => path.join(epicDir(slug), 'contracts.json');
const listOf = (v) => (v == null || v === true ? [] : String(v).split(',').map((x) => x.trim()).filter(Boolean));

function load(slug) {
  const j = readJsonSafe(storePath(slug), null) || {};
  return {
    depends: j.depends && typeof j.depends === 'object' ? j.depends : {},
    contracts: Array.isArray(j.contracts) ? j.contracts : [],
  };
}
function save(slug, data) {
  ensureDir(epicDir(slug));
  fs.writeFileSync(storePath(slug), JSON.stringify(data, null, 2) + '\n');
}
function subSlugs(slug) {
  let md = '';
  try { md = fs.readFileSync(path.join(epicDir(slug), 'EPIC.md'), 'utf8'); } catch { return []; }
  const lines = md.split(/\r?\n/);
  const out = [];
  let inSubs = false;
  for (const l of lines) {
    if (/^##\s+Sub-features\b/i.test(l)) { inSubs = true; continue; }
    if (inSubs && /^##\s/.test(l)) break;
    const m = inSubs && /^-\s+(\S+)/.exec(l);
    if (m) out.push(m[1]);
  }
  return out;
}
const shipped = (feature) => fs.existsSync(path.join(STATE_DIR, 'specs', feature, 'ship.json'));
function checkEpic(slug) {
  if (!fs.existsSync(epicDir(slug)) || !fs.statSync(epicDir(slug)).isDirectory()) return err(`EPIC_NOT_FOUND: no epic '${slug}' in .spec-flow/epics/`);
  return null;
}

function setDepends(slug, feature, on) {
  const bad = checkEpic(slug);
  if (bad) return bad;
  const list = listOf(on).filter((x) => x !== feature);
  const subs = subSlugs(slug);
  const unknown = list.filter((x) => !subs.includes(x));
  if (unknown.length) return err(`NOT_IN_EPIC: [${unknown.join(', ')}] are not sub-features of epic '${slug}' (attach them first).`);
  const data = load(slug);
  if (list.length) data.depends[feature] = list; else delete data.depends[feature];
  // A cycle makes "blocked" meaningless — refuse it.
  const seen = new Set();
  const walk = (f, stack) => {
    if (stack.includes(f)) return stack.concat(f);
    if (seen.has(f)) return null;
    seen.add(f);
    for (const d of data.depends[f] || []) { const c = walk(d, stack.concat(f)); if (c) return c; }
    return null;
  };
  const cyc = walk(feature, []);
  if (cyc) return err(`DEPENDS_CYCLE: ${cyc.join(' → ')}`);
  save(slug, data);
  return ok({ epic: slug, feature, dependsOn: list });
}

/** epic-show enrichment: dependsOn, blockedBy (dependencies not shipped), contracts. */
function annotateSubs(slug, subs) {
  const data = load(slug);
  return subs.map((s) => {
    const dependsOn = data.depends[s.feature] || [];
    return {
      ...s,
      dependsOn,
      blockedBy: dependsOn.filter((d) => !shipped(d)),
      provides: data.contracts.filter((c) => c.provider === s.feature).map((c) => c.id),
      consumes: data.contracts.filter((c) => (c.consumers || []).includes(s.feature)).map((c) => c.id),
    };
  });
}

function grade(contract, driftResult) {
  if (!shipped(contract.provider)) return { status: 'pending', why: `${contract.provider} has not shipped` };
  if (!driftResult || !driftResult.ok) return { status: 'unverified', why: driftResult ? driftResult.error : 'drift-shipped did not run' };
  const d = driftResult.data;
  const frs = (contract.frs || []).map((x) => x.toUpperCase());
  const touchesFr = (list) => !frs.length || list.some((f) => frs.includes(String(f).toUpperCase()));
  const broken = d.drift.filter((x) => (x.type === 'file-gone' && touchesFr([x.fr])) || (x.type === 'fact-gone' && touchesFr(x.frs || [])));
  if (broken.length) return { status: 'broken', why: broken.map((x) => x.hint).join(' ') };
  const risk = (d.review || []).filter((x) => touchesFr([x.fr]));
  if (risk.length) return { status: 'at-risk', why: risk.map((x) => `${x.fr}: ${x.files.join('; ')}`).join(' · ') };
  const evidenced = (d.frs || []).some((x) => touchesFr([x.fr]) && x.files.length);
  const factCovered = (d.facts || []).length > 0;
  if (!evidenced && !factCovered) return { status: 'unverified', why: `no trace-link files or §6.4 facts recorded for ${frs.join(', ') || 'the provider'} — nothing to check` };
  return { status: 'holds', why: null };
}

module.exports = {
  setDepends,
  annotateSubs,
  load,
  commands: {
    'epic-depends'(args) {
      if (!args.epic || !args.feature) return err('MISSING_ARG: --epic <slug> --feature <f> --on "p1,p2"');
      return setDepends(args.epic, args.feature, args.on);
    },

    'epic-contract'(args) {
      const slug = args.epic;
      if (!slug || !args.id || args.id === true) return err('MISSING_ARG: --epic <slug> --id C-01 (--provider <phase> --consumers "a,b" | --remove)');
      const bad = checkEpic(slug);
      if (bad) return bad;
      const data = load(slug);
      const idx = data.contracts.findIndex((c) => c.id === args.id);
      if (args.remove) {
        if (idx < 0) return err(`CONTRACT_NOT_FOUND: ${args.id}`);
        data.contracts.splice(idx, 1);
        save(slug, data);
        return ok({ epic: slug, removed: args.id });
      }
      const prev = idx >= 0 ? data.contracts[idx] : {};
      const c = {
        id: args.id,
        provider: args.provider && args.provider !== true ? String(args.provider) : prev.provider,
        consumers: args.consumers != null ? listOf(args.consumers) : (prev.consumers || []),
        frs: args.frs != null ? listOf(args.frs).map((x) => x.toUpperCase()) : (prev.frs || []),
        desc: args.desc && args.desc !== true ? String(args.desc) : (prev.desc || ''),
      };
      if (!c.provider) return err('MISSING_ARG: --provider <phase>');
      const subs = subSlugs(slug);
      const unknown = [c.provider, ...c.consumers].filter((x) => !subs.includes(x));
      if (unknown.length) return err(`NOT_IN_EPIC: [${unknown.join(', ')}] are not sub-features of epic '${slug}'.`);
      if (idx >= 0) data.contracts[idx] = c; else data.contracts.push(c);
      save(slug, data);
      return ok({ epic: slug, contract: c, created: idx < 0 });
    },

    'epic-contracts'(args) {
      const slug = args.epic;
      if (!slug) return err('MISSING_ARG: --epic <slug>');
      const bad = checkEpic(slug);
      if (bad) return bad;
      const data = load(slug);
      const f = args.feature && args.feature !== true ? String(args.feature) : null;
      let list = data.contracts;
      if (f) list = list.filter((c) => c.provider === f || (c.consumers || []).includes(f));
      let graded = list.map((c) => ({ ...c }));
      if (args.check) {
        const drift = require('./drift.cjs');
        const cache = new Map();
        graded = list.map((c) => {
          if (!cache.has(c.provider) && shipped(c.provider)) cache.set(c.provider, drift['drift-shipped']({ feature: c.provider }));
          return { ...c, ...grade(c, cache.get(c.provider)) };
        });
      }
      const blocked = Object.entries(data.depends)
        .filter(([feat]) => !f || feat === f)
        .map(([feat, deps]) => ({ feature: feat, blockedBy: deps.filter((d) => !shipped(d)) }))
        .filter((x) => x.blockedBy.length);
      const warnings = [];
      if (args.check) {
        for (const c of graded) {
          if (c.status === 'broken') warnings.push(`CONTRACT_BROKEN: ${c.id} (${c.provider} → ${(c.consumers || []).join(', ')}): ${c.why}`);
          if (c.status === 'at-risk') warnings.push(`CONTRACT_AT_RISK: ${c.id} (${c.provider} → ${(c.consumers || []).join(', ')}): changed since ship — ${c.why}`);
        }
      }
      return ok({ epic: slug, feature: f, contracts: graded, depends: data.depends, blocked, warnings });
    },
  },
};
