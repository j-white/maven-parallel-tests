#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import { collectReports } from './junit.js';

// Count repeated invocations separately even when their display names match.
export function caseDifferences(serial, sharded) {
  const counts = new Map();
  function count({ classname, name, outcome }, delta) {
    const key = JSON.stringify([classname, name, outcome]);
    counts.set(key, (counts.get(key) ?? 0) + delta);
  }
  for (const test of serial) count(test, 1);
  for (const test of sharded) count(test, -1);
  const differences = [...counts].filter(([, delta]) => delta !== 0);
  const issues = differences.map(([key, delta]) =>
    `${delta > 0 ? 'Missing' : 'Extra'} on shards (${Math.abs(delta)}): ${key}`);
  if (!serial.length) issues.unshift('Serial Maven run produced no test cases');
  return issues;
}

export function compareCases(serial, sharded) {
  const issues = caseDifferences(serial, sharded);
  if (issues.length) throw new Error(`Serial comparison failed.\n${issues.join('\n')}`);
}

export function compareDirectories(serialDir, shardedDir) {
  const issues = [];
  function cases(dir) {
    const reports = collectReports(dir);
    issues.push(...reports.issues);
    const tests = reports.suites.flatMap((s) => s.cases);
    if (tests.length !== reports.counters.tests) issues.push(`Incomplete test cases in ${dir}`);
    return tests;
  }
  const serial = cases(serialDir);
  const sharded = cases(shardedDir);
  issues.push(...caseDifferences(serial, sharded));
  if (issues.length) throw new Error(`Serial comparison failed.\n${issues.join('\n')}`);
  return serial.length;
}

// Include staggered starts and runner contention in the parallel measurement.
export function measureSpeedup(serialMs, shards) {
  const positiveMs = (ms) => Number.isSafeInteger(ms) && ms > 0;
  if (!positiveMs(serialMs) || !shards.length ||
      shards.some((s) => !positiveMs(s.startedAtMs) || !positiveMs(s.elapsedMs))) {
    throw new Error('Missing or invalid Maven timing for serial comparison');
  }
  const start = Math.min(...shards.map((s) => s.startedAtMs));
  const end = Math.max(...shards.map((s) => s.startedAtMs + s.elapsedMs));
  return { serialMs, parallelMs: end - start, speedup: serialMs / (end - start) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [serialDir, shardedDir] = process.argv.slice(2);
  const total = compareDirectories(serialDir, shardedDir);
  console.log(`All ${total} test case names and outcomes match the serial Maven run.`);
}
