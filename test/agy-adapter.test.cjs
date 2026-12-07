'use strict';
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync, spawnSync } = require('node:child_process');
const { build, transform, agentTools } = require('../scripts/build-agy.cjs');
const root = path.resolve(__dirname, '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'sf agy compatibility '));
const distribution = build(path.join(temp, 'distribution'));
const plugin = distribution.plugin;
const pluginData = path.join(temp, 'plugin data');
after(() => fs.rmSync(temp, { recursive: true, force: true }));

let serial = 0;
function project() { const p = path.join(temp, `project ${serial++}`); fs.mkdirSync(p); return p; }
function write(p, data) { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, typeof data === 'string' ? data : JSON.stringify(data)); }
function cli(cwd, bin, args) {
  return execFileSync(process.execPath, [bin, ...args], { cwd, encoding: 'utf8', env: { ...process.env, CLAUDECODE: '', SPEC_FLOW_HOST_AGENT: '' } }).trim();
}
function flow(cwd, args, original = false) {
  return JSON.parse(cli(cwd, path.join(original ? root : plugin, original ? 'bin/flow-tools.cjs' : 'scripts/flow-tools.cjs'), args));
}
// Runs the hook the way agy does: from the plugin folder, payload on stdin.
function hookRaw(event) {
  return execFileSync(process.execPath, ['./scripts/hook.cjs'], {
    cwd: plugin, encoding: 'utf8', input: JSON.stringify(event),
    env: { ...process.env, PLUGIN_ROOT: plugin, PLUGIN_DATA: pluginData },
  });
}
function hook(event) { const out = hookRaw(event).trim(); return out ? JSON.parse(out) : null; }
function injected(result) { return result?.injectSteps?.map(s => s.systemMessage.systemMessage).join('\n') || ''; }
function bytes(dir) {
  const result = {};
  if (!fs.existsSync(dir)) return result;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) for (const [key, val] of Object.entries(bytes(p))) result[`${e.name}/${key}`] = val;
    else result[e.name] = fs.readFileSync(p).toString('base64');
  }
  return result;
}
const common = (cwd, conversationId = 'conv-a') => ({ cwd, conversationId, workspacePaths: [cwd], modelName: 'auto' });

test('distribution is reproducible, self contained and covers every command, skill and agent', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(plugin, 'plugin.json')));
  assert.equal(manifest.version, JSON.parse(fs.readFileSync(path.join(root, '.claude-plugin/plugin.json'))).version);
  for (const dir of ['lib', 'templates']) assert.deepEqual(bytes(path.join(plugin, dir)), bytes(path.join(root, dir)));
  const bin = bytes(path.join(plugin, 'bin'));
  assert.ok(bin['sf-root']); delete bin['sf-root'];
  assert.deepEqual(bin, bytes(path.join(root, 'bin')));
  const count = fs.readdirSync(path.join(root, 'commands')).filter(x => x.endsWith('.md')).length + fs.readdirSync(path.join(root, 'skills')).length;
  assert.equal(fs.readdirSync(path.join(plugin, 'skills')).filter(n => fs.existsSync(path.join(plugin, 'skills', n, 'SKILL.md'))).length, count);
  assert.deepEqual(fs.readdirSync(path.join(plugin, 'agents')).sort(), fs.readdirSync(path.join(root, 'agents')).sort());
  const before = bytes(distribution.out);
  build(distribution.out);
  assert.deepEqual(bytes(distribution.out), before);
  const info = JSON.parse(fs.readFileSync(path.join(plugin, 'build-info.json')));
  assert.ok(info.sourceHashes['commands/phase.md']); assert.ok(info.sourceHashes['adapters/agy/runtime.md']);
  const unsafe = project(); write(path.join(unsafe, 'keep'), 'user data');
  assert.throws(() => build(unsafe), /not an SF build/);
  assert.equal(fs.readFileSync(path.join(unsafe, 'keep'), 'utf8'), 'user data');
  const out = execFileSync(process.execPath, [path.join(root, 'scripts/validate-agy.cjs'), distribution.out], { encoding: 'utf8' });
  assert.match(out, /agy distribution valid/);
});

test('text and agent mapping removes Claude-only names', () => {
  const text = transform('Run `node ${CLAUDE_PLUGIN_ROOT}/bin/flow-tools.cjs status` for $ARGUMENTS, see /sf:phase, use AskUserQuestion, bin/task-master list.');
  assert.equal(text, 'Run `node "${SPEC_FLOW_ROOT}"/scripts/flow-tools.cjs status` for <user arguments>, see /sf-phase, use ask_question, scripts/task-master.cjs list.');
  assert.deepEqual(agentTools('tools: Read, Write, Edit, Bash, Grep, Glob'), ['read_file', 'write_file', 'edit_file', 'run_command', 'manage_task']);
  assert.throws(() => agentTools('tools: Read, NotebookEdit'), /no agy tool for "NotebookEdit"/);
  const reviewer = fs.readFileSync(path.join(plugin, 'agents/sd-reviewer.md'), 'utf8');
  assert.match(reviewer, /^tools: \[read_file, run_command, manage_task\]$/m);
  assert.doesNotMatch(reviewer, /^model:/m);
  const executor = fs.readFileSync(path.join(plugin, 'agents/hybrid-executor.md'), 'utf8');
  assert.match(executor, /node "\$\{SPEC_FLOW_ROOT\}"\/scripts\/flow-tools\.cjs/);
});

test('sf-root prints the plugin directory from any working directory', () => {
  const out = execFileSync(path.join(plugin, 'bin/sf-root'), { cwd: project(), encoding: 'utf8' }).trim();
  assert.equal(fs.realpathSync(out), fs.realpathSync(plugin));
});

test('first model call of a turn gets language, state and plugin root; later calls stay quiet', () => {
  const cwd = project();
  write(path.join(cwd, '.spec-flow/config.json'), { language: 'vi' });
  write(path.join(cwd, '.spec-flow/STATE.md'), '# STATE\n- Feature: demo\n- Progress: 1/2\n## Next Step\n- Resume task 2 with /sf:phase\n');
  const first = injected(hook({ ...common(cwd), hookEventName: 'PreInvocation', invocationNum: 0, initialNumSteps: 1, lastUserInput: 'Use /sf-status' }));
  assert.match(first, new RegExp(`SPEC_FLOW_ROOT=${plugin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.match(first, /Respond to the user in: vi/);
  assert.match(first, /Resume task 2 with \/sf-phase/);
  assert.equal(hook({ ...common(cwd), hookEventName: 'PreInvocation', invocationNum: 1, initialNumSteps: 3, lastUserInput: 'Use /sf-status' }), null);
  const plain = project();
  assert.equal(hook({ ...common(plain), hookEventName: 'PreInvocation', invocationNum: 0, lastUserInput: 'fix the typo' }), null);
});

test('an edit to a traced file queues a drift note for the same conversation only', () => {
  const cwd = project();
  flow(cwd, ['init-project', '--stack', 'node']);
  // Real shape: trace-build keeps only SD links; trace-link records the file.
  write(path.join(cwd, '.spec-flow/specs/demo/trace.json'), { feature: 'demo', nodes: { fr: [{ id: 'FR-1', text: 'Greeting' }] }, links: [] });
  flow(cwd, ['trace-link', '--feature', 'demo', '--task', '1', '--fr', 'FR-1', '--files', 'src/a.js']);
  const raw = hookRaw({ ...common(cwd, 'conv-drift'), hookEventName: 'PostToolUse', stepIdx: 4, result: 'Created file.', error: '',
    toolCall: { id: 't1', name: 'write_file', args: { Path: path.join(cwd, 'src/a.js'), Content: 'x', Overwrite: true } } });
  assert.equal(raw, '', 'PostToolUse prints nothing: the tool result is never rewritten');
  assert.equal(hook({ ...common(cwd, 'conv-other'), hookEventName: 'PreInvocation', invocationNum: 2 }), null);
  const note = injected(hook({ ...common(cwd, 'conv-drift'), hookEventName: 'PreInvocation', invocationNum: 2 }));
  assert.match(note, /src\/a\.js/); assert.match(note, /no linked test cases/);
  assert.ok(note.includes(`node "${path.join(plugin, 'scripts/flow-tools.cjs')}" trace-impact`), 'hint must run from the project');
  assert.ok(!note.includes('node bin/flow-tools.cjs'));
  assert.equal(hook({ ...common(cwd, 'conv-drift'), hookEventName: 'PreInvocation', invocationNum: 3 }), null, 'notes are delivered once');
  hookRaw({ ...common(cwd, 'conv-drift'), hookEventName: 'PostToolUse', result: 'ok',
    toolCall: { name: 'edit_file', args: { Path: path.join(cwd, 'src/untraced.js'), Target: 'a', Replacement: 'b' } } });
  assert.equal(hook({ ...common(cwd, 'conv-drift'), hookEventName: 'PreInvocation', invocationNum: 4 }), null);
});

test('regression run output records the explicit feature, preserves others and never invents a pass', () => {
  const cwd = project(); flow(cwd, ['init-project', '--stack', 'node']);
  const other = path.join(cwd, '.spec-flow/specs/other/VERIFICATION.md'); write(other, 'status: failed\n');
  const file = path.join(cwd, '.spec-flow/specs/demo/VERIFICATION.md');
  const run = (result, conversationId, flags = '--tag regression --json') => {
    hookRaw({ ...common(cwd, conversationId), hookEventName: 'PostToolUse', result, error: '',
      toolCall: { name: 'run_command', args: { CommandLine: `bash /plugin/run-checklist.sh .spec-flow/specs/demo/CHECKLIST.yaml ${flags}` } } });
    return injected(hook({ ...common(cwd, conversationId), hookEventName: 'PreInvocation', invocationNum: 1 }));
  };
  // Seen live: the agent dropped --json; the human table must not be collected.
  const table = 'Command exited with code 0.\n\nCommand output:\n── summary ──\n  total: 1\n  passed: 1\n  results: /x/run/last-result.json (merged with the previous run)\n';
  const empty = bytes(cwd);
  assert.match(run(table, 'conv-r0', '--tag regression'), /without --json, so nothing was recorded/);
  assert.deepEqual(bytes(cwd), empty);
  assert.match(run('Command exited with code 0.\n\nCommand output:\n{"passed":["TC-001"],"failed":[]}\r\n', 'conv-r1'), /recorded for demo/);
  assert.match(fs.readFileSync(file, 'utf8'), /status: passed/);
  assert.equal(fs.readFileSync(other, 'utf8'), 'status: failed\n');
  const before = bytes(cwd);
  assert.match(run('Command is running in the background.', 'conv-r2'), /no checklist output/);
  assert.match(run('Command exited with code 1.\n\nCommand output:\n{"passed":[],"failed":[{"id":"TC-001","reason":"HTTP 500"}]}', 'conv-r3'), /checklist command failed/);
  assert.deepEqual(bytes(cwd), before, 'no verification is written without a clean, parsable run');
  run('Command exited with code 0.\n\nCommand output:\n{"passed":[],"failed":[{"id":"TC-001","reason":"HTTP 500"}]}', 'conv-r4');
  assert.match(fs.readFileSync(file, 'utf8'), /status: failed/);
});

test('a malformed event never blocks: PreInvocation reports it, PostToolUse stays silent', () => {
  const pre = spawnSync(process.execPath, ['./scripts/hook.cjs'], { cwd: plugin, input: '{"hookEventName":"PreInvocation","cwd":42}', encoding: 'utf8', env: { ...process.env, PLUGIN_DATA: pluginData } });
  assert.equal(pre.status, 0);
  const post = spawnSync(process.execPath, ['./scripts/hook.cjs'], { cwd: plugin, input: 'not json', encoding: 'utf8', env: { ...process.env, PLUGIN_DATA: pluginData } });
  assert.equal(post.status, 0); assert.equal(post.stdout, '');
});

test('doctor reports the agy package instead of Claude Code install state', () => {
  const report = flow(project(), ['doctor']);
  assert.equal(report.ok, true);
  const names = report.data.checks.map(c => c.name);
  assert.ok(!names.some(n => n.startsWith('install:')));
  assert.ok(!names.includes('plugin-source-sync'));
  for (const file of ['plugin.json', 'hooks.json', 'build-info.json', 'bin/sf-root']) {
    assert.equal(report.data.checks.find(c => c.name === `agy-package:${file}`).status, 'ok');
  }
  assert.equal(report.data.checks.find(c => c.name === 'plugin-file:run-checklist.sh').status, 'ok');
  assert.equal(report.data.host.name, 'agy');
});

test('agy host emits GenerationSpec without Claude and imports tasks readable by the original engine', () => {
  const cwd = project();
  flow(cwd, ['init-project', '--stack', 'node']);
  write(path.join(cwd, 'SD.md'), '# Design\nImplement a greeting endpoint.');
  const tm = path.join(plugin, 'scripts/task-master.cjs');
  const spec = JSON.parse(cli(cwd, tm, ['parse-prd', '--input', 'SD.md', '--tag', 'demo']));
  assert.equal(spec.operation, 'parse-prd'); assert.ok(spec.taskSchema);
  write(path.join(cwd, 'generated.json'), [{ id: '1', title: 'Greeting', description: 'Add endpoint', status: 'pending', priority: 'medium', dependencies: [], subtasks: [], updatedAt: '2026-12-07T00:00:00.000Z' }]);
  assert.equal(JSON.parse(cli(cwd, tm, ['tasks-import', '--tag', 'demo', '--file', 'generated.json'])).imported, 1);
  assert.equal(flow(cwd, ['task-get', '--tag', 'demo', '--id', '1'], true).data.title, 'Greeting');
});

const agy = spawnSync('agy', ['--version'], { encoding: 'utf8' });
test('agy plugin validate --strict accepts the build', { skip: agy.status === 0 ? false : 'agy CLI not installed' }, () => {
  const res = spawnSync('agy', ['plugin', 'validate', plugin, '--strict', '--json'], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const report = JSON.parse(res.stdout);
  assert.equal(report.components.skills, fs.readdirSync(path.join(plugin, 'skills')).length);
  assert.equal(report.components.agents, 3);
  assert.equal(report.components.hooks, 1);
});
