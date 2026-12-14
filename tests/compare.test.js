import { expect, it } from 'vitest';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compareCases, compareDirectories, measureSpeedup } from '../scripts/compare.js';

const first = { classname: 'ExampleIT$Inputs', name: 'value[1]', outcome: 'passed' };
const second = { ...first, name: 'value[2]', outcome: 'skipped' };

it('accepts identical results in any order, preserving repeated test cases', () => {
  expect(() => compareCases([first, second, first], [first, first, second])).not.toThrow();
  expect(() => compareCases([first, first], [first])).toThrow(/Missing on shards/);
  expect(() => compareCases([first], [first, second])).toThrow(/Extra on shards/);
});

it.each([
  ['class', { classname: 'OtherIT' }],
  ['method', { name: 'value[3]' }],
  ['outcome', { outcome: 'skipped' }],
])('rejects a changed %s even if totals match', (_, change) => {
  expect(() => compareCases([first], [{ ...first, ...change }])).toThrow(/Serial comparison failed/);
});

it('requires actual serial results', () => {
  expect(() => compareCases([], [])).toThrow(/no test cases/);
});

it('lists every discrepancy beyond the first ten', () => {
  const cases = Array.from({ length: 15 }, (_, i) => ({ ...first, name: `case-${i}` }));
  expect(() => compareCases(cases, [])).toThrow(/case-0.*case-14/s);
});

it('compares valid XML and reports bad files on both sides of standalone comparison', ({ onTestFinished }) => {
  const dir = mkdtempSync(join(tmpdir(), 'compare-test-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const serial = join(dir, 'serial');
  const shards = join(dir, 'shards');
  for (const folder of [serial, shards]) {
    mkdirSync(folder);
    copyFileSync(new URL('../fixtures/validation/TEST-org.acme.DisabledTest.xml', import.meta.url), join(folder, 'TEST-valid.xml'));
  }
  expect(compareDirectories(serial, shards)).toBe(4);
  copyFileSync(new URL('../fixtures/validation/TEST-truncated.xml', import.meta.url), join(serial, 'TEST-invalid.xml'));
  copyFileSync(new URL('../fixtures/validation/TEST-counter-only.xml', import.meta.url), join(shards, 'TEST-counts.xml'));
  expect(() => compareDirectories(serial, shards)).toThrow(/TEST-invalid.xml.*Incomplete test cases.*shards/s);
});

it('accounts for staggered starts, including runs slower than serial', () => {
  const shards = [
    { startedAtMs: 3000, elapsedMs: 1000 },
    { startedAtMs: 1000, elapsedMs: 2000 },
    { startedAtMs: 1500, elapsedMs: 2000 },
  ];
  expect(measureSpeedup(6000, shards)).toEqual({ serialMs: 6000, parallelMs: 3000, speedup: 2 });
  expect(measureSpeedup(1500, shards).speedup).toBe(0.5);
});

it('does not publish a speedup for incomplete or invalid timing data', () => {
  expect(() => measureSpeedup(0, [])).toThrow(/timing/);
  expect(() => measureSpeedup(2000, [{ elapsedMs: 800 }])).toThrow(/timing/);
  expect(() => measureSpeedup(2000, [{ startedAtMs: 1000, elapsedMs: 0 }])).toThrow(/timing/);
});
