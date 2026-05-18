#!/usr/bin/env node
/**
 * Timing-based test splitter for Maven projects (Surefire/Failsafe).
 *
 * Discovers test classes under configured source directories, reconciles them
 * against historical JUnit XML timings restored from the GitHub Actions cache,
 * and partitions them across N shards using First-Fit Decreasing bin-packing.
 *
 * Each shard is written as a text file containing one path-pattern per line,
 * suitable for `-Dsurefire.includesFile` / `-Dfailsafe.includesFile`.
 *
 * CLI usage (defaults read from env when running inside a GitHub Action):
 *
 *   node scripts/split.js \
 *     --split-total=5 \
 *     --working-directory=. \
 *     --test-globs='**\/Test*.java,**\/*Test.java,...' \
 *     --reports-dir=./test-durations \
 *     --output-dir=./shards
 *
 * Outputs:
 *   - <output-dir>/shard-0.txt ... shard-(N-1).txt (Surefire includesFile format)
 *   - <output-dir>/manifest.json (bucket totals + assignments, for debugging)
 *   - matrix-json=[0,1,...,N-1] appended to $GITHUB_OUTPUT (if set)
 */

import { readFileSync, writeFileSync, readdirSync, mkdirSync, statSync, existsSync, appendFileSync } from 'node:fs';
import { join, relative, sep, posix } from 'node:path';
import { XMLParser } from 'fast-xml-parser';

const DEFAULT_TEST_GLOBS = [
  '**/Test*.java',
  '**/*Test.java',
  '**/*Tests.java',
  '**/*TestCase.java',
  '**/IT*.java',
  '**/*IT.java',
  '**/*ITCase.java',
];

const DEFAULT_TEST_SOURCE_DIRS = ['src/test/java', 'src/integrationTest/java'];

const DEFAULT_FALLBACK_DURATION = 1.0;

// ---------------------------------------------------------------------------
// Glob matching (subset sufficient for Maven test discovery patterns)
// ---------------------------------------------------------------------------

export function globToRegex(pattern) {
  let re = '^';
  let i = 0;
  while (i < pattern.length) {
    const c = pattern[i];
    if (c === '*' && pattern[i + 1] === '*' && pattern[i + 2] === '/') {
      // **/ matches zero or more directory segments (each ending in /)
      re += '(?:[^/]*\\/)*';
      i += 3;
    } else if (c === '*' && pattern[i + 1] === '*') {
      re += '.*';
      i += 2;
    } else if (c === '*') {
      re += '[^/]*';
      i++;
    } else if (c === '?') {
      re += '[^/]';
      i++;
    } else if ('.+^${}()|[]\\'.includes(c)) {
      re += '\\' + c;
      i++;
    } else {
      re += c;
      i++;
    }
  }
  re += '$';
  return new RegExp(re);
}

// ---------------------------------------------------------------------------
// Test discovery
// ---------------------------------------------------------------------------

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

/**
 * Discover test classes under each source directory matching any glob pattern.
 *
 * @param {string} workingDirectory absolute path to the Maven project root
 * @param {string[]} testSourceDirs paths relative to workingDirectory
 * @param {string[]} globPatterns Maven-style includes patterns
 * @returns {{classname: string, relativePath: string}[]} sorted by classname
 */
export function discoverTests(workingDirectory, testSourceDirs, globPatterns) {
  const regexes = globPatterns.map(globToRegex);
  const seen = new Map();
  for (const sourceDir of testSourceDirs) {
    const absSource = join(workingDirectory, sourceDir);
    if (!existsSync(absSource)) continue;
    for (const fullPath of walk(absSource)) {
      const relFromSource = relative(absSource, fullPath).split(sep).join(posix.sep);
      if (!regexes.some((r) => r.test(relFromSource))) continue;
      // strip .java; replace / with . to form FQCN
      const classname = relFromSource.replace(/\.java$/, '').split(posix.sep).join('.');
      if (!seen.has(classname)) {
        seen.set(classname, { classname, relativePath: relFromSource });
      }
    }
  }
  return [...seen.values()].sort((a, b) => a.classname.localeCompare(b.classname));
}

// ---------------------------------------------------------------------------
// Duration source: JSON cache + raw XML reports
// ---------------------------------------------------------------------------

export function loadDurationsFromJson(path) {
  if (!path || !existsSync(path)) return {};
  try {
    const text = readFileSync(path, 'utf8');
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && parsed.durations && typeof parsed.durations === 'object') {
      return parsed.durations;
    }
    // Tolerate a flat { classname: seconds } shape too.
    if (parsed && typeof parsed === 'object') {
      return Object.fromEntries(Object.entries(parsed).filter(([, v]) => Number.isFinite(Number(v))));
    }
    return {};
  } catch {
    return {};
  }
}

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '',
  parseAttributeValue: true,
  allowBooleanAttributes: true,
  trimValues: true,
});

export function parseDurationsFromXml(xmlText) {
  let doc;
  try {
    doc = xmlParser.parse(xmlText);
  } catch {
    return {};
  }
  const suites = collectSuites(doc);
  const out = {};
  for (const suite of suites) {
    if (!suite || typeof suite.name !== 'string') continue;
    const t = Number(suite.time);
    if (!Number.isFinite(t)) continue;
    out[suite.name] = (out[suite.name] || 0) + t;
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
  // Nested <testsuites><testsuite>...</testsuite></testsuites>
  if (node.testsuite) {
    return Array.isArray(node.testsuite) ? node.testsuite : [node.testsuite];
  }
  return [node];
}

export function loadDurationsFromReportsDir(reportsDir) {
  const out = {};
  if (!reportsDir || !existsSync(reportsDir)) return out;
  for (const fullPath of walk(reportsDir)) {
    const name = fullPath.split(sep).pop();
    if (!name.startsWith('TEST-') || !name.endsWith('.xml')) continue;
    let text;
    try {
      text = readFileSync(fullPath, 'utf8');
    } catch {
      continue;
    }
    const fileDurations = parseDurationsFromXml(text);
    for (const [k, v] of Object.entries(fileDurations)) {
      out[k] = (out[k] || 0) + v;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Drift reconciliation
// ---------------------------------------------------------------------------

/**
 * Merge discovered tests with historical durations, applying the mean-duration
 * heuristic for "new" tests (present in source but missing from history).
 * Orphans (present in history but missing from source) are silently discarded.
 *
 * @param {{classname: string, relativePath: string}[]} discovered
 * @param {Record<string, number>} historical
 * @returns {{classname: string, relativePath: string, duration: number, isNew: boolean}[]}
 */
export function reconcile(discovered, historical) {
  const established = [];
  for (const test of discovered) {
    const d = historical[test.classname];
    if (Number.isFinite(d) && d > 0) {
      established.push({ ...test, duration: d, isNew: false });
    }
  }
  const meanDuration =
    established.length > 0
      ? established.reduce((acc, t) => acc + t.duration, 0) / established.length
      : DEFAULT_FALLBACK_DURATION;

  const out = [];
  for (const test of discovered) {
    const d = historical[test.classname];
    if (Number.isFinite(d) && d > 0) {
      out.push({ ...test, duration: d, isNew: false });
    } else {
      out.push({ ...test, duration: meanDuration, isNew: true });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Bin packing (Longest Processing Time / First-Fit Decreasing)
// ---------------------------------------------------------------------------

/**
 * Partition tests across splitTotal buckets, minimising the max bucket sum.
 *
 * @param {{classname: string, relativePath: string, duration: number}[]} tests
 * @param {number} splitTotal
 * @returns {{index: number, totalDuration: number, tests: any[]}[]}
 */
export function binPack(tests, splitTotal) {
  if (splitTotal < 1) throw new Error(`splitTotal must be >= 1, got ${splitTotal}`);
  const buckets = Array.from({ length: splitTotal }, (_, index) => ({
    index,
    totalDuration: 0,
    tests: [],
  }));
  const sorted = [...tests].sort((a, b) => {
    if (b.duration !== a.duration) return b.duration - a.duration;
    return a.classname.localeCompare(b.classname);
  });
  for (const test of sorted) {
    let best = buckets[0];
    for (let i = 1; i < buckets.length; i++) {
      if (buckets[i].totalDuration < best.totalDuration) best = buckets[i];
    }
    best.tests.push(test);
    best.totalDuration += test.duration;
  }
  return buckets;
}

// ---------------------------------------------------------------------------
// Shard file output
// ---------------------------------------------------------------------------

export function writeShards(buckets, outputDir) {
  mkdirSync(outputDir, { recursive: true });
  const shardFiles = [];
  for (const bucket of buckets) {
    const path = join(outputDir, `shard-${bucket.index}.txt`);
    const body = bucket.tests
      .map((t) => t.relativePath)
      .sort()
      .join('\n');
    writeFileSync(path, body + (body ? '\n' : ''));
    shardFiles.push(path);
  }
  const manifest = {
    splitTotal: buckets.length,
    totalTests: buckets.reduce((acc, b) => acc + b.tests.length, 0),
    buckets: buckets.map((b) => ({
      index: b.index,
      totalDuration: round(b.totalDuration),
      testCount: b.tests.length,
      tests: b.tests.map((t) => ({
        classname: t.classname,
        duration: round(t.duration),
        isNew: t.isNew,
      })),
    })),
  };
  writeFileSync(join(outputDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  return { shardFiles, manifest };
}

function round(n) {
  return Math.round(n * 1000) / 1000;
}

// ---------------------------------------------------------------------------
// CLI orchestration
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const out = {};
  for (const arg of argv) {
    if (!arg.startsWith('--')) continue;
    const eq = arg.indexOf('=');
    if (eq === -1) {
      out[arg.slice(2)] = 'true';
    } else {
      out[arg.slice(2, eq)] = arg.slice(eq + 1);
    }
  }
  return out;
}

function csv(value, fallback) {
  if (!value) return fallback;
  return value
    .split(/[,\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const args = parseArgs(argv);
  const workingDirectory = args['working-directory'] || env.GITHUB_WORKSPACE || process.cwd();
  const splitTotal = Number(args['split-total'] || env.INPUT_SPLIT_TOTAL || 5);
  if (!Number.isInteger(splitTotal) || splitTotal < 1) {
    throw new Error(`Invalid --split-total: ${args['split-total']}`);
  }
  const testGlobs = csv(args['test-globs'] || env.INPUT_TEST_GLOBS, DEFAULT_TEST_GLOBS);
  const testSourceDirs = csv(
    args['test-source-dirs'] || env.INPUT_TEST_SOURCE_DIRS,
    DEFAULT_TEST_SOURCE_DIRS,
  );
  const outputDir = args['output-dir'] || env.INPUT_OUTPUT_DIR || join(workingDirectory, 'shards');
  const reportsDir = args['reports-dir'] || env.INPUT_REPORTS_DIR || '';
  const durationsJson = args['durations-json'] || env.INPUT_DURATIONS_JSON || '';

  const discovered = discoverTests(workingDirectory, testSourceDirs, testGlobs);

  const historical = {
    ...loadDurationsFromReportsDir(reportsDir),
    ...loadDurationsFromJson(durationsJson),
  };

  const reconciled = reconcile(discovered, historical);
  const buckets = binPack(reconciled, splitTotal);
  const { manifest } = writeShards(buckets, outputDir);

  const matrixJson = JSON.stringify(buckets.map((b) => b.index));
  const summary = {
    splitTotal,
    discovered: discovered.length,
    historicalEntries: Object.keys(historical).length,
    newTests: reconciled.filter((t) => t.isNew).length,
    matrixJson,
    bucketTotals: buckets.map((b) => round(b.totalDuration)),
  };

  console.log(JSON.stringify(summary, null, 2));

  if (env.GITHUB_OUTPUT) {
    appendFileSync(env.GITHUB_OUTPUT, `matrix-json=${matrixJson}\n`);
    appendFileSync(env.GITHUB_OUTPUT, `total-tests=${discovered.length}\n`);
    appendFileSync(env.GITHUB_OUTPUT, `new-tests=${summary.newTests}\n`);
  }
  if (env.GITHUB_STEP_SUMMARY) {
    const rows = manifest.buckets
      .map(
        (b) =>
          `| ${b.index} | ${b.testCount} | ${b.totalDuration.toFixed(2)}s |`,
      )
      .join('\n');
    const summaryMd = [
      `### Parallel test split (${splitTotal} shards)`,
      '',
      `- Discovered: **${discovered.length}** test classes`,
      `- Historical entries used: **${Object.keys(historical).length}**`,
      `- New tests (assigned mean duration): **${summary.newTests}**`,
      '',
      '| Shard | Tests | Estimated duration |',
      '|------:|------:|-------------------:|',
      rows,
      '',
    ].join('\n');
    appendFileSync(env.GITHUB_STEP_SUMMARY, summaryMd);
  }

  return summary;
}

// ESM main-module guard
if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err.stack || err.message || String(err));
    process.exit(1);
  });
}
