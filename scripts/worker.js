import { spawnSync } from 'node:child_process';
import {
  appendFileSync, constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { mavenOptions } from './discover.js';
import { checkIdentity, digest } from './identity.js';

const env = process.env;
const plan = resolve(env.SHARDS_DIR);
const results = resolve(env.RESULTS_DIR);
const manifest = JSON.parse(readFileSync(join(plan, 'manifest.json'), 'utf8'));
checkIdentity(manifest, env);
const index = env.SPLIT_INDEX === 'serial' ? 'serial' : Number(env.SPLIT_INDEX);
if (index !== 'serial' && (String(index) !== env.SPLIT_INDEX || manifest.buckets[index]?.index !== index)) {
  throw new Error('Invalid shard index');
}
const args = `${env.INPUT_MAVEN_ARGS} ${env.INPUT_MAVEN_EXTRA_ARGS || ''}`.trim();
const options = mavenOptions(args);
if (digest(options) !== manifest.optionsHash) throw new Error('Use the same Maven arguments for setup and execute');
const goals = args.split(/\s+/);
if (index !== 'serial' && !manifest.unsharded) {
  for (const provider of options.goal === 'verify' ? ['surefire', 'failsafe'] : ['surefire']) {
    const path = join(plan, `${provider === 'surefire' ? 'shard' : 'failsafe'}-${index}.txt`);
    if (!readFileSync(path, 'utf8').trim()) throw new Error(`Empty includes for ${provider}`);
    goals.push(`-D${provider}.includesFile=${path}`);
    if (provider === 'surefire' && env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `shard-file=${path}\n`);
  }
}

mkdirSync(results);
const events = join(results, 'events');
mkdirSync(events);
const reports = ['surefire-reports', 'failsafe-reports'];
for (const folder of reports) {
  const dir = join('target', folder);
  if (!existsSync(dir)) continue;
  const previous = mkdtempSync(join('target', 'previous-reports-'));
  for (const file of readdirSync(dir)) {
    if (/^TEST-.*\.xml$/.test(file)) renameSync(join(dir, file), join(previous, file));
  }
}

// Install a service provider in the test output only, never in the packaged
// application or the project's source tree. Refuse to replace caller files.
const classes = 'target/test-classes';
const service = join(classes, 'META-INF/services/org.junit.platform.launcher.TestExecutionListener');
const listener = join(classes, 'sharding/Discover.class');
mkdirSync(join(classes, 'META-INF/services'), { recursive: true });
mkdirSync(join(classes, 'sharding'), { recursive: true });
copyFileSync(join(plan, 'listener/sharding/Discover.class'), listener, constants.COPYFILE_EXCL);
try {
  writeFileSync(service, 'sharding.Discover\n', { flag: 'wx' });
  try {
    const startedAtMs = Date.now();
    const run = spawnSync('mvn', ['--batch-mode', '--no-transfer-progress', ...goals], {
      env: { ...env, MPT_EVENTS: events }, stdio: 'inherit',
    });
    const elapsedMs = Date.now() - startedAtMs;
    const mavenExitCode = run.status ?? 1;
    process.exitCode = mavenExitCode;
    let count = 0;
    for (const folder of reports) {
      const dir = join('target', folder);
      if (!existsSync(dir)) continue;
      for (const file of readdirSync(dir)) {
        if (!/^TEST-.*\.xml$/.test(file)) continue;
        mkdirSync(join(results, folder), { recursive: true });
        copyFileSync(join(dir, file), join(results, folder, file));
        count++;
      }
    }
    if (!count || !readdirSync(events).length) {
      console.error(!count ? 'Maven produced no JUnit reports' : 'Missing JUnit listener output');
      process.exitCode = mavenExitCode || 1;
    }
    writeFileSync(join(results, 'execution.json'), JSON.stringify({
      index, exitCode: process.exitCode, mavenExitCode, startedAtMs, elapsedMs, manifestHash: digest(manifest),
    }));
    if (run.error) throw run.error;
  } finally {
    rmSync(service, { force: true });
  }
} finally {
  rmSync(listener, { force: true });
}
