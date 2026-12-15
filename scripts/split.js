#!/usr/bin/env node
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { discoverCompiled, mavenOptions } from './discover.js';
import { digest, protocolVersion, runIdentity } from './identity.js';
import { loadDurationsFromJson, parseReport, reportFiles, validTime } from './junit.js';

export { loadDurationsFromJson };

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

// Only discovery can add or remove tests. History influences scheduling only.
export function reconcile(discovered, historical) {
  const times = discovered.map((t) => historical[t.classname]).filter(validTime);
  const mean = times.length ? times.reduce((sum, time) => sum + time, 0) / times.length : 1;
  return discovered.map((test) => {
    const time = historical[test.classname];
    return { ...test, duration: validTime(time) ? time : mean, isNew: !validTime(time) };
  });
}

export function binPack(tests, splitTotal) {
  if (!Number.isSafeInteger(splitTotal) || splitTotal < 1) throw new Error(`splitTotal must be >= 1, got ${splitTotal}`);
  const buckets = Array.from({ length: Math.min(splitTotal, tests.length) }, (_, index) => ({
    index, totalDuration: 0, tests: [],
  }));
  const sorted = [...tests].sort((a, b) => b.duration - a.duration || a.classname.localeCompare(b.classname));
  for (const test of sorted) {
    const best = buckets.reduce((a, b) => a.totalDuration <= b.totalDuration ? a : b);
    best.tests.push(test);
    best.totalDuration += test.duration;
  }
  return buckets;
}

const round = (n) => Math.round(n * 1000) / 1000;

export function writeShards(buckets, outputDir, includeFailsafe, metadata) {
  mkdirSync(outputDir, { recursive: true });
  const shardFiles = [];
  for (const bucket of buckets) {
    const writeIncludes = (prefix, tests) => {
      const path = join(outputDir, `${prefix}-${bucket.index}.txt`);
      // Empty includes would accidentally run the provider's entire suite.
      const patterns = tests.map((t) => t.relativePath).sort();
      writeFileSync(path, (patterns.join('\n') || '%regex[(?!).*]') + '\n');
      shardFiles.push(path);
    };
    writeIncludes('shard', bucket.tests.filter((t) => !t.failsafe));
    if (includeFailsafe) writeIncludes('failsafe', bucket.tests.filter((t) => t.failsafe));
  }
  const manifest = {
    ...metadata,
    splitTotal: buckets.length,
    totalTests: buckets.reduce((acc, b) => acc + b.tests.length, 0),
    buckets: buckets.map((b) => ({
      index: b.index, totalDuration: round(b.totalDuration), testCount: b.tests.length,
      tests: b.tests.map((t) => ({
        classname: t.classname, nodes: t.nodes, duration: round(t.duration),
        isNew: t.isNew, provider: t.failsafe ? 'failsafe' : 'surefire',
      })),
    })),
  };
  writeFileSync(join(outputDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  return { shardFiles, manifest };
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const args = Object.fromEntries(argv.map((arg) => arg.slice(2).split(/=(.*)/s)));
  const cwd = args['working-directory'] || env.INPUT_WORKING_DIRECTORY || env.GITHUB_WORKSPACE || process.cwd();
  const requested = Number(args['split-total'] || env.INPUT_SPLIT_TOTAL || 5);
  if (!Number.isSafeInteger(requested) || requested < 1) throw new Error(`Invalid --split-total: ${requested}`);
  if (args['test-globs'] || args['failsafe-globs'] || args['test-source-dirs'] ||
      env.INPUT_TEST_GLOBS || env.INPUT_FAILSAFE_GLOBS || env.INPUT_TEST_SOURCE_DIRS) {
    throw new Error('Source filters are not supported; use compiled Maven discovery');
  }
  const output = args['output-dir'] || env.INPUT_OUTPUT_DIR || join(cwd, 'shards');
  const mavenArgs = args['maven-args'] || env.INPUT_MAVEN_ARGS || 'test';
  const options = mavenOptions(mavenArgs);
  const { discovered, excluded } = discoverCompiled(cwd, mavenArgs, output);
  if (!discovered.length) throw new Error('No tests found by JUnit discovery');
  const unsharded = env.INPUT_UNSHARDED === 'true';
  const historical = {
    ...loadDurationsFromReportsDir(args['reports-dir'] || env.INPUT_REPORTS_DIR),
    ...loadDurationsFromJson(args['durations-json'] || env.INPUT_DURATIONS_JSON),
  };
  const tests = reconcile(discovered, historical);
  const buckets = binPack(tests, unsharded ? 1 : requested);
  const { manifest } = writeShards(buckets, output, options.goal === 'verify', {
    version: protocolVersion, run: runIdentity(env), optionsHash: digest(options), unsharded, excluded,
  });
  const summary = {
    splitTotal: buckets.length, discovered: tests.length,
    historicalEntries: tests.filter((t) => !t.isNew).length,
    newTests: tests.filter((t) => t.isNew).length,
    matrixJson: JSON.stringify(buckets.map((b) => b.index)),
    bucketTotals: manifest.buckets.map((b) => b.totalDuration),
  };
  console.log(JSON.stringify(summary, null, 2));
  if (env.GITHUB_OUTPUT) {
    appendFileSync(env.GITHUB_OUTPUT, `matrix-json=${summary.matrixJson}\ntotal-tests=${tests.length}\nnew-tests=${summary.newTests}\n`);
  }
  if (env.GITHUB_STEP_SUMMARY) {
    const rows = manifest.buckets.map((b) => `| ${b.index} | ${b.testCount} | ${b.totalDuration}s |`);
    appendFileSync(env.GITHUB_STEP_SUMMARY, [
      '### Compiled JUnit inventory', '',
      `${tests.length} test classes · ${summary.newTests} new · ${excluded.length} non-test candidates`, '',
      '| Shard | Classes | Estimated time |', '|---:|---:|---:|', ...rows, '',
    ].join('\n'));
  }
  return summary;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
