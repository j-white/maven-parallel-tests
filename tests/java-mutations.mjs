// A failed build is not a kill: require the intended JUnit assertion in a fresh Surefire report.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const INPUTS = [
  'pom.xml', 'protocol/pom.xml', 'junit-listener/pom.xml', 'core/pom.xml', 'cli/pom.xml',
  'protocol/src', 'core/src', 'fixtures/validation', 'fixtures/junit-reports',
];
const MAVEN_ARGS = ['-B', '-ntp', '-pl', 'core', '-am', 'clean', 'test'];
const PACKAGE = 'io.github.mavenparallel';
const ACCEPTED = 'Expected java.lang.IllegalArgumentException to be thrown, but nothing was thrown.';
const FALSE_GREEN = 'expected: <false> but was: <true>';
const MISSING_EXECUTION = `throw new IllegalArgumentException("Missing JUnit execution: " + execution.node.id()
                        + " (" + execution.classname + ")");`;

const MUTATIONS = [
  ['Planner', '|| !names.add(test.classname())', '',
    'IntegrityRegressionTest.rejectsDuplicateAssignmentsEvenWithDistinctInventoryIds', ACCEPTED],
  ['Evidence', '|| execution.outcome != null', '',
    'EvidenceTest.greenXmlCannotReplaceMissingTruncatedStaleOrRepeatedPlans', ACCEPTED],
  ['Evidence', '!execution.registered', 'false',
    'IntegrityRegressionTest.passingSiblingCannotHideEmptyFactory', ACCEPTED],
  ['Evidence', MISSING_EXECUTION, 'continue;',
    'IntegrityRegressionTest.passingSiblingCannotHideLostInvocation', ACCEPTED],
  ['Merge', '!hash.equals(manifestHash)', 'false',
    'MergeTest.rejectsStaleShardAndSerialRecordsAndBadTimingTogether', 'Shard 0 used a different or stale manifest not in '],
  ['Merge', '!workersSuccess', 'false',
    'MergeTest.rejectsFailedWorkerEvenWhenAllArtifactsPass', FALSE_GREEN],
  ['Summary', 'execution.exitCode() != 0', 'false',
    'MergeTest.rejectsNonzeroMavenExitEvenWhenTestsPass', FALSE_GREEN],
  ['Merge', 'summary.failures.add(new Summary.Failure(label, test));', '',
    'MergeTest.cannotHideFailureWithZeroSuiteFailuresAndSuccessfulMavenExit', FALSE_GREEN],
];

function run(cwd, expectedStatus, label) {
  const reports = join(cwd, 'core/target/surefire-reports');
  rmSync(reports, { recursive: true, force: true });
  const result = spawnSync('mvn', MAVEN_ARGS, { cwd, encoding: 'utf8' });
  if (result.error) throw result.error;
  const log = `${label}\n${result.stdout}\n${result.stderr}`;
  assert.equal(result.status, expectedStatus, log);
  assert.ok(existsSync(reports), log);
  const suites = new Map();
  const assertions = new Map();
  for (const file of readdirSync(reports).filter(name => name.endsWith('.txt'))) {
    const text = readFileSync(join(reports, file), 'utf8');
    const summary = /^Tests run: (\d+), Failures: (\d+), Errors: (\d+), Skipped: (\d+),/m.exec(text);
    assert.ok(summary, `Missing Surefire summary: ${file}`);
    const [, tests, failures, errors, skipped] = summary.map(Number);
    assert.equal(errors, 0, log);
    if (expectedStatus === 0) assert.equal(failures, 0, log);
    suites.set(file, tests - skipped);
    const failure = /^(\S+) -- Time elapsed: .* <<< FAILURE!\r?\norg\.opentest4j\.AssertionFailedError:\s*(.*)$/gm;
    for (const [, test, message] of text.matchAll(failure)) assertions.set(test, message);
  }
  return { suites, assertions, log };
}

const cwd = mkdtempSync(join(tmpdir(), 'mpt-java-mutations-'));
try {
  for (const path of INPUTS) {
    cpSync(join(ROOT, path), join(cwd, path), { recursive: true, dereference: true });
  }
  const baseline = run(cwd, 0, 'Invalid mutation baseline');
  const total = [...baseline.suites.values()].reduce((sum, count) => sum + count, 0);
  assert.ok(total > 0, 'No baseline tests ran');
  console.log(`Baseline: ${total} Java tests passed`);

  for (const [name, before, after, test, message] of MUTATIONS) {
    const file = join(cwd, 'core/src/main/java', PACKAGE.replaceAll('.', '/'), `${name}.java`);
    const source = readFileSync(file, 'utf8');
    assert.equal(source.split(before).length, 2, `Update mutation target: ${name}: ${before}`);
    writeFileSync(file, source.replace(before, after));
    const result = run(cwd, 1, `Mutation survived or missed ${test}: ${name}: ${before}`);
    writeFileSync(file, source);
    assert.deepEqual(result.suites, baseline.suites, result.log);
    assert.ok(result.assertions.get(`${PACKAGE}.${test}`)?.startsWith(message), result.log);
    console.log(`Caught ${name}: ${test}`);
  }
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
