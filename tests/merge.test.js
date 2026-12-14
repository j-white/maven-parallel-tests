import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  parseReport,
  validateResults,
  validateManifest,
  aggregateReports,
  mergeDurations,
  loadPreviousDurations,
  writeDurations,
  main,
} from '../scripts/merge.js';

const REPO_ROOT = new URL('..', import.meta.url).pathname;
const FIXTURE_REPORTS = join(REPO_ROOT, 'fixtures/junit-reports');

let tmp;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'merge-test-'));
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe('parseReport', () => {
  it('extracts duration and counters from suite-level attributes', () => {
    const xml = `<testsuite name="a.B" time="1.25" tests="4" failures="1" errors="1" skipped="1"/>`;
    const r = parseReport(xml);
    expect(r.durations).toEqual({ 'a.B': 1.25 });
    expect(r.counters).toEqual({ tests: 4, failures: 1, errors: 1, skipped: 1 });
  });

  it('falls back to walking testcases when suite attrs missing', () => {
    const xml = `<testsuite name="a.B" time="3">
      <testcase name="ok" classname="a.B" time="1"/>
      <testcase name="bad" classname="a.B" time="1"><failure message="x"/></testcase>
      <testcase name="boom" classname="a.B" time="0.5"><error message="x"/></testcase>
      <testcase name="skip" classname="a.B" time="0.5"><skipped/></testcase>
    </testsuite>`;
    const r = parseReport(xml);
    expect(r.counters.tests).toBe(4);
    expect(r.counters.failures).toBe(1);
    expect(r.counters.errors).toBe(1);
    expect(r.counters.skipped).toBe(1);
  });

  it('rejects malformed XML', () => {
    expect(() => parseReport('<<<')).toThrow();
  });

  it('parses the failing-test fixture with correct counters', () => {
    const xml = readFileSync(join(FIXTURE_REPORTS, 'TEST-org.example.FailingTest.xml'), 'utf8');
    const r = parseReport(xml);
    expect(r.counters).toEqual({ tests: 3, failures: 1, errors: 1, skipped: 0 });
    expect(r.durations['org.example.FailingTest']).toBeCloseTo(2.103, 3);
  });

  it('parses the skipped-test fixture', () => {
    const xml = readFileSync(join(FIXTURE_REPORTS, 'TEST-org.example.SkippedTest.xml'), 'utf8');
    const r = parseReport(xml);
    expect(r.counters).toEqual({ tests: 2, failures: 0, errors: 0, skipped: 2 });
  });
});

describe('aggregateReports', () => {
  it('walks every TEST-*.xml under the directory tree', () => {
    const r = aggregateReports(FIXTURE_REPORTS);
    expect(r.files).toBeGreaterThanOrEqual(10);
    expect(r.counters.tests).toBeGreaterThanOrEqual(r.files);
    expect(Object.keys(r.durations).length).toBe(r.files);
  });

  it('merges sharded subdirectories (as emitted by download-artifact merge-multiple)', () => {
    mkdirSync(join(tmp, 'shard-0'), { recursive: true });
    mkdirSync(join(tmp, 'shard-1'), { recursive: true });
    writeFileSync(
      join(tmp, 'shard-0', 'TEST-a.A.xml'),
      `<testsuite name="a.A" time="1" tests="1" failures="0" errors="0" skipped="0"/>`,
    );
    writeFileSync(
      join(tmp, 'shard-1', 'TEST-a.B.xml'),
      `<testsuite name="a.B" time="2" tests="2" failures="1" errors="0" skipped="0"/>`,
    );
    const r = aggregateReports(tmp);
    expect(r.files).toBe(2);
    expect(r.durations).toEqual({ 'a.A': 1, 'a.B': 2 });
    expect(r.counters.tests).toBe(3);
    expect(r.counters.failures).toBe(1);
  });

  it('returns empty result when dir does not exist', () => {
    const r = aggregateReports(join(tmp, 'nope'));
    expect(r.files).toBe(0);
    expect(r.counters.tests).toBe(0);
  });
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
  return { run, reports, manifest, output, github, summary, report, shard };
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
});

describe('optional serial baseline', () => {
  function createBaseline(ctx) {
    const dir = join(tmp, 'baseline-serial');
    mkdirSync(dir);
    writeFileSync(join(dir, 'execution.json'), JSON.stringify({ index: 'serial', exitCode: 0, elapsedMs: 2500 }));
    copyFileSync(ctx.report(0, alpha), join(dir, 'TEST-alpha.xml'));
    copyFileSync(ctx.report(1, beta), join(dir, 'TEST-beta.xml'));
    return dir;
  }

  it('checks parity before saving history and counts only shard results', async () => {
    const ctx = createRun();
    const result = await ctx.run({ INPUT_SERIAL_DIR: createBaseline(ctx) });
    expect(result).toMatchObject({ total: 3, passed: 3, files: 2, speedup: 2.5, success: true });
    expect(readFileSync(ctx.github, 'utf8')).toContain('speedup=2.5');
    const summary = readFileSync(ctx.summary, 'utf8');
    expect(summary).toContain('Serial comparison passed');
    expect(summary).toContain('2.50×');
    expect(summary).not.toContain('Estimated test speedup');
    expect(loadPreviousDurations(ctx.output)).toEqual({ [alpha]: 0.077, [beta]: 0.327 });
  });

  it.each([
    ['missing case', (dir) => rmSync(join(dir, 'TEST-beta.xml')), /Extra on shards/],
    ['extra case', (dir) => copyFileSync(join(dir, 'TEST-beta.xml'), join(dir, 'TEST-copy.xml')), /Missing on shards/],
    ['interruption', (dir) => rmSync(join(dir, 'execution.json')), /completion record/],
    ['Maven failure', (dir) => writeFileSync(join(dir, 'execution.json'),
      JSON.stringify({ index: 'serial', exitCode: 1, elapsedMs: 2500 })), /Serial Maven run failed/],
    ['invalid XML', (dir) => copyFileSync(join(validation, 'TEST-truncated.xml'), join(dir, 'TEST-bad.xml')), /Unreadable/],
  ])('rejects %s without changing the timing cache', async (_, change, message) => {
    const ctx = createRun();
    const dir = createBaseline(ctx);
    change(dir);
    writeFileSync(ctx.output, 'unchanged');
    await expect(ctx.run({ INPUT_SERIAL_DIR: dir, INPUT_FAIL_ON_FAILURE: 'false' })).rejects.toThrow(message);
    expect(readFileSync(ctx.output, 'utf8')).toBe('unchanged');
    expect(readFileSync(ctx.summary, 'utf8')).toContain('Serial comparison failed');
  });
});
