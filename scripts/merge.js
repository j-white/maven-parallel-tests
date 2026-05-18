#!/usr/bin/env node
/**
 * Aggregate JUnit XML reports from all parallel shards and produce:
 *   - a consolidated `durations.json` (per fully-qualified classname) used as
 *     the next run's historical baseline, and
 *   - aggregate pass/fail/skip/error counters surfaced as action outputs and
 *     a GitHub step summary.
 *
 * CLI usage:
 *
 *   node scripts/merge.js \
 *     --reports-dir=./merged-reports \
 *     --previous-durations=./test-durations/durations.json \
 *     --durations-output=./test-durations/durations.json
 *
 * The previous-durations file (if present) is merged with the freshly parsed
 * data; the latest run wins per classname.
 */

import {
  readFileSync,
  writeFileSync,
  readdirSync,
  mkdirSync,
  existsSync,
  appendFileSync,
} from 'node:fs';
import { join, dirname, sep } from 'node:path';
import { XMLParser } from 'fast-xml-parser';

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '',
  parseAttributeValue: true,
  allowBooleanAttributes: true,
  trimValues: true,
});

function walk(rootDir) {
  const out = [];
  if (!existsSync(rootDir)) return out;
  const stack = [rootDir];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        out.push(full);
      }
    }
  }
  return out;
}

function collectSuites(doc) {
  const root = doc && (doc.testsuite ?? doc.testsuites);
  if (!root) return [];
  if (Array.isArray(root)) return root.flatMap(collectFromNode);
  return collectFromNode(root);
}

function collectFromNode(node) {
  if (!node) return [];
  if (node.testsuite) {
    return Array.isArray(node.testsuite) ? node.testsuite : [node.testsuite];
  }
  return [node];
}

function collectCases(suite) {
  if (!suite || !suite.testcase) return [];
  return Array.isArray(suite.testcase) ? suite.testcase : [suite.testcase];
}

/**
 * Parse a single TEST-*.xml document and return:
 *   - durations: { [classname]: seconds }
 *   - counters: { tests, failures, errors, skipped }
 *
 * @param {string} xmlText
 */
export function parseReport(xmlText) {
  const durations = {};
  const counters = { tests: 0, failures: 0, errors: 0, skipped: 0 };
  let doc;
  try {
    doc = xmlParser.parse(xmlText);
  } catch {
    return { durations, counters };
  }
  for (const suite of collectSuites(doc)) {
    if (!suite || typeof suite.name !== 'string') continue;
    const t = Number(suite.time);
    if (Number.isFinite(t)) {
      durations[suite.name] = (durations[suite.name] || 0) + t;
    }
    // Prefer suite-level attribute counts when present; fall through to a
    // case-by-case walk otherwise so we are resilient to nonstandard writers.
    const suiteTests = Number(suite.tests);
    const suiteFailures = Number(suite.failures);
    const suiteErrors = Number(suite.errors);
    const suiteSkipped = Number(suite.skipped);
    if (Number.isFinite(suiteTests)) {
      counters.tests += suiteTests;
      counters.failures += Number.isFinite(suiteFailures) ? suiteFailures : 0;
      counters.errors += Number.isFinite(suiteErrors) ? suiteErrors : 0;
      counters.skipped += Number.isFinite(suiteSkipped) ? suiteSkipped : 0;
    } else {
      for (const tc of collectCases(suite)) {
        counters.tests++;
        if (tc.failure) counters.failures++;
        else if (tc.error) counters.errors++;
        else if (tc.skipped !== undefined) counters.skipped++;
      }
    }
  }
  return { durations, counters };
}

/**
 * Aggregate every TEST-*.xml under reportsDir (recursively).
 *
 * @param {string} reportsDir
 * @returns {{ durations: Record<string, number>, counters: {tests:number,failures:number,errors:number,skipped:number}, files: number }}
 */
export function aggregateReports(reportsDir) {
  const durations = {};
  const counters = { tests: 0, failures: 0, errors: 0, skipped: 0 };
  let files = 0;
  for (const fullPath of walk(reportsDir)) {
    const name = fullPath.split(sep).pop();
    if (!name.startsWith('TEST-') || !name.endsWith('.xml')) continue;
    files++;
    let text;
    try {
      text = readFileSync(fullPath, 'utf8');
    } catch {
      continue;
    }
    const parsed = parseReport(text);
    for (const [k, v] of Object.entries(parsed.durations)) {
      durations[k] = (durations[k] || 0) + v;
    }
    counters.tests += parsed.counters.tests;
    counters.failures += parsed.counters.failures;
    counters.errors += parsed.counters.errors;
    counters.skipped += parsed.counters.skipped;
  }
  return { durations, counters, files };
}

/**
 * Merge fresh durations with the previously cached file. Latest run wins per
 * classname; any classes only present in the previous file are preserved so
 * lightly-touched branches keep their baseline.
 */
export function mergeDurations(previous, fresh) {
  const merged = { ...previous };
  for (const [k, v] of Object.entries(fresh)) {
    if (Number.isFinite(v) && v > 0) merged[k] = v;
  }
  return merged;
}

export function loadPreviousDurations(path) {
  if (!path || !existsSync(path)) return {};
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.durations && typeof parsed.durations === 'object') {
      return parsed.durations;
    }
    if (parsed && typeof parsed === 'object') return parsed;
  } catch {
    // fall through
  }
  return {};
}

export function writeDurations(path, durations) {
  mkdirSync(dirname(path), { recursive: true });
  const payload = {
    generatedAt: new Date().toISOString(),
    classCount: Object.keys(durations).length,
    durations,
  };
  writeFileSync(path, JSON.stringify(payload, null, 2));
  return payload;
}

// ---------------------------------------------------------------------------
// CLI orchestration
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const out = {};
  for (const arg of argv) {
    if (!arg.startsWith('--')) continue;
    const eq = arg.indexOf('=');
    if (eq === -1) out[arg.slice(2)] = 'true';
    else out[arg.slice(2, eq)] = arg.slice(eq + 1);
  }
  return out;
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const args = parseArgs(argv);
  const reportsDir = args['reports-dir'] || env.INPUT_REPORTS_DIR || './merged-reports';
  const previousDurationsPath = args['previous-durations'] || env.INPUT_PREVIOUS_DURATIONS || '';
  const durationsOutput =
    args['durations-output'] || env.INPUT_DURATIONS_OUTPUT || './test-durations/durations.json';

  const { durations, counters, files } = aggregateReports(reportsDir);
  const previous = loadPreviousDurations(previousDurationsPath);
  const merged = mergeDurations(previous, durations);
  const payload = writeDurations(durationsOutput, merged);

  const passed = counters.tests - counters.failures - counters.errors - counters.skipped;
  const summary = {
    files,
    total: counters.tests,
    passed,
    failed: counters.failures,
    errors: counters.errors,
    skipped: counters.skipped,
    previousClasses: Object.keys(previous).length,
    freshClasses: Object.keys(durations).length,
    mergedClasses: payload.classCount,
    durationsOutput,
  };
  console.log(JSON.stringify(summary, null, 2));

  if (env.GITHUB_OUTPUT) {
    const out = [
      `total=${counters.tests}`,
      `passed=${passed}`,
      `failed=${counters.failures}`,
      `errors=${counters.errors}`,
      `skipped=${counters.skipped}`,
      `files=${files}`,
      `merged-classes=${payload.classCount}`,
      `durations-path=${durationsOutput}`,
    ].join('\n');
    appendFileSync(env.GITHUB_OUTPUT, out + '\n');
  }
  if (env.GITHUB_STEP_SUMMARY) {
    const md = [
      `### Aggregated test results`,
      '',
      '| Metric | Count |',
      '|--------|------:|',
      `| Total | ${counters.tests} |`,
      `| Passed | ${passed} |`,
      `| Failed | ${counters.failures} |`,
      `| Errors | ${counters.errors} |`,
      `| Skipped | ${counters.skipped} |`,
      `| Report files merged | ${files} |`,
      `| Classes in timing cache | ${payload.classCount} |`,
      '',
    ].join('\n');
    appendFileSync(env.GITHUB_STEP_SUMMARY, md);
  }

  return summary;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err.stack || err.message || String(err));
    process.exit(1);
  });
}
