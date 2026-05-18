import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  parseReport,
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

  it('returns empty result on malformed XML', () => {
    const r = parseReport('<<<');
    expect(r.durations).toEqual({});
    expect(r.counters).toEqual({ tests: 0, failures: 0, errors: 0, skipped: 0 });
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
  it('latest run wins per classname; orphans preserved', () => {
    const prev = { 'a.A': 5, 'a.Deleted': 7 };
    const fresh = { 'a.A': 3, 'a.New': 2 };
    expect(mergeDurations(prev, fresh)).toEqual({
      'a.A': 3,
      'a.Deleted': 7,
      'a.New': 2,
    });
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

describe('main (CLI integration)', () => {
  it('writes GITHUB_OUTPUT counters and merged durations file', async () => {
    const reportsDir = join(tmp, 'reports');
    mkdirSync(reportsDir);
    writeFileSync(
      join(reportsDir, 'TEST-a.A.xml'),
      `<testsuite name="a.A" time="1.5" tests="3" failures="1" errors="0" skipped="0"/>`,
    );
    const outPath = join(tmp, 'durations.json');
    const ghOut = join(tmp, 'gh-output');
    writeFileSync(ghOut, '');
    const summary = await main(
      [`--reports-dir=${reportsDir}`, `--durations-output=${outPath}`],
      { GITHUB_OUTPUT: ghOut },
    );
    expect(summary.total).toBe(3);
    expect(summary.failed).toBe(1);
    expect(summary.passed).toBe(2);
    expect(summary.mergedClasses).toBe(1);

    const gh = readFileSync(ghOut, 'utf8');
    expect(gh).toMatch(/^total=3$/m);
    expect(gh).toMatch(/^passed=2$/m);
    expect(gh).toMatch(/^failed=1$/m);

    const wrote = JSON.parse(readFileSync(outPath, 'utf8'));
    expect(wrote.durations).toEqual({ 'a.A': 1.5 });
  });

  it('merges in a previously cached durations file', async () => {
    const reportsDir = join(tmp, 'reports');
    mkdirSync(reportsDir);
    writeFileSync(
      join(reportsDir, 'TEST-a.A.xml'),
      `<testsuite name="a.A" time="10" tests="1" failures="0" errors="0" skipped="0"/>`,
    );
    const prev = join(tmp, 'prev.json');
    writeFileSync(prev, JSON.stringify({ durations: { 'a.A': 5, 'a.Untouched': 99 } }));
    const outPath = join(tmp, 'durations.json');
    await main(
      [
        `--reports-dir=${reportsDir}`,
        `--previous-durations=${prev}`,
        `--durations-output=${outPath}`,
      ],
      {},
    );
    const wrote = JSON.parse(readFileSync(outPath, 'utf8'));
    expect(wrote.durations).toEqual({ 'a.A': 10, 'a.Untouched': 99 });
  });
});
