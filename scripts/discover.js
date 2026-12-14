import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { outerClass, parseReport } from './junit.js';

const source = fileURLToPath(new URL('../execute/Discover.java', import.meta.url));

// Surefire often resolves the launcher as a provider dependency, outside the
// test classpath. Only use the matching version already in the Maven repository.
export function launcherClasspath(classpath) {
  const paths = classpath?.split(delimiter).filter(Boolean) ?? [];
  if (paths.some((p) => basename(p).startsWith('junit-platform-launcher-'))) return paths.join(delimiter);
  const engine = paths.find((p) => basename(p).startsWith('junit-platform-engine-'));
  if (!engine) return;
  const version = basename(dirname(engine));
  const launcher = join(dirname(engine), '../..', 'junit-platform-launcher', version,
    `junit-platform-launcher-${version}.jar`);
  if (existsSync(launcher)) return [...paths, launcher].join(delimiter);
}

function discover(classpath, names) {
  const temp = mkdtempSync(join(tmpdir(), 'junit-discovery-'));
  try {
    // Large Maven classpaths can exceed the OS argument length limit.
    const args = join(temp, 'args');
    writeFileSync(args, `--class-path ${JSON.stringify(classpath)}\n`);
    const run = spawnSync('java', [`@${args}`, source], {
      input: names.join('\n'), encoding: 'utf8', timeout: 30000,
    });
    if (run.status !== 0) throw new Error('JUnit Platform discovery did not complete');
    const lines = run.stdout.trim().split(/\r?\n/);
    if (lines.length !== names.length || lines.some((line, i) =>
      line !== `${names[i]}\ttrue` && line !== `${names[i]}\tfalse`)) {
      throw new Error('Unexpected discovery response');
    }
    return lines.map((line) => line.endsWith('\ttrue'));
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

export function checkCandidates(dir, names) {
  if (!names.length || !existsSync(dir)) return {};
  const reports = new Map();
  for (const file of readdirSync(dir)) {
    const match = /^TEST-(.+)\.xml$/.exec(file);
    if (match) reports.set(outerClass(match[1]), file);
  }
  const missing = names.filter((name) => !reports.has(name));
  if (!missing.length) return {};

  // Require the same engine to recognize a class Maven actually ran. Missing
  // engines, absent bytecode and broken classpaths must never excuse a test.
  const control = names.find((name) => reports.has(name));
  if (!control) return {};
  const report = parseReport(readFileSync(join(dir, reports.get(control)), 'utf8'));
  const classpath = launcherClasspath(report.testClasspath);
  if (!classpath || !report.suites.some((s) => outerClass(s.name) === control && s.cases.length)) return {};
  const [recognized, ...found] = discover(classpath, [control, ...missing]);
  if (!recognized) return {};
  return Object.fromEntries(missing.map((name, i) => [name, found[i]]));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [manifest, index, dir] = process.argv.slice(2);
  const { tests } = JSON.parse(readFileSync(manifest, 'utf8')).buckets[index];
  const evidence = {};
  for (const provider of ['surefire', 'failsafe']) {
    const names = tests.filter((t) => t.provider === provider).map((t) => t.classname);
    try {
      Object.assign(evidence, checkCandidates(join(dir, `${provider}-reports`), names));
    } catch (error) {
      console.warn(`${provider} discovery unavailable (${error.message}). Merge will require other evidence.`);
    }
  }
  if (Object.keys(evidence).length) writeFileSync(join(dir, 'discovery.json'), JSON.stringify(evidence));
}
