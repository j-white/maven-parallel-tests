#!/usr/bin/env node
import {
  appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  addCounters, emptyCounters, loadDurationsFromJson, outerClass, parseReport, reportFiles, validTime,
} from './junit.js';

export { parseReport, loadDurationsFromJson as loadPreviousDurations };

export function aggregateReports(reportsDir) {
  const durations = Object.create(null);
  const counters = emptyCounters();
  const suites = [];
  let files = 0;
  if (existsSync(reportsDir)) {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    for (const path of reportFiles(reportsDir)) {
      try {
        const parsed = parseReport(decoder.decode(readFileSync(path)));
        addCounters(counters, parsed.counters);
        for (const [name, time] of Object.entries(parsed.durations)) {
          durations[name] = (durations[name] ?? 0) + time;
        }
        for (const suite of parsed.suites) suites.push({ ...suite, path });
        files++;
      } catch (error) {
        throw new Error(`Unreadable JUnit report ${path}: ${error.message}`);
      }
    }
  }
  return { durations, counters, files, suites };
}

export function validateManifest(manifest) {
  const { splitTotal, totalTests, buckets } = manifest;
  if (!Array.isArray(buckets) || !buckets.length || buckets.length !== splitTotal) {
    throw new Error('Invalid shard manifest: inconsistent shard count');
  }
  const assignments = new Map();
  for (const [index, bucket] of buckets.entries()) {
    if (index !== bucket.index || !Array.isArray(bucket.tests) || !bucket.tests.length ||
        bucket.testCount !== bucket.tests.length) {
      throw new Error(`Invalid or empty manifest bucket ${index}`);
    }
    for (const { classname, provider } of bucket.tests) {
      if (!classname || !['surefire', 'failsafe'].includes(provider) || assignments.has(classname)) {
        throw new Error(`Invalid or duplicate assignment for ${classname}`);
      }
      assignments.set(classname, { index, provider });
    }
  }
  if (assignments.size !== totalTests) throw new Error('Inconsistent manifest class count');
  return assignments;
}

function readArtifacts(reportsDir, buckets) {
  const artifacts = new Map();
  for (const name of readdirSync(reportsDir)) {
    const match = /-(\d+)$/.exec(name);
    const index = match && Number(match[1]);
    if (!buckets[index] || artifacts.has(index)) throw new Error(`Unexpected or duplicate shard artifact: ${name}`);
    const dir = join(reportsDir, name);
    const marker = join(dir, 'execution.json');
    if (!existsSync(marker)) throw new Error(`Shard ${index} has no Maven completion record`);
    const status = JSON.parse(readFileSync(marker, 'utf8'));
    if (status.index !== index || !Number.isSafeInteger(status.exitCode) ||
        !Number.isSafeInteger(status.elapsedMs) || status.elapsedMs < 0) {
      throw new Error(`Invalid completion record for shard ${index}`);
    }
    artifacts.set(index, { dir, exitCode: status.exitCode, elapsedMs: status.elapsedMs });
  }
  return artifacts;
}

export function validateResults(manifest, reportsDir) {
  const assignments = validateManifest(manifest);
  const artifacts = readArtifacts(reportsDir, manifest.buckets);
  const counters = emptyCounters();
  const durations = Object.create(null);
  const seenSuites = new Set();
  const caseSuites = new Map();
  const covered = new Set();
  const shards = [];
  let files = 0;
  for (const bucket of manifest.buckets) {
    const { index } = bucket;
    const artifact = artifacts.get(index);
    if (!artifact) throw new Error(`Missing results artifact for shard ${index}`);
    const result = aggregateReports(artifact.dir);
    if (!result.files || !result.counters.tests) throw new Error(`Shard ${index} has no test results`);
    for (const suite of result.suites) {
      const owner = outerClass(suite.name);
      const expected = assignments.get(owner);
      if (seenSuites.has(suite.name)) throw new Error(`Duplicate test suite ${suite.name} on shard ${index}`);
      seenSuites.add(suite.name);
      if (!expected || expected.index !== index ||
          basename(dirname(suite.path)) !== `${expected.provider}-reports`) {
        throw new Error(`Unexpected class or wrong shard/plugin for ${suite.name} on shard ${index}`);
      }
      if (Number(suite.attributes.tests) > 0 && !suite.cases.length) {
        throw new Error(`Missing test cases in ${suite.path}`);
      }
      for (const test of suite.cases) {
        if (outerClass(test.classname) !== owner) {
          throw new Error(`Unexpected test case ${test.classname} in ${suite.path}`);
        }
        // Parameterized invocations can share a display name in one suite.
        // A nested case reported in two different suites has been counted twice.
        const key = `${test.classname}#${test.name}`;
        if (caseSuites.has(key) && caseSuites.get(key) !== suite.name) {
          throw new Error(`Duplicate test case ${key} across suites`);
        }
        caseSuites.set(key, suite.name);
        // Skipped cases are explicit JUnit evidence, including @Disabled classes.
        covered.add(owner);
      }
    }
    const missing = bucket.tests.map((t) => t.classname).filter((name) => !covered.has(name));
    if (missing.length) throw new Error(`Shard ${index} missing test classes: ${missing.join(', ')}`);
    files += result.files;
    addCounters(counters, result.counters);
    Object.assign(durations, result.durations);
    shards.push({
      index, estimated: bucket.totalDuration, actual: Object.values(result.durations).reduce((a, b) => a + b, 0),
      elapsed: artifact.elapsedMs / 1000, exitCode: artifact.exitCode,
    });
  }
  return { counters, durations, shards, files };
}

// Give each new observation 25% weight and cap one-off spikes (such as JVM
// startup) at three times the previous measurement. Only current classes survive.
export function mergeDurations(previous, fresh) {
  const merged = Object.create(null);
  for (const [name, time] of Object.entries(fresh)) {
    const prior = previous[name];
    if (!validTime(time)) {
      if (validTime(prior)) merged[name] = prior;
    } else {
      merged[name] = validTime(prior) ? 0.75 * prior + 0.25 * Math.min(time, 3 * prior) : time;
    }
  }
  return merged;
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

function summaryMarkdown(summary, shards, tests) {
  const total = shards.reduce((sum, shard) => sum + shard.actual, 0);
  const slowest = Math.max(...shards.map((shard) => shard.actual));
  return [
    '### Aggregated test results',
    '',
    `Coverage validated for **${tests.length} classes** on **${shards.length} shards**. ${tests.filter((t) => t.isNew).length} new classes.`,
    '',
    `${summary.total} tests · ${summary.passed} passed · ${summary.failed} failed · ${summary.errors} errors · ${summary.skipped} skipped`,
    '',
    '| Shard | Estimated JUnit time | Actual JUnit time | Maven elapsed | Exit code |',
    '|---:|---:|---:|---:|---:|',
    ...shards.map((s) => `| ${s.index} | ${s.estimated.toFixed(2)}s | ${s.actual.toFixed(2)}s | ${s.elapsed.toFixed(2)}s | ${s.exitCode} |`),
    '',
    slowest > 0
      ? `Estimated test speedup **${(total / slowest).toFixed(2)}×** (sum of JUnit times / slowest shard, excluding setup). Slowest shard **${((slowest * shards.length / total - 1) * 100).toFixed(1)}%** above average.`
      : 'JUnit timings unavailable.',
    '',
  ].join('\n');
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const args = Object.fromEntries(argv.map((arg) => arg.slice(2).split(/=(.*)/s)));
  const reportsDir = args['reports-dir'] || env.INPUT_REPORTS_DIR || './merged-reports';
  const manifestPath = args.manifest || env.INPUT_MANIFEST || './shards/manifest.json';
  const durationsOutput = args['durations-output'] || env.INPUT_DURATIONS_OUTPUT || './test-durations/durations.json';

  let manifest;
  let result;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    result = validateResults(manifest, reportsDir);
  } catch (error) {
    if (env.GITHUB_STEP_SUMMARY) {
      appendFileSync(env.GITHUB_STEP_SUMMARY, '### Test coverage validation failed\n\nSee the merge log for details. Timings were not saved.\n');
    }
    throw error;
  }

  const { counters, durations, shards, files } = result;
  const tests = manifest.buckets.flatMap((b) => b.tests);
  const failedShards = shards.filter((s) => s.exitCode !== 0);
  const success = !failedShards.length && !counters.failures && !counters.errors;
  const summary = {
    files,
    total: counters.tests,
    passed: counters.tests - counters.failures - counters.errors - counters.skipped,
    failed: counters.failures,
    errors: counters.errors,
    skipped: counters.skipped,
    success,
  };
  console.log(JSON.stringify(summary, null, 2));
  if (env.GITHUB_OUTPUT) {
    for (const [key, value] of Object.entries(summary)) appendFileSync(env.GITHUB_OUTPUT, `${key}=${value}\n`);
  }
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, summaryMarkdown(summary, shards, tests));

  if (!success) {
    if (failedShards.length) throw new Error(`Maven failed on shard(s) ${failedShards.map((s) => s.index).join(', ')}`);
    if (env.INPUT_FAIL_ON_FAILURE !== 'false') throw new Error('Tests failed or errored');
    return summary;
  }

  // Use the history that was actually used to plan the split, even if a
  // concurrent run has saved a newer cache since setup.
  const previous = loadDurationsFromJson(args['previous-durations'] || env.INPUT_PREVIOUS_DURATIONS);
  for (const test of tests) {
    if (!test.isNew) previous[test.classname] = test.duration;
    durations[test.classname] ??= 0;
  }
  writeDurations(durationsOutput, mergeDurations(previous, durations));
  return summary;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err.stack || err.message || String(err));
    process.exit(1);
  });
}
