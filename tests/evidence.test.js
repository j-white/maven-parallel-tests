import { expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateEvidence } from '../scripts/evidence.js';

const engine = 'engine-A';
const classname = 'acme.SquareTest';
const owner = 'class-1';
const factory = 'factory-2';
const dynamic = 'case-3';
const method = 'method-4';
const node = (id, kind = id === factory ? 'generator' : 'container', disabled = false) =>
  ({ id, kind, disabled, parent: id === owner ? '' : owner });
const descriptor = (id) => {
  if (id === engine) return `${id}\tengine\t\t`;
  if (id === dynamic) return `${id}\ttest\t${factory}\t${classname}`;
  const { kind, parent } = node(id, id === method ? 'test' : undefined);
  return `${id}\t${kind}\t${parent}\t${classname}`;
};
const start = (id) => `START\t${descriptor(id)}`;
const finish = (id) => `SUCCESSFUL\t${descriptor(id)}`;
const invoke = (id) => [start(id), finish(id)];
const register = `REGISTER\t${descriptor(dynamic)}`;

function verify(context, nodes, body, { copies = 1, outcome = 'passed', truncate = false, caseCount = 1 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'listener-'));
  context.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'events'));
  const lines = ['BEGIN\t3', start(engine), ...body, finish(engine)];
  if (!truncate) lines.push('END');
  for (let i = 0; i < copies; i++) writeFileSync(join(dir, 'events', `${i}.tsv`), lines.join('\n'));
  const cases = Array.from({ length: caseCount }, () => ({ classname, outcome }));
  validateEvidence(dir, [{ classname, nodes }], [{ cases }]);
}

it('accepts runtime invocations only under the planned factory', (ctx) => {
  verify(ctx, [node(owner), node(factory)], [
    start(owner), start(factory), register, ...invoke(dynamic), finish(factory), finish(owner),
  ]);
});

for (const [label, events, message] of [
  ['empty factory', [], /No registered/],
  ['lost invocation', [register], /Missing JUnit execution/],
  ['duplicate registration', [register, register], /Unexpected dynamic/],
  ['unregistered execution', invoke(dynamic), /Unexpected or duplicate/],
  ['duplicate execution', [register, ...invoke(dynamic), ...invoke(dynamic)], /duplicate/],
  ['unexplained skip', [register, `SKIPPED\t${descriptor(dynamic)}`], /Unexplained/],
  ['aborted', [register, start(dynamic), `ABORTED\t${descriptor(dynamic)}`], /ABORTED/],
  ['wrong owner', [register.replace(classname, 'other')], /Unexpected dynamic/],
  ['wrong parent', [register, start(dynamic).replace(factory, owner)], /Unexpected or duplicate/],
  ['failed generator', [register, ...invoke(dynamic), `FAILED\t${descriptor(factory)}`], /Failed JUnit container/],
]) {
  it(`rejects ${label}`, (ctx) => {
    expect(() => verify(ctx, [node(owner), node(factory)], [
      start(owner), start(factory), ...events, finish(factory), finish(owner),
    ])).toThrow(message);
  });
}

it('allows a disabled class to account for unstarted children only with skipped XML', (ctx) => {
  const nodes = [node(owner, 'container', true), node(method, 'test')];
  const events = [`SKIPPED\t${descriptor(owner)}`];
  verify(ctx, nodes, events, { outcome: 'skipped' });
  expect(() => verify(ctx, nodes, events)).toThrow(/disagree/);
  expect(() => verify(ctx, nodes, events, { outcome: 'skipped', caseCount: 2 })).toThrow(/disagree/);
  const two = [...nodes, node('second', 'test')];
  verify(ctx, two, events, { outcome: 'skipped', caseCount: 2 });
  verify(ctx, two, events, { outcome: 'skipped', caseCount: 1 });
  expect(() => verify(ctx, two, events, { outcome: 'skipped', caseCount: 0 })).toThrow(/disagree/);
});

it('rejects incomplete or repeated fork evidence even when XML is green', (ctx) => {
  const nodes = [node(owner), node(method, 'test')];
  const events = [start(owner), ...invoke(method), finish(owner)];
  expect(() => verify(ctx, nodes, events, { truncate: true })).toThrow(/Incomplete/);
  expect(() => verify(ctx, nodes, events, { copies: 2 })).toThrow(/duplicate/);
  expect(() => verify(ctx, nodes, events, { copies: 0 })).toThrow(/Missing/);
});
