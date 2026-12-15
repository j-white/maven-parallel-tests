import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { assertSame, readCases, readMarkers } from './oracle.mjs';

function sandbox({ onTestFinished }) {
  const dir = mkdtempSync(join(tmpdir(), 'maven-oracle-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function report(dir, provider, fixture, id = fixture) {
  const reports = join(dir, `${provider}-reports`);
  mkdirSync(reports, { recursive: true });
  copyFileSync(new URL(`../fixtures/validation/TEST-${fixture}.xml`, import.meta.url),
    join(reports, `TEST-${id}.xml`));
}

it('reads individual outcomes and nested classes across both providers, ignoring counters and summaries', (ctx) => {
  const dir = sandbox(ctx);
  report(dir, 'surefire', 'cases-only');
  report(dir, 'failsafe', 'org.acme.ExampleIT');
  writeFileSync(join(dir, 'failsafe-reports', 'failsafe-summary.xml'), 'not a testcase report');
  expect(readCases(dir).map((item) => JSON.parse(item))).toEqual([
    ['surefire', 'a.B', 'ok', 'passed'],
    ['surefire', 'a.B', 'bad', 'failed'],
    ['surefire', 'a.B', 'boom', 'error'],
    ['surefire', 'a.B', 'skip', 'skipped'],
    ['failsafe', 'org.acme.ExampleIT', 'inherited', 'passed'],
    ['failsafe', 'org.acme.ExampleIT$Inputs', 'disabled', 'skipped'],
    ['failsafe', 'org.acme.ExampleIT$Inputs', 'positive(int)[1]', 'passed'],
    ['failsafe', 'org.acme.ExampleIT$Inputs', 'positive(int)[2]', 'passed'],
  ]);
});

it('rejects corrupt XML even alongside valid reports', (ctx) => {
  const dir = sandbox(ctx);
  report(dir, 'surefire', 'cases-only');
  report(dir, 'failsafe', 'truncated');
  expect(() => readCases(dir)).toThrow(/TEST-truncated\.xml/);
});

it('requires at least one testcase, not just a report or positive counters', (ctx) => {
  const dir = sandbox(ctx);
  expect(() => readCases(dir)).toThrow(/No Maven testcases/);
  report(dir, 'surefire', 'counter-only');
  expect(() => readCases(dir)).toThrow(/No Maven testcases/);
});

it('detects provider changes, changed outcomes and lost cases', (ctx) => {
  const dir = sandbox(ctx);
  report(dir, 'surefire', 'org.acme.AlphaTest');
  const expected = readCases(dir);
  const actual = join(dir, 'actual');
  report(actual, 'surefire', 'partial');
  expect(() => assertSame(expected, readCases(actual), 'cases')).toThrow(/missing 1 × .*cheaper/);
  report(actual, 'surefire', 'hidden-failure', 'partial');
  expect(() => assertSame(expected, readCases(actual), 'cases')).toThrow(/extra 1 × .*cheap","failed"/);
  const other = join(dir, 'other');
  report(other, 'failsafe', 'org.acme.AlphaTest');
  expect(() => assertSame(expected, readCases(other), 'cases')).toThrow(/extra 1 × .*failsafe/);
});

it('accepts reordered repeats but reports the exact multiplicity lost', () => {
  assertSame(['x', 'y', 'x'], ['y', 'x', 'x'], 'repeats');
  expect(() => assertSame(['x', 'x', 'x'], ['x'], 'repeats')).toThrow(/missing 2 × x/);
});

it('reads whole UTF-8 marker files and allows no invocations', (ctx) => {
  const dir = sandbox(ctx);
  const markers = join(dir, 'markers');
  expect(readMarkers(markers)).toEqual([]);
  mkdirSync(markers);
  expect(readMarkers(markers)).toEqual([]);
  writeFileSync(join(markers, 'uuid'), 'café\nsecond line');
  expect(readMarkers(markers)).toEqual(['café\nsecond line']);
});

it('catches a second dynamic:right replacing dynamic:left despite identical repeated XML cases', (ctx) => {
  const dir = sandbox(ctx);
  function run(name, labels) {
    const root = join(dir, name);
    const markers = join(root, 'markers');
    mkdirSync(markers, { recursive: true });
    labels.forEach((label, index) => {
      report(root, 'surefire', 'org.acme.BetaTest', index);
      writeFileSync(join(markers, `${index}.txt`), label);
    });
    return { cases: readCases(root), markers: readMarkers(markers) };
  }
  const serial = run('serial', ['dynamic:left', 'dynamic:right']);
  const shards = run('shards', ['dynamic:right', 'dynamic:right']);
  expect(serial.cases).toHaveLength(2);
  assertSame(serial.cases, shards.cases, 'XML');
  expect(() => assertSame(serial.markers, shards.markers, 'markers'))
    .toThrow(/markers:\nmissing 1 × dynamic:left\nextra 1 × dynamic:right/);
});
