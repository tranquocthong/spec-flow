'use strict';
// Helpers shared by the host builds (build-codex.cjs, build-agy.cjs).
// No network, model calls or project writes.
const fs = require('node:fs');
const path = require('node:path');

function write(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, value);
}

function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).flatMap(e => {
    if (['__pycache__', '.DS_Store'].includes(e.name) || e.name.endsWith('.pyc')) return [];
    const p = path.join(dir, e.name);
    if (e.isSymbolicLink()) throw new Error(`Unexpected symlink: ${p}`);
    return e.isDirectory() ? walk(p) : [p];
  });
}

function frontmatter(text) {
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
  if (!match) throw new Error('Missing source frontmatter');
  const desc = match[1].match(/^description:\s*(.*)(?:\n((?:[ \t]+[^\n]*\n?)*))?/m);
  if (!desc) throw new Error('Missing source description');
  let description = desc[1].trim();
  if (/^[>|][-+]?$/.test(description)) description = (desc[2] || '').trim().replace(/\s+/g, ' ');
  else if (description.startsWith('"')) description = JSON.parse(description);
  return { description, body: text.slice(match[0].length), raw: match[1] };
}

// Read one scalar field from a frontmatter block ("tools: Read, Write").
function field(raw, name) {
  const m = raw.match(new RegExp(`^${name}:\\s*(.*)$`, 'm'));
  return m ? m[1].trim() : null;
}

module.exports = { write, walk, frontmatter, field };
