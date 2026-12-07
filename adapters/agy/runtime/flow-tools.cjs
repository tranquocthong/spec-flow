#!/usr/bin/env node
'use strict';
process.env.SPEC_FLOW_HOST_AGENT = '1';
if (process.argv[2] !== 'doctor') {
  require('../bin/flow-tools.cjs');
} else {
  // Keep project/engine checks; replace only the Claude Code installation checks.
  const path = require('node:path');
  const fs = require('node:fs');
  const { spawnSync } = require('node:child_process');
  const root = path.resolve(__dirname, '..');
  const result = spawnSync(process.execPath, [path.join(root, 'bin/flow-tools.cjs'), ...process.argv.slice(2)], { encoding: 'utf8', env: process.env });
  if (result.error || result.status !== 0) {
    process.stderr.write(result.error?.message || result.stderr || 'SF doctor failed');
    process.exit(result.status || 1);
  }
  const report = JSON.parse(result.stdout.trim());
  if (report.ok && Array.isArray(report.data?.checks)) {
    // install:* and plugin-source-sync read Claude Code's plugin registry; they say
    // nothing about an agy install and were misreporting it.
    report.data.checks = report.data.checks.filter(check => !check.name.startsWith('install:') && check.name !== 'plugin-source-sync');
    for (const file of ['plugin.json', 'hooks.json', 'build-info.json', 'bin/sf-root']) {
      const exists = fs.existsSync(path.join(root, file));
      report.data.checks.push({ name: `agy-package:${file}`, status: exists ? 'ok' : 'fail', detail: exists ? 'Bundled file present' : 'Bundled file missing', fix: exists ? null : 'Rebuild and reinstall the agy distribution (node scripts/build-agy.cjs; agy plugin install dist/agy/sf)' });
    }
    const harness = report.data.checks.find(check => check.name === 'plugin-file:run-checklist.sh');
    if (harness) {
      const harnessPath = path.join(root, 'skills/sf-testing/scripts/run-checklist.sh');
      harness.status = fs.existsSync(harnessPath) ? 'ok' : 'fail';
      harness.detail = harnessPath;
      harness.fix = harness.status === 'ok' ? null : 'Rebuild and reinstall the agy distribution';
    }
    report.data.host = { name: 'agy', installation: 'package files checked; check registration with `agy plugin list`' };
    report.data.summary = { ok: 0, warn: 0, fail: 0 };
    for (const check of report.data.checks) report.data.summary[check.status]++;
  }
  console.log(JSON.stringify(report));
}
