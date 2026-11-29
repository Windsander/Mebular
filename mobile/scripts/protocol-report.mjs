#!/usr/bin/env node
/**
 * Run the mobile protocol test vectors and emit an evidence JSON report.
 *
 * The report groups top-level node:test cases into the consistency areas the
 * release gate needs: canonical, envelope, grant, access, task, replay and
 * fixed vectors. Access vectors currently live in pairing.test.ts (the
 * QR/approval flows); the remaining pairing tests are reported as an
 * additional category. The fixed vectors category is required evidence: the
 * report fails when vectors.test.ts or the JSON vector data is absent, or when
 * the file reports no tests.
 *
 * Usage:
 *   node scripts/protocol-report.mjs [--out artifacts/protocol-report.json]
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_MOBILE_ROOT = resolve(SCRIPT_DIR, '..');

export const VECTOR_TEST_FILE = 'packages/protocol/test/vectors.test.ts';
export const VECTOR_DATA_DIR = 'packages/protocol/test/vectors';
export const REQUIRED_CATEGORIES = ['canonical', 'envelope', 'grant', 'access', 'task', 'replay', 'vectors'];
export const CATEGORY_ORDER = [...REQUIRED_CATEGORIES, 'pairing', 'other'];

export function classifyTest({ file, name }) {
  const base = basename(file);
  const testName = String(name ?? '');

  if (base === 'vectors.test.ts') return 'vectors';
  if (base === 'canonical.test.ts') return 'canonical';
  if (base === 'envelope.test.ts') return 'envelope';
  if (base === 'grant.test.ts') return 'grant';
  if (base === 'task.test.ts') return 'task';
  if (base === 'replay.test.ts') return 'replay';
  if (base === 'pairing.test.ts') {
    return /access/i.test(testName) ? 'access' : 'pairing';
  }

  if (/access/i.test(base)) return 'access';
  if (/canonical/i.test(base)) return 'canonical';
  if (/envelope/i.test(base)) return 'envelope';
  if (/grant/i.test(base)) return 'grant';
  if (/task/i.test(base)) return 'task';
  if (/replay/i.test(base)) return 'replay';
  if (/pairing/i.test(base)) return 'pairing';
  return 'other';
}

export function parseTap(output) {
  const tests = [];
  let current = null;

  for (const line of String(output ?? '').split(/\r?\n/)) {
    const match = line.match(/^(not ok|ok)\s+(\d+)\s+-\s+(.*)$/);
    if (match) {
      let name = match[3].trim();
      let status = match[1] === 'ok' ? 'pass' : 'fail';
      const skip = name.match(/^(.*?)\s+#\s+(SKIP|TODO)\b(.*)$/i);
      if (skip) {
        name = skip[1].trim();
        status = 'skipped';
      }
      current = { name, status, durationMs: null };
      tests.push(current);
      continue;
    }

    const duration = line.match(/^\s+duration_ms:\s*([0-9.]+)\s*$/);
    if (duration && current && current.durationMs === null) {
      current.durationMs = Number(duration[1]);
    }
  }

  return tests;
}

export function discoverTestFiles(mobileRoot) {
  const testDir = resolve(mobileRoot, 'packages', 'protocol', 'test');
  if (!existsSync(testDir)) return [];
  return readdirSync(testDir)
    .filter((name) => name.endsWith('.test.ts'))
    .sort()
    .map((name) => `packages/protocol/test/${name}`);
}

export function discoverVectorDataFiles(mobileRoot) {
  const vectorDir = resolve(mobileRoot, 'packages', 'protocol', 'test', 'vectors');
  if (!existsSync(vectorDir)) return [];
  return readdirSync(vectorDir)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => `${VECTOR_DATA_DIR}/${name}`);
}

export function runProtocolFile({ mobileRoot, file, timeoutMs = 120_000 }) {
  // When this report is invoked from a node:test process (our own script
  // tests), NODE_TEST_CONTEXT makes the child runner think it is a recursive
  // test file and it skips loading. Strip it so the vectors really run.
  const env = { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' };
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_TEST_RUNNER;

  const result = spawnSync(
    process.execPath,
    ['--import', 'tsx', '--test', '--test-reporter=tap', file],
    {
      cwd: mobileRoot,
      encoding: 'utf8',
      env,
      maxBuffer: 50 * 1024 * 1024,
      timeout: timeoutMs,
    },
  );

  const stdout = result.stdout ?? '';
  const stderr = result.stderr ?? '';
  const tests = parseTap(stdout);
  const errors = [];

  if (result.error) {
    errors.push(`${file}: failed to start node --test (${result.error.message})`);
  } else if (result.status === null) {
    errors.push(`${file}: node --test was terminated (${result.signal ?? 'unknown signal'})`);
  } else if (result.status !== 0 && tests.every((test) => test.status !== 'fail')) {
    errors.push(`${file}: node --test exited ${result.status} without a failing TAP test`);
  }
  if (tests.length === 0 && !result.error) {
    errors.push(`${file}: no top-level TAP tests were reported`);
  }

  const stderrTail = stderr.trim().split(/\r?\n/).slice(-20).join('\n');
  if (stderrTail && (result.status !== 0 || tests.length === 0)) {
    errors.push(`${file}: stderr: ${stderrTail}`);
  }

  return { file, exitCode: result.status, tests, errors, stdout, stderr };
}

function gitValue(mobileRoot, args) {
  const result = spawnSync('git', args, {
    cwd: mobileRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  return result.status === 0 ? result.stdout.trim() : null;
}

export function buildReport({ mobileRoot, fileResults, generatedAt, testFiles }) {
  const tests = [];
  const categories = Object.fromEntries(
    CATEGORY_ORDER.map((category) => [
      category,
      { tests: 0, pass: 0, fail: 0, skipped: 0, status: 'missing', files: [] },
    ]),
  );

  for (const fileResult of fileResults) {
    for (const test of fileResult.tests) {
      const category = classifyTest({ file: fileResult.file, name: test.name });
      categories[category].tests += 1;
      categories[category][test.status] += 1;
      if (!categories[category].files.includes(fileResult.file)) {
        categories[category].files.push(fileResult.file);
      }
      tests.push({
        file: fileResult.file,
        category,
        name: test.name,
        status: test.status,
        durationMs: test.durationMs,
      });
    }
  }

  for (const category of CATEGORY_ORDER) {
    const entry = categories[category];
    entry.status =
      entry.fail > 0 || entry.skipped > 0 ? 'fail' : entry.tests > 0 ? 'pass' : 'missing';
  }

  const runnerErrors = fileResults.flatMap((result) => result.errors);
  const missingCategories = REQUIRED_CATEGORIES.filter(
    (category) => categories[category].status !== 'pass',
  );

  const vectorDataFiles = discoverVectorDataFiles(mobileRoot);
  const vectorTestResult = fileResults.find((result) => result.file === VECTOR_TEST_FILE);
  const vectorTestFilePresent = testFiles.includes(VECTOR_TEST_FILE);
  const vectorTestCount = vectorTestResult?.tests.length ?? 0;
  const vectorEvidence = {
    testFile: VECTOR_TEST_FILE,
    present: vectorTestFilePresent && vectorTestResult !== undefined,
    tests: vectorTestCount,
    dataFiles: vectorDataFiles,
    status:
      vectorTestFilePresent && vectorTestResult !== undefined && vectorTestCount > 0 && vectorDataFiles.length > 0
        ? 'pass'
        : 'missing',
  };
  const evidenceErrors = [];
  if (!vectorTestFilePresent) {
    evidenceErrors.push(`${VECTOR_TEST_FILE}: fixed vector test file is missing from the run`);
  } else if (vectorTestResult === undefined) {
    evidenceErrors.push(`${VECTOR_TEST_FILE}: fixed vector test file was not executed`);
  } else if (vectorTestCount === 0) {
    evidenceErrors.push(`${VECTOR_TEST_FILE}: no fixed vector tests were reported`);
  }
  if (vectorDataFiles.length === 0) {
    evidenceErrors.push(`${VECTOR_DATA_DIR}: no fixed vector JSON files found`);
  }

  const summary = {
    files: fileResults.length,
    tests: tests.length,
    pass: tests.filter((test) => test.status === 'pass').length,
    fail: tests.filter((test) => test.status === 'fail').length,
    skipped: tests.filter((test) => test.status === 'skipped').length,
  };
  const ok =
    runnerErrors.length === 0 &&
    evidenceErrors.length === 0 &&
    missingCategories.length === 0 &&
    summary.fail === 0 &&
    summary.skipped === 0;

  let protocolPackage = { name: '@mebular/mobile-protocol', version: null };
  try {
    const packageJson = JSON.parse(
      readFileSync(resolve(mobileRoot, 'packages', 'protocol', 'package.json'), 'utf8'),
    );
    protocolPackage = {
      name: packageJson.name ?? protocolPackage.name,
      version: packageJson.version ?? null,
    };
  } catch {
    // The report records a missing package version rather than failing the run.
  }

  return {
    schemaVersion: 1,
    kind: 'mobile-protocol-consistency',
    generatedAt: generatedAt ?? new Date().toISOString(),
    git: {
      commit: gitValue(mobileRoot, ['rev-parse', 'HEAD']),
      mobileRoot: basename(resolve(mobileRoot)),
    },
    runtime: {
      node: process.version,
      platform: process.platform,
    },
    protocolPackage,
    command: 'node --import tsx --test --test-reporter=tap packages/protocol/test/*.test.ts',
    testFiles,
    requiredCategories: REQUIRED_CATEGORIES,
    missingCategories,
    categories,
    fixedVectors: vectorEvidence,
    evidenceErrors,
    summary: {
      ...summary,
      status: ok ? 'pass' : 'fail',
    },
    tests,
    runnerErrors,
    ok,
  };
}

export function runProtocolReport({
  mobileRoot = DEFAULT_MOBILE_ROOT,
  generatedAt,
  testFiles = discoverTestFiles(mobileRoot),
} = {}) {
  const fileResults = testFiles.map((file) => runProtocolFile({ mobileRoot, file }));
  return buildReport({ mobileRoot, fileResults, generatedAt, testFiles });
}

export function parseArgs(argv) {
  const options = {
    mobileRoot: DEFAULT_MOBILE_ROOT,
    out: undefined,
    json: false,
    help: false,
  };

  const takeValue = (index, flag) => {
    const value = argv[index + 1];
    if (!value || value.startsWith('--')) throw new Error(`${flag} requires a value`);
    return value;
  };

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    switch (argument) {
      case '--mobile-root':
        options.mobileRoot = resolve(process.cwd(), takeValue(index, argument));
        index += 1;
        break;
      case '--out':
        options.out = takeValue(index, argument);
        index += 1;
        break;
      case '--json':
        options.json = true;
        break;
      case '--help':
      case '-h':
        options.help = true;
        break;
      default:
        throw new Error(`unknown option: ${argument}`);
    }
  }

  return options;
}

function printHelp() {
  console.log(`Protocol consistency report

Usage:
  node scripts/protocol-report.mjs [options]

Options:
  --mobile-root <p>  Mobile workspace (default: parent of scripts/)
  --out <p>          Write the JSON report to this path
  --json             Print the JSON report to stdout
  -h, --help         Show this help

Exit code is non-zero when a required category is missing or any vector fails.
The report is written even when the exit code is non-zero.
`);
}

function writeJson(path, value) {
  mkdirSync(dirname(resolve(path)), { recursive: true });
  writeFileSync(resolve(path), `${JSON.stringify(value, null, 2)}\n`);
}

function printSummary(report, out) {
  console.log(
    `Protocol consistency: ${report.summary.pass}/${report.summary.tests} passed, ${report.summary.fail} failed — ${report.summary.status}`,
  );
  for (const category of CATEGORY_ORDER) {
    const entry = report.categories[category];
    if (category === 'other' && entry.tests === 0) continue;
    const required = REQUIRED_CATEGORIES.includes(category) ? '' : ' (additional)';
    console.log(
      `  ${category.padEnd(9)} ${entry.pass}/${entry.tests} pass, ${entry.fail} fail, ${entry.skipped} skipped — ${entry.status}${required}`,
    );
  }
  for (const error of report.runnerErrors) console.error(`  [runner] ${error}`);
  for (const error of report.evidenceErrors ?? []) console.error(`  [evidence] ${error}`);
  if (report.missingCategories.length > 0) {
    console.error(`  missing/failed required categories: ${report.missingCategories.join(', ')}`);
  }
  if (out) console.log(`report: ${out}`);
}

export function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    console.error(`protocol-report: ${error.message}`);
    return 2;
  }

  if (options.help) {
    printHelp();
    return 0;
  }

  const report = runProtocolReport({ mobileRoot: options.mobileRoot });

  if (options.out) writeJson(options.out, report);
  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printSummary(report, options.out);
  }

  return report.ok ? 0 : 1;
}

const invokedDirectly =
  process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (invokedDirectly) {
  process.exitCode = main();
}
