import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { addCounters, collectReports, emptyCounters, outerClass } from './junit.js';
import { caseDifferences, measureSpeedup } from './compare.js';

export function validateManifest(manifest) {
  const { splitTotal, totalTests, buckets } = manifest;
  if (!Array.isArray(buckets) || !buckets.length || buckets.length !== splitTotal) {
    throw new Error('Invalid shard manifest: inconsistent shard count');
  }
  const assignments = new Map();
  const issues = [];
  for (const [index, bucket] of buckets.entries()) {
    if (index !== bucket?.index || !Array.isArray(bucket.tests) || !bucket.tests.length ||
        bucket.testCount !== bucket.tests.length) {
      issues.push(`Invalid or empty manifest bucket ${index}`);
      continue;
    }
    for (const test of bucket.tests) {
      const { classname, provider } = test ?? {};
      if (typeof classname !== 'string' || !classname.trim() ||
          !['surefire', 'failsafe'].includes(provider) || assignments.has(classname)) {
        issues.push(`Invalid or duplicate assignment for ${classname} in bucket ${index}`);
        continue;
      }
      assignments.set(classname, { index, provider });
    }
  }
  if (assignments.size !== totalTests) issues.push('Inconsistent manifest class count');
  if (issues.length) throw new Error(issues.join('\n'));
  return assignments;
}

function artifactDirectories(reportsDir, buckets, issues) {
  const directories = new Map();
  if (!existsSync(reportsDir)) return directories;
  const entries = readdirSync(reportsDir, { withFileTypes: true });
  // download-artifact v8 extracts a single pattern match directly into path,
  // even when merge-multiple is false. It may be the only surviving shard.
  if (entries.some((entry) => entry.isFile() && entry.name === 'execution.json')) {
    for (const entry of entries) {
      const allowed = entry.isDirectory() ? ['surefire-reports', 'failsafe-reports'] : ['execution.json', 'discovery.json'];
      if (!allowed.includes(entry.name)) issues.push(`Unexpected entry in single shard artifact: ${entry.name}`);
    }
    try {
      const { index } = JSON.parse(readFileSync(join(reportsDir, 'execution.json'), 'utf8'));
      if (!Number.isSafeInteger(index) || !buckets[index]) throw new Error('Unexpected shard index');
      directories.set(index, reportsDir);
    } catch (error) {
      issues.push(`Invalid single shard completion record: ${error.message}`);
    }
    return directories;
  }
  for (const entry of entries) {
    const match = /-(\d+)$/.exec(entry.name);
    const index = match && Number(match[1]);
    if (!entry.isDirectory() || !buckets[index] || directories.has(index)) {
      issues.push(`Unexpected or duplicate shard artifact: ${entry.name}`);
      continue;
    }
    directories.set(index, join(reportsDir, entry.name));
  }
  return directories;
}

function readRun(dir, index) {
  const result = collectReports(dir);
  const label = index === 'serial' ? 'Serial baseline' : `Shard ${index}`;
  try {
    const record = JSON.parse(readFileSync(join(dir, 'execution.json'), 'utf8'));
    if (record.index !== index || !Number.isSafeInteger(record.exitCode) ||
        !Number.isSafeInteger(record.elapsedMs) || record.elapsedMs < 0) {
      throw new Error('Invalid timing, exit code or index');
    }
    result.execution = record;
  } catch (error) {
    result.issues.push(`${label} has no valid Maven completion record: ${error.message}`);
  }
  result.failures = [];
  for (const suite of result.suites) {
    if (Number(suite.attributes.tests) > 0 && !suite.cases.length) {
      result.issues.push(`Missing test cases in ${suite.path}`);
    }
    for (const test of suite.cases) {
      if (test.outcome === 'failures' || test.outcome === 'errors') {
        result.failures.push({ ...test, run: label, kind: test.outcome === 'errors' ? 'Error' : 'Failure' });
      }
    }
  }
  return result;
}

function readDiscovery(dir, bucket, issues) {
  const path = join(dir, 'discovery.json');
  if (!existsSync(path)) return new Map();
  try {
    const evidence = JSON.parse(readFileSync(path, 'utf8'));
    const assigned = new Set(bucket.tests.map((t) => t.classname));
    if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence) ||
        Object.entries(evidence).some(([name, found]) => !assigned.has(name) || typeof found !== 'boolean')) {
      throw new Error('Expected only assigned class names and boolean discovery results');
    }
    return new Map(Object.entries(evidence));
  } catch (error) {
    issues.push(`Invalid discovery evidence on shard ${bucket.index}: ${error.message}`);
    return new Map();
  }
}

function checkSuites(suites, index, assignments, seen, issues) {
  const serial = index === 'serial';
  const label = serial ? 'serial baseline' : `shard ${index}`;
  const reported = new Set();
  const covered = new Set();
  for (const suite of suites) {
    const owner = outerClass(suite.name);
    const expected = assignments.get(owner);
    if (seen.suites.has(suite.name)) issues.push(`Duplicate test suite ${suite.name} on ${label}`);
    seen.suites.add(suite.name);
    reported.add(owner);
    const folder = basename(dirname(suite.path));
    // The CLI also accepts a flat directory of unsharded reports.
    const flat = serial && !['surefire-reports', 'failsafe-reports'].includes(folder);
    const assigned = expected && (serial || expected.index === index) && (flat || folder === `${expected.provider}-reports`);
    if (!assigned) issues.push(`Unexpected class or wrong shard/plugin for ${suite.name} on ${label}`);
    for (const test of suite.cases) {
      if (outerClass(test.classname) !== owner) {
        issues.push(`Unexpected test case ${test.classname} in ${suite.path}`);
      } else if (assigned) {
        covered.add(owner);
      }
      // Parameterized and disabled nested cases can share a display name in
      // one suite. The same invocation in two different suites is a duplicate.
      const key = `${test.classname}#${test.name}`;
      if (seen.cases.has(key) && seen.cases.get(key) !== suite.name) {
        issues.push(`Duplicate test case ${key} across suites`);
      }
      seen.cases.set(key, suite.name);
    }
  }
  return { reported, covered };
}

function compareBaseline(dir, cases, shards, assignments) {
  const serial = readRun(dir, 'serial');
  const { issues, execution, counters, suites } = serial;
  const baseline = suites.flatMap((s) => s.cases);
  if (baseline.length !== counters.tests) issues.push('Incomplete serial test cases');
  if (execution && execution.exitCode !== 0) issues.push(`Serial Maven run failed with exit code ${execution.exitCode}`);
  const seen = { suites: new Set(), cases: new Map() };
  const { reported, covered } = checkSuites(suites, 'serial', assignments, seen, issues);
  // A passing Surefire baseline cannot vouch for a Failsafe phase that
  // produced no cases, or vice versa.
  const providers = new Set();
  if (!issues.length && !counters.failures && !counters.errors) {
    for (const owner of covered) providers.add(assignments.get(owner).provider);
  }
  issues.push(...caseDifferences(baseline, cases));
  let comparison;
  try {
    comparison = measureSpeedup(execution?.elapsedMs, shards);
  } catch (error) {
    issues.push(error.message);
  }
  return { reported, providers, issues, comparison, failures: serial.failures };
}

function exclusionReason({ classname, provider, reported, found }, serial) {
  // Any positive evidence wins, even when the suite has no cases.
  if (reported || found === true || serial?.reported.has(classname)) return;
  if (found === false) return 'JUnit Platform';
  if (serial?.providers.has(provider)) return 'serial baseline';
}

export function mavenFailures(shards) {
  return shards.filter((s) => s.exitCode !== undefined && s.exitCode !== 0)
    .map((s) => `Maven failed on shard ${s.index} with exit code ${s.exitCode}`);
}

export function failureLines(failures) {
  return failures.map((t) => `${t.run} - ${t.kind} in ${t.classname}#${t.name}`);
}

// Preserve readable failures even when another artifact invalidates the run.
export class ValidationError extends Error {
  constructor({ failures, issues, serialIssues, mavenErrors }) {
    super([
      ...failureLines(failures), ...mavenErrors, ...issues,
      ...(serialIssues.length ? ['Serial comparison failed.', ...serialIssues] : []),
    ].join('\n'));
    this.failures = failures;
    this.issues = issues;
    this.serialIssues = serialIssues;
    this.mavenErrors = mavenErrors;
  }
}

export function validateResults(manifest, reportsDir, serialDir) {
  const assignments = validateManifest(manifest);
  const issues = [];
  const directories = artifactDirectories(reportsDir, manifest.buckets, issues);
  const counters = emptyCounters();
  const durations = Object.create(null);
  const seen = { suites: new Set(), cases: new Map() };
  const shards = [];
  const cases = [];
  const failures = [];
  const unresolved = [];
  let files = 0;
  for (const bucket of manifest.buckets) {
    const { index } = bucket;
    const dir = directories.get(index);
    if (!dir) {
      issues.push(`Missing results artifact for shard ${index}`);
      continue;
    }
    const run = readRun(dir, index);
    issues.push(...run.issues);
    failures.push(...run.failures);
    if (!run.counters.tests) issues.push(`Shard ${index} has no test results`);
    const { covered, reported } = checkSuites(run.suites, index, assignments, seen, issues);
    const discovery = readDiscovery(dir, bucket, issues);
    for (const { classname, provider } of bucket.tests) {
      if (!covered.has(classname)) {
        unresolved.push({ index, classname, provider, reported: reported.has(classname), found: discovery.get(classname) });
      }
    }
    for (const suite of run.suites) cases.push(...suite.cases);
    files += run.files;
    addCounters(counters, run.counters);
    Object.assign(durations, run.durations);
    shards.push({
      index, estimated: bucket.totalDuration, actual: Object.values(run.durations).reduce((a, b) => a + b, 0),
      startedAtMs: run.execution?.startedAtMs, elapsedMs: run.execution?.elapsedMs, exitCode: run.execution?.exitCode,
    });
  }

  const serial = serialDir ? compareBaseline(serialDir, cases, shards, assignments) : undefined;
  const excluded = new Map();
  for (const candidate of unresolved) {
    const reason = exclusionReason(candidate, serial);
    if (reason) excluded.set(candidate.classname, reason);
    else issues.push(`Shard ${candidate.index} missing test classes: ${candidate.classname}`);
  }
  if (serial) failures.push(...serial.failures);
  if (issues.length || serial?.issues.length) {
    throw new ValidationError({ failures, issues, serialIssues: serial?.issues ?? [], mavenErrors: mavenFailures(shards) });
  }
  return { counters, durations, shards, files, cases, failures, excluded, comparison: serial?.comparison };
}
