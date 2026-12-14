import { expect, it } from 'vitest';
import { compareCases, measureSpeedup } from '../scripts/compare.js';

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
