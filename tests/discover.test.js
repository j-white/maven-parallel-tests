import { beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { candidates, discoverCompiled, inventory, launcherClasspath, mavenOptions } from '../scripts/discover.js';

vi.mock('node:child_process', () => ({ spawnSync: vi.fn() }));
beforeEach(() => { spawnSync.mockReset(); });

function workspace({ onTestFinished }) {
  const dir = mkdtempSync(join(tmpdir(), 'discovery test '));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeFiles(root, files) {
  for (const file of files) {
    const path = join(root, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '');
  }
}

describe('mavenOptions', () => {
  it('extracts the goal and preserves settings, profiles and other build options in order', () => {
    expect(mavenOptions('test')).toEqual({ goal: 'test', options: [] });
    expect(mavenOptions('  -B -s ci.xml verify\n-Pci   -Dcolor=never -ntp  ')).toEqual({
      goal: 'verify', options: ['-B', '-s', 'ci.xml', '-Pci', '-Dcolor=never', '-ntp'],
    });
    expect(mavenOptions('test --settings ci.xml --activate-profiles ci -q')).toEqual({
      goal: 'test', options: ['--settings', 'ci.xml', '--activate-profiles', 'ci', '-q'],
    });
  });

  it.each(['', 'install', 'test verify', 'test test'])('requires one supported goal: %s', (args) => {
    expect(() => mavenOptions(args)).toThrow(/exactly one Maven goal/);
  });

  it.each([
    'clean', '-s', '-P -B', '--settings -q', '-Dtest=FooTest', '-Dit.test=FooIT',
    '-DskipTests', '-DskipITs', '-Dmaven.test.skip=true', '-Dmaven.test.failure.ignore=true',
    '-Dsurefire.includesFile=custom', '-Dfailsafe.excludes=FooIT', '-Djunit.jupiter.tags=fast',
    '-Dgroups=fast', '-DexcludedGroups=slow', '-DincludeJUnit5Engines=junit-jupiter',
    '-DexcludeJUnit5Engines=junit-vintage', '-DrerunFailingTestsCount=2', '-DfailIfNoTests=false',
    '-DskipAfterFailureCount=1',
  ])('rejects unsupported options and test filters: %s', (option) => {
    expect(() => mavenOptions(`verify ${option}`)).toThrow(/Unsupported Maven option or test filter/);
  });
});

describe('candidates', () => {
  it('maps top-level compiled Surefire classes to sorted, unique include paths', (context) => {
    const root = workspace(context);
    writeFiles(root, [
      'FooTest.class', 'com/acme/BarTests.class', 'com/acme/TestBaz.class',
      'com/acme/SquareTest.class', 'com/acme/MoreCases.class', 'com/acme/MathTestCase.class',
      'com/acme/TestBothTest.class', 'com/acme/SquareTest$NestedTest.class', 'TestBaz$1.class',
      'TestPackage/Plain.class', 'OtherTest.java', 'OtherTestxclass', 'ExampleIT.class',
    ]);
    expect(candidates(root, 'test')).toEqual([
      { classname: 'com.acme.BarTests', relativePath: 'com/acme/BarTests.java', failsafe: false },
      { classname: 'com.acme.MathTestCase', relativePath: 'com/acme/MathTestCase.java', failsafe: false },
      { classname: 'com.acme.SquareTest', relativePath: 'com/acme/SquareTest.java', failsafe: false },
      { classname: 'com.acme.TestBaz', relativePath: 'com/acme/TestBaz.java', failsafe: false },
      { classname: 'com.acme.TestBothTest', relativePath: 'com/acme/TestBothTest.java', failsafe: false },
      { classname: 'FooTest', relativePath: 'FooTest.java', failsafe: false },
    ]);
  });

  it('adds all Failsafe patterns for verify and keeps Surefire separate', (context) => {
    const root = workspace(context);
    writeFiles(root, ['acme/FooIT.class', 'acme/ITBar.class', 'acme/WebITCase.class', 'acme/UnitTest.class']);
    expect(candidates(root, 'verify')).toEqual([
      { classname: 'acme.FooIT', relativePath: 'acme/FooIT.java', failsafe: true },
      { classname: 'acme.ITBar', relativePath: 'acme/ITBar.java', failsafe: true },
      { classname: 'acme.UnitTest', relativePath: 'acme/UnitTest.java', failsafe: false },
      { classname: 'acme.WebITCase', relativePath: 'acme/WebITCase.java', failsafe: true },
    ]);
  });

  it('rejects ambiguous assignments only when both providers are active', (context) => {
    const root = workspace(context);
    writeFiles(root, ['ITExampleTest.class']);
    expect(candidates(root, 'test')).toMatchObject([{ classname: 'ITExampleTest', failsafe: false }]);
    expect(() => candidates(root, 'verify')).toThrow(/both plugins: ITExampleTest.class/);
  });

  it('fails if no compiled classes match the active provider', (context) => {
    const root = workspace(context);
    writeFiles(root, ['OnlyIT.class', 'BaseTest$NestedTest.class', 'Plain.class']);
    expect(() => candidates(root, 'test')).toThrow(/No compiled Maven test candidates/);
  });
});

describe('inventory', () => {
  const unit = { classname: 'acme.SquareTest', relativePath: 'acme/SquareTest.java', failsafe: false };
  const integration = { classname: 'acme.WebIT', relativePath: 'acme/WebIT.java', failsafe: true };
  const square = '[engine:junit-jupiter]/[class:acme.SquareTest]';
  const web = '[engine:junit-jupiter]/[class:acme.WebIT]';
  const root = `${square}\tcontainer\t\t${unit.classname}\tfalse`;

  it('groups nested and dynamic descriptors by owner, preserving disabled flags and exclusions', () => {
    const nested = `${square}/[nested-class:Zero]`;
    const method = `${nested}/[method:squaresToZero()]`;
    const factory = `${square}/[test-factory:positiveSquares()]`;
    const template = `${square}/[test-template:bothSignsSquareToFour(int)]`;
    const tests = [
      unit, { classname: 'acme.BaseTest' }, { classname: 'acme.TestContract' },
      integration, { classname: 'acme.TestClientFactory' },
    ];
    const descriptors = [
      'INVENTORY\t3',
      `${web}\tcontainer\t\t${integration.classname}\ttrue`,
      root,
      `${nested}\tcontainer\t${square}\t${unit.classname}\tfalse`,
      `${method}\ttest\t${nested}\t${unit.classname}\ttrue`,
      `${factory}\tgenerator\t${square}\t${unit.classname}\tfalse`,
      `${template}\tgenerator\t${square}\t${unit.classname}\tfalse`,
      'END\t5\t6',
    ].join('\r\n') + '\r\n';
    expect(inventory(tests, descriptors)).toEqual({
      discovered: [
        { ...unit, nodes: [
          { id: square, kind: 'container', parent: '', disabled: false },
          { id: nested, kind: 'container', parent: square, disabled: false },
          { id: method, kind: 'test', parent: nested, disabled: true },
          { id: factory, kind: 'generator', parent: square, disabled: false },
          { id: template, kind: 'generator', parent: square, disabled: false },
        ] },
        { ...integration, nodes: [{ id: web, kind: 'container', parent: '', disabled: true }] },
      ],
      excluded: ['acme.BaseTest', 'acme.TestContract', 'acme.TestClientFactory'],
    });
  });

  it('uses explicit owners and parents without interpreting engine-specific ids', () => {
    const owner = '[engine:custom]/[suite:42]';
    const child = '[engine:custom]/[case:17]';
    const text = [
      'INVENTORY\t3',
      `${owner}\tcontainer\t\t${unit.classname}\tfalse`,
      `${child}\ttest\t${owner}\t${unit.classname}\tfalse`,
      'END\t1\t2',
    ].join('\n');
    expect(inventory([unit], text)).toEqual({
      discovered: [{ ...unit, nodes: [
        { id: owner, kind: 'container', parent: '', disabled: false },
        { id: child, kind: 'test', parent: owner, disabled: false },
      ] }],
      excluded: [],
    });
  });

  it.each([
    ['empty descriptor', ['']],
    ['missing field', [`${square}\tcontainer\t\t${unit.classname}`]],
    ['missing id', [`\tcontainer\t\t${unit.classname}\tfalse`]],
    ['invalid disabled flag', [`${square}\tcontainer\t\t${unit.classname}\tunknown`]],
    ['unknown kind', [`${square}\tother\t\t${unit.classname}\tfalse`]],
    ['missing owner', [`${square}\tcontainer\t\t\tfalse`]],
    ['unknown owner', [root, `${web}\tcontainer\t\t${integration.classname}\tfalse`]],
    ['duplicate id', [root, root]],
    ['cycle', [root, `loop\tcontainer\tloop\t${unit.classname}\tfalse`]],
    ['pre-registered invocation', [root, `factory\tgenerator\t${square}\t${unit.classname}\tfalse`,
      `invocation\ttest\tfactory\t${unit.classname}\tfalse`]],
    ['unknown parent', [root, `${square}/[method:run()]\ttest\tmissing\t${unit.classname}\tfalse`]],
  ])('rejects a discovery descriptor with %s', (_, rows) => {
    const text = ['INVENTORY\t3', ...rows, `END\t1\t${rows.length}`].join('\n');
    expect(() => inventory([unit], text)).toThrow(/discovery descriptor/);
  });

  it('rejects a parent belonging to a different owner', () => {
    const text = [
      'INVENTORY\t3', root,
      `${web}\tcontainer\t\t${integration.classname}\tfalse`,
      `${square}/[method:run()]\ttest\t${web}\t${unit.classname}\tfalse`,
      'END\t2\t3',
    ].join('\n');
    expect(() => inventory([unit, integration], text)).toThrow(/discovery descriptor/);
  });

  it.each(['', 'INVENTORY\t2\n', 'BEGIN\t3\n'])('rejects absent or invalid headers: %j', (header) => {
    expect(() => inventory([unit], `${header}${root}\nEND\t1\t1`)).toThrow(/discovery descriptor/);
  });

  it.each(['', 'END\t1\t2', 'END\t2\t1'])('fails on truncated output or wrong counts: %s', (footer) => {
    expect(() => inventory([unit], `INVENTORY\t3\n${root}\n${footer}`)).toThrow(/discovery descriptor/);
  });
});

it('locates only the launcher matching the engine version from the local repository', (context) => {
  const dir = workspace(context);
  const jar = (module, version) => join(dir, `junit-platform-${module}`, version, `junit-platform-${module}-${version}.jar`);
  const engine = jar('engine', '1.10.3');
  expect(launcherClasspath(engine)).toBeUndefined();
  for (const version of ['1.10.4', '1.10.3']) {
    mkdirSync(join(dir, 'junit-platform-launcher', version), { recursive: true });
    writeFileSync(jar('launcher', version), '');
    if (version !== '1.10.3') expect(launcherClasspath(engine)).toBeUndefined();
  }
  const matched = [engine, jar('launcher', '1.10.3')].join(delimiter);
  expect(launcherClasspath(engine)).toBe(matched);
  expect(launcherClasspath(matched)).toBe(matched);
  expect(() => launcherClasspath([engine, jar('launcher', '1.10.4')].join(delimiter))).toThrow(/matching/);
});

describe('discoverCompiled', () => {
  const model = `<project><build><plugins><plugin>
    <artifactId>maven-surefire-plugin</artifactId><version>3.5.4</version>
    <executions><execution><goals><goal>test</goal></goals></execution></executions>
  </plugin></plugins></build></project>`;

  function mockCompile(project, classpath) {
    writeFiles(join(project, 'target/test-classes'), ['acme/RealTest.class', 'acme/TestClientFactory.class']);
    spawnSync.mockImplementationOnce((command, args, options) => {
      expect(command).toBe('mvn');
      expect(options.cwd).toBe(project);
      expect(args).toEqual(expect.arrayContaining(['test-compile', '-Pci']));
      const output = (key) => args.find((arg) => arg.startsWith(key)).slice(key.length);
      writeFileSync(output('-Doutput='), model);
      writeFileSync(output('-Dmdep.outputFile='), classpath);
      return { status: 0 };
    });
  }

  it('passes every candidate to the launcher and cleans temporary discovery files', (context) => {
    const dir = workspace(context);
    const output = join(dir, 'shards');
    const id = '[engine:junit-jupiter]/[class:acme.RealTest]';
    mockCompile(dir, ['junit-platform-engine-1.10.3.jar', 'junit-platform-launcher-1.10.3.jar'].join(delimiter));
    let argFile;
    spawnSync.mockImplementationOnce((command, args) => {
      expect(command).toBe('javac');
      expect(args).toContain(join(output, 'listener'));
      expect(args.at(-1)).toMatch(/Discover\.java$/);
      argFile = args[0].slice(1);
      const classpath = readFileSync(argFile, 'utf8');
      expect(classpath).toContain('junit-platform-launcher');
      expect(classpath).toContain(join(dir, 'target/test-classes'));
      return { status: 0 };
    });
    spawnSync.mockImplementationOnce((command, [args, main, names, result]) => {
      expect(command).toBe('java');
      expect(args).toBe(`@${argFile}`);
      expect(main).toBe('sharding.Discover');
      expect(readFileSync(names, 'utf8')).toBe('acme.RealTest\nacme.TestClientFactory');
      writeFileSync(result, `INVENTORY\t3\n${id}\tcontainer\t\tacme.RealTest\tfalse\nEND\t2\t1\n`);
      return { status: 0 };
    });
    expect(discoverCompiled(dir, 'test -Pci', output)).toEqual({
      discovered: [{
        classname: 'acme.RealTest', relativePath: 'acme/RealTest.java', failsafe: false,
        nodes: [{ id, kind: 'container', parent: '', disabled: false }],
      }],
      excluded: ['acme.TestClientFactory'],
    });
    expect(existsSync(argFile)).toBe(false);
  });

  it('fails closed if the test classpath lacks a JUnit Platform engine', (context) => {
    const dir = workspace(context);
    mockCompile(dir, 'other.jar');
    expect(() => discoverCompiled(dir, 'test -Pci', join(dir, 'shards'))).toThrow(/engine missing/);
    expect(spawnSync).toHaveBeenCalledTimes(1);
  });

  it('propagates failed subprocesses and removes temporary files', (context) => {
    const dir = workspace(context);
    mockCompile(dir, ['junit-platform-engine-1.10.3.jar', 'junit-platform-launcher-1.10.3.jar'].join(delimiter));
    spawnSync.mockReturnValueOnce({ status: 0 }).mockReturnValueOnce({ status: 1 });
    expect(() => discoverCompiled(dir, 'test -Pci', join(dir, 'shards'))).toThrow(/java failed during compiled JUnit discovery/);
    const argFile = spawnSync.mock.calls.at(-1)[1][0].slice(1);
    expect(existsSync(argFile)).toBe(false);
  });
});
