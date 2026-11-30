'use strict';
/**
 * sd-context.cjs — the design context an SD binds to its FRs.
 *
 * Why: /sf:phase hands each executor the FR / TC / error-code rows its task
 * covers (sd-slice). Everything else in the SD reached the executor only if it
 * happened to repeat an FR id on the same line: architecture decisions, known
 * risks, event contracts, caller matrices, rollout steps, open-question
 * defaults, related docs, and the code facts the design was built on. An
 * executor implementing "FR-012 consumer" never saw "D4: the reason column is
 * written by its own UPDATE, never through save()", so it did not honor it.
 *
 * The fix is to give each of those items an id and an `Affects` list, so the
 * engine can bind them to FRs the same way it binds TCs:
 *
 *   kind      id       where in the SD
 *   decision  D1       §6.3 (list item `- **D1: title** — ...` or a table row)
 *   fact      CF-01    §6.4 Code Baseline & Facts
 *   event     EV-01    §8 Event Contracts
 *   caller    CM-01    §11 Caller Matrix
 *   risk      RK-01    §12.6 Known Risks
 *   rollout   RO-01    §14 Rollout
 *   question  Q-01     §15 Open Questions
 *   artifact  AR-01    §1.1 Related Artifacts
 *
 * An item is bound to a task when it names one of the task's FRs, says
 * `Affects: all` (or has `all` in its FR / Affects column), or is referenced
 * by a row the task already keeps (an FR row saying "see D4").
 *
 * Pure parsing lives here (no fs) so sd-slice and the gates share it; the
 * commands at the bottom (sd-lint, sd-facts-check, sd-baseline, rollout-order)
 * do the I/O.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const KINDS = [
  { kind: 'decision', re: /^D\d+$/, label: 'Decisions' },
  { kind: 'fact', re: /^CF-\d+$/, label: 'Code facts' },
  { kind: 'event', re: /^EV-\d+$/, label: 'Event contracts' },
  { kind: 'caller', re: /^CM-\d+$/, label: 'Caller matrix' },
  { kind: 'risk', re: /^RK-\d+$/, label: 'Known risks' },
  { kind: 'rollout', re: /^RO-\d+$/, label: 'Rollout' },
  { kind: 'question', re: /^Q-\d+$/, label: 'Open questions' },
  { kind: 'artifact', re: /^AR-\d+$/, label: 'Related artifacts' },
];
const ANCHOR_REF_RE = /\b(?:D\d+|(?:CF|EV|CM|RK|RO|Q|AR)-\d+)\b/g;
const FR_RE = /\b(?:FR|NFR)-\d+\b/gi;

const isTableLine = (l) => /^\s*\|.*\|\s*$/.test(l);
const isSepLine = (l) => /^\s*\|[\s:|-]+\|\s*$/.test(l);
const stripMd = (s) => String(s || '').replace(/[`*_]/g, '').trim();

function kindOf(id) {
  const k = KINDS.find((x) => x.re.test(id));
  return k ? k.kind : null;
}

function splitCells(line) {
  // Split on unescaped pipes; `\|` stays inside the cell.
  const inner = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  const cells = [];
  let cur = '';
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === '\\' && inner[i + 1] === '|') { cur += '\\|'; i++; continue; }
    if (inner[i] === '|') { cells.push(cur.trim()); cur = ''; continue; }
    cur += inner[i];
  }
  cells.push(cur.trim());
  return cells;
}

function fenceMask(lines) {
  const inFence = new Array(lines.length).fill(false);
  let f = false;
  lines.forEach((l, i) => {
    if (/^\s*```/.test(l)) { inFence[i] = true; f = !f; return; }
    inFence[i] = f;
  });
  return inFence;
}

const AFFECTS_COL_RE = /^(affects|frs?|applies to|requirements?|used by)$/i;

function frsIn(text) {
  return [...new Set((String(text).match(FR_RE) || []).map((s) => s.toUpperCase()))];
}

/** `Affects: all` in prose, or `all` / `*` alone in an affects column. */
function saysAll(text, affectsCell) {
  if (affectsCell != null && /^(all|\*|toàn bộ|tất cả)$/i.test(stripMd(affectsCell))) return true;
  return /\bAffects\s*:\s*\**\s*(all|toàn bộ|tất cả)\b/i.test(String(text));
}

/**
 * Every anchored item in the SD.
 * @returns {Array<{id, kind, start, end, text, frs, all, hasAffects, isTable,
 *                  headers?, cells?, col?: function(name): string|null}>}
 *   start/end are 0-based, end exclusive.
 */
function parseAnchors(sdText) {
  const lines = String(sdText || '').split(/\r?\n/);
  const inFence = fenceMask(lines);
  const items = [];
  const seen = new Set();

  // Tables whose first cell is an anchor id.
  for (let i = 0; i < lines.length; i++) {
    if (inFence[i] || !isTableLine(lines[i]) || !isSepLine(lines[i + 1] || '')) continue;
    const headers = splitCells(lines[i]).map(stripMd);
    const affectsIdx = headers.findIndex((h) => AFFECTS_COL_RE.test(h));
    let j = i + 2;
    for (; j < lines.length && isTableLine(lines[j]); j++) {
      const cells = splitCells(lines[j]);
      const id = stripMd(cells[0]).toUpperCase();
      const kind = kindOf(id);
      if (!kind || seen.has(id)) continue;
      seen.add(id);
      const affectsCell = affectsIdx >= 0 ? cells[affectsIdx] : null;
      const text = lines[j];
      items.push({
        id, kind, start: j, end: j + 1, text, isTable: true, tableHeader: i,
        headers, cells,
        frs: frsIn(affectsIdx >= 0 ? affectsCell : text.replace(/^\s*\|[^|]*\|/, '')),
        all: saysAll(text, affectsCell),
        hasAffects: affectsIdx >= 0 ? !!stripMd(affectsCell) : /\bAffects\s*:/i.test(text),
      });
    }
    i = j - 1;
  }

  // List items / blockquotes / paragraphs: `- **D1: title** — ...`, `> **RK-01: ...**`.
  // Also a bare bold paragraph `**D1: title** — ...`, the form most shipped SDs use.
  const ITEM_RE = /^(\s*)(?:(?:[-*+]|\d+\.|>)\s+)?\*\*((?:D\d+|(?:CF|EV|CM|RK|RO|Q|AR)-\d+))\s*[:.)—-]/;
  for (let i = 0; i < lines.length; i++) {
    if (inFence[i]) continue;
    const m = ITEM_RE.exec(lines[i]);
    if (!m) continue;
    const id = m[2].toUpperCase();
    if (seen.has(id)) continue;
    seen.add(id);
    const indent = m[1].length;
    const quote = /^\s*>/.test(lines[i]);
    let end = i + 1;
    // Continuation: following non-blank lines that are not a new item, heading or table.
    while (end < lines.length) {
      const l = lines[end];
      if (!l.trim() || inFence[end] || /^#{1,6}\s/.test(l) || isTableLine(l)) break;
      if (ITEM_RE.test(l)) break;
      if (quote && !/^\s*>/.test(l)) break;
      if (!quote) {
        const ind = l.match(/^\s*/)[0].length;
        if (ind <= indent && /^\s*(?:[-*+]|\d+\.)\s/.test(l)) break;
      }
      end++;
    }
    const text = lines.slice(i, end).join('\n');
    items.push({
      id, kind: kindOf(id), start: i, end, text, isTable: false,
      frs: frsIn(text), all: saysAll(text, null), hasAffects: /\bAffects\s*:/i.test(text),
    });
  }

  items.sort((a, b) => a.start - b.start);
  for (const it of items) {
    it.col = (name) => {
      if (!it.isTable) return null;
      const re = name instanceof RegExp ? name : new RegExp(`^${name}$`, 'i');
      const idx = it.headers.findIndex((h) => re.test(h));
      return idx >= 0 && idx < it.cells.length ? it.cells[idx] : null;
    };
  }
  return items;
}

/**
 * Items bound to a set of wanted ids (the FR/TC/NFR ids of a task) plus any
 * anchor id referenced by `keptText`.
 */
function bindAnchors(items, wantedIds, keptText = '') {
  const wanted = new Set([...wantedIds].map((s) => String(s).toUpperCase()));
  const defined = new Set(items.map((i) => i.id));
  const referenced = new Set(
    (String(keptText).match(ANCHOR_REF_RE) || []).map((s) => s.toUpperCase()).filter((id) => defined.has(id)),
  );
  return items.filter((it) => it.all || referenced.has(it.id) || wanted.has(it.id) || it.frs.some((f) => wanted.has(f)));
}

/** Path cell of an AR row, or the first backticked path-looking token. */
function artifactPath(it) {
  const cell = it.col && it.col(/^(path|file|location|link|đường dẫn)$/i);
  const src = cell != null ? cell : it.text;
  const m = /`([^`]+)`/.exec(src) || /\[[^\]]*\]\(([^)]+)\)/.exec(src);
  if (m) return m[1].trim();
  return cell != null ? stripMd(cell) || null : null;
}

// ---------------------------------------------------------------------------
// §13.2 TC levels per FR, and §15 question status.

function tcLevelsByFr(sdText) {
  const lines = String(sdText || '').split(/\r?\n/);
  const inFence = fenceMask(lines);
  const byFr = new Map();
  for (let i = 0; i < lines.length; i++) {
    if (inFence[i] || !isTableLine(lines[i]) || !isSepLine(lines[i + 1] || '')) continue;
    const headers = splitCells(lines[i]).map(stripMd);
    const lvl = headers.findIndex((h) => /^level$/i.test(h));
    let j = i + 2;
    for (; j < lines.length && isTableLine(lines[j]); j++) {
      const cells = splitCells(lines[j]);
      if (!/^TC-\d+$/i.test(stripMd(cells[0]))) continue;
      const level = lvl >= 0 ? stripMd(cells[lvl]).toLowerCase() : null;
      for (const fr of frsIn(lines[j])) {
        if (!byFr.has(fr)) byFr.set(fr, []);
        byFr.get(fr).push({ tc: stripMd(cells[0]).toUpperCase(), level });
      }
    }
    i = j - 1;
  }
  return byFr;
}

const OPEN_RE = /^(open|mở|đang mở|pending|todo|chưa)/i;
const YES_RE = /^(yes|y|true|x|blocking|chặn|có)$/i;

function questionState(it) {
  if (it.isTable) {
    const status = stripMd(it.col(/^(status|trạng thái)$/i) || '');
    const blocking = stripMd(it.col(/^(blocking|chặn)$/i) || '');
    const dflt = stripMd(it.col(/^(default|mặc định)$/i) || '');
    return {
      open: status ? OPEN_RE.test(status) : true,
      blocking: YES_RE.test(blocking),
      hasDefault: !!dflt && !/^[—–-]$/.test(dflt),
      hasBlockingCol: it.headers.some((h) => /^(blocking|chặn)$/i.test(h)),
    };
  }
  const t = it.text;
  return {
    open: !/\b(resolved|closed|answered|đã chốt|đã trả lời)\b/i.test(t),
    blocking: /\bBlocking\s*:\s*\**\s*(yes|true|có)\b/i.test(t),
    hasDefault: /\bDefault\s*:/i.test(t),
    hasBlockingCol: /\bBlocking\s*:/i.test(t),
  };
}

/** Parse DESIGN-REVIEW.md findings: `| DR-01 | class | ... | Blocking | Status |`. */
function designReviewFindings(text) {
  const lines = String(text || '').split(/\r?\n/);
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    if (!isTableLine(lines[i]) || !isSepLine(lines[i + 1] || '')) continue;
    const headers = splitCells(lines[i]).map(stripMd);
    const b = headers.findIndex((h) => /^blocking$/i.test(h));
    const s = headers.findIndex((h) => /^status$/i.test(h));
    const v = headers.findIndex((h) => /^verdict$/i.test(h));
    const rp = headers.findIndex((h) => /^repo$/i.test(h));
    const cl = headers.findIndex((h) => /^class$/i.test(h));
    let j = i + 2;
    for (; j < lines.length && isTableLine(lines[j]); j++) {
      const cells = splitCells(lines[j]);
      const id = stripMd(cells[0]).toUpperCase();
      if (!/^DR-\d+$/.test(id)) continue;
      out.push({
        id,
        blocking: b >= 0 && YES_RE.test(stripMd(cells[b])),
        open: s < 0 || OPEN_RE.test(stripMd(cells[s])),
        verdict: v >= 0 ? stripMd(cells[v]).toLowerCase() : null,
        repo: rp >= 0 ? stripMd(cells[rp]) || null : null,
        cls: cl >= 0 ? stripMd(cells[cl]).toLowerCase() || null : null,
        text: lines[j],
      });
    }
    i = j - 1;
  }
  return out;
}

/**
 * Lint the anchored context. Pure.
 * @param {string} sdText
 * @param {object} [opts]
 * @param {function(string):boolean} [opts.exists]  path exists? (AR rows)
 * @param {string} [opts.designReview]              DESIGN-REVIEW.md text
 * @returns {{ counts, blockers: string[], warnings: string[], items }}
 */
function lintSd(sdText, opts = {}) {
  const items = parseAnchors(sdText);
  const blockers = [];
  const warnings = [];
  const counts = {};
  for (const k of KINDS) counts[k.kind] = items.filter((i) => i.kind === k.kind).length;

  const defined = new Set(items.map((i) => i.id));
  const definedKinds = new Set(items.map((i) => i.kind));
  const allFrs = new Set(frsIn((String(sdText).match(/^\|\s*\**(?:FR|NFR)-\d+.*$/gim) || []).map((l) => l.split('|')[1]).join(' ')));
  const levels = tcLevelsByFr(sdText);

  // An item named on a line that also names an FR/TC (outside the item itself)
  // reaches that FR's executor by reference, as sd-slice binds it.
  const sdLines = String(sdText).split(/\r?\n/);
  const reachedByRef = new Set();
  sdLines.forEach((l, i) => {
    if (!/\b(?:FR|NFR|TC)-\d+\b/i.test(l)) return;
    for (const m of l.match(ANCHOR_REF_RE) || []) {
      const id = m.toUpperCase();
      const own = items.find((x) => x.id === id);
      if (own && !(i >= own.start && i < own.end)) reachedByRef.add(id);
    }
  });

  for (const it of items) {
    const label = `${it.id} (line ${it.start + 1})`;
    if (it.kind === 'decision' || it.kind === 'risk') {
      if (!it.hasAffects && !it.frs.length && !it.all && !reachedByRef.has(it.id)) {
        warnings.push(`UNANCHORED_${it.kind.toUpperCase()}: ${label} names no FR and has no \`Affects:\` — no executor will be shown it. Add \`Affects: FR-xxx\` (or \`Affects: all\`).`);
      }
    }
    if (it.kind === 'question') {
      const q = questionState(it);
      if (q.open && q.blocking) blockers.push(`BLOCKING_QUESTION: ${label} is open and marked blocking — answer it (move the answer into the SD) or mark it non-blocking with a Default before seeding tasks.`);
      else if (q.open && !q.hasDefault) warnings.push(`QUESTION_NO_DEFAULT: ${label} is open with no Default — the code will be written on an unstated assumption. Give it a Default (and Affects) or mark it Blocking.`);
      if (q.open && !q.blocking && q.hasDefault && !it.frs.length && !it.all) warnings.push(`QUESTION_UNANCHORED: ${label} has a Default but no Affects — the executor will not see the assumption it implements.`);
    }
    if (it.kind === 'event') {
      if (!it.frs.length) warnings.push(`EVENT_NO_FR: ${label} names no producer/consumer FR — nothing implements or tests this contract.`);
      else if (!it.frs.some((fr) => (levels.get(fr) || []).some((t) => t.level === 'it'))) {
        warnings.push(`EVENT_NO_IT_TC: ${label} — none of ${it.frs.join(', ')} has a §13.2 TC at Level \`it\`; a producer/consumer against an event contract needs one.`);
      }
    }
    if (it.kind === 'caller') {
      // Deliberately unguarded: the row cites a known risk / decision (RK-04, D7),
      // or a risk / decision names this row. That is a recorded choice, not a hole.
      const cites = (it.text.match(ANCHOR_REF_RE) || []).map((x) => x.toUpperCase())
        .some((id) => id !== it.id && /^(RK-|D)\d|^RK-/.test(id) && defined.has(id));
      const citedBy = items.some((o) => (o.kind === 'risk' || o.kind === 'decision') && new RegExp(`\\b${it.id}\\b`).test(o.text));
      if (cites || citedBy) continue;
      if (!it.frs.length) warnings.push(`CALLER_NO_FR: ${label} — an entry point with no FR is not guarded by anything that gets built or tested. If it is unguarded on purpose, say why in a §12.6 risk or §6.3 decision and cite it in the row (e.g. "accepted, see RK-04").`);
      else if (!it.frs.some((fr) => (levels.get(fr) || []).length)) warnings.push(`CALLER_NO_TC: ${label} — ${it.frs.join(', ')} has no §13.2 TC, so this entry point is never proven guarded.`);
    }
    if (it.kind === 'rollout' && it.isTable && !stripMd(it.col(/^(repo|service|repository)$/i) || '')) {
      warnings.push(`ROLLOUT_NO_REPO: ${label} has no Repo — rollout-order cannot place it. For an operational step (backfill, flag flip, manual check) write \`ops\`.`);
    }
    if (it.kind === 'artifact') {
      const p = artifactPath(it);
      if (!p) warnings.push(`ARTIFACT_NO_PATH: ${label} has no path — the executor cannot open it.`);
      else if (opts.exists && !/^https?:/i.test(p) && !opts.exists(p)) warnings.push(`ARTIFACT_MISSING: ${label} → ${p} does not exist (relative to the project root).`);
    }
    for (const fr of it.frs) {
      if (allFrs.size && !allFrs.has(fr)) warnings.push(`DANGLING_FR: ${label} names ${fr}, which is not in §5.1/§5.2.`);
    }
  }

  // References to anchor ids that are never defined (only for kinds the SD uses).
  const refs = new Set((String(sdText).match(ANCHOR_REF_RE) || []).map((s) => s.toUpperCase()));
  for (const r of refs) {
    if (!defined.has(r) && definedKinds.has(kindOf(r))) warnings.push(`DANGLING_ANCHOR: ${r} is referenced but never defined.`);
  }

  if (counts.fact && !hasBaseline(sdText)) warnings.push('NO_CODE_BASELINE: §6.4 lists code facts but no `| Repo | Commit |` baseline — facts cannot be re-checked later. Run `sd-baseline --feature <f> --write`.');

  if (opts.designReview != null) {
    for (const f of designReviewFindings(opts.designReview)) {
      if (f.open && f.blocking) blockers.push(`BLOCKING_REVIEW_FINDING: ${f.id} in DESIGN-REVIEW.md is open and blocking — fix the SD (or answer it as a §15 question) and set its Status to resolved.`);
    }
  }

  return { counts, blockers, warnings, items };
}

// ---------------------------------------------------------------------------
// §14 Rollout steps. A step that belongs to no repo (a flag flip, a backfill run
// by hand, a check after deploy) is an operational step: it stays in the step
// list but never counts as a repo in the merge order.

const NON_REPO_RE = /^(ops|operations?|operational|manual|vận hành|thủ công|none|n\/a|—|–|-|infra|dba?|config|release)$/i;

/**
 * @param {string} sdText
 * @param {string[]} [knownRepos]  config.repos keys / declared repos; when non-empty,
 *                                 a Repo cell outside it is operational too.
 */
function rolloutSteps(sdText, knownRepos = []) {
  return parseAnchors(sdText).filter((i) => i.kind === 'rollout').map((it) => {
    const cell = stripMd(it.col ? it.col(/^(repo|service|repository)$/i) || '' : '');
    const kindCell = stripMd(it.col ? it.col(/^(kind|type|loại)$/i) || '' : '');
    const ops = !cell || NON_REPO_RE.test(cell) || /^ops|operational|vận hành/i.test(kindCell)
      || (knownRepos.length > 0 && !knownRepos.includes(cell));
    return {
      id: it.id,
      n: Number(it.id.split('-')[1]),
      repo: ops ? null : cell,
      kind: ops ? 'ops' : 'repo',
      label: cell || null,
      unknownRepo: !!(cell && !NON_REPO_RE.test(cell) && knownRepos.length && !knownRepos.includes(cell)),
      action: stripMd(it.col ? it.col(/^(change|action|step|bước|việc)$/i) || '' : '') || stripMd(it.text),
      flag: stripMd(it.col ? it.col(/^(flag|feature flag)$/i) || '' : '') || null,
      gate: stripMd(it.col ? it.col(/^(verify|verify after deploy|check|gate|kiểm)$/i) || '' : '') || null,
      frs: it.frs,
    };
  }).sort((a, b) => a.n - b.n);
}

// ---------------------------------------------------------------------------
// §6.4 Code Baseline & Facts.

function parseBaseline(sdText) {
  const lines = String(sdText || '').split(/\r?\n/);
  const inFence = fenceMask(lines);
  for (let i = 0; i < lines.length; i++) {
    if (inFence[i] || !isTableLine(lines[i]) || !isSepLine(lines[i + 1] || '')) continue;
    const headers = splitCells(lines[i]).map(stripMd);
    const r = headers.findIndex((h) => /^(repo|repository|service)$/i.test(h));
    const c = headers.findIndex((h) => /^(commit|sha|baseline)$/i.test(h));
    if (r < 0 || c < 0) continue;
    const d = headers.findIndex((h) => /^(fetched|date|ngày)$/i.test(h));
    const rows = [];
    let j = i + 2;
    for (; j < lines.length && isTableLine(lines[j]); j++) {
      const cells = splitCells(lines[j]);
      const repo = stripMd(cells[r]);
      if (!repo || /^CF-\d+$/i.test(stripMd(cells[0]))) continue;
      rows.push({ repo, commit: stripMd(cells[c]), date: d >= 0 ? stripMd(cells[d]) : null, line: j });
    }
    return { header: i, end: j, headers, rows };
  }
  return null;
}
function hasBaseline(sdText) { const b = parseBaseline(sdText); return !!(b && b.rows.length); }

/**
 * CF rows → { id, repo, ref, negated, path, name, symbol, fact, frs }.
 *
 * Ref forms (in the Ref column, backticked):
 *   `path/to/File.ext`            the file exists
 *   `path/to/File.ext#symbol`     the file exists and contains `symbol`
 *   `ClassName#member`            some file has ClassName and, in it, member
 *   `some.text`                   the text occurs in the repo's code
 *   `repo-name:<any of the above>` names the repo inline (when the Repo cell is empty)
 *   `!<any of the above>`         NEGATIVE fact: it must NOT be there. The facts that
 *                                 break designs are often absences ("nobody publishes
 *                                 to event.v1", "the applier no longer writes the
 *                                 outbox"); without `!` only an agent could check them.
 */
const CODE_EXT_RE = /\.(java|kt|kts|scala|groovy|go|py|rb|php|cs|rs|swift|c|cc|cpp|h|hpp|js|cjs|mjs|ts|tsx|jsx|vue|svelte|sql|ya?ml|json|xml|properties|toml|ini|gradle|sh|md|proto|avsc|graphql)$/i;
function parseFacts(sdText) {
  return parseAnchors(sdText).filter((i) => i.kind === 'fact').map((it) => {
    let repo = stripMd(it.col ? it.col(/^(repo|service)$/i) || '' : '');
    const refCell = it.col ? it.col(/^(ref|reference|symbol|location|where)$/i) : null;
    let ref = refCell != null ? (/`([^`]+)`/.exec(refCell) || [null, stripMd(refCell)])[1] : ((/`([^`]+)`/.exec(it.text) || [])[1] || '');
    ref = String(ref || '').trim();
    let negated = false;
    if (ref.startsWith('!')) { negated = true; ref = ref.slice(1).trim(); }
    const inlineRepo = /^([A-Za-z0-9_.-]+):(?!\/)(.+)$/.exec(ref);
    if (inlineRepo && (!repo || repo === inlineRepo[1] || repo === '-')) { repo = inlineRepo[1]; ref = inlineRepo[2]; }
    let p = ref;
    let symbol = null;
    const hash = ref.indexOf('#');
    if (hash >= 0) { p = ref.slice(0, hash); symbol = ref.slice(hash + 1) || null; }
    const looksPath = /[/\\]/.test(p) || CODE_EXT_RE.test(p);
    return {
      id: it.id,
      repo: repo && repo !== '-' ? repo : null,
      ref: (negated ? '!' : '') + ref,
      negated,
      path: looksPath ? p : null,
      name: looksPath ? null : (p || null),
      symbol,
      fact: stripMd(it.col ? it.col(/^(fact|claim|dữ kiện)$/i) || '' : ''),
      frs: it.frs,
      line: it.start + 1,
    };
  });
}

// ---------------------------------------------------------------------------
// git helpers (read-only).

function git(root, args) {
  try {
    return { ok: true, out: execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 }).trim() };
  } catch (e) {
    return { ok: false, out: '', error: String((e.stderr || e.message || '')).trim().split('\n')[0] };
  }
}
const isRepo = (root) => fs.existsSync(root) && git(root, ['rev-parse', '--git-dir']).ok;
function resolveRef(root, ref) {
  const r = git(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  return r.ok && r.out ? r.out : null;
}

// Never count the spec itself (or prose docs) as evidence about the code.
const NOT_CODE = [':(exclude).spec-flow', ':(exclude)*.md'];

/** Where is the fact's target at `sha`? → { found, where, reason } */
function locate(root, sha, fact) {
  const firstHit = (out) => out.split('\n')[0].slice(sha.length + 1).split(':').slice(0, 2).join(':');
  const grep = (needle, scope) => {
    const word = /^\w+$/.test(needle) ? ['-w'] : [];
    return git(root, ['grep', '-n', ...word, '-F', '-I', '-e', needle, sha, '--', ...scope]);
  };
  if (fact.path) {
    if (!git(root, ['cat-file', '-e', `${sha}:${fact.path}`]).ok) return { found: false, reason: 'path-missing' };
    if (!fact.symbol) return { found: true, where: fact.path };
    const g = grep(fact.symbol, [fact.path]);
    return g.ok && g.out ? { found: true, where: firstHit(g.out) } : { found: false, reason: 'symbol-missing' };
  }
  if (!fact.name) return { found: false, reason: 'empty-ref' };
  if (fact.symbol) {
    // `ClassName#member`: some code file has ClassName, and in it, member.
    const cls = grep(fact.name, NOT_CODE);
    if (!cls.ok || !cls.out) return { found: false, reason: 'symbol-missing' };
    const files = [...new Set(cls.out.split('\n').map((l) => l.slice(sha.length + 1).split(':')[0]))];
    const mem = grep(fact.symbol, files);
    return mem.ok && mem.out ? { found: true, where: firstHit(mem.out) } : { found: false, reason: 'symbol-missing' };
  }
  const g = grep(fact.name, NOT_CODE);
  return g.ok && g.out ? { found: true, where: firstHit(g.out) } : { found: false, reason: 'symbol-missing' };
}

/** Check one fact at one commit → { holds, where, reason }. A negated fact holds when its target is absent. */
function checkFactAt(root, sha, fact) {
  const r = locate(root, sha, fact);
  if (!fact.negated) return { holds: r.found, where: r.where || null, reason: r.found ? null : r.reason };
  return r.found
    ? { holds: false, where: r.where, reason: 'present' }
    : { holds: true, where: null, reason: null };
}

module.exports = {
  KINDS,
  ANCHOR_REF_RE,
  parseAnchors,
  bindAnchors,
  artifactPath,
  lintSd,
  tcLevelsByFr,
  questionState,
  designReviewFindings,
  parseBaseline,
  parseFacts,
  rolloutSteps,
  checkFactAt,
  git,
  isRepo,
  resolveRef,
  splitCells,
  stripMd,
};
