// Run explicitly with node; Vitest unit tests don't require Maven or a JDK.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launcherClasspath, mavenOptions } from '../scripts/discover.js';
import { digest, protocolVersion, runIdentity } from '../scripts/identity.js';
import { binPack, main as referenceSplit, reconcile } from '../scripts/split.js';
import { main as referenceMerge } from '../scripts/merge.js';
import { assertSame, readCases, readMarkers } from './oracle.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const legacy = process.env.MPT_REFERENCE === 'js';
const cli = process.env.MPT_CLI || join(root, 'dist/maven-parallel-tests.jar');
const listener = process.env.MPT_LISTENER_JAR || join(root, 'dist/junit-listener.jar');
const worker = legacy ? ['bash', [join(root, 'execute/run.sh')]] : ['java', ['-jar', cli, 'execute']];

async function command(name, env) {
  if (legacy) return (name === 'split' ? referenceSplit : referenceMerge)([], env);
  const result = spawnSync('java', ['-jar', cli, name], {
    env, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(result.stderr + result.stdout);
  const summary = JSON.parse(result.stdout.trim().split('\n').at(-1));
  console.log(name, summary);
  return summary;
}
const framework = process.env.MPT_FRAMEWORK;
if (framework) assert.ok(['logging', 'spring', 'quarkus'].includes(framework));
const sample = join(root, 'fixtures', framework ? 'framework-maven' : 'sample-maven');
const expected = framework ? null : JSON.parse(readFileSync(join(sample, 'expected.json')));
let pom = readFileSync(join(sample, 'pom.xml'), 'utf8');
for (const [key, version] of [
  ['junit.version', process.env.MPT_JUNIT_VERSION],
  ['surefire.version', process.env.MPT_PROVIDER_VERSION],
]) {
  if (!version) continue;
  assert.match(version, /^[\w.-]+$/);
  const start = pom.indexOf(`<${key}>`);
  const end = pom.indexOf(`</${key}>`);
  assert.ok(start >= 0 && end > start);
  pom = pom.slice(0, start + key.length + 2) + version + pom.slice(end);
}
mkdirSync(join(sample, 'target'), { recursive: true });
const temp = mkdtempSync(join(sample, 'target/strict-'));
const timings = join(temp, 'timings.json');

function checkout(name) {
  const dir = join(temp, name);
  mkdirSync(dir);
  writeFileSync(join(dir, 'pom.xml'), pom);
  cpSync(join(sample, 'src'), join(dir, 'src'), { recursive: true });
  mkdirSync(join(dir, 'markers'));
  if (framework) return dir;
  const resources = join(dir, 'src/test/resources');
  mkdirSync(resources, { recursive: true });
  writeFileSync(join(resources, 'junit-platform.properties'), [
    'junit.jupiter.execution.parallel.enabled=true',
    'junit.jupiter.execution.parallel.mode.classes.default=concurrent',
    'junit.jupiter.execution.parallel.config.strategy=fixed',
    'junit.jupiter.execution.parallel.config.fixed.parallelism=2',
  ].join('\n'));
  // The generated test has no source under src/test. An inventory based on
  // filenames there would exclude it, even though ordinary Surefire runs it.
  cpSync(join(temp, 'generated'), join(dir, 'target/test-classes'), { recursive: true });
  return dir;
}

function generateBytecode() {
  const cp = join(temp, 'classpath');
  writeFileSync(join(temp, 'pom.xml'), pom);
  execFileSync('mvn', ['-B', '-q', 'org.apache.maven.plugins:maven-dependency-plugin:3.8.1:build-classpath',
    `-Dmdep.outputFile=${cp}`], { cwd: temp, stdio: 'inherit' });
  const source = join(temp, 'GeneratedTest.java');
  writeFileSync(source, `package org.acme;
    class GeneratedTest {
        @org.junit.jupiter.api.Test void compiledOnly() {
            Mark.record("compiled-only");
            if ("yes".equals(System.getenv("MPT_FIXTURE_FAIL"))) throw new AssertionError("fixture failure");
        }
    }
  `);
  execFileSync('javac', ['-proc:none', '-cp', readFileSync(cp, 'utf8').trim(), '-d', join(temp, 'generated'),
    source, join(sample, 'src/test/java/org/acme/Mark.java')]);
}

function execute(cwd, command, args, env, fail, expectFailure = fail) {
  const result = spawnSync(command, args, {
    cwd, stdio: expectFailure ? 'pipe' : 'inherit', encoding: 'utf8',
    env: { ...env, MPT_MARKERS: join(cwd, 'markers'), MPT_FIXTURE_FAIL: fail ? 'yes' : 'no' },
  });
  if (result.error) throw result.error;
  assert.equal(result.status, expectFailure ? 1 : 0, `${command} in ${cwd}`);
  if (expectFailure) assert.match(result.stdout + result.stderr, /fixture failure/);
  return readMarkers(join(cwd, 'markers'));
}

// No production discovery, listener, filters, or report parser on this path.
function vanilla(goal, fail = false) {
  const args = [goal, '-q', framework ? `-P${framework}` : '-DforkCount=2'];
  const cwd = checkout(`vanilla-${goal}-${fail}`);
  const markers = execute(cwd, 'mvn', args, process.env, fail);
  const cases = readCases(join(cwd, 'target'));
  if (framework) {
    assert.equal(cases.length, 3);
    return { args, cases, fail, passed: 3 };
  }
  assertSame([...expected.test, 'compiled-only', ...(goal === 'verify' ? expected.integration : [])],
    markers, `vanilla ${goal} fixture coverage`);
  assert.equal(cases.length, markers.length + (goal === 'verify' ? 1 : 0));
  return { args, cases, markers, fail, passed: markers.length };
}

function checkListenerFault(plan) {
  const events = join(temp, 'listener-fault');
  mkdirSync(events);
  const dependencies = launcherClasspath(readFileSync(join(temp, 'classpath'), 'utf8').trim());
  const cp = [legacy ? join(plan, 'listener') : listener, join(temp, 'generated'), dependencies].join(delimiter);
  execFileSync('java', ['-cp', cp, join(root, 'tests/ListenerWriteFault.java')], {
    env: { ...process.env, MPT_EVENTS: events }, stdio: 'inherit',
  });
}

async function exercise(name, reference, shards, compare = false) {
  const plan = join(temp, `${name}-plan`);
  const reports = join(temp, name);
  mkdirSync(reports);
  const env = {
    ...process.env,
    INPUT_MAVEN_ARGS: reference.args.join(' '), INPUT_WORKING_DIRECTORY: checkout(`${name}-init`),
    GITHUB_OUTPUT: '', GITHUB_STEP_SUMMARY: '',
    INPUT_UNSHARDED: String(shards === 1), INPUT_SPLIT_TOTAL: String(shards), INPUT_OUTPUT_DIR: plan,
    INPUT_DURATIONS_JSON: timings, SHARDS_DIR: plan,
  };
  const splitResult = await command('split', env);
  delete env.INPUT_WORKING_DIRECTORY;
  if (compare) {
    assert.equal(splitResult.historicalEntries, 0);
    checkListenerFault(plan);
  } else if (!framework) {
    assert.ok(splitResult.historicalEntries > 0, 'expected a warm split');
  }
  const matrix = JSON.parse(splitResult.matrixJson);
  assert.deepEqual(matrix, Array.from({ length: shards }, (_, i) => i));
  const serial = compare ? join(temp, 'baseline') : '';
  if (serial) matrix.push('serial');
  const manifest = JSON.parse(readFileSync(join(plan, 'manifest.json')));
  if (!legacy && compare) {
    // Check the cold plan against the previous implementation independently of execution parity.
    assert.equal(manifest.version, protocolVersion);
    assert.equal(manifest.run, runIdentity(env));
    assert.equal(manifest.optionsHash, digest(mavenOptions(env.INPUT_MAVEN_ARGS)));
    const tests = manifest.buckets.flatMap((bucket) => bucket.tests);
    assert.ok(tests.every((test) => test.isNew));
    const assignments = (buckets) => buckets.map((b) => b.tests.map((test) => test.classname));
    assert.deepEqual(assignments(manifest.buckets), assignments(binPack(reconcile(tests, {}), shards)));
  }
  const bucketOf = (name) => manifest.buckets.find((b) => b.tests.some((t) => t.classname === name)).index;
  const cases = [];
  const markers = [];
  for (const index of matrix) {
    const results = index === 'serial' ? serial : join(reports, `test-results-${index}`);
    const cwd = checkout(`${name}-worker-${index}`);
    const actual = execute(cwd, ...worker,
      { ...env, SPLIT_INDEX: String(index), RESULTS_DIR: results }, reference.fail,
      reference.fail && index === bucketOf('org.acme.GeneratedTest'));
    if (index !== 'serial') {
      cases.push(...readCases(results));
      markers.push(...actual);
    }
  }
  assertSame(reference.cases, cases, `${name} XML`);
  if (reference.markers) assertSame(reference.markers, markers, `${name} executed bodies`);
  const mergeEnv = { ...env, INPUT_MANIFEST: join(plan, 'manifest.json'), INPUT_REPORTS_DIR: reports,
    INPUT_SERIAL_DIR: serial, INPUT_DURATIONS_OUTPUT: timings, INPUT_WORKERS_SUCCESS: String(!reference.fail) };
  async function rejectWithoutPublishing(pattern) {
    const previous = readFileSync(timings, 'utf8');
    const output = join(temp, `${name}-negative-output`);
    writeFileSync(output, '');
    await assert.rejects(command('merge', { ...mergeEnv, GITHUB_OUTPUT: output, INPUT_SERIAL_DIR: '' }), pattern);
    assert.doesNotMatch(readFileSync(output, 'utf8'), /^success=true$/m);
    assert.equal(readFileSync(timings, 'utf8'), previous);
  }
  if (reference.fail) return rejectWithoutPublishing(/GeneratedTest#compiledOnly.*Maven failed on shard/s);
  const result = await command('merge', mergeEnv);
  assert.equal(result.total, reference.cases.length);
  assert.equal(result.passed, reference.passed);
  assert.ok(result.success && (compare ? result.speedup > 0 : !result.speedup));
  if (framework) return;
  assert.ok(Object.hasOwn(JSON.parse(readFileSync(timings)).durations, 'org.acme.GeneratedTest'));
  if (compare) {
    // Remove one whole method from both the XML and listener evidence.
    // The independent inventory must catch it without the serial baseline.
    const index = bucketOf('org.acme.AlphaTest');
    const cwd = checkout('missing-method');
    const source = join(cwd, 'src/test/java/org/acme/AlphaTest.java');
    writeFileSync(source, `package org.acme; class AlphaTest { @org.junit.jupiter.api.Test void cheap() {} }`);
    const results = join(reports, `test-results-${index}`);
    rmSync(results, { recursive: true });
    execute(cwd, ...worker,
      { ...env, SPLIT_INDEX: String(index), RESULTS_DIR: results }, false);
    await rejectWithoutPublishing(/Missing JUnit execution: .*cheaper/);
  }
}

try {
  if (framework) {
    await exercise(framework, vanilla('test'), 2);
    console.log(`${framework} vanilla Maven parity passed.`);
  } else {
    generateBytecode();
    await exercise('parallel', vanilla('verify'), 2, true);
    const unit = vanilla('test');
    await exercise('warm', unit, 3);
    await exercise('single', unit, 1);
    await exercise('real-failure', vanilla('test', true), 2);
    console.log('Vanilla Maven parity, missing-method and failing-test checks passed.');
  }
} finally {
  rmSync(temp, { recursive: true, force: true });
}
