import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { linkSetup } from '../scripts/link-setup.js';

let tmp;
let root;
let action;
let alias;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'setup-hook-'));
  root = join(tmp, 'caller');
  action = join(root, '.github/actions/test setup');
  alias = join(root, '.maven-parallel-tests/caller-setup');
  mkdirSync(action, { recursive: true });
  mkdirSync(join(root, '.maven-parallel-tests'));
});

afterEach(() => rmSync(tmp, { recursive: true, force: true }));

it.each(['action.yml', 'action.yaml'])('resolves a local %s and its sibling scripts', (metadata) => {
  writeFileSync(join(action, metadata), 'name: setup');
  writeFileSync(join(action, 'prepare.sh'), 'echo ok');
  linkSetup(root, './.github/actions/test setup');
  expect(realpathSync(alias)).toBe(realpathSync(action));
  expect(readFileSync(join(alias, 'prepare.sh'), 'utf8')).toBe('echo ok');
});

it('rejects missing metadata, absolute paths and traversal', () => {
  expect(() => linkSetup(root, '.github/actions/test setup')).toThrow(/action.yml/);
  expect(() => linkSetup(root, action)).toThrow(/relative/);
  expect(() => linkSetup(root, '../outside')).toThrow(/relative/);
});

it('rejects a directory or action file linked outside the checkout', () => {
  writeFileSync(join(tmp, 'action.yml'), 'name: outside');
  symlinkSync(tmp, join(root, 'outside'));
  symlinkSync(join(tmp, 'action.yml'), join(action, 'action.yml'));
  expect(() => linkSetup(root, 'outside')).toThrow(/inside/);
  expect(() => linkSetup(root, '.github/actions/test setup')).toThrow(/inside/);
});

it('will not overwrite an existing setup target', () => {
  writeFileSync(join(action, 'action.yml'), 'name: setup');
  writeFileSync(alias, 'existing');
  expect(() => linkSetup(root, '.github/actions/test setup')).toThrow(/EEXIST/);
  expect(readFileSync(alias, 'utf8')).toBe('existing');
});
