import { expect, it } from 'vitest';
import { failuresMarkdown, validationMarkdown } from '../scripts/summary.js';
import { ValidationError } from '../scripts/validation.js';

const failure = {
  run: 'Shard 2', kind: 'Error', classname: 'org.acme.InputTest', name: 'accepts[1]',
  type: 'java.io.IOException', message: 'Cannot read input',
};

it('preserves repeated invocations and escapes names, exception types and causes', () => {
  const first = { ...failure, name: 'check[</code>]', type: 'Problem<T>', cause: '<img src=x>' };
  const summary = failuresMarkdown([first, { ...first, message: 'Second invocation' }]);
  expect(summary.match(/check\[&lt;\/code&gt;\]/g)).toHaveLength(2);
  expect(summary).toContain('Problem&lt;T&gt;');
  expect(summary).toContain('&lt;img src=x&gt;');
  expect(summary).toContain('Second invocation');
});

it('truncates large failure lists between rows and leaves space for separate diagnostics', () => {
  const failures = Array(500).fill({ ...failure, message: '⚠'.repeat(1000) });
  const summary = validationMarkdown(new ValidationError({
    failures, issues: ['Missing shard'], serialIssues: ['Invalid timing'], mavenErrors: [],
  }));
  expect(summary).toMatch(/<\/table>\s+Showing \d+ of 500/);
  expect(summary).toMatch(/Missing shard.*Invalid timing/s);
  expect(Buffer.byteLength(summary)).toBeLessThan(256 * 1024);
});

it('reports invalid manifests without inventing a failed test or serial comparison', () => {
  const summary = validationMarkdown(new Error('Invalid assignment <example>'));
  expect(summary).toContain('Test coverage validation failed');
  expect(summary).toContain('Invalid assignment &lt;example&gt;');
  expect(summary).not.toMatch(/Test failures|Serial comparison/);
});
