import { describe, it, expect } from 'vitest';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { aggregateReports, collectReports, parseReport } from '../scripts/junit.js';
import { compareCases } from '../scripts/compare.js';

const fixtures = fileURLToPath(new URL('../fixtures/', import.meta.url));
const reports = join(fixtures, 'junit-reports');
const fixture = (name) => join(fixtures, 'validation', `TEST-${name}.xml`);
const parse = (name) => parseReport(readFileSync(fixture(name), 'utf8'));

describe('parseReport', () => {
  it('reads counters without cases for historical timings', () => {
    const result = parse('counter-only');
    expect(result.durations).toEqual({ 'a.B': 1.25 });
    expect(result.counters).toEqual({ tests: 4, failures: 1, errors: 1, skipped: 1 });
  });

  it('counts cases when suite counters are absent', () => {
    expect(parse('cases-only').counters).toEqual({ tests: 4, failures: 1, errors: 1, skipped: 1 });
  });

  it('preserves empty names on disabled nested classes in Surefire XML', () => {
    const { suites, counters } = parse('org.acme.DisabledTest');
    expect(counters).toEqual({ tests: 4, failures: 0, errors: 0, skipped: 4 });
    expect(suites[0].cases).toEqual(['Delivery', 'StateTransitions', 'Cancellation', 'Retry'].map((nested) => ({
      classname: `org.acme.DisabledTest$${nested}`, name: '', outcome: 'skipped',
    })));
  });

  it('compares repeated empty skips by nested class, outcome and multiplicity', () => {
    const [a, b] = parse('org.acme.DisabledTest').suites[0].cases;
    expect(() => compareCases([a, b, a], [b, a, a])).not.toThrow();
    expect(() => compareCases([a, b, a], [b, a])).toThrow(/Missing on shards \(1\).*Delivery","","skipped"/);
    expect(() => compareCases([a, b, a], [b, a, b])).toThrow(/Extra on shards.*StateTransitions/);
  });

  it.each([
    'empty-passed', 'empty-failed', 'empty-error', 'empty-top-level', 'missing-name', 'blank-name', 'empty-classname',
  ])('rejects invalid testcase identity in %s', (name) => {
    expect(() => parse(name)).toThrow('Invalid JUnit testcase');
  });

  it('rejects malformed XML', () => {
    expect(() => parse('truncated')).toThrow();
  });

  it('does not count a flaky pass as a clean execution', () => {
    expect(() => parse('flaky')).toThrow(/flakyFailure.*RetryTest#eventuallyPasses/);
  });

  it('parses failures and errors', () => {
    const xml = readFileSync(join(reports, 'TEST-org.example.FailingTest.xml'), 'utf8');
    const result = parseReport(xml);
    expect(result.counters).toEqual({ tests: 3, failures: 1, errors: 1, skipped: 0 });
    expect(result.durations['org.example.FailingTest']).toBeCloseTo(2.103, 3);
    const [passed, failed, error] = result.suites[0].cases;
    expect(passed).not.toHaveProperty('message');
    expect(failed).toMatchObject({
      type: 'org.opentest4j.AssertionFailedError',
      message: 'expected: <true> but was: <false>',
      location: 'FailingTest.java:42',
    });
    expect(error).toMatchObject({ type: 'java.lang.RuntimeException', message: 'boom', location: 'FailingTest.java:58' });
  });

  it('falls back to multiline CDATA and prefers an explicit message over the exception body', () => {
    const [failed, error] = parse('assertions').suites[0].cases;
    expect(failed.message).toBe('Expected: <ready> & available\n     but: was <pending>');
    expect(failed.location).toBe('AlphaTest.java:19');
    expect(error.message).toBe('bad </td> | <script> & input\ntry again');
  });

  it('finds the exception, nested test frame and deepest cause without retaining the trace', () => {
    const [wrapped, empty] = parse('org.acme.ExceptionTest').suites[0].cases;
    expect(wrapped).toEqual({
      classname: 'org.acme.ExceptionTest$Client', name: 'connect', outcome: 'errors',
      type: 'java.util.concurrent.CompletionException', message: 'Client initialization failed',
      cause: 'java.net.SocketTimeoutException: Read timed out', location: 'ExceptionTest.java:47',
    });
    expect(empty.type).toBe('java.lang.NullPointerException');
    expect(empty).not.toHaveProperty('message');
  });

  it('parses named skipped tests', () => {
    const xml = readFileSync(join(reports, 'TEST-org.example.SkippedTest.xml'), 'utf8');
    expect(parseReport(xml).counters).toEqual({ tests: 2, failures: 0, errors: 0, skipped: 2 });
  });
});

describe('aggregateReports', () => {
  it('walks every TEST-*.xml under the directory tree', () => {
    const result = aggregateReports(reports);
    expect(result.files).toBeGreaterThanOrEqual(10);
    expect(result.counters.tests).toBeGreaterThanOrEqual(result.files);
    expect(Object.keys(result.durations).length).toBe(result.files);
  });

  it('collects every readable report and identifies each bad file across shard directories', ({ onTestFinished }) => {
    const dir = mkdtempSync(join(tmpdir(), 'junit-test-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    for (const [index, name] of ['org.acme.AlphaTest', 'org.acme.BetaTest'].entries()) {
      const shard = join(dir, `shard-${index}`);
      mkdirSync(shard);
      copyFileSync(fixture(name), join(shard, `TEST-${name}.xml`));
      copyFileSync(fixture('truncated'), join(shard, `TEST-invalid-${index}.xml`));
    }
    const result = collectReports(dir);
    expect(result.files).toBe(2);
    expect(result.durations).toEqual({ 'org.acme.AlphaTest': 0.077, 'org.acme.BetaTest': 0.327 });
    expect(result.counters.tests).toBe(3);
    expect(result.issues).toHaveLength(2);
    for (const index of [0, 1]) {
      expect(() => aggregateReports(dir)).toThrow(`invalid-${index}.xml`);
    }
  });

  it('returns empty results for an absent directory', () => {
    expect(aggregateReports(join(fixtures, 'absent')).files).toBe(0);
  });
});
