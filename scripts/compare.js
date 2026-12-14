#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import { aggregateReports } from './junit.js';

// Count repeated invocations separately even when their display names match.
export function compareCases(serial, sharded) {
  if (!serial.length) throw new Error('Serial Maven run produced no test cases');
  const counts = new Map();
  function count({ classname, name, outcome }, delta) {
    const key = JSON.stringify([classname, name, outcome]);
    counts.set(key, (counts.get(key) ?? 0) + delta);
  }
  for (const test of serial) count(test, 1);
  for (const test of sharded) count(test, -1);
  const differences = [...counts].filter(([, delta]) => delta !== 0);
  if (differences.length) {
    const examples = differences.slice(0, 10).map(([key, delta]) =>
      `${delta > 0 ? 'Missing' : 'Extra'} on shards (${Math.abs(delta)}): ${key}`);
    throw new Error(`Serial comparison failed. ${differences.length} differences in test identities or outcomes.\n${examples.join('\n')}`);
  }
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
  const cases = (dir) => aggregateReports(dir).suites.flatMap((suite) => suite.cases);
  const [serialDir, shardedDir] = process.argv.slice(2);
  const serial = cases(serialDir);
  compareCases(serial, cases(shardedDir));
  console.log(`All ${serial.length} test case names and outcomes match the serial Maven run.`);
}
