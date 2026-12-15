import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, copyFileSync, existsSync, renameSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { digest } from '../scripts/identity.js';
import {
  validateResults,
  validateManifest,
  parseReport,
  mergeDurations,
  loadPreviousDurations,
  writeDurations,
  main,
} from '../scripts/merge.js';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const FIXTURE_REPORTS = join(REPO_ROOT, 'fixtures/junit-reports');

let tmp;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'merge-test-'));
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe('mergeDurations', () => {
  it('smooths changes, seeds new classes and discards deleted classes', () => {
    const prev = { 'a.A': 5, 'a.Deleted': 7 };
    const fresh = { 'a.A': 3, 'a.New': 2 };
    expect(mergeDurations(prev, fresh)).toEqual({
      'a.A': 4.5,
      'a.New': 2,
    });
  });

  it('limits the effect of one slow JVM startup', () => {
    expect(mergeDurations({ A: 2 }, { A: 180, B: 1e100 })).toEqual({ A: 3 });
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

const validation = join(REPO_ROOT, 'fixtures/validation');
const alpha = 'org.acme.AlphaTest';
const beta = 'org.acme.BetaTest';
const helper = 'org.acme.TestClientFactory';
const engine = '[engine:junit-jupiter]';

function assignment(classname, cases) {
  const id = `${engine}/[class:${classname}]`;
  return {
    classname, duration: 1, isNew: true,
    provider: classname.endsWith('IT') ? 'failsafe' : 'surefire',
    nodes: [
      { id, kind: 'container', parent: '', disabled: false },
      ...cases.map(({ outcome }, i) => ({
        id: `${id}/[method:case${i}()]`, kind: 'test', parent: id, disabled: outcome === 'skipped',
      })),
    ],
  };
}

// Snapshot valid fixtures before corrupting individual artifacts in negative tests.
function plan(names, fixtures = {}) {
  return names.map((classname) => {
    const name = fixtures[classname] ?? classname;
    const source = join(name.startsWith('org.example.') ? FIXTURE_REPORTS : validation, `TEST-${name}.xml`);
    const cases = parseReport(readFileSync(source, 'utf8')).suites.flatMap((suite) => suite.cases);
    return { source, cases, test: assignment(classname, cases) };
  });
}

const eventsFile = (dir) => join(dir, 'events', 'plan.tsv');

function writeArtifact(dir, index, manifest, classes) {
  const serial = index === 'serial';
  mkdirSync(join(dir, 'events'), { recursive: true });
  const lines = ['BEGIN\t3', `START\t${engine}\tengine\t\t`];
  for (const { source, cases, test } of classes) {
    const folder = serial ? dir : join(dir, `${test.provider}-reports`);
    mkdirSync(folder, { recursive: true });
    copyFileSync(source, join(folder, `TEST-${test.classname}.xml`));
    const [owner, ...methods] = test.nodes;
    const describeNode = ({ id, kind, parent }) => `${id}\t${kind}\t${parent}\t${test.classname}`;
    lines.push(`START\t${describeNode(owner)}`);
    for (const [i, method] of methods.entries()) {
      const descriptor = describeNode(method);
      if (method.disabled) {
        lines.push(`SKIPPED\t${descriptor}`);
      } else {
        const outcome = cases[i].outcome === 'passed' ? 'SUCCESSFUL' : 'FAILED';
        lines.push(`START\t${descriptor}`, `${outcome}\t${descriptor}`);
      }
    }
    lines.push(`SUCCESSFUL\t${describeNode(owner)}`);
  }
  lines.push(`SUCCESSFUL\t${engine}\tengine\t\t`, 'END');
  writeFileSync(eventsFile(dir), lines.join('\n') + '\n');
  writeFileSync(join(dir, 'execution.json'), JSON.stringify({
    index, exitCode: 0, startedAtMs: serial ? 1000 : 1000 + index * 100,
    elapsedMs: serial ? 2500 : 900, manifestHash: digest(manifest),
  }));
}

function patchRecord(dir, changes) {
  const file = join(dir, 'execution.json');
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), ...changes }));
}

function createRun(groups = [[alpha], [beta]], { excluded = [], fixtures = {} } = {}) {
  const reports = join(tmp, 'reports');
  const plans = groups.map((names) => plan(names, fixtures));
  const manifest = {
    version: 3, run: 'local', excluded, unsharded: false,
    optionsHash: digest({ goal: 'test', options: [] }),
    splitTotal: groups.length,
    totalTests: groups.flat().length,
    buckets: plans.map((classes, index) => ({
      index,
      totalDuration: classes.length,
      testCount: classes.length,
      tests: classes.map(({ test }) => test),
    })),
  };
  const shard = (index) => join(reports, `test-results-${index}`);
  const report = (index, classname) => join(shard(index),
    classname.endsWith('IT') ? 'failsafe-reports' : 'surefire-reports', `TEST-${classname}.xml`);
  plans.forEach((classes, index) => writeArtifact(shard(index), index, manifest, classes));
  function createBaseline(names = [alpha, beta], overrides = {}) {
    const dir = join(tmp, 'baseline-serial');
    writeArtifact(dir, 'serial', manifest, plan(names, overrides));
    return dir;
  }
  const manifestFile = join(tmp, 'manifest.json');
  const output = join(tmp, 'durations.json');
  const github = join(tmp, 'github-output');
  const summary = join(tmp, 'summary');
  function run(env = {}) {
    writeFileSync(manifestFile, JSON.stringify(manifest));
    return main([`--manifest=${manifestFile}`, `--reports-dir=${reports}`, `--durations-output=${output}`],
      { GITHUB_OUTPUT: github, GITHUB_STEP_SUMMARY: summary, ...env });
  }
  function updateManifest(change) {
    change(manifest);
    const manifestHash = digest(manifest);
    for (const { index } of manifest.buckets) patchRecord(shard(index), { manifestHash });
  }
  function addCandidate(classname, index = 0) {
    const bucket = manifest.buckets[index];
    updateManifest(() => {
      bucket.tests.push(assignment(classname, [{ outcome: 'passed' }]));
      bucket.testCount++;
      bucket.totalDuration++;
      manifest.totalTests++;
    });
  }
  return { run, reports, manifest, output, github, summary, report, shard, addCandidate, createBaseline, updateManifest };
}

describe('manifest and execution validation', () => {
  it('counts nested, repeated and disabled cases, including Maven zero-count parent suites', async () => {
    const { run, output, github, summary } = createRun([
      [alpha, 'org.example.SkippedTest'], ['org.acme.ExampleIT', 'org.acme.OuterTest'],
    ]);
    const result = await run();
    expect(result).toMatchObject({ total: 10, passed: 7, skipped: 3, success: true });
    expect(readFileSync(github, 'utf8')).toContain('passed=7');
    expect(readFileSync(summary, 'utf8')).toContain('Coverage validated');
    expect(readFileSync(summary, 'utf8')).toContain('Estimated test speedup');
    expect(readFileSync(summary, 'utf8')).not.toContain('### Test failures');
    expect(loadPreviousDurations(output)).toMatchObject({ 'org.acme.OuterTest': 1, 'org.acme.ExampleIT': 0.078 });
    expect(Object.keys(loadPreviousDurations(output))).toHaveLength(4);
  });

  it('uses the split snapshot for rolling timings', async () => {
    const { run, updateManifest, output } = createRun([[alpha]]);
    updateManifest(({ buckets }) => { buckets[0].tests[0].isNew = false; });
    await run();
    expect(loadPreviousDurations(output)[alpha]).toBeCloseTo(0.75 + 0.25 * 0.077);
  });

  it('rejects inconsistent and duplicate assignments', () => {
    const { manifest } = createRun();
    manifest.buckets[1].tests[0] = manifest.buckets[0].tests[0];
    expect(() => validateManifest(manifest)).toThrow(/duplicate assignment/);
    expect(() => validateManifest({ ...manifest, buckets: [], splitTotal: 0 })).toThrow(/inconsistent shard count/);
  });

  it.each([{ version: 1 }, { version: 2 }, { run: 'another-run' }])('rejects stale manifest metadata %j', async (metadata) => {
    const ctx = createRun();
    ctx.updateManifest((manifest) => Object.assign(manifest, metadata));
    await expect(ctx.run()).rejects.toThrow('Stale or unsupported shard manifest');
    expect(loadPreviousDurations(ctx.output)).toEqual({});
  });

  it.each([{ optionsHash: 'invalid' }, { unsharded: 'false' }, { unsharded: true }])(
    'rejects invalid settings for a two-shard plan: %j', (settings) => {
      const { manifest } = createRun();
      expect(() => validateManifest({ ...manifest, ...settings })).toThrow('Invalid Maven plan settings');
    },
  );

  it('keeps duplicate filenames on separate shards visible', () => {
    const { manifest, reports, report } = createRun();
    copyFileSync(report(0, alpha), report(1, alpha));
    expect(() => validateResults(manifest, reports, undefined, {})).toThrow(/Duplicate test suite/);
  });

  it('accepts a single artifact extracted directly into the download directory', () => {
    const ctx = createRun([[alpha, 'org.acme.ExampleIT']], { excluded: [helper] });
    const result = validateResults(ctx.manifest, ctx.shard(0), undefined, {});
    expect(result.counters.tests).toBe(6);
    expect(result.shards.map((s) => s.index)).toEqual([0]);
    expect(result.excluded.get(helper)).toBe('JUnit Platform');
  });

  it('uses the actual index when only one of multiple shards was uploaded', () => {
    const ctx = createRun([[alpha], ['org.example.FailingTest']]);
    expect(() => validateResults(ctx.manifest, ctx.shard(1), undefined, {}))
      .toThrow(/Shard 1 - Failure in org.example.FailingTest#failsAssertion.*Missing results artifact for shard 0/s);
  });

  it('rejects a flat artifact with an unknown index or mixed artifact layouts', () => {
    const ctx = createRun([[alpha]]);
    const validate = () => validateResults(ctx.manifest, ctx.shard(0), undefined, {});
    mkdirSync(join(ctx.shard(0), 'test-results-0'));
    expect(validate).toThrow('Unexpected entry in single shard artifact');
    patchRecord(ctx.shard(0), { index: 'serial' });
    expect(validate).toThrow('Invalid single shard completion record');
  });

  it('rejects repeated suites within one shard', async () => {
    const { run, report } = createRun();
    copyFileSync(report(0, alpha), report(0, 'copy'));
    await expect(run()).rejects.toThrow(/Duplicate/);
  });

  it('rejects a nested invocation reported in both parent and child suites', async () => {
    const { run, shard } = createRun([['org.acme.ExampleIT']]);
    copyFileSync(join(validation, 'TEST-duplicate-nested.xml'),
      join(shard(0), 'failsafe-reports/TEST-duplicate-nested.xml'));
    await expect(run()).rejects.toThrow(/Duplicate test case/);
  });

  it('rejects swapped assignments even with the same total', async () => {
    const { run, updateManifest } = createRun();
    updateManifest(({ buckets: [a, b] }) => { [a.tests, b.tests] = [b.tests, a.tests]; });
    await expect(run()).rejects.toThrow(/wrong shard/);
  });

  it('rejects a class silently missed by Maven', async () => {
    const { run, report } = createRun([[alpha, beta]]);
    rmSync(report(0, alpha));
    await expect(run()).rejects.toThrow(/missing test classes: org.acme.AlphaTest/);
  });

  it('counts all four disabled nested cases when other tests execute', async () => {
    const ctx = createRun([['org.acme.DisabledTest'], [beta]]);
    expect(await ctx.run()).toMatchObject({ total: 5, skipped: 4, passed: 1, success: true });
  });

  it('rejects a run consisting entirely of skipped tests', async () => {
    const ctx = createRun([['org.acme.DisabledTest']]);
    await expect(ctx.run()).rejects.toThrow('No tests executed');
    expect(loadPreviousDurations(ctx.output)).toEqual({});
  });

  it('requires every assigned class, even for Test* helpers', async () => {
    const ctx = createRun();
    ctx.addCandidate(helper);
    await expect(ctx.run()).rejects.toThrow(`missing test classes: ${helper}`);
    expect(loadPreviousDurations(ctx.output)).toEqual({});
  });

  it('reports helpers excluded by setup without assigning or timing them', async () => {
    const ctx = createRun([[alpha], [beta]], { excluded: [helper] });
    expect(await ctx.run()).toMatchObject({ success: true, total: 3 });
    expect(loadPreviousDurations(ctx.output)).toEqual({ [alpha]: 0.077, [beta]: 0.327 });
    expect(readFileSync(ctx.summary, 'utf8')).toContain(`\`${helper}\` (JUnit Platform)`);
  });

  it.each([
    { excluded: [beta] }, { excluded: [' '] }, { excluded: [false] }, { excluded: null },
  ])('rejects malformed exclusions or overlap with assignments: %j', async ({ excluded }) => {
    const ctx = createRun([[alpha], [beta]], { excluded });
    await expect(ctx.run()).rejects.toThrow('Invalid discovery exclusions');
    expect(loadPreviousDurations(ctx.output)).toEqual({});
  });

  it('never exempts an empty shard or a suite without test cases', async () => {
    const ctx = createRun();
    copyFileSync(join(validation, 'TEST-empty.xml'), ctx.report(0, alpha));
    await expect(ctx.run()).rejects.toThrow(/no test results.*missing test classes: org.acme.AlphaTest/s);
  });

  it('rejects a failed worker even when all uploaded results look successful', async () => {
    const ctx = createRun();
    await expect(ctx.run({ INPUT_WORKERS_SUCCESS: 'false' })).rejects.toThrow('required Maven workers did not succeed');
    expect(loadPreviousDurations(ctx.output)).toEqual({});
  });

  it('requires execution of every discovered method even with a complete XML report', async () => {
    const ctx = createRun();
    const file = eventsFile(ctx.shard(0));
    const method = ctx.manifest.buckets[0].tests[0].nodes[1];
    const lines = readFileSync(file, 'utf8').split('\n').filter((line) => !line.includes(method.id));
    writeFileSync(file, lines.join('\n'));
    await expect(ctx.run()).rejects.toThrow(`Missing JUnit execution: ${method.id}`);
    expect(loadPreviousDurations(ctx.output)).toEqual({});
  });

  it('rejects a listener failure hidden by passing XML and a zero Maven exit', async () => {
    const ctx = createRun();
    const file = eventsFile(ctx.shard(0));
    writeFileSync(file, readFileSync(file, 'utf8').replace('SUCCESSFUL\t', 'FAILED\t'));
    await expect(ctx.run({ INPUT_FAIL_ON_FAILURE: 'false' })).rejects
      .toThrow(`listener and XML outcomes disagree for ${alpha}`);
    expect(loadPreviousDurations(ctx.output)).toEqual({});
  });

  it('rejects an XML failure despite matching case counts and a successful listener outcome', async () => {
    const ctx = createRun([[alpha]], { fixtures: { [alpha]: 'hidden-failure' } });
    const file = eventsFile(ctx.shard(0));
    writeFileSync(file, readFileSync(file, 'utf8').replace('FAILED\t', 'SUCCESSFUL\t'));
    await expect(ctx.run()).rejects.toThrow(`listener and XML outcomes disagree for ${alpha}`);
    expect(readFileSync(ctx.summary, 'utf8')).toContain('AlphaTest#cheap');
    expect(loadPreviousDurations(ctx.output)).toEqual({});
  });

  it.each([
    ['artifact', ({ shard }) => rmSync(shard(1), { recursive: true }), /Missing results artifact/],
    ['swapped artifacts', ({ shard }) => {
      renameSync(shard(0), shard('tmp'));
      renameSync(shard(1), shard(0));
      renameSync(shard('tmp'), shard(1));
    }, /Invalid timing, exit code or index/],
    ['mixed event protocol', ({ shard }) => {
      const file = eventsFile(shard(0));
      writeFileSync(file, readFileSync(file, 'utf8').replace('BEGIN\t3', 'BEGIN\t2'));
    }, /incompatible protocol/],
    ['lost listener write', ({ shard }) => {
      const file = eventsFile(shard(0));
      writeFileSync(file, readFileSync(file, 'utf8').replace('END\n', 'INVALID\n'));
    }, /Incomplete JUnit listener record/],
    ['empty shard', ({ report }) => rmSync(report(1, beta)), /no test results/],
    ['interruption', ({ shard }) => rmSync(join(shard(0), 'execution.json')), /completion record/],
    ['nonzero exit', ({ shard }) => patchRecord(shard(1), { exitCode: 1 }), /Maven failed/],
    ['worker-only failure', ({ shard }) => patchRecord(shard(1), { exitCode: 1, mavenExitCode: 0 }),
      /Shard 1 worker failed after Maven succeeded/],
    ['contradictory exit codes', ({ shard }) => patchRecord(shard(1), { exitCode: 0, mavenExitCode: 17 }),
      /Invalid timing, exit code or index/],
    ['stale artifact', ({ shard }) => patchRecord(shard(1), { manifestHash: digest({}) }), /Shard 1 .*stale manifest/],
    ['missing listener output', ({ shard }) => rmSync(eventsFile(shard(1))), /Missing JUnit listener output/],
    ['incomplete events', ({ shard }) => writeFileSync(eventsFile(shard(0)), 'BEGIN\t3\n'), /Incomplete JUnit listener record/],
    ['missing inventory', ({ updateManifest }) => updateManifest(({ buckets }) => {
      delete buckets[0].tests[0].nodes;
    }), /Missing JUnit inventory/],
    ['wrong provider', ({ updateManifest }) => updateManifest(({ buckets }) => {
      buckets[0].tests[0].provider = 'failsafe';
    }), /plugin/],
    ['invalid encoding', ({ report }) => writeFileSync(report(0, alpha), Buffer.from([255])), /Unreadable/],
  ])('rejects %s without touching history', async (_, change, message) => {
    const ctx = createRun();
    writeFileSync(ctx.output, 'old timings');
    change(ctx);
    await expect(ctx.run({ INPUT_FAIL_ON_FAILURE: 'false' })).rejects.toThrow(message);
    expect(readFileSync(ctx.output, 'utf8')).toBe('old timings');
    expect(readFileSync(ctx.summary, 'utf8')).toMatch(message);
    if (existsSync(ctx.github)) expect(readFileSync(ctx.github, 'utf8')).not.toContain('success=true');
  });

  it.each([
    ['truncated', /Unreadable/], ['empty', /no test results/], ['partial', /Inconsistent/],
    ['wrong-class', /Unexpected test case/],
  ])('rejects %s XML', async (fixture, message) => {
    const { run, report, output } = createRun();
    copyFileSync(join(validation, `TEST-${fixture}.xml`), report(0, alpha));
    await expect(run()).rejects.toThrow(message);
    expect(loadPreviousDurations(output)).toEqual({});
  });

  it('always throws and reports failures and errors even with fail-on-failure=false', async () => {
    const { run, github, output } = createRun([['org.example.FailingTest']]);
    await expect(run({ INPUT_FAIL_ON_FAILURE: 'false' })).rejects.toThrow(/failed or errored/);
    const outputs = readFileSync(github, 'utf8').split('\n');
    expect(outputs).toEqual(expect.arrayContaining(['total=3', 'failed=1', 'errors=1', 'success=false']));
    expect(loadPreviousDurations(output)).toEqual({});
  });

  it.each(['true', 'false'])('puts actionable failures before counts with fail-on-failure=%s', async (fail) => {
    const ctx = createRun([[alpha], ['org.example.FailingTest', 'org.acme.ExceptionTest']]);
    await expect(ctx.run({ INPUT_FAIL_ON_FAILURE: fail })).rejects.toThrow('Tests failed or errored');
    const summary = readFileSync(ctx.summary, 'utf8');
    const [failures, counts] = summary.split('### Aggregated test results');
    expect(failures).toMatch(/^### Test failures/);
    expect(failures).toContain('Shard 1');
    expect(failures).toContain('org.example.FailingTest#failsAssertion');
    expect(failures).toContain('FailingTest.java:42');
    expect(failures).toContain('org.opentest4j.AssertionFailedError');
    expect(failures).toContain('expected: &lt;true&gt; but was: &lt;false&gt;');
    expect(failures).toContain('java.lang.RuntimeException');
    expect(failures).toContain('boom');
    expect(failures).toContain('java.util.concurrent.CompletionException');
    expect(failures).toContain('java.net.SocketTimeoutException: Read timed out');
    expect(failures).toContain('java.lang.NullPointerException');
    expect(failures).not.toMatch(/CompletableFuture|Transport.java|#passes|Shard 0/);
    expect(counts).toContain('1 failed · 3 errors');
    expect(counts).not.toContain('AssertionFailedError');
    expect(loadPreviousDurations(ctx.output)).toEqual({});
  });

  it('rejects a failure hidden by zero suite failures and identifies the method without exception details', async () => {
    const ctx = createRun([[alpha]], { fixtures: { [alpha]: 'hidden-failure' } });
    await expect(ctx.run()).rejects.toThrow('Tests failed or errored');
    expect(readFileSync(ctx.summary, 'utf8')).toMatch(/AlphaTest#cheap.*No exception details/);
    expect(loadPreviousDurations(ctx.output)).toEqual({});
  });
});

describe('optional serial baseline', () => {
  it('checks parity before saving history and counts only shard results', async () => {
    const ctx = createRun();
    const result = await ctx.run({ INPUT_SERIAL_DIR: ctx.createBaseline() });
    expect(result).toMatchObject({ total: 3, passed: 3, files: 2, speedup: 2.5, success: true });
    expect(readFileSync(ctx.github, 'utf8')).toContain('speedup=2.5');
    const summary = readFileSync(ctx.summary, 'utf8');
    expect(summary).toContain('Serial comparison passed');
    expect(summary).toContain('2.50×');
    expect(summary).not.toContain('Estimated test speedup');
    expect(loadPreviousDurations(ctx.output)).toEqual({ [alpha]: 0.077, [beta]: 0.327 });
  });

  it('distinguishes serial-only failures from the parity diagnostics and escapes report content', async () => {
    const ctx = createRun();
    const dir = ctx.createBaseline([alpha, beta], { [alpha]: 'assertions' });
    await expect(ctx.run({ INPUT_SERIAL_DIR: dir })).rejects.toThrow('Serial comparison failed');
    const [failures, differences] = readFileSync(ctx.summary, 'utf8').split('### Serial comparison failed');
    expect(failures).toMatch(/^### Test failures/);
    expect(failures).toContain('Serial baseline');
    expect(failures).toContain('Expected: &lt;ready&gt; &amp; available<br>');
    expect(failures).toContain('bad &lt;/td&gt; | &lt;script&gt; &amp; input<br>try again');
    expect(failures).not.toMatch(/Shard 0|<script>|unused exception body|Missing on shards/);
    expect(differences).toContain('Missing on shards');
    expect(differences).not.toContain('IllegalArgumentException');
  });

  it('preserves setup exclusions when comparing with a clean serial run', async () => {
    const ctx = createRun([[alpha], [beta]], { excluded: [helper] });
    const result = await ctx.run({ INPUT_SERIAL_DIR: ctx.createBaseline() });
    expect(result).toMatchObject({ total: 3, success: true });
    expect(readFileSync(ctx.summary, 'utf8')).toContain(`\`${helper}\` (JUnit Platform)`);
    expect(loadPreviousDurations(ctx.output)).toEqual({ [alpha]: 0.077, [beta]: 0.327 });
  });

  it('requires a discovered class even when it is missing from both runs', async () => {
    const ctx = createRun();
    ctx.addCandidate(helper);
    await expect(ctx.run({ INPUT_SERIAL_DIR: ctx.createBaseline() })).rejects.toThrow(`missing test classes: ${helper}`);
    expect(readFileSync(ctx.summary, 'utf8'))
      .toContain(`Serial baseline listener validation failed: Missing JUnit execution: ${engine}/[class:${helper}]`);
    expect(loadPreviousDurations(ctx.output)).toEqual({});
  });

  it('validates the serial suite owner even when the case identities match', async () => {
    const ctx = createRun();
    const dir = ctx.createBaseline();
    copyFileSync(join(validation, 'TEST-wrong-class.xml'), join(dir, 'TEST-org.acme.BetaTest.xml'));
    await expect(ctx.run({ INPUT_SERIAL_DIR: dir })).rejects.toThrow(/Unexpected test case org.acme.BetaTest/);
  });

  it('never uses a Surefire-only baseline to excuse missing Failsafe reports', async () => {
    const ctx = createRun();
    ctx.addCandidate('org.acme.ExampleIT');
    await expect(ctx.run({ INPUT_SERIAL_DIR: ctx.createBaseline() })).rejects.toThrow('missing test classes: org.acme.ExampleIT');
  });

  it('keeps missing candidates fatal if the baseline did not complete successfully', async () => {
    const ctx = createRun();
    ctx.addCandidate(helper);
    const dir = ctx.createBaseline();
    patchRecord(dir, { exitCode: 1 });
    await expect(ctx.run({ INPUT_SERIAL_DIR: dir })).rejects
      .toThrow(/missing test classes: org.acme.TestClientFactory.*Serial Maven run failed/s);
  });

  it('rejects actual serial cases from a class excluded by setup', async () => {
    const ctx = createRun([[alpha], [beta]], { excluded: ['org.acme.DisabledTest'] });
    const dir = ctx.createBaseline([alpha, beta, 'org.acme.DisabledTest']);
    await expect(ctx.run({ INPUT_SERIAL_DIR: dir })).rejects
      .toThrow(/Unexpected class or wrong shard\/plugin for org.acme.DisabledTest.*Missing on shards/s);
    expect(loadPreviousDurations(ctx.output)).toEqual({});
  });

  it('reports a missing assigned class and its serial-only cases together', async () => {
    const ctx = createRun([[alpha, 'org.acme.DisabledTest'], [beta]]);
    const dir = ctx.createBaseline([alpha, beta, 'org.acme.DisabledTest']);
    rmSync(ctx.report(0, alpha));
    await expect(ctx.run({ INPUT_SERIAL_DIR: dir })).rejects.toThrow(/missing test classes: org.acme.AlphaTest.*Missing on shards/s);
  });

  it('reports independent problems in both runs together and leaves timing history untouched', async () => {
    const ctx = createRun([[alpha, 'org.example.FailingTest'], [beta]]);
    ctx.addCandidate(helper);
    const dir = ctx.createBaseline();
    rmSync(join(ctx.shard(0), 'execution.json'));
    patchRecord(ctx.shard(1), { elapsedMs: 20, exitCode: 2 });
    copyFileSync(join(validation, 'TEST-truncated.xml'), ctx.report(0, alpha));
    copyFileSync(join(validation, 'TEST-partial.xml'), ctx.report(1, beta));
    copyFileSync(join(validation, 'TEST-empty-passed.xml'), join(dir, 'TEST-invalid.xml'));
    writeFileSync(ctx.output, 'unchanged');
    const error = await ctx.run({ INPUT_SERIAL_DIR: dir }).catch((error) => error);
    const summary = readFileSync(ctx.summary, 'utf8');
    expect(summary).toMatch(/^### Test failures.*AssertionFailedError.*### Test coverage validation failed.*### Serial comparison failed/s);
    expect(summary.match(/FailingTest#failsAssertion/g)).toHaveLength(1);
    for (const issue of [
      'completion record', 'Maven failed on shard 1', 'TEST-org.acme.AlphaTest.xml', 'TEST-org.acme.BetaTest.xml',
      'Invalid JUnit testcase', 'TEST-invalid.xml', helper, 'Missing on shards', 'Extra on shards',
      'FailingTest#failsAssertion', 'FailingTest#throwsException',
    ]) {
      expect(error.message).toContain(issue);
      expect(summary).toContain(issue);
    }
    expect(readFileSync(ctx.output, 'utf8')).toBe('unchanged');
  });

  it.each([
    ['missing case', (dir) => rmSync(join(dir, 'TEST-org.acme.BetaTest.xml')), /Extra on shards/],
    ['extra case', (dir) => copyFileSync(join(dir, 'TEST-org.acme.BetaTest.xml'), join(dir, 'TEST-copy.xml')), /Missing on shards/],
    ['interruption', (dir) => rmSync(join(dir, 'execution.json')), /completion record/],
    ['Maven failure', (dir) => patchRecord(dir, { exitCode: 1 }), /Serial Maven run failed/],
    ['stale baseline', (dir) => patchRecord(dir, { manifestHash: digest({}) }), /Serial baseline .*stale manifest/],
    ['missing events', (dir) => rmSync(eventsFile(dir)), /Serial baseline .*Missing JUnit listener output/],
    ['invalid XML', (dir) => copyFileSync(join(validation, 'TEST-truncated.xml'), join(dir, 'TEST-bad.xml')), /Unreadable/],
  ])('rejects %s without changing the timing cache', async (_, change, message) => {
    const ctx = createRun();
    const dir = ctx.createBaseline();
    change(dir);
    writeFileSync(ctx.output, 'unchanged');
    await expect(ctx.run({ INPUT_SERIAL_DIR: dir, INPUT_FAIL_ON_FAILURE: 'false' })).rejects.toThrow(message);
    expect(readFileSync(ctx.output, 'utf8')).toBe('unchanged');
    expect(readFileSync(ctx.summary, 'utf8')).toContain('Serial comparison failed');
  });
});
