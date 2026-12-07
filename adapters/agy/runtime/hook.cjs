#!/usr/bin/env node
'use strict';
// Adapt Antigravity (agy) hook events to the unchanged SF hook scripts.
//
// agy contract (checked against agy 1.5.25):
// - payload keys are camelCase: hookEventName, cwd, lastUserInput, invocationNum,
//   conversationId, toolCall { name, args }, and on PostToolUse `result`/`error`.
// - PreInvocation fires before every model call; invocationNum is 0 on the first
//   call of each user turn. Output { injectSteps: [{ systemMessage: {...} }] }.
// - PostToolUse output is {} or { overwriteResult }. This adapter never rewrites a
//   tool result: notes are queued per conversation and injected by the next
//   PreInvocation, which runs before the model reads the result.
// - Empty stdout means "no opinion". (For PreToolUse, `{}` denies the call; this
//   adapter registers no PreToolUse hook.)
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const WRITE_TOOLS = new Set(['write_file', 'edit_file']);
const FLOW_PROMPT = /(?:^|[\s(`'"])\/sf[-:][a-z]|spec-flow|\bsf flow\b|\bsrs\b|solution design/i;

function notesDir(env) {
  return path.join(env.PLUGIN_DATA || path.join(os.tmpdir(), 'sf-agy'), 'notes');
}
function notesFile(env, conversationId) {
  const id = String(conversationId || 'default').replace(/[^A-Za-z0-9_-]/g, '_');
  return path.join(notesDir(env), `${id}.jsonl`);
}
function queueNote(env, conversationId, text) {
  const file = notesFile(env, conversationId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // One short line per append: concurrent tool hooks do not interleave lines.
  fs.appendFileSync(file, JSON.stringify({ text }) + '\n');
}
function drainNotes(env, conversationId) {
  const file = notesFile(env, conversationId);
  const taken = `${file}.${process.pid}.taken`;
  try { fs.renameSync(file, taken); } catch { return []; }
  try {
    return fs.readFileSync(taken, 'utf8').split('\n').filter(Boolean).map(line => {
      try { return JSON.parse(line).text; } catch { return null; }
    }).filter(Boolean);
  } finally { fs.rmSync(taken, { force: true }); }
}

function runUpstream(script, payload, cwd, env) {
  const result = spawnSync('bash', [path.join(root, 'upstream-hooks', script)], {
    cwd, env: { ...env, CLAUDE_PLUGIN_ROOT: root },
    input: JSON.stringify(payload), encoding: 'utf8', timeout: 20000, maxBuffer: 4 * 1024 * 1024
  });
  if (result.error || result.status !== 0) return `SF hook failed: ${script}; perform the corresponding SF check explicitly.`;
  return [result.stdout, result.stderr].filter(Boolean).join('\n').trim();
}

// "Command exited with code N.\n\nCommand output:\n<output>" is how agy reports a
// finished run_command. Anything else (a background command, an unknown format)
// yields no output, so no verification can be recorded from it.
function commandResult(text) {
  if (typeof text !== 'string') return { exitCode: null, output: '' };
  const code = text.match(/^Command exited with code (-?\d+)/m);
  const marker = 'Command output:\n';
  const at = text.indexOf(marker);
  if (!code || at < 0) return { exitCode: code ? Number(code[1]) : null, output: '' };
  return { exitCode: Number(code[1]), output: text.slice(at + marker.length).replace(/\r\n/g, '\n') };
}

function toolPath(args) {
  const value = args && (args.Path || args.TargetFile || args.AbsolutePath || args.file_path || args.path);
  return typeof value === 'string' ? value : '';
}

function recordRegression(command, result, cwd) {
  // The procedures require --json; the human table cannot be collected, and
  // run/last-result.json may merge earlier runs, so it is not used silently.
  if (!/--json\b/.test(command)) return 'SF: regression checklist ran without --json, so nothing was recorded. Rerun it with --json, or run verify-collect --feature <feature> --results .spec-flow/specs/<feature>/run/last-result.json only if that file covers every regression test of this run.';
  const { exitCode, output } = commandResult(result);
  if (!output.trim()) return 'SF: no checklist output available; run verify-collect explicitly. Verification was not recorded by the hook.';
  // Require an explicit feature: global state can belong to another concurrent task.
  const feature = command.match(/\.spec-flow\/specs\/([^/\s"']+)\/CHECKLIST\.yaml/)?.[1];
  if (!feature || feature === '.' || feature === '..') return 'SF: cannot identify the checklist feature; run verify-collect --feature explicitly. No verification was recorded.';
  if (exitCode !== 0) return 'SF: checklist command failed; inspect its output and record the failed result explicitly.';
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-agy-results-'));
  try {
    const results = path.join(temp, 'results.txt');
    fs.writeFileSync(results, output);
    const run = spawnSync(process.execPath, [path.join(root, 'bin/flow-tools.cjs'), 'verify-collect', '--feature', feature, '--results', results], {
      cwd, encoding: 'utf8', timeout: 20000, maxBuffer: 4 * 1024 * 1024
    });
    return run.status === 0
      ? `SF verification recorded for ${feature}: ${run.stdout.trim()}`
      : 'SF: verify-collect failed; inspect the checklist JSON and record verification explicitly. Do not mark the feature passed.';
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
}

function inject(text) {
  return { injectSteps: [{ systemMessage: { systemMessage: text } }] };
}

function handle(event, env = process.env) {
  const eventName = event.hookEventName;
  const cwd = event.cwd || process.cwd();
  if (eventName === 'PreInvocation') {
    const parts = [];
    if (!event.invocationNum) {
      const prompt = String(event.lastUserInput || '');
      // The upstream anchor recognizes /sf: rather than the agy skill spelling.
      let anchor = runUpstream('spec-flow-anchor.sh', { prompt: prompt.replace(/\/sf-/g, '/sf:') }, cwd, env);
      anchor = anchor.replace(/\/sf:([a-z-]+)/g, '/sf-$1');
      const flowContext = anchor || FLOW_PROMPT.test(prompt) || fs.existsSync(path.join(cwd, '.spec-flow'));
      if (flowContext) parts.push(`[spec-flow] SPEC_FLOW_ROOT=${root}`);
      if (anchor) parts.push(anchor);
    }
    parts.push(...drainNotes(env, event.conversationId));
    return parts.length ? inject(parts.join('\n')) : null;
  }
  if (eventName === 'PostToolUse') {
    const name = event.toolCall?.name;
    const args = event.toolCall?.args || {};
    let note = '';
    if (WRITE_TOOLS.has(name)) {
      const target = toolPath(args);
      if (target) {
        const rel = path.isAbsolute(target) && !path.relative(cwd, target).startsWith('..') ? path.relative(cwd, target) : target;
        note = runUpstream('sd-drift-detect.sh', { tool_name: name, tool_input: { file_path: rel } }, cwd, env)
          // The upstream hint is relative to the plugin; the agent runs in the project.
          .replaceAll('node bin/flow-tools.cjs', `node "${path.join(root, 'scripts/flow-tools.cjs')}"`);
      }
    } else if (name === 'run_command') {
      const command = String(args.CommandLine || '');
      if (command.includes('run-checklist.sh') && /--tag(?:=|\s+)regression\b/.test(command)) {
        note = recordRegression(command, event.result, cwd);
      }
    }
    if (note) queueNote(env, event.conversationId, note);
    return null;
  }
  return null;
}

module.exports = { handle, commandResult, toolPath, drainNotes, queueNote };

if (require.main === module) {
  let event = {};
  try {
    event = JSON.parse(fs.readFileSync(0, 'utf8'));
    const result = handle(event);
    if (result) process.stdout.write(JSON.stringify(result) + '\n');
  } catch (err) {
    // Never block a turn or a tool. Only PreInvocation can carry a note to the model.
    if (event.hookEventName === 'PreInvocation') process.stdout.write(JSON.stringify(inject(`SF hook could not process the event: ${err.message}`)) + '\n');
    else process.stderr.write(`SF hook could not process the event: ${err.message}\n`);
  }
}
