import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SaxesParser } from 'saxes';

function files(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name)
      .sort();
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

// Count the actual testcase elements, never suite counters or listener events.
function parseReport(file, provider) {
  const cases = [];
  const parser = new SaxesParser({ fileName: file });
  let current;
  parser.on('opentag', ({ name, attributes }) => {
    if (name === 'testcase') {
      assert.ok(!current && attributes.classname?.trim() && attributes.name !== undefined,
        `Invalid testcase in ${file}`);
      current = { classname: attributes.classname, name: attributes.name, outcome: 'passed' };
    } else if (current) {
      if (name === 'failure') current.outcome = 'failed';
      if (name === 'error') current.outcome = 'error';
      if (name === 'skipped') current.outcome = 'skipped';
    }
  });
  parser.on('closetag', ({ name }) => {
    if (name !== 'testcase') return;
    cases.push(JSON.stringify([provider, current.classname, current.name, current.outcome]));
    current = undefined;
  });
  parser.write(readFileSync(file, 'utf8')).close();
  return cases;
}

export function readCases(dir) {
  const cases = [];
  for (const provider of ['surefire', 'failsafe']) {
    const reports = join(dir, `${provider}-reports`);
    for (const name of files(reports)) {
      if (/^TEST-.*\.xml$/.test(name)) cases.push(...parseReport(join(reports, name), provider));
    }
  }
  assert.ok(cases.length, `No Maven testcases in ${dir}`);
  return cases;
}

export function readMarkers(dir) {
  return files(dir).map((name) => readFileSync(join(dir, name), 'utf8'));
}

export function assertSame(expected, actual, label) {
  const delta = new Map();
  for (const item of expected) delta.set(item, (delta.get(item) ?? 0) + 1);
  for (const item of actual) delta.set(item, (delta.get(item) ?? 0) - 1);
  const differences = [];
  for (const [item, count] of delta) {
    if (count) differences.push(`${count > 0 ? 'missing' : 'extra'} ${Math.abs(count)} × ${item}`);
  }
  if (differences.length) assert.fail(`${label}:\n${differences.join('\n')}`);
}
