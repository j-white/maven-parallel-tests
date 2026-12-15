import { afterEach, beforeEach, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { digest, runIdentity } from '../scripts/identity.js';
import { mavenOptions } from '../scripts/discover.js';

let dir;
let env;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sample project '));
  env = {
    ...process.env,
    PATH: `${dir}:${process.env.PATH}`,
    GITHUB_OUTPUT: join(dir, 'output'),
    SPLIT_INDEX: '0',
    SHARDS_DIR: dir,
    RESULTS_DIR: join(dir, 'results'),
    INPUT_MAVEN_ARGS: 'test',
    INPUT_MAVEN_EXTRA_ARGS: '',
    APPLY_FAILSAFE: 'true',
    FIXTURE: resolve('fixtures/validation/TEST-org.acme.AlphaTest.xml'),
  };
  writeFileSync(join(dir, 'shard-0.txt'), 'org/acme/AlphaTest.java\n');
  mkdirSync(join(dir, 'listener/sharding'), { recursive: true });
  writeFileSync(join(dir, 'listener/sharding/Discover.class'), 'fixture');
  writeFileSync(join(dir, 'mvn'), `#!/usr/bin/env bash
printf '%s\\n' "$@" > args
test -s target/test-classes/META-INF/services/org.junit.platform.launcher.TestExecutionListener || exit 4
if [[ "$LISTENER" == yes ]]; then
  printf '%s\\n' 'BEGIN\t3' 'START\t[engine:sample]\tengine\t\t' \\
    'SUCCESSFUL\t[engine:sample]\tengine\t\t' 'END' > "$MPT_EVENTS/plan.tsv"
fi
if [[ "$REPORT" == yes ]]; then
  mkdir -p target/surefire-reports
  cp "$FIXTURE" target/surefire-reports/
fi
exit "$STATUS"
`, { mode: 0o755 });
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

function execute(overrides = {}, planned = 'test') {
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify({
    version: 3, run: runIdentity(env), optionsHash: digest(mavenOptions(planned)),
    buckets: [{ index: 0 }], unsharded: overrides.UNSHARDED === 'yes',
  }));
  return spawnSync('bash', [resolve('execute/run.sh')], {
    cwd: dir, encoding: 'utf8', env: { ...env, REPORT: 'yes', STATUS: '0', LISTENER: 'yes', ...overrides },
  });
}

it('preserves paths containing spaces and forwards Maven flags as data', () => {
  writeFileSync(join(dir, 'failsafe-0.txt'), 'org/acme/ExampleIT.java\n');
  const result = execute({ INPUT_MAVEN_ARGS: 'verify\n-Pci', INPUT_MAVEN_EXTRA_ARGS: '-Dvalue=*.txt' },
    'verify -Pci -Dvalue=*.txt');
  expect(result.status, result.stderr).toBe(0);
  expect(readFileSync(join(dir, 'args'), 'utf8').trim().split('\n')).toEqual([
    '--batch-mode', '--no-transfer-progress', 'verify', '-Pci', '-Dvalue=*.txt',
    `-Dsurefire.includesFile=${dir}/shard-0.txt`, `-Dfailsafe.includesFile=${dir}/failsafe-0.txt`,
  ]);
});

it('does not let a previous Maven run satisfy an empty shard', () => {
  mkdirSync(join(dir, 'target/surefire-reports'), { recursive: true });
  copyFileSync(env.FIXTURE, join(dir, 'target/surefire-reports/TEST-old.xml'));
  const result = execute({ REPORT: 'no' });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('no JUnit reports');
  expect(JSON.parse(readFileSync(join(env.RESULTS_DIR, 'execution.json'))))
    .toMatchObject({ exitCode: result.status, mavenExitCode: 0 });
  expect(existsSync(join(env.RESULTS_DIR, 'surefire-reports'))).toBe(false);
});

it('retains results and the Maven exit code even on failure', () => {
  expect(execute({ STATUS: '17' }).status).toBe(17);
  const status = JSON.parse(readFileSync(join(env.RESULTS_DIR, 'execution.json')));
  expect(status).toMatchObject({ index: 0, exitCode: 17 });
  expect(existsSync(join(env.RESULTS_DIR, 'surefire-reports/TEST-org.acme.AlphaTest.xml'))).toBe(true);
});

it.each([['0', 1], ['17', 17]])('requires listener output and preserves exit %s', (status, expected) => {
  const result = execute({ STATUS: status, LISTENER: 'no' });
  expect(result.status).toBe(expected);
  expect(result.stderr).toContain('Missing JUnit listener');
  expect(JSON.parse(readFileSync(join(env.RESULTS_DIR, 'execution.json'))))
    .toMatchObject({ exitCode: result.status, mavenExitCode: Number(status) });
  expect(existsSync(join(dir, 'target/test-classes/sharding/Discover.class'))).toBe(false);
});

it('runs explicitly unsharded tests without include files but with a completion record', () => {
  const result = execute({ UNSHARDED: 'yes' });
  expect(result.status, result.stderr).toBe(0);
  expect(readFileSync(join(dir, 'args'), 'utf8')).not.toContain('includesFile');
  expect(JSON.parse(readFileSync(join(env.RESULTS_DIR, 'execution.json'))).manifestHash).toHaveLength(64);
});

it('stops before Maven on empty includes or mismatched Failsafe setup', () => {
  expect(execute({ INPUT_MAVEN_ARGS: 'verify' }).status).toBe(1);
  writeFileSync(join(dir, 'shard-0.txt'), '');
  expect(execute().status).toBe(1);
  expect(existsSync(join(dir, 'args'))).toBe(false);
});

it('runs the baseline without include files and records its actual Maven time', () => {
  rmSync(join(dir, 'shard-0.txt'));
  const result = execute({ SPLIT_INDEX: 'serial', INPUT_MAVEN_ARGS: 'verify -Pci' }, 'verify -Pci');
  expect(result.status, result.stderr).toBe(0);
  expect(readFileSync(join(dir, 'args'), 'utf8').trim().split('\n')).toEqual([
    '--batch-mode', '--no-transfer-progress', 'verify', '-Pci',
  ]);
  const status = JSON.parse(readFileSync(join(env.RESULTS_DIR, 'execution.json')));
  expect(status).toMatchObject({ index: 'serial', exitCode: 0 });
  expect(status.startedAtMs).toBeGreaterThan(0);
  expect(status.elapsedMs).toBeGreaterThan(0);
});
