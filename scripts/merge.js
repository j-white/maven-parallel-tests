#!/usr/bin/env node
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadDurationsFromJson, validTime } from './junit.js';
import { summaryMarkdown, validationMarkdown } from './summary.js';
import { failureLines, mavenFailures, validateResults } from './validation.js';

export { aggregateReports, parseReport, loadDurationsFromJson as loadPreviousDurations } from './junit.js';
export { validateManifest, validateResults } from './validation.js';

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

export async function main(argv = process.argv.slice(2), env = process.env) {
  const args = Object.fromEntries(argv.map((arg) => arg.slice(2).split(/=(.*)/s)));
  const reportsDir = args['reports-dir'] || env.INPUT_REPORTS_DIR || './merged-reports';
  const manifestPath = args.manifest || env.INPUT_MANIFEST || './shards/manifest.json';
  const serialDir = args['serial-dir'] || env.INPUT_SERIAL_DIR;
  const durationsOutput = args['durations-output'] || env.INPUT_DURATIONS_OUTPUT || './test-durations/durations.json';

  let manifest;
  let result;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    result = validateResults(manifest, reportsDir, serialDir);
  } catch (error) {
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, validationMarkdown(error));
    throw error;
  }

  const { counters, durations, shards, files, comparison, excluded } = result;
  const tests = manifest.buckets.flatMap((b) => b.tests).filter((t) => !excluded.has(t.classname));
  const mavenErrors = mavenFailures(shards);
  const success = !mavenErrors.length && !counters.failures && !counters.errors;
  const summary = {
    files,
    total: counters.tests,
    passed: counters.tests - counters.failures - counters.errors - counters.skipped,
    failed: counters.failures,
    errors: counters.errors,
    skipped: counters.skipped,
    success,
  };
  if (comparison) summary.speedup = Number(comparison.speedup.toFixed(4));
  console.log(JSON.stringify(summary, null, 2));
  if (env.GITHUB_OUTPUT) {
    for (const [key, value] of Object.entries(summary)) appendFileSync(env.GITHUB_OUTPUT, `${key}=${value}\n`);
  }
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, summaryMarkdown(summary, tests, result));

  if (!success) {
    if (mavenErrors.length || env.INPUT_FAIL_ON_FAILURE !== 'false') {
      const issues = [];
      if (result.failures.length) issues.push('Tests failed or errored', ...failureLines(result.failures));
      issues.push(...mavenErrors);
      throw new Error(issues.join('\n'));
    }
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
    process.exitCode = 1;
  });
}
