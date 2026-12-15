import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, copyFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  validateResults,
  validateManifest,
  mergeDurations,
  loadPreviousDurations,
  writeDurations,
  main,
} from '../scripts/merge.js';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const FIXTURE_REPORTS = join(REPO_ROOT, 'fixtures/junit-reports');

let tmp;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'merge-test-'));
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe('mergeDurations', () => {
  it('smooths changes, seeds new classes and discards deleted classes', () => {
    const prev = { 'a.A': 5, 'a.Deleted': 7 };
    const fresh = { 'a.A': 3, 'a.New': 2 };
    expect(mergeDurations(prev, fresh)).toEqual({
      'a.A': 4.5,
      'a.New': 2,
    });
  });

  it('limits the effect of one slow JVM startup', () => {
    expect(mergeDurations({ A: 2 }, { A: 180, B: 1e100 })).toEqual({ A: 3 });
  });

  it('ignores non-positive or non-finite fresh values', () => {
    const prev = { 'a.A': 5 };
    const fresh = { 'a.A': 0, 'a.B': NaN, 'a.C': -1, 'a.D': 1 };
    expect(mergeDurations(prev, fresh)).toEqual({ 'a.A': 5, 'a.D': 1 });
  });
});

describe('loadPreviousDurations', () => {
  it('reads either wrapped or flat shapes', () => {
    const wrapped = join(tmp, 'wrapped.json');
    writeFileSync(wrapped, JSON.stringify({ generatedAt: 'x', durations: { 'a.B': 1 } }));
    expect(loadPreviousDurations(wrapped)).toEqual({ 'a.B': 1 });
    const flat = join(tmp, 'flat.json');
    writeFileSync(flat, JSON.stringify({ 'a.B': 2 }));
    expect(loadPreviousDurations(flat)).toEqual({ 'a.B': 2 });
  });

  it('returns {} for missing files', () => {
    expect(loadPreviousDurations(join(tmp, 'nope.json'))).toEqual({});
  });
});

describe('writeDurations', () => {
  it('writes wrapped payload with generatedAt, classCount, durations', () => {
    const out = join(tmp, 'd.json');
    writeDurations(out, { 'a.B': 1.5 });
    const parsed = JSON.parse(readFileSync(out, 'utf8'));
    expect(parsed.classCount).toBe(1);
    expect(parsed.durations).toEqual({ 'a.B': 1.5 });
    expect(parsed.generatedAt).toMatch(/^\d{4}-/);
  });

  it('creates parent directories', () => {
    const out = join(tmp, 'nested/d.json');
    writeDurations(out, { 'a.B': 1 });
    expect(JSON.parse(readFileSync(out, 'utf8')).classCount).toBe(1);
  });
});

const validation = join(REPO_ROOT, 'fixtures/validation');
const alpha = 'org.acme.AlphaTest';
const beta = 'org.acme.BetaTest';
const helper = 'org.acme.TestClientFactory';

function createRun(groups = [[alpha], [beta]]) {
  const reports = join(tmp, 'reports');
  const manifest = {
    splitTotal: groups.length,
    totalTests: groups.flat().length,
    buckets: groups.map((names, index) => ({
      index,
      totalDuration: names.length,
      testCount: names.length,
      tests: names.map((classname) => ({
        classname, duration: 1, isNew: true,
        provider: classname.endsWith('IT') ? 'failsafe' : 'surefire',
      })),
    })),
  };
  const shard = (index) => join(reports, `test-results-${index}`);
  const report = (index, classname) => join(shard(index),
    classname.endsWith('IT') ? 'failsafe-reports' : 'surefire-reports', `TEST-${classname}.xml`);
  for (const bucket of manifest.buckets) {
    mkdirSync(shard(bucket.index), { recursive: true });
    writeFileSync(join(shard(bucket.index), 'execution.json'),
      JSON.stringify({ index: bucket.index, exitCode: 0, startedAtMs: 1000 + bucket.index * 100, elapsedMs: 900 }));
    for (const { classname, provider } of bucket.tests) {
      mkdirSync(join(shard(bucket.index), `${provider}-reports`), { recursive: true });
      const source = classname.startsWith('org.example.') ? FIXTURE_REPORTS : validation;
      copyFileSync(join(source, `TEST-${classname}.xml`), report(bucket.index, classname));
    }
  }
  const manifestFile = join(tmp, 'manifest.json');
  const output = join(tmp, 'durations.json');
  const github = join(tmp, 'github-output');
  const summary = join(tmp, 'summary');
  function run(env = {}) {
    writeFileSync(manifestFile, JSON.stringify(manifest));
    return main([`--manifest=${manifestFile}`, `--reports-dir=${reports}`, `--durations-output=${output}`],
      { GITHUB_OUTPUT: github, GITHUB_STEP_SUMMARY: summary, ...env });
  }
  function addCandidate(classname, index = 0, provider = 'surefire') {
    const bucket = manifest.buckets[index];
    bucket.tests.push({ classname, isNew: true, duration: 1, provider });
    bucket.testCount++;
    bucket.totalDuration++;
    manifest.totalTests++;
  }
  function discovery(evidence, index = 0) {
    writeFileSync(join(shard(index), 'discovery.json'), JSON.stringify(evidence));
  }
  return { run, reports, manifest, output, github, summary, report, shard, addCandidate, discovery };
}

describe('manifest and execution validation', () => {
  it('counts nested, repeated and disabled cases, including Maven zero-count parent suites', async () => {
    const { run, output, github, summary } = createRun([
      [alpha, 'org.example.SkippedTest'], ['org.acme.ExampleIT', 'org.acme.OuterTest'],
    ]);
    const result = await run();
    expect(result).toMatchObject({ total: 10, passed: 7, skipped: 3, success: true });
    expect(readFileSync(github, 'utf8')).toContain('passed=7');
    expect(readFileSync(summary, 'utf8')).toContain('Coverage validated');
    expect(readFileSync(summary, 'utf8')).toContain('Estimated test speedup');
    expect(readFileSync(summary, 'utf8')).not.toContain('### Test failures');
    expect(loadPreviousDurations(output)).toMatchObject({ 'org.acme.OuterTest': 1, 'org.acme.ExampleIT': 0.078 });
    expect(Object.keys(loadPreviousDurations(output))).toHaveLength(4);
  });

  it('uses the split snapshot for rolling timings', async () => {
    const { run, manifest, output } = createRun([[alpha]]);
    manifest.buckets[0].tests[0].isNew = false;
    await run();
    expect(loadPreviousDurations(output)[alpha]).toBeCloseTo(0.75 + 0.25 * 0.077);
  });

  it('rejects inconsistent and duplicate assignments', () => {
    const { manifest } = createRun();
    manifest.buckets[1].tests[0].classname = alpha;
    expect(() => validateManifest(manifest)).toThrow(/duplicate assignment/);
    expect(() => validateManifest({ buckets: [], splitTotal: 0 })).toThrow(/manifest/);
  });

  it('keeps duplicate filenames on separate shards visible', () => {
    const { manifest, reports, report } = createRun();
    copyFileSync(report(0, alpha), report(1, alpha));
    expect(() => validateResults(manifest, reports)).toThrow(/Duplicate test suite/);
  });

  it('accepts a single artifact extracted directly into the download directory', () => {
    const ctx = createRun([[alpha, 'org.acme.ExampleIT']]);
    ctx.addCandidate(helper);
    ctx.discovery({ [helper]: false });
    const result = validateResults(ctx.manifest, ctx.shard(0));
    expect(result.counters.tests).toBe(6);
    expect(result.shards.map((s) => s.index)).toEqual([0]);
    expect(result.excluded.get(helper)).toBe('JUnit Platform');
  });

  it('uses the actual index when only one of multiple shards was uploaded', () => {
    const ctx = createRun([[alpha], ['org.example.FailingTest']]);
    expect(() => validateResults(ctx.manifest, ctx.shard(1)))
      .toThrow(/Shard 1 - Failure in org.example.FailingTest#failsAssertion.*Missing results artifact for shard 0/s);
  });

  it('rejects a flat artifact with an unknown index or mixed artifact layouts', () => {
    const ctx = createRun([[alpha]]);
    mkdirSync(join(ctx.shard(0), 'test-results-0'));
    expect(() => validateResults(ctx.manifest, ctx.shard(0))).toThrow('Unexpected entry in single shard artifact');
    writeFileSync(join(ctx.shard(0), 'execution.json'), JSON.stringify({ index: 'serial', exitCode: 0, elapsedMs: 100 }));
    expect(() => validateResults(ctx.manifest, ctx.shard(0))).toThrow('Invalid single shard completion record');
  });

  it('rejects repeated suites within one shard', async () => {
    const { run, report } = createRun();
    copyFileSync(report(0, alpha), report(0, 'copy'));
    await expect(run()).rejects.toThrow(/Duplicate/);
  });

  it('rejects a nested invocation reported in both parent and child suites', async () => {
    const { run, shard } = createRun([['org.acme.ExampleIT']]);
    copyFileSync(join(validation, 'TEST-duplicate-nested.xml'),
      join(shard(0), 'failsafe-reports/TEST-duplicate-nested.xml'));
    await expect(run()).rejects.toThrow(/Duplicate test case/);
  });

  it('rejects swapped assignments even with the same total', async () => {
    const { run, manifest } = createRun();
    const [a, b] = manifest.buckets;
    [a.tests, b.tests] = [b.tests, a.tests];
    await expect(run()).rejects.toThrow(/wrong shard/);
  });

  it('rejects a class silently missed by Maven', async () => {
    const { run, report } = createRun([[alpha, beta]]);
    rmSync(report(0, alpha));
    await expect(run()).rejects.toThrow(/missing test classes: org.acme.AlphaTest/);
  });

  it('counts all four disabled nested cases as coverage for the assigned outer class', async () => {
    const ctx = createRun([['org.acme.DisabledTest']]);
    expect(await ctx.run()).toMatchObject({ total: 4, skipped: 4, passed: 0, success: true });
  });

  it('requires evidence before excluding a filename match, even for Test* helpers', async () => {
    const ctx = createRun();
    ctx.addCandidate(helper);
    await expect(ctx.run()).rejects.toThrow(helper);
    ctx.discovery({ [helper]: false });
    expect(await ctx.run()).toMatchObject({ success: true, total: 3 });
    expect(loadPreviousDurations(ctx.output)).toEqual({ [alpha]: 0.077, [beta]: 0.327 });
    expect(readFileSync(ctx.summary, 'utf8')).toContain(`\`${helper}\` (JUnit Platform)`);
  });

  it.each([{ [beta]: false }, { [helper]: 'false' }, [], null])('rejects invalid or foreign evidence %j', async (evidence) => {
    const ctx = createRun();
    ctx.addCandidate(helper);
    ctx.discovery(evidence);
    await expect(ctx.run()).rejects.toThrow(/Invalid discovery evidence/);
    expect(loadPreviousDurations(ctx.output)).toEqual({});
  });

  it('never exempts an empty shard or a suite without test cases', async () => {
    const ctx = createRun();
    copyFileSync(join(validation, 'TEST-empty.xml'), ctx.report(0, alpha));
    ctx.discovery({ [alpha]: false });
    await expect(ctx.run()).rejects.toThrow(/no test results.*missing test classes: org.acme.AlphaTest/s);
  });

  it.each([
    ['artifact', ({ shard }) => rmSync(shard(1), { recursive: true }), /Missing results artifact/],
    ['empty shard', ({ report }) => rmSync(report(1, beta)), /no test results/],
    ['interruption', ({ shard }) => rmSync(join(shard(0), 'execution.json')), /completion record/],
    ['nonzero exit', ({ shard }) => writeFileSync(join(shard(1), 'execution.json'),
      JSON.stringify({ index: 1, elapsedMs: 100, exitCode: 1 })), /Maven failed/],
    ['wrong provider', ({ manifest }) => { manifest.buckets[0].tests[0].provider = 'failsafe'; }, /plugin/],
    ['invalid encoding', ({ report }) => writeFileSync(report(0, alpha), Buffer.from([255])), /Unreadable/],
  ])('rejects %s without touching history', async (_, change, message) => {
    const ctx = createRun();
    writeFileSync(ctx.output, 'old timings');
    change(ctx);
    await expect(ctx.run({ INPUT_FAIL_ON_FAILURE: 'false' })).rejects.toThrow(message);
    expect(readFileSync(ctx.output, 'utf8')).toBe('old timings');
  });

  it.each([
    ['truncated', /Unreadable/], ['empty', /no test results/], ['partial', /Inconsistent/],
    ['wrong-class', /Unexpected test case/], ['hidden-failure', /failed or errored/],
  ])('rejects %s XML', async (fixture, message) => {
    const { run, report, output } = createRun();
    copyFileSync(join(validation, `TEST-${fixture}.xml`), report(0, alpha));
    await expect(run()).rejects.toThrow(message);
    expect(loadPreviousDurations(output)).toEqual({});
  });

  it('exposes failures and errors but never saves them, even in reporting-only mode', async () => {
    const { run, github, output } = createRun([['org.example.FailingTest']]);
    await expect(run()).rejects.toThrow(/failed or errored/);
    const result = await run({ INPUT_FAIL_ON_FAILURE: 'false' });
    expect(result).toMatchObject({ total: 3, failed: 1, errors: 1, success: false });
    expect(readFileSync(github, 'utf8')).toContain('success=false');
    expect(loadPreviousDurations(output)).toEqual({});
  });

  it.each(['true', 'false'])('puts actionable failures before counts with fail-on-failure=%s', async (fail) => {
    const ctx = createRun([[alpha], ['org.example.FailingTest', 'org.acme.ExceptionTest']]);
    const run = ctx.run({ INPUT_FAIL_ON_FAILURE: fail });
    if (fail === 'true') await expect(run).rejects.toThrow('Tests failed or errored');
    else await expect(run).resolves.toMatchObject({ success: false, failed: 1, errors: 3 });
    const summary = readFileSync(ctx.summary, 'utf8');
    const [failures, counts] = summary.split('### Aggregated test results');
    expect(failures).toMatch(/^### Test failures/);
    expect(failures).toContain('Shard 1');
    expect(failures).toContain('org.example.FailingTest#failsAssertion');
    expect(failures).toContain('FailingTest.java:42');
    expect(failures).toContain('org.opentest4j.AssertionFailedError');
    expect(failures).toContain('expected: &lt;true&gt; but was: &lt;false&gt;');
    expect(failures).toContain('java.lang.RuntimeException');
    expect(failures).toContain('boom');
    expect(failures).toContain('java.util.concurrent.CompletionException');
    expect(failures).toContain('java.net.SocketTimeoutException: Read timed out');
    expect(failures).toContain('java.lang.NullPointerException');
    expect(failures).not.toMatch(/CompletableFuture|Transport.java|#passes|Shard 0/);
    expect(counts).toContain('1 failed · 3 errors');
    expect(counts).not.toContain('AssertionFailedError');
    expect(loadPreviousDurations(ctx.output)).toEqual({});
  });

  it('identifies the failed method even when JUnit provides no exception details', async () => {
    const ctx = createRun();
    copyFileSync(join(validation, 'TEST-hidden-failure.xml'), ctx.report(0, alpha));
    await expect(ctx.run()).rejects.toThrow('Tests failed');
    expect(readFileSync(ctx.summary, 'utf8')).toMatch(/AlphaTest#cheap.*No exception details/);
  });
});

describe('optional serial baseline', () => {
  function createBaseline(classes = [alpha, beta]) {
    const dir = join(tmp, 'baseline-serial');
    mkdirSync(dir);
    writeFileSync(join(dir, 'execution.json'), JSON.stringify({ index: 'serial', exitCode: 0, elapsedMs: 2500 }));
    for (const name of classes) {
      const file = `TEST-${name}.xml`;
      copyFileSync(join(validation, file), join(dir, file));
    }
    return dir;
  }

  it('checks parity before saving history and counts only shard results', async () => {
    const ctx = createRun();
    const result = await ctx.run({ INPUT_SERIAL_DIR: createBaseline() });
    expect(result).toMatchObject({ total: 3, passed: 3, files: 2, speedup: 2.5, success: true });
    expect(readFileSync(ctx.github, 'utf8')).toContain('speedup=2.5');
    const summary = readFileSync(ctx.summary, 'utf8');
    expect(summary).toContain('Serial comparison passed');
    expect(summary).toContain('2.50×');
    expect(summary).not.toContain('Estimated test speedup');
    expect(loadPreviousDurations(ctx.output)).toEqual({ [alpha]: 0.077, [beta]: 0.327 });
  });

  it('distinguishes serial-only failures from the parity diagnostics and escapes report content', async () => {
    const ctx = createRun();
    const dir = createBaseline();
    copyFileSync(join(validation, 'TEST-assertions.xml'), join(dir, 'TEST-org.acme.AlphaTest.xml'));
    await expect(ctx.run({ INPUT_SERIAL_DIR: dir })).rejects.toThrow('Serial comparison failed');
    const [failures, differences] = readFileSync(ctx.summary, 'utf8').split('### Serial comparison failed');
    expect(failures).toMatch(/^### Test failures/);
    expect(failures).toContain('Serial baseline');
    expect(failures).toContain('Expected: &lt;ready&gt; &amp; available<br>');
    expect(failures).toContain('bad &lt;/td&gt; | &lt;script&gt; &amp; input<br>try again');
    expect(failures).not.toMatch(/Shard 0|<script>|unused exception body|Missing on shards/);
    expect(differences).toContain('Missing on shards');
    expect(differences).not.toContain('IllegalArgumentException');
  });

  it('uses a clean serial run to identify unmatched helpers without discovery support', async () => {
    const ctx = createRun();
    ctx.addCandidate(helper);
    const result = await ctx.run({ INPUT_SERIAL_DIR: createBaseline() });
    expect(result).toMatchObject({ total: 3, success: true });
    expect(readFileSync(ctx.summary, 'utf8')).toContain(`\`${helper}\` (serial baseline)`);
    expect(loadPreviousDurations(ctx.output)).toEqual({ [alpha]: 0.077, [beta]: 0.327 });
  });

  it('requires a discovered class even when it is missing from both runs', async () => {
    const ctx = createRun();
    ctx.addCandidate(helper);
    ctx.discovery({ [helper]: true });
    await expect(ctx.run({ INPUT_SERIAL_DIR: createBaseline() })).rejects.toThrow(helper);
  });

  it('validates the serial suite owner even when the case identities match', async () => {
    const ctx = createRun();
    const dir = createBaseline([alpha]);
    copyFileSync(join(validation, 'TEST-wrong-class.xml'), join(dir, 'TEST-org.acme.BetaTest.xml'));
    await expect(ctx.run({ INPUT_SERIAL_DIR: dir })).rejects.toThrow(/Unexpected test case org.acme.BetaTest/);
  });

  it('never uses a Surefire-only baseline to excuse missing Failsafe reports', async () => {
    const ctx = createRun();
    ctx.addCandidate('org.acme.ExampleIT', 0, 'failsafe');
    await expect(ctx.run({ INPUT_SERIAL_DIR: createBaseline() })).rejects.toThrow('missing test classes: org.acme.ExampleIT');
  });

  it('keeps missing candidates fatal if the baseline did not complete successfully', async () => {
    const ctx = createRun();
    ctx.addCandidate(helper);
    const dir = createBaseline();
    writeFileSync(join(dir, 'execution.json'), JSON.stringify({ index: 'serial', exitCode: 1, elapsedMs: 900 }));
    await expect(ctx.run({ INPUT_SERIAL_DIR: dir })).rejects.toThrow(helper);
  });

  it('does not let negative discovery override actual serial cases', async () => {
    const ctx = createRun([[alpha, 'org.acme.DisabledTest'], [beta]]);
    const dir = createBaseline([alpha, beta, 'org.acme.DisabledTest']);
    rmSync(ctx.report(0, alpha));
    ctx.discovery({ [alpha]: false });
    await expect(ctx.run({ INPUT_SERIAL_DIR: dir })).rejects.toThrow(/missing test classes: org.acme.AlphaTest.*Missing on shards/s);
  });

  it('reports independent problems in both runs together and leaves timing history untouched', async () => {
    const ctx = createRun([[alpha, 'org.example.FailingTest'], [beta]]);
    const dir = createBaseline();
    ctx.addCandidate(helper);
    rmSync(join(ctx.shard(0), 'execution.json'));
    writeFileSync(join(ctx.shard(1), 'execution.json'), JSON.stringify({ index: 1, elapsedMs: 20, exitCode: 2 }));
    copyFileSync(join(validation, 'TEST-truncated.xml'), ctx.report(0, alpha));
    copyFileSync(join(validation, 'TEST-partial.xml'), ctx.report(1, beta));
    copyFileSync(join(validation, 'TEST-empty-passed.xml'), join(dir, 'TEST-invalid.xml'));
    writeFileSync(ctx.output, 'unchanged');
    const error = await ctx.run({ INPUT_SERIAL_DIR: dir }).catch((error) => error);
    const summary = readFileSync(ctx.summary, 'utf8');
    expect(summary).toMatch(/^### Test failures.*AssertionFailedError.*### Test coverage validation failed.*### Serial comparison failed/s);
    expect(summary.match(/FailingTest#failsAssertion/g)).toHaveLength(1);
    for (const issue of [
      'completion record', 'Maven failed on shard 1', 'TEST-org.acme.AlphaTest.xml', 'TEST-org.acme.BetaTest.xml',
      'Invalid JUnit testcase', 'TEST-invalid.xml', helper, 'Missing on shards', 'Extra on shards',
      'FailingTest#failsAssertion', 'FailingTest#throwsException',
    ]) {
      expect(error.message).toContain(issue);
      expect(summary).toContain(issue);
    }
    expect(readFileSync(ctx.output, 'utf8')).toBe('unchanged');
  });

  it.each([
    ['missing case', (dir) => rmSync(join(dir, 'TEST-org.acme.BetaTest.xml')), /Extra on shards/],
    ['extra case', (dir) => copyFileSync(join(dir, 'TEST-org.acme.BetaTest.xml'), join(dir, 'TEST-copy.xml')), /Missing on shards/],
    ['interruption', (dir) => rmSync(join(dir, 'execution.json')), /completion record/],
    ['Maven failure', (dir) => writeFileSync(join(dir, 'execution.json'),
      JSON.stringify({ index: 'serial', exitCode: 1, elapsedMs: 2500 })), /Serial Maven run failed/],
    ['invalid XML', (dir) => copyFileSync(join(validation, 'TEST-truncated.xml'), join(dir, 'TEST-bad.xml')), /Unreadable/],
  ])('rejects %s without changing the timing cache', async (_, change, message) => {
    const ctx = createRun();
    const dir = createBaseline();
    change(dir);
    writeFileSync(ctx.output, 'unchanged');
    await expect(ctx.run({ INPUT_SERIAL_DIR: dir, INPUT_FAIL_ON_FAILURE: 'false' })).rejects.toThrow(message);
    expect(readFileSync(ctx.output, 'utf8')).toBe('unchanged');
    expect(readFileSync(ctx.summary, 'utf8')).toContain('Serial comparison failed');
  });
});
