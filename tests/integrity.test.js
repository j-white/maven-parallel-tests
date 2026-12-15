import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { validateEvidence } from '../scripts/evidence.js';
import { binPack, reconcile } from '../scripts/split.js';

// Every case is reproducible with MPT_SEED=<seed> npm test. Interleave
// independent siblings without changing the order within an invocation.
const seed = Number(process.env.MPT_SEED ?? 739391);
if (!Number.isSafeInteger(seed)) throw new Error('Expected integer MPT_SEED');
function random() {
  let state = seed;
  return (limit) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor(state / 2 ** 32 * limit);
  };
}

it(`preserves exact assignment under timing and shard changes (seed ${seed})`, () => {
  const next = random();
  for (let run = 0; run < 200; run++) {
    const tests = Array.from({ length: 1 + next(60) }, (_, i) => ({ classname: `Example${i}Test` }));
    const history = { RemovedTest: 100 };
    for (const { classname } of tests) {
      history[classname] = [NaN, 0, -1, Infinity, next(5000) / 100, 1][next(6)];
    }
    for (const count of [1, 1 + next(12), tests.length + 1]) {
      const buckets = binPack(reconcile(tests, history), count);
      expect(buckets).toHaveLength(Math.min(count, tests.length));
      expect(buckets.every((b) => b.tests.length > 0)).toBe(true);
      expect(buckets.flatMap((b) => b.tests.map((t) => t.classname)).sort())
        .toEqual(tests.map((t) => t.classname).sort());
    }
  }
});

it(`requires complete interleaved invocations (seed ${seed})`, ({ onTestFinished }) => {
  const next = random();
  const dir = mkdtempSync(join(tmpdir(), 'event-order-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'events'));
  const classname = 'ExampleTest';
  const tests = [{ classname, nodes: [
    { id: 'c', kind: 'container', parent: '', disabled: false },
    { id: 'g', kind: 'generator', parent: 'c', disabled: false },
  ] }];
  const root = 'jupiter\tengine\t\t';
  const owner = `c\tcontainer\t\t${classname}`;
  const generator = `g\tgenerator\tc\t${classname}`;
  for (let run = 0; run < 60; run++) {
    const size = 2 + next(15);
    const cases = Array.from({ length: size }, () => ({ classname, outcome: 'passed' }));
    const pending = cases.map((_, i) => ['REGISTER', 'START', 'SUCCESSFUL']
      .map((event) => `${event}\topaque:${i}\ttest\tg\t${classname}`));
    const body = [];
    while (pending.length) {
      const i = next(pending.length);
      body.push(pending[i].shift());
      if (!pending[i].length) pending.splice(i, 1);
    }
    function check(events) {
      writeFileSync(join(dir, 'events/plan.tsv'), [
        'BEGIN\t3', `START\t${root}`, `START\t${owner}`, `START\t${generator}`, ...events,
        `SUCCESSFUL\t${generator}`, `SUCCESSFUL\t${owner}`, `SUCCESSFUL\t${root}`, 'END',
      ].join('\n'));
      validateEvidence(dir, tests, [{ cases }]);
    }
    check(body);
    const i = next(body.length);
    expect(() => check(body.filter((_, index) => index !== i))).toThrow(/JUnit|dynamic/);
    expect(() => check([...body.slice(0, i), body[i], ...body.slice(i)])).toThrow(/JUnit|dynamic/);
  }
});
