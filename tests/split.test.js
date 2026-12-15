import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { candidates, discoverCompiled, mavenOptions } from '../scripts/discover.js';
import {
  reconcile,
  binPack,
  loadDurationsFromJson,
  parseDurationsFromXml,
  loadDurationsFromReportsDir,
  main,
} from '../scripts/split.js';

vi.mock('../scripts/discover.js', async (importOriginal) => ({
  ...await importOriginal(),
  discoverCompiled: vi.fn(),
}));

const REPO_ROOT = new URL('..', import.meta.url).pathname;
const FIXTURE_REPORTS = join(REPO_ROOT, 'fixtures/junit-reports');

let tmp;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'split-test-'));
  discoverCompiled.mockReset().mockImplementation((project, args) => {
    const tests = candidates(join(project, 'target/test-classes'), mavenOptions(args).goal);
    const helpers = new Set(['org.acme.BaseTest', 'org.acme.TestClientFactory']);
    return {
      discovered: tests.filter((t) => !helpers.has(t.classname)).map((t) => {
        const id = `[engine:junit-jupiter]/[class:${t.classname}]`;
        return {
          ...t,
          nodes: [
            { id, kind: 'container', parent: '', disabled: false },
            { id: `${id}/[method:run()]`, kind: 'test', parent: id, disabled: false },
          ],
        };
      }),
      excluded: tests.filter((t) => helpers.has(t.classname)).map((t) => t.classname),
    };
  });
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function writeClass(classname) {
  const file = join(tmp, 'target/test-classes', classname.replaceAll('.', '/') + '.class');
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, '');
  return file;
}

describe('parseDurationsFromXml', () => {
  it('extracts <testsuite time> per name', () => {
    const xml = `<?xml version="1.0"?>
<testsuite name="com.acme.FooTest" time="1.5"/>`;
    expect(parseDurationsFromXml(xml)).toEqual({ 'com.acme.FooTest': 1.5 });
  });

  it('handles malformed XML without throwing', () => {
    expect(parseDurationsFromXml('<not-xml')).toEqual({});
    expect(parseDurationsFromXml('')).toEqual({});
  });

  it('sums durations when the same suite appears twice', () => {
    const xml = `<testsuites>
      <testsuite name="com.acme.FooTest" time="1.0"/>
      <testsuite name="com.acme.FooTest" time="2.0"/>
    </testsuites>`;
    expect(parseDurationsFromXml(xml)).toEqual({ 'com.acme.FooTest': 3.0 });
  });

  it('round-trips a realistic Surefire XML from the captured fixture', () => {
    const xml = readFileSync(
      join(FIXTURE_REPORTS, 'TEST-com.example.app.graphql.BookApiTest.xml'),
      'utf8',
    );
    const out = parseDurationsFromXml(xml);
    expect(out['com.example.app.graphql.BookApiTest']).toBeGreaterThan(0);
  });
});

describe('loadDurationsFromReportsDir', () => {
  it('walks the captured fixtures and returns all known classes', () => {
    const d = loadDurationsFromReportsDir(FIXTURE_REPORTS);
    expect(Object.keys(d).length).toBeGreaterThanOrEqual(10);
    for (const v of Object.values(d)) expect(v).toBeGreaterThan(0);
  });

  it('ignores non-TEST-*.xml files', () => {
    writeFileSync(join(tmp, 'TEST-NotXml.txt'), 'ignored');
    writeFileSync(join(tmp, 'random.xml'), '<testsuite name="x" time="1"/>');
    expect(loadDurationsFromReportsDir(tmp)).toEqual({});
  });
});

describe('loadDurationsFromJson', () => {
  it('reads the durations subobject when present', () => {
    const path = join(tmp, 'd.json');
    writeFileSync(path, JSON.stringify({ generatedAt: 'x', durations: { 'a.B': 1.5 } }));
    expect(loadDurationsFromJson(path)).toEqual({ 'a.B': 1.5 });
  });

  it('tolerates a flat shape', () => {
    const path = join(tmp, 'd.json');
    writeFileSync(path, JSON.stringify({ 'a.B': 2 }));
    expect(loadDurationsFromJson(path)).toEqual({ 'a.B': 2 });
  });

  it('returns {} for missing or corrupt files', () => {
    expect(loadDurationsFromJson(join(tmp, 'nope.json'))).toEqual({});
    writeFileSync(join(tmp, 'bad.json'), '{not json');
    expect(loadDurationsFromJson(join(tmp, 'bad.json'))).toEqual({});
  });
});

describe('reconcile (drift heuristic)', () => {
  const discovered = [
    { classname: 'a.Established1', relativePath: 'a/Established1.java' },
    { classname: 'a.Established2', relativePath: 'a/Established2.java' },
    { classname: 'a.NewTest', relativePath: 'a/NewTest.java' },
  ];

  it('assigns mean duration of established tests to new tests, never 0', () => {
    const result = reconcile(discovered, { 'a.Established1': 2, 'a.Established2': 4 });
    const newTest = result.find((t) => t.classname === 'a.NewTest');
    expect(newTest.isNew).toBe(true);
    expect(newTest.duration).toBeCloseTo(3.0, 6);
    expect(newTest.duration).toBeGreaterThan(0);
  });

  it('discards orphan history entries (tests deleted from source)', () => {
    const result = reconcile(discovered, {
      'a.Established1': 1,
      'a.Established2': 1,
      'a.Deleted': 999,
    });
    expect(result.map((t) => t.classname)).not.toContain('a.Deleted');
  });

  it('falls back to default duration when no history exists', () => {
    const result = reconcile(discovered, {});
    for (const t of result) {
      expect(t.isNew).toBe(true);
      expect(t.duration).toBeGreaterThan(0);
    }
  });
});

describe('binPack', () => {
  it('produces splitTotal buckets and assigns every test exactly once', () => {
    const tests = Array.from({ length: 23 }, (_, i) => ({
      classname: `T${i}`,
      relativePath: `T${i}.java`,
      duration: Math.random() * 5 + 0.1,
    }));
    const buckets = binPack(tests, 5);
    expect(buckets).toHaveLength(5);
    const flat = buckets.flatMap((b) => b.tests.map((t) => t.classname));
    expect(new Set(flat).size).toBe(23);
  });

  it('keeps the makespan close to optimal via LPT', () => {
    const tests = [
      { classname: 'A', relativePath: 'A.java', duration: 10 },
      { classname: 'B', relativePath: 'B.java', duration: 5 },
      { classname: 'C', relativePath: 'C.java', duration: 5 },
      { classname: 'D', relativePath: 'D.java', duration: 4 },
      { classname: 'E', relativePath: 'E.java', duration: 3 },
      { classname: 'F', relativePath: 'F.java', duration: 3 },
    ];
    const buckets = binPack(tests, 3);
    const totals = buckets.map((b) => b.totalDuration).sort((a, b) => a - b);
    expect(totals[totals.length - 1] - totals[0]).toBeLessThanOrEqual(2);
  });

  it('handles the single-shard degenerate case', () => {
    const tests = [{ classname: 'A', relativePath: 'A.java', duration: 1 }];
    const buckets = binPack(tests, 1);
    expect(buckets).toHaveLength(1);
    expect(buckets[0].tests).toHaveLength(1);
  });

  it('caps the shard count to avoid empty includes files', () => {
    const tests = [
      { classname: 'A', relativePath: 'A.java', duration: 1 },
      { classname: 'B', relativePath: 'B.java', duration: 2 },
    ];
    const buckets = binPack(tests, 5);
    expect(buckets).toHaveLength(2);
    expect(buckets.flatMap((b) => b.tests).length).toBe(2);
  });

  it('throws when splitTotal < 1', () => {
    expect(() => binPack([], 0)).toThrow();
  });

  it('breaks ties deterministically by classname', () => {
    const tests = [
      { classname: 'B', relativePath: 'B.java', duration: 1 },
      { classname: 'A', relativePath: 'A.java', duration: 1 },
      { classname: 'C', relativePath: 'C.java', duration: 1 },
    ];
    const first = binPack(tests, 2);
    const second = binPack(tests, 2);
    expect(first.map((b) => b.tests.map((t) => t.classname))).toEqual(
      second.map((b) => b.tests.map((t) => t.classname)),
    );
  });
});

describe('main (CLI integration)', () => {
  it('writes shard files, manifest, and GITHUB_OUTPUT', async () => {
    writeClass('com.acme.AlphaTest');
    writeClass('com.acme.BetaTest');
    writeClass('com.acme.GammaTest');
    writeClass('com.acme.DeltaTest');
    const outputDir = join(tmp, 'shards');
    const githubOutput = join(tmp, 'gh-output');
    writeFileSync(githubOutput, '');
    const summary = await main(
      [
        `--working-directory=${tmp}`,
        '--split-total=2',
        `--output-dir=${outputDir}`,
        `--reports-dir=${FIXTURE_REPORTS}`,
      ],
      { GITHUB_OUTPUT: githubOutput },
    );
    expect(discoverCompiled).toHaveBeenCalledWith(tmp, 'test', outputDir);
    expect(summary.discovered).toBe(4);
    expect(summary.matrixJson).toBe('[0,1]');

    const shardFiles = readdirSync(outputDir).sort();
    expect(shardFiles).toEqual(['manifest.json', 'shard-0.txt', 'shard-1.txt']);

    const shard0 = readFileSync(join(outputDir, 'shard-0.txt'), 'utf8').trim().split('\n');
    const shard1 = readFileSync(join(outputDir, 'shard-1.txt'), 'utf8').trim().split('\n');
    const all = [...shard0, ...shard1].sort();
    expect(all).toEqual([
      'com/acme/AlphaTest.java',
      'com/acme/BetaTest.java',
      'com/acme/DeltaTest.java',
      'com/acme/GammaTest.java',
    ]);

    const ghOutput = readFileSync(githubOutput, 'utf8');
    expect(ghOutput).toMatch(/^matrix-json=\[0,1\]$/m);
    expect(ghOutput).toMatch(/^total-tests=4$/m);
  });

  it('rejects invalid split-total', async () => {
    await expect(main([`--working-directory=${tmp}`, '--split-total=0'], {})).rejects.toThrow();
    await expect(main([`--working-directory=${tmp}`, '--split-total=abc'], {})).rejects.toThrow();
    expect(discoverCompiled).not.toHaveBeenCalled();
  });

  it('rejects legacy source filters before compiling the project', async () => {
    await expect(main(['--test-globs=**/*Test.java'], {})).rejects.toThrow(/Source filters/);
    await expect(main([], { INPUT_TEST_SOURCE_DIRS: 'custom' })).rejects.toThrow(/Source filters/);
    await expect(main([], { INPUT_FAILSAFE_GLOBS: '**/*IT.java' })).rejects.toThrow(/Source filters/);
    expect(discoverCompiled).not.toHaveBeenCalled();
  });

  it('keeps the full compiled inventory in one bucket for an unsharded run', async () => {
    writeClass('AlphaTest');
    writeClass('ExampleIT');
    const result = await main([], {
      GITHUB_WORKSPACE: tmp, INPUT_UNSHARDED: 'true', INPUT_MAVEN_ARGS: 'verify',
    });
    expect(result).toMatchObject({ discovered: 2, splitTotal: 1, matrixJson: '[0]' });
    const manifest = JSON.parse(readFileSync(join(tmp, 'shards/manifest.json')));
    expect(manifest).toMatchObject({ unsharded: true, buckets: [{ testCount: 2 }] });
  });
});

describe('Maven discovery and timing history', () => {
  it('discovers only Surefire for test and uses independent include files for verify', async () => {
    const units = [
      'AlphaTest', 'BetaTest', 'DeltaTest', 'EpsilonTest', 'GammaTest', 'SquareTest', 'ZetaTests',
    ];
    for (const name of [...units, 'SquareTest$Zero', 'MoreCases', 'TestClientFactory', 'BaseTest', 'ExampleIT']) {
      writeClass(`org.acme.${name}`);
    }
    const config = {
      INPUT_WORKING_DIRECTORY: tmp,
      INPUT_OUTPUT_DIR: join(tmp, 'shards'), INPUT_SPLIT_TOTAL: '9',
    };
    expect(await main([], config)).toMatchObject({ discovered: 7, splitTotal: 7 });
    const result = await main(['--maven-args=verify -Pci'], config);
    expect(discoverCompiled).toHaveBeenLastCalledWith(tmp, 'verify -Pci', config.INPUT_OUTPUT_DIR);
    expect(result).toMatchObject({ discovered: 8, splitTotal: 8 });
    const manifest = JSON.parse(readFileSync(join(config.INPUT_OUTPUT_DIR, 'manifest.json')));
    expect(manifest).toMatchObject({
      version: 3, totalTests: 8, excluded: ['org.acme.BaseTest', 'org.acme.TestClientFactory'],
    });
    const assigned = manifest.buckets.flatMap((b) => b.tests.map((t) => t.classname));
    expect(assigned.sort()).toEqual([...units, 'ExampleIT'].map((name) => `org.acme.${name}`).sort());
    for (const { index, tests } of manifest.buckets) {
      const itClass = tests[0].classname.endsWith('IT');
      expect(tests[0].provider).toBe(itClass ? 'failsafe' : 'surefire');
      const id = `[engine:junit-jupiter]/[class:${tests[0].classname}]`;
      expect(tests[0].nodes).toEqual([
        { id, kind: 'container', parent: '', disabled: false },
        { id: `${id}/[method:run()]`, kind: 'test', parent: id, disabled: false },
      ]);
      const file = (name) => readFileSync(join(config.INPUT_OUTPUT_DIR, `${name}-${index}.txt`), 'utf8');
      expect(file(itClass ? 'shard' : 'failsafe')).toContain('%regex[(?!).*]');
      expect(file(itClass ? 'failsafe' : 'shard')).toContain(tests[0].classname.replaceAll('.', '/') + '.java');
    }
  });

  it('fails on zero discovery or overlapping provider patterns', async () => {
    writeClass('org.acme.TestClientFactory');
    await expect(main([`--working-directory=${tmp}`], {})).rejects.toThrow(/No tests found by JUnit discovery/);
    writeClass('ITExampleTest');
    await expect(main([`--working-directory=${tmp}`, '--maven-args=verify'], {})).rejects.toThrow(/both plugins/);
  });

  it('handles a cold start, then renames, deletions, additions and a new shard count', async () => {
    const history = join(tmp, 'durations.json');
    const args = [`--working-directory=${tmp}`, `--durations-json=${history}`];
    const old = writeClass('OldTest');
    const deleted = writeClass('DeleteTest');
    writeClass('KeepTest');
    writeFileSync(history, 'broken');
    expect(await main([...args, '--split-total=2'], {})).toMatchObject({ newTests: 3, splitTotal: 2 });
    writeFileSync(history, JSON.stringify({ durations: {
      KeepTest: 3, OldTest: 7, DeleteTest: 21, AddedTest: 1e100, RenamedTest: 'bad',
    } }));
    rmSync(old);
    rmSync(deleted);
    writeClass('AddedTest');
    writeClass('RenamedTest');
    expect(await main([...args, '--split-total=3'], {})).toMatchObject({
      newTests: 2, historicalEntries: 1, bucketTotals: [3, 3, 3],
    });
  });
});
