#!/usr/bin/env node
'use strict';
// Dependency-free checks of a built agy distribution, used in release CI.
// Runtime behavior is covered in test/agy-adapter.test.cjs. When the agy CLI is
// installed, also run `agy plugin validate dist/agy/sf --strict`.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { frontmatter, field } = require('./build-common.cjs');
const { SKILL_BODY_LIMIT } = require('./build-agy.cjs');

const root = path.resolve(__dirname, '..');
const out = path.resolve(process.argv[2] || path.join(root, 'dist/agy'));
const plugin = path.join(out, 'sf');
const read = file => JSON.parse(fs.readFileSync(file));

const manifest = read(path.join(plugin, 'plugin.json'));
const info = read(path.join(plugin, 'build-info.json'));
assert.equal(manifest.name, 'sf');
assert.deepEqual(Object.keys(manifest).sort(), ['description', 'displayName', 'name', 'version'], 'agy drops unknown plugin.json fields');
assert.equal(manifest.version, read(path.join(root, '.claude-plugin/plugin.json')).version);
assert.equal(info.upstreamVersion, manifest.version);
for (const [file, hash] of Object.entries(info.sourceHashes)) {
  assert.equal(createHash('sha256').update(fs.readFileSync(path.join(root, file))).digest('hex'), hash, `Stale build: ${file}`);
}

const LEAKS = ['${CLAUDE_PLUGIN_ROOT}', '$ARGUMENTS', 'AskUserQuestion'];
function checkLinks(label, text, dir) {
  for (const match of text.matchAll(/\]\(([^)]+)\)/g)) {
    const target = match[1].split('#')[0];
    if (target && !/^(https?:|\$|<)/.test(target)) assert.ok(fs.existsSync(path.resolve(dir, target)), `Broken reference: ${label}: ${target}`);
  }
}

const expected = fs.readdirSync(path.join(root, 'commands')).filter(x => x.endsWith('.md')).map(x => `sf-${x.slice(0, -3)}`)
  .concat(['sf-testing', 'sf-commit', 'sf-srs-to-sd']);
assert.deepEqual(fs.readdirSync(path.join(plugin, 'skills')).sort(), [...expected].sort());
for (const name of expected) {
  const dir = path.join(plugin, 'skills', name);
  const skill = fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8');
  const { description, body, raw } = frontmatter(skill);
  assert.equal(field(raw, 'name'), name, `Skill name must match its folder: ${name}`);
  assert.ok(description.length > 0 && description.length <= 1024, `Invalid description: ${name}`);
  assert.ok(!/[<>]/.test(description), `Invalid description: ${name}`);
  assert.ok(Buffer.byteLength(body) <= SKILL_BODY_LIMIT, `SKILL.md body over ${SKILL_BODY_LIMIT} bytes (agy truncates it): ${name}`);
  for (const leak of LEAKS) assert.ok(!skill.includes(leak), `Claude-only text "${leak}" in skill ${name}`);
  checkLinks(name, skill, dir);
  const procedure = path.join(dir, 'PROCEDURE.md');
  if (fs.existsSync(procedure)) checkLinks(`${name}/PROCEDURE.md`, fs.readFileSync(procedure, 'utf8'), dir);
}
for (const file of fs.readdirSync(path.join(plugin, 'references/commands'))) {
  const text = fs.readFileSync(path.join(plugin, 'references/commands', file), 'utf8');
  for (const leak of LEAKS) assert.ok(!text.includes(leak), `Claude-only text "${leak}" in references/commands/${file}`);
}

const agents = fs.readdirSync(path.join(root, 'agents')).filter(x => x.endsWith('.md'));
assert.deepEqual(fs.readdirSync(path.join(plugin, 'agents')).sort(), [...agents].sort());
for (const file of agents) {
  const text = fs.readFileSync(path.join(plugin, 'agents', file), 'utf8');
  const { raw } = frontmatter(text);
  assert.equal(field(raw, 'name'), file.slice(0, -3));
  assert.equal(field(raw, 'subagent'), 'true');
  assert.equal(field(raw, 'mainAgent'), 'false');
  assert.match(field(raw, 'tools') || '', /^\[[a-z_, ]+\]$/, `agy tool list expected: ${file}`);
  assert.equal(field(raw, 'model'), null, `Claude model names must not reach agy: ${file}`);
  for (const leak of LEAKS) assert.ok(!text.includes(leak), `Claude-only text "${leak}" in agent ${file}`);
}

const hooks = read(path.join(plugin, 'hooks.json')).sf;
assert.ok(hooks.PreInvocation?.length, 'PreInvocation hook missing');
assert.ok(hooks.PostToolUse?.[0]?.matcher, 'PostToolUse hook must be grouped by matcher');
assert.equal(hooks.PreToolUse, undefined, 'agy denies a tool when a PreToolUse hook prints {}; none is registered');
assert.ok(fs.existsSync(path.join(plugin, 'scripts/hook.cjs')));
assert.ok(fs.statSync(path.join(plugin, 'bin/sf-root')).mode & 0o111, 'bin/sf-root must be executable');

console.log(`agy distribution valid: SF ${manifest.version}, ${expected.length} skills, ${agents.length} agents, 2 hook events; source hashes match.`);
