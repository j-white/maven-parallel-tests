import { mavenFailures, ValidationError } from './validation.js';

function escapeHtml(text) {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function cell(text) {
  return escapeHtml(text).replace(/\r\n?|\n/g, '<br>');
}

function failureRow({ run, kind, classname, name, message, type, cause, location }) {
  const test = `<code>${cell(classname)}#${cell(name)}</code>`;
  const source = location ? `<br>${cell(location)}` : '';
  const details = [];
  if (type) details.push(`<strong><code>${cell(type)}</code></strong>`);
  if (message) details.push(cell(message));
  if (cause) details.push(`<strong>Caused by</strong> ${cell(cause)}`);
  if (!details.length) details.push('No exception details in the JUnit report.');
  return `<tr><td>${cell(run)}<br>${cell(kind)}</td><td>${test}${source}</td><td>${details.join('<br>')}</td></tr>`;
}

export function failuresMarkdown(failures) {
  if (!failures.length) return '';
  const rows = [];
  // Reserve room for validation diagnostics and the aggregate summary.
  let remaining = 192 * 1024;
  for (const failure of failures) {
    const row = failureRow(failure);
    remaining -= Buffer.byteLength(row) + 1;
    if (remaining < 0) break;
    rows.push(row);
  }
  return [
    '### Test failures',
    '',
    '<table>',
    '<tr><th>Run</th><th>Test</th><th>Exception</th></tr>',
    ...rows,
    '</table>',
    '',
    ...(rows.length < failures.length
      ? [`Showing ${rows.length} of ${failures.length} failures and errors. See the JUnit artifacts for the full reports.`, '']
      : []),
    '',
  ].join('\n');
}

function diagnostics(title, issues) {
  if (!issues.length) return '';
  const text = escapeHtml(issues.join('\n'));
  const excerpt = text.length > 64000 ? text.slice(0, 64000) + '\n… See the merge log for all discrepancies.' : text;
  return `### ${title}\n\n<pre>${excerpt}</pre>\n\n`;
}

export function validationMarkdown(error) {
  const { failures, issues, serialIssues, mavenErrors } = error instanceof ValidationError
    ? error
    : { failures: [], issues: [error.message], serialIssues: [], mavenErrors: [] };
  return failuresMarkdown(failures) +
    diagnostics('Test coverage validation failed', issues) +
    diagnostics('Serial comparison failed', serialIssues) +
    diagnostics('Maven execution failed', mavenErrors) +
    'Timings were not saved.\n';
}

function count(value, singular, plural = singular + 's') {
  return `${value} ${value === 1 ? singular : plural}`;
}

export function summaryMarkdown(summary, tests, result) {
  const { shards, comparison, excluded, failures } = result;
  const classes = count(tests.length, 'class', 'classes');
  const newClasses = count(tests.filter((t) => t.isNew).length, 'new class', 'new classes');
  const total = shards.reduce((sum, shard) => sum + shard.actual, 0);
  const slowest = Math.max(...shards.map((shard) => shard.actual));
  const seconds = (ms) => (ms / 1000).toFixed(2) + 's';
  const performance = [];
  if (comparison) {
    performance.push(
      `Serial comparison passed for **${count(summary.total, 'test case')}**, including outcomes.`,
      '',
      `**Measured Maven speedup: ${comparison.speedup.toFixed(2)}×** · Serial ${seconds(comparison.serialMs)} · Parallel ${seconds(comparison.parallelMs)} (first Maven start to last shard finish).`,
    );
  } else if (slowest > 0) {
    performance.push(`Estimated test speedup **${(total / slowest).toFixed(2)}×** (sum of JUnit times / slowest shard, excluding setup).`);
  }
  return failuresMarkdown(failures) + diagnostics('Maven execution failed', mavenFailures(shards)) + [
    '### Aggregated test results',
    '',
    `Coverage validated for **${classes}** on **${count(shards.length, 'shard')}**. ${newClasses}.`,
    '',
    ...[...excluded].map(([name, source]) => `- No tests found for \`${name}\` (${source})`),
    ...(excluded.size ? [''] : []),
    `${count(summary.total, 'test')} · ${summary.passed} passed · ${summary.failed} failed · ${count(summary.errors, 'error')} · ${summary.skipped} skipped`,
    '',
    '| Shard | Estimated JUnit time | Actual JUnit time | Maven elapsed | Exit code |',
    '|---:|---:|---:|---:|---:|',
    ...shards.map((s) => `| ${s.index} | ${s.estimated.toFixed(2)}s | ${s.actual.toFixed(2)}s | ${seconds(s.elapsedMs)} | ${s.exitCode} |`),
    '',
    ...performance,
    '',
    slowest > 0
      ? `Slowest shard **${((slowest * shards.length / total - 1) * 100).toFixed(1)}%** above average by JUnit time.`
      : 'JUnit timings unavailable.',
    '',
  ].join('\n');
}
