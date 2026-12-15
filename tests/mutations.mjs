// Seed specific false-green regressions in disposable source copies. Require
// the named assertion to fail: a syntax/import error is not a killed mutant.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const mutations = [
  ['split', 'best.tests.push(test);', 'best.tests.push(test, test);', 'preserves exact assignment'],
  ['evidence', '|| node.outcome)', ')', 'duplicate execution'],
  ['evidence', "node.kind === 'generator' && !node.registered", 'false', 'empty factory'],
  ['evidence', 'if (!node.outcome) {', 'if (false) {', 'lost invocation'],
  ['validation', 'record.manifestHash !== manifestHash', 'false', 'stale artifact'],
  ['validation', "env.INPUT_WORKERS_SUCCESS !== 'true'", 'false', 'rejects a failed worker'],
  ['merge', '!mavenErrors.length &&', '', 'nonzero exit'],
  ['merge', '!counters.failures && !counters.errors', 'true', 'always throws and reports failures'],
];

const root = fileURLToPath(new URL('..', import.meta.url));
mkdirSync(join(root, 'target'), { recursive: true });
const cwd = mkdtempSync(join(root, 'target/mutation-'));
const report = join(cwd, 'results.json');
function run() {
  rmSync(report, { force: true });
  const result = spawnSync(process.execPath, [join(root, 'node_modules/vitest/vitest.mjs'),
    'run', '--silent', '--reporter=json', `--outputFile=${report}`], { cwd, encoding: 'utf8' });
  if (result.error) throw result.error;
  const { testResults, numTotalTests } = JSON.parse(readFileSync(report, 'utf8'));
  const failures = testResults.flatMap((suite) => suite.assertionResults)
    .filter((test) => test.status === 'failed').map((test) => test.fullName);
  return { status: result.status, numTotalTests, failures };
}

try {
  for (const path of ['scripts', 'package.json', 'fixtures/validation', 'fixtures/junit-reports',
    'tests/evidence.test.js', 'tests/merge.test.js', 'tests/integrity.test.js']) {
    cpSync(join(root, path), join(cwd, path), { recursive: true });
  }
  const clean = run();
  assert.ok(clean.status === 0 && clean.numTotalTests > 0, `Invalid mutation baseline: ${clean.failures}`);
  for (const [module, before, after, test] of mutations) {
    const file = join(cwd, 'scripts', `${module}.js`);
    const source = readFileSync(file, 'utf8');
    assert.equal(source.split(before).length, 2, `Update mutation target: ${module}: ${before}`);
    writeFileSync(file, source.replace(before, after));
    const result = run();
    writeFileSync(file, source);
    assert.equal(result.numTotalTests, clean.numTotalTests);
    assert.ok(result.status === 1 && result.failures.some((name) => name.includes(test)),
      `Mutation survived or missed "${test}": ${module}: ${before}. Failures: ${result.failures}`);
    console.log(`Caught ${module}: ${test}`);
  }
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
