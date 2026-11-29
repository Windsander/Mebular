#!/usr/bin/env node
/**
 * No-mock audit for mobile production paths.
 *
 * Scans mobile packages/apps/services for gate-breaking markers such as fake or
 * canned responses, TODO/FIXME gate markers, mocks, "not implemented", and
 * builds that require Expo Go. Test/e2e/fixture directories are allowlisted.
 *
 * Usage:
 *   node scripts/no-mock-audit.mjs [--json] [--out artifacts/no-mock-report.json]
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_MOBILE_ROOT = resolve(SCRIPT_DIR, '..');

export const DEFAULT_ROOTS = ['packages', 'apps', 'services'];

/** Only these directories may contain mocks/fakes without failing the audit. */
export const ALLOWLISTED_DIRS = [
  'test',
  'tests',
  '__tests__',
  'e2e',
  'fixtures',
  '__fixtures__',
  'mocks',
  '__mocks__',
  'testdata',
  '__snapshots__',
];

/** Generated/vendor/documentation directories that are not production paths. */
export const IGNORED_DIRS = [
  'node_modules',
  'dist',
  'build',
  'out',
  'coverage',
  '.expo',
  '.git',
  '.gradle',
  'pods',
  'deriveddata',
  'vendor',
  'third_party',
  'docs',
  'assets',
  'scripts',
];

const SOURCE_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.swift',
  '.kt',
  '.kts',
  '.java',
  '.m',
  '.mm',
  '.h',
  '.hpp',
  '.cc',
  '.cpp',
]);

export const RULES = [
  {
    id: 'fake',
    label: 'fake response or value',
    pattern: /\bfake/i,
  },
  {
    id: 'canned',
    label: 'canned response',
    pattern: /\bcanned/i,
  },
  {
    id: 'todo',
    label: 'TODO gate marker',
    pattern: /\bTODO\b/,
  },
  {
    id: 'fixme',
    label: 'FIXME gate marker',
    pattern: /\bFIXME\b/,
  },
  {
    id: 'not-implemented',
    label: 'not implemented gate path',
    pattern: /\bnot\s+(?:yet\s+)?implemented\b/i,
  },
  {
    id: 'mock',
    label: 'mock in production path',
    pattern: /\bmock/i,
  },
  {
    id: 'expo-go',
    label: 'Expo Go gate dependency',
    pattern: /\bExpo Go\b/i,
  },
];

function isExcludedDirectory(name) {
  const lower = name.toLowerCase();
  return ALLOWLISTED_DIRS.includes(lower) || IGNORED_DIRS.includes(lower);
}

function isExcludedFile(name) {
  const lower = name.toLowerCase();
  if (lower.endsWith('.d.ts')) return true;
  if (lower.endsWith('.snap')) return true;
  if (lower.includes('.test.')) return true;
  if (lower.includes('.spec.')) return true;
  if (lower.includes('.stories.')) return true;
  return false;
}

function walk(root) {
  const files = [];

  function visit(absoluteDirectory, relativeDirectory) {
    let entries;
    try {
      entries = readdirSync(absoluteDirectory, { withFileTypes: true });
    } catch {
      return;
    }

    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const absolutePath = join(absoluteDirectory, entry.name);
      const relativePath = relativeDirectory
        ? `${relativeDirectory}/${entry.name}`
        : entry.name;

      if (entry.isDirectory()) {
        if (isExcludedDirectory(entry.name)) continue;
        visit(absolutePath, relativePath);
        continue;
      }
      if (!entry.isFile()) continue;
      if (isExcludedFile(entry.name)) continue;
      if (!SOURCE_EXTENSIONS.has(extname(entry.name).toLowerCase())) continue;
      files.push(relativePath);
    }
  }

  visit(root, '');
  return files;
}

function relativePath(mobileRoot, path) {
  return relative(mobileRoot, path).split(sep).join('/');
}

function truncate(value, length = 240) {
  const text = String(value).replace(/\t/g, ' ').trim();
  return text.length > length ? `${text.slice(0, length)}…` : text;
}

export function scanText(text) {
  const violations = [];
  const lines = String(text).split(/\r?\n/);

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    for (const rule of RULES) {
      if (!rule.pattern.test(line)) continue;
      violations.push({
        rule: rule.id,
        label: rule.label,
        line: index + 1,
        text: truncate(line),
      });
    }
  }

  return violations;
}

export function audit({ mobileRoot = DEFAULT_MOBILE_ROOT, roots = DEFAULT_ROOTS } = {}) {
  const mobileRootResolved = resolve(mobileRoot);
  const files = [];

  for (const root of roots) {
    const absoluteRoot = resolve(mobileRootResolved, root);
    if (!existsSync(absoluteRoot)) continue;
    if (!statSync(absoluteRoot).isDirectory()) continue;
    for (const file of walk(absoluteRoot)) {
      files.push(relativePath(mobileRootResolved, resolve(absoluteRoot, file)));
    }
  }

  files.sort();
  const violations = [];

  for (const file of files) {
    let text;
    try {
      text = readFileSync(resolve(mobileRootResolved, file), 'utf8');
    } catch (error) {
      violations.push({
        file,
        line: 0,
        rule: 'read-error',
        label: 'file could not be read',
        text: error.message,
      });
      continue;
    }
    for (const violation of scanText(text)) {
      violations.push({ file, ...violation });
    }
  }

  violations.sort(
    (left, right) =>
      left.file.localeCompare(right.file) ||
      left.line - right.line ||
      left.rule.localeCompare(right.rule),
  );

  return {
    schemaVersion: 1,
    kind: 'mobile-no-mock-audit',
    generatedAt: new Date().toISOString(),
    mobileRoot: basename(mobileRootResolved),
    roots,
    allowlistedDirs: ALLOWLISTED_DIRS,
    ignoredDirs: IGNORED_DIRS,
    rules: RULES.map((rule) => ({ id: rule.id, label: rule.label, pattern: rule.pattern.source, flags: rule.pattern.flags })),
    scannedFiles: files.length,
    files,
    violations,
    ok: violations.length === 0,
  };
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
  console.log(`No-mock audit

Usage:
  node scripts/no-mock-audit.mjs [options]

Options:
  --mobile-root <p>  Mobile workspace (default: parent of scripts/)
  --out <p>          Write the JSON report to this path
  --json             Print the JSON report to stdout
  -h, --help         Show this help

Scans packages/, apps/ and services/ production source files. Test, e2e,
fixture, mock and snapshot directories are allowlisted; generated/vendor and
documentation directories are ignored. Any violation exits non-zero.
`);
}

function writeJson(path, value) {
  mkdirSync(dirname(resolve(path)), { recursive: true });
  writeFileSync(resolve(path), `${JSON.stringify(value, null, 2)}\n`);
}

export function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    console.error(`no-mock-audit: ${error.message}`);
    return 2;
  }

  if (options.help) {
    printHelp();
    return 0;
  }

  const report = audit({ mobileRoot: options.mobileRoot });
  if (options.out) writeJson(options.out, report);

  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(
      `No-mock audit: ${report.scannedFiles} production files scanned, ${report.violations.length} violation(s)`,
    );
    for (const violation of report.violations) {
      console.error(`  ${violation.file}:${violation.line} [${violation.rule}] ${violation.text}`);
    }
    if (options.out) console.log(`report: ${options.out}`);
  }

  return report.ok ? 0 : 1;
}

const invokedDirectly =
  process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (invokedDirectly) {
  process.exitCode = main();
}
