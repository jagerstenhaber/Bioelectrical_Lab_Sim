#!/usr/bin/env node
/**
 * Unified Release Audit Scorecard (`npm run audit:release`)
 *
 * Flags:
 *   --with-ui             Require headless Chromium UI audit (fails if browser missing)
 *   --no-ui               Explicitly skip live browser UI audit
 *   --write <path>        Write the generated Markdown scorecard to <path>
 *   --screenshots <dir>   Forward screenshot output dir to scripts/audit-ui.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { findChromeBinary } from './audit-ui.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  let withUi = false;
  let noUi = false;
  let writePath = null;
  let screenshotDir = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--with-ui') withUi = true;
    else if (arg === '--no-ui') noUi = true;
    else if (arg === '--write' && argv[i + 1]) {
      writePath = path.resolve(argv[i + 1]);
      i += 1;
    } else if (arg === '--screenshots' && argv[i + 1]) {
      screenshotDir = path.resolve(argv[i + 1]);
      i += 1;
    }
  }
  return { withUi, noUi, writePath, screenshotDir };
}

function getGitInfo() {
  try {
    const branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: REPO_ROOT,
      encoding: 'utf8'
    }).trim();
    const sha = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: REPO_ROOT,
      encoding: 'utf8'
    }).trim();
    return `${branch} @ \`${sha}\``;
  } catch {
    return 'unknown';
  }
}

function parseTapCounts(output) {
  const getNum = (key) => {
    const m = new RegExp(`^# ${key}\\s+(\\d+)`, 'm').exec(output);
    return m ? Number(m[1]) : 0;
  };
  return {
    tests: getNum('tests'),
    pass: getNum('pass'),
    fail: getNum('fail'),
    skipped: getNum('skipped')
  };
}

const TEST_CATEGORIES = [
  {
    name: 'Core Circuit Solvers & Math',
    files: [
      'linearAlgebra.test.js',
      'breadboard.test.js',
      'connectivity.test.js',
      'dcSolver.test.js',
      'transientSolver.test.js',
      'acSolver.test.js',
      'rcCalculator.test.js'
    ]
  },
  {
    name: 'Bioelectrical Transducers & ARB',
    files: ['emgModel.test.js', 'ppgPulseOx.test.js', 'arbModel.test.js']
  },
  {
    name: 'IEC 60601 Patient Isolation',
    files: ['isolationAnalyzer.test.js']
  },
  {
    name: 'Arduino Nano Runtime & DSP (`FIR.h`)',
    files: ['arduinoRuntime.test.js', 'arduinoLibraries.test.js']
  },
  {
    name: 'Guided Lab Integration (Labs 1–4 E2E)',
    files: ['labIntegration.test.js']
  },
  {
    name: 'Adversarial & Cross-Module Contracts',
    files: ['adversarialAudit.test.js']
  },
  {
    name: 'Presets, Bench & UI State',
    files: [
      'presets.test.js',
      'benchController.test.js',
      'persistence.test.js',
      'workspaceLayout.test.js',
      'scopeHelpers.test.js',
      'dmmFormat.test.js',
      'elvismxControls.test.js',
      'labEvaluator.test.js'
    ]
  }
];

function runGate(cmd, args) {
  const started = Date.now();
  const res = spawnSync(cmd, args, {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024
  });
  return {
    ok: res.status === 0,
    durationMs: Date.now() - started,
    output: `${res.stdout || ''}${res.stderr || ''}`
  };
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const rows = [];
  let totalTests = 0;
  let totalPass = 0;
  let totalFail = 0;
  let anyFailure = false;
  let anySkipped = false;
  const failuresDetail = [];

  // 1. Static Parity & Integrity Audit
  const repoAudit = runGate(process.execPath, [path.join(REPO_ROOT, 'scripts', 'audit-repo.mjs')]);
  const repoChecks = (repoAudit.output.match(/^✔ /gm) || []).length - (repoAudit.ok ? 1 : 0);
  if (!repoAudit.ok) {
    anyFailure = true;
    failuresDetail.push(`### Static Parity & Integrity\n\`\`\`text\n${repoAudit.output.trim()}\n\`\`\``);
  }
  rows.push({
    gate: 'Static Parity & Integrity (`audit-repo.mjs`)',
    status: repoAudit.ok ? 'PASS' : 'FAIL',
    result: repoAudit.ok ? `${repoChecks} check groups ok` : 'See failure details',
    ms: repoAudit.durationMs
  });

  // 2. Categorized Node test suites (ensure every tests/*.test.js file is executed)
  const testsDir = path.join(REPO_ROOT, 'tests');
  const onDisk = fs
    .readdirSync(testsDir)
    .filter((f) => f.endsWith('.test.js'))
    .sort();
  const assigned = new Set(TEST_CATEGORIES.flatMap((c) => c.files));
  const uncategorized = onDisk.filter((f) => !assigned.has(f));
  const categories = [...TEST_CATEGORIES];
  if (uncategorized.length > 0) {
    categories.push({ name: 'Additional Tests (Uncategorized)', files: uncategorized });
  }

  for (const cat of categories) {
    const existingFiles = cat.files
      .filter((f) => fs.existsSync(path.join(testsDir, f)))
      .map((f) => path.join('tests', f));
    if (existingFiles.length === 0) continue;

    const run = runGate(process.execPath, ['--test', '--test-reporter=tap', ...existingFiles]);
    const counts = parseTapCounts(run.output);
    totalTests += counts.tests;
    totalPass += counts.pass;
    totalFail += counts.fail;
    if (!run.ok || counts.fail > 0) {
      anyFailure = true;
      failuresDetail.push(`### ${cat.name}\n\`\`\`text\n${run.output.trim().slice(-2500)}\n\`\`\``);
    }
    rows.push({
      gate: cat.name,
      status: run.ok && counts.fail === 0 ? 'PASS' : 'FAIL',
      result: `${counts.pass}/${counts.tests} passed`,
      ms: run.durationMs
    });
  }

  // 3. Live Headless Chromium UI Audit
  const chromeBin = findChromeBinary();
  if (opts.noUi) {
    anySkipped = true;
    rows.push({
      gate: 'Live Browser UI & Flows (`audit-ui.mjs`)',
      status: 'SKIPPED',
      result: '`--no-ui` flag passed',
      ms: 0
    });
  } else if (!chromeBin) {
    if (opts.withUi) {
      anyFailure = true;
      failuresDetail.push('### Live Browser UI & Flows\nNo Chrome/Chromium binary found while `--with-ui` was required.');
      rows.push({
        gate: 'Live Browser UI & Flows (`audit-ui.mjs`)',
        status: 'FAIL',
        result: 'Chrome/Chromium not installed',
        ms: 0
      });
    } else {
      anySkipped = true;
      rows.push({
        gate: 'Live Browser UI & Flows (`audit-ui.mjs`)',
        status: 'SKIPPED',
        result: 'Chrome/Chromium not installed',
        ms: 0
      });
    }
  } else {
    const uiArgs = [path.join(REPO_ROOT, 'scripts', 'audit-ui.mjs')];
    if (opts.screenshotDir) uiArgs.push('--screenshots', opts.screenshotDir);
    const uiRun = runGate(process.execPath, uiArgs);
    const sumMatch = /UI_AUDIT_SUMMARY:\s*(\{.*\})/.exec(uiRun.output);
    let summaryText = uiRun.ok ? 'Passed' : 'Failed';
    if (sumMatch) {
      const s = JSON.parse(sumMatch[1]);
      summaryText = `${s.viewsPassed}/${s.viewsChecked} views · ${s.flowsPassed}/${s.flowsChecked} flows · ${s.consoleIssues} console / ${s.exceptions} exc`;
    }
    if (!uiRun.ok) {
      anyFailure = true;
      failuresDetail.push(`### Live Browser UI & Flows\n\`\`\`text\n${uiRun.output.trim().slice(-2500)}\n\`\`\``);
    }
    rows.push({
      gate: 'Live Browser UI & Flows (`audit-ui.mjs`)',
      status: uiRun.ok ? 'PASS' : 'FAIL',
      result: summaryText,
      ms: uiRun.durationMs
    });
  }

  const verdict = anyFailure
    ? '❌ FAIL'
    : anySkipped
    ? '⚠️ PASS WITH SKIPS'
    : '✅ PASS';

  const lines = [
    '# Bioelectrical Lab Sim — Release Audit Scorecard',
    '',
    `- **Verdict**: **${verdict}**`,
    `- **Branch / Commit**: ${getGitInfo()}`,
    `- **Timestamp**: ${new Date().toISOString()}`,
    `- **Node.js**: ${process.version}`,
    `- **Total Tests**: ${totalPass}/${totalTests} passed (${totalFail} failed)`,
    '',
    '| Gate | Status | Result | Time |',
    '|---|---|---|---|'
  ];
  for (const r of rows) {
    const sec = `${(r.ms / 1000).toFixed(2)}s`;
    const badge = r.status === 'PASS' ? '✅ PASS' : r.status === 'FAIL' ? '❌ FAIL' : '⏭ SKIPPED';
    lines.push(`| ${r.gate} | ${badge} | ${r.result} | ${sec} |`);
  }

  if (failuresDetail.length > 0) {
    lines.push('', '## Failures', '', ...failuresDetail);
  }

  const report = `${lines.join('\n')}\n`;
  if (opts.writePath) {
    fs.mkdirSync(path.dirname(opts.writePath), { recursive: true });
    fs.writeFileSync(opts.writePath, report, 'utf8');
  }
  console.log(report);
  process.exit(anyFailure ? 1 : 0);
}

main();
