#!/usr/bin/env node
/**
 * Timing-based test splitter for Maven projects (Surefire/Failsafe).
 *
 * Discovers candidates under configured source directories, reconciles them
 * against historical JUnit XML timings restored from the GitHub Actions cache,
 * and partitions them across N shards using longest processing time first (LPT).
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

import { readFileSync, writeFileSync, mkdirSync, existsSync, appendFileSync } from 'node:fs';
import { join, relative, sep, posix } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadDurationsFromJson, parseReport, reportFiles, validTime, walk } from './junit.js';

export { loadDurationsFromJson };

const DEFAULT_TEST_GLOBS = [
  '**/Test*.java',
  '**/*Test.java',
  '**/*Tests.java',
  '**/*TestCase.java',
];

const FAILSAFE_GLOBS = [
  '**/IT*.java',
  '**/*IT.java',
  '**/*ITCase.java',
];

const DEFAULT_TEST_SOURCE_DIRS = ['src/test/java'];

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

// Do not skip concrete classes just because they contain an abstract helper,
// or declarations in comments, strings or Java text blocks.
export function isAbstractTest(source, simpleName) {
  const code = source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|"""[\s\S]*?"""|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, ' ');
  const declarations = code.matchAll(/\b(class|interface)\s+([\w$]+)/g);
  for (const match of declarations) {
    if (match[2] !== simpleName) continue;
    const modifiers = code.slice(0, match.index).split(/[;{}]/).at(-1);
    return match[1] === 'interface' || /\babstract\b/.test(modifiers);
  }
  return false;
}

/**
 * Discover candidate classes matching any glob pattern. A source filename
 * alone cannot establish whether JUnit will execute the class.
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
      if (fullPath.endsWith('.java') && isAbstractTest(readFileSync(fullPath, 'utf8'), classname.split('.').at(-1))) continue;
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

export function parseDurationsFromXml(xmlText) {
  try {
    return parseReport(xmlText).durations;
  } catch {
    // Optional historical data is allowed to be stale or incomplete.
    return {};
  }
}

export function loadDurationsFromReportsDir(reportsDir) {
  const out = Object.create(null);
  if (!reportsDir || !existsSync(reportsDir)) return out;
  for (const path of reportFiles(reportsDir)) {
    const data = parseDurationsFromXml(readFileSync(path, 'utf8'));
    for (const [name, time] of Object.entries(data)) out[name] = (out[name] ?? 0) + time;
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
    if (validTime(d)) {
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
    if (validTime(d)) {
      out.push({ ...test, duration: d, isNew: false });
    } else {
      out.push({ ...test, duration: meanDuration, isNew: true });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Bin packing (Longest Processing Time first)
// ---------------------------------------------------------------------------

/**
 * Partition tests across splitTotal buckets, minimising the max bucket sum.
 *
 * @param {{classname: string, relativePath: string, duration: number}[]} tests
 * @param {number} splitTotal
 * @returns {{index: number, totalDuration: number, tests: any[]}[]}
 */
export function binPack(tests, splitTotal) {
  if (!Number.isSafeInteger(splitTotal) || splitTotal < 1) throw new Error(`splitTotal must be >= 1, got ${splitTotal}`);
  const buckets = Array.from({ length: Math.min(splitTotal, tests.length) }, (_, index) => ({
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

export function writeShards(buckets, outputDir, includeFailsafe = false) {
  mkdirSync(outputDir, { recursive: true });
  const shardFiles = [];
  for (const bucket of buckets) {
    const writeIncludes = (prefix, tests) => {
      const path = join(outputDir, `${prefix}-${bucket.index}.txt`);
      // An empty includes file can trigger Maven's default discovery.
      const patterns = tests.map((t) => t.relativePath).sort();
      writeFileSync(path, (patterns.join('\n') || '%regex[(?!).*]') + '\n');
      shardFiles.push(path);
    };
    writeIncludes('shard', bucket.tests.filter((t) => !t.failsafe));
    if (includeFailsafe) writeIncludes('failsafe', bucket.tests.filter((t) => t.failsafe));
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
        provider: t.failsafe ? 'failsafe' : 'surefire',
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
  const workingDirectory = args['working-directory'] || env.INPUT_WORKING_DIRECTORY || env.GITHUB_WORKSPACE || process.cwd();
  const requested = Number(args['split-total'] || env.INPUT_SPLIT_TOTAL || 5);
  if (!Number.isSafeInteger(requested) || requested < 1) {
    throw new Error(`Invalid --split-total: ${requested}`);
  }
  const testGlobs = csv(args['test-globs'] || env.INPUT_TEST_GLOBS, DEFAULT_TEST_GLOBS);
  const testSourceDirs = csv(
    args['test-source-dirs'] || env.INPUT_TEST_SOURCE_DIRS,
    DEFAULT_TEST_SOURCE_DIRS,
  );
  const outputDir = args['output-dir'] || env.INPUT_OUTPUT_DIR || join(workingDirectory, 'shards');
  const reportsDir = args['reports-dir'] || env.INPUT_REPORTS_DIR || '';
  const durationsJson = args['durations-json'] || env.INPUT_DURATIONS_JSON || '';

  const mavenArgs = args['maven-args'] || env.INPUT_MAVEN_ARGS || 'test';
  const includeFailsafe = mavenArgs.split(/\s+/).some((goal) =>
    ['integration-test', 'post-integration-test', 'verify', 'install', 'deploy', 'failsafe:integration-test'].includes(goal));
  const discovered = discoverTests(workingDirectory, testSourceDirs, testGlobs);
  if (includeFailsafe) {
    const globs = csv(args['failsafe-globs'] || env.INPUT_FAILSAFE_GLOBS, FAILSAFE_GLOBS);
    const unit = new Set(discovered.map((test) => test.classname));
    for (const test of discoverTests(workingDirectory, testSourceDirs, globs)) {
      if (unit.has(test.classname)) throw new Error(`Class matches both plugins: ${test.classname}`);
      discovered.push({ ...test, failsafe: true });
    }
  }
  if (!discovered.length) throw new Error('No test classes found. Check working-directory, test-source-dirs and test-globs.');
  const splitTotal = Math.min(requested, discovered.length);

  const historical = {
    ...loadDurationsFromReportsDir(reportsDir),
    ...loadDurationsFromJson(durationsJson),
  };

  const reconciled = reconcile(discovered, historical);
  const buckets = binPack(reconciled, splitTotal);
  const { manifest } = writeShards(buckets, outputDir, includeFailsafe);

  const matrixJson = JSON.stringify(buckets.map((b) => b.index));
  const summary = {
    splitTotal,
    discovered: discovered.length,
    historicalEntries: reconciled.filter((test) => !test.isNew).length,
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
      `- Matched **${discovered.length}** candidate classes`,
      `- Historical entries used: **${summary.historicalEntries}**`,
      `- Assigned the mean duration to **${summary.newTests}** candidates without timings`,
      '',
      '| Shard | Candidates | Estimated duration |',
      '|------:|------:|-------------------:|',
      rows,
      '',
    ].join('\n');
    appendFileSync(env.GITHUB_STEP_SUMMARY, summaryMd);
  }

  return summary;
}

// ESM main-module guard
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err.stack || err.message || String(err));
    process.exit(1);
  });
}
