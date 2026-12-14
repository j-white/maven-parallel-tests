import { beforeEach, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { checkCandidates, launcherClasspath } from '../scripts/discover.js';

vi.mock('node:child_process', () => ({ spawnSync: vi.fn() }));
beforeEach(() => { spawnSync.mockReset(); });

const control = 'org.acme.ControlTest';
const helper = 'org.acme.TestClientFactory';
const missing = 'org.acme.BetaTest';

function workspace({ onTestFinished }) {
  const dir = mkdtempSync(join(tmpdir(), 'discovery test '));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function withReport(context, name = control) {
  const dir = workspace(context);
  const file = `TEST-${name}.xml`;
  copyFileSync(new URL(`../fixtures/validation/${file}`, import.meta.url), join(dir, file));
  return dir;
}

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
});

it('probes only missing candidates and one positive control', (context) => {
  const dir = withReport(context);
  let argFile;
  spawnSync.mockImplementation((command, args, options) => {
    expect(command).toBe('java');
    expect(args[1]).toMatch(/Discover\.java$/);
    expect(options.input).toBe([control, helper, missing].join('\n'));
    argFile = args[0].slice(1);
    expect(readFileSync(argFile, 'utf8')).toContain('junit-platform-launcher');
    return { status: 0, stdout: `${control}\ttrue\n${helper}\tfalse\n${missing}\ttrue\n` };
  });
  expect(checkCandidates(dir, [helper, control, missing])).toEqual({ [helper]: false, [missing]: true });
  expect(existsSync(argFile)).toBe(false);
});

it('does not trust an engine that misses the known test', (context) => {
  spawnSync.mockReturnValue({ status: 0, stdout: `${control}\tfalse\n${helper}\tfalse\n` });
  expect(checkCandidates(withReport(context), [control, helper])).toEqual({});
});

it('rejects failed, partial or mismatched discovery responses', (context) => {
  const dir = withReport(context);
  for (const response of [
    { status: 1, stdout: `${control}\ttrue\n${helper}\tfalse\n` },
    { status: 0, stdout: `${control}\ttrue\n` },
    { status: 0, stdout: `${control}\ttrue\n${missing}\tfalse\n` },
  ]) {
    spawnSync.mockReturnValue(response);
    expect(() => checkCandidates(dir, [control, helper])).toThrow(/discovery/);
  }
});

it('leaves complete shards, missing controls and missing classpaths alone', (context) => {
  const dir = withReport(context);
  expect(checkCandidates(dir, [control])).toEqual({});
  expect(checkCandidates(dir, [missing])).toEqual({});
  const alpha = 'org.acme.AlphaTest';
  expect(checkCandidates(withReport(context, alpha), [alpha, helper])).toEqual({});
  expect(spawnSync).not.toHaveBeenCalled();
});
