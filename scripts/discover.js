import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { walk } from './junit.js';
import { validateModel } from './model.js';
import { expectedNodes } from './evidence.js';
import { protocolVersion } from './identity.js';

const source = fileURLToPath(new URL('../execute/Discover.java', import.meta.url));
const protocol = fileURLToPath(new URL('../protocol/src/main/java/io/github/mavenparallel/Protocol.java', import.meta.url));

// Surefire often resolves the launcher as a provider dependency, outside the
// test classpath. If absent, the caller can resolve it using dependency:get.
export function launcherClasspath(classpath) {
  const paths = classpath?.split(delimiter).filter(Boolean) ?? [];
  const engine = paths.find((p) => basename(p).startsWith('junit-platform-engine-'));
  if (!engine) return;
  const launchers = paths.filter((p) => basename(p).startsWith('junit-platform-launcher-'));
  if (launchers.length) {
    if (launchers.length !== 1 || basename(launchers[0]) !== basename(engine).replace('platform-engine-', 'platform-launcher-')) {
      throw new Error('Expected one JUnit Platform launcher matching the engine version');
    }
    return paths.join(delimiter);
  }
  const version = basename(dirname(engine));
  const launcher = join(dirname(engine), '../..', 'junit-platform-launcher', version,
    `junit-platform-launcher-${version}.jar`);
  if (existsSync(launcher)) return [...paths, launcher].join(delimiter);
}

export function mavenOptions(args) {
  const options = args.trim().split(/\s+/);
  const goals = options.filter((value) => ['test', 'verify'].includes(value));
  if (goals.length !== 1) throw new Error('Specify exactly one Maven goal: test or verify');
  const goal = goals[0];
  options.splice(options.indexOf(goal), 1);
  for (let i = 0; i < options.length; i++) {
    const arg = options[i];
    if (['-s', '--settings', '-P', '--activate-profiles'].includes(arg) && options[i + 1] && !options[i + 1].startsWith('-')) {
      i++;
      continue;
    }
    if (/^-D(?:test(?:$|=)|it\.test|.*(?:skipTests|skipITs|test\.skip|test\.failure\.ignore)|(?:surefire|failsafe|junit)\.|groups|excludedGroups|includeJUnit5Engines|excludeJUnit5Engines|rerunFailingTestsCount|failIfNoTests|skipAfterFailureCount)/i.test(arg)
        || !/^(?:-D.+|-P.+|-B|-ntp|-q|-e|-U|--batch-mode|--no-transfer-progress)$/.test(arg)) {
      throw new Error(`Unsupported Maven option or test filter: ${arg.split('=')[0]}`);
    }
  }
  return { goal, options };
}

export function candidates(root, goal) {
  const tests = [];
  for (const path of walk(root)) {
    const file = relative(root, path).split(sep).join('/');
    if (!file.endsWith('.class') || file.includes('$')) continue;
    const simple = basename(file, '.class');
    const unit = /^Test|Test$|Tests$|TestCase$/.test(simple);
    const integration = goal === 'verify' && /^IT|IT$|ITCase$/.test(simple);
    if (unit && integration) throw new Error(`Class matches both plugins: ${file}`);
    if (unit || integration) tests.push({
      classname: file.slice(0, -6).replaceAll('/', '.'),
      relativePath: file.slice(0, -6) + '.java',
      failsafe: integration,
    });
  }
  if (!tests.length) throw new Error('No compiled Maven test candidates in ' + root);
  return tests.sort((a, b) => a.classname.localeCompare(b.classname));
}

export function inventory(tests, text) {
  const entries = new Map(tests.map((t) => [t.classname, { ...t, nodes: [] }]));
  const lines = text.trimEnd().split(/\r?\n/);
  const footer = lines.pop();
  if (lines.shift() !== `INVENTORY\t${protocolVersion}` || !lines.length ||
      footer !== `END\t${tests.length}\t${lines.length}`) {
    throw new Error('Incomplete JUnit discovery descriptors or candidate count');
  }
  for (const line of lines) {
    const [id, kind, parent, owner, disabled, extra] = line.split('\t');
    if (extra !== undefined || !entries.has(owner) || !['true', 'false'].includes(disabled)) {
      throw new Error(`Unsupported or missing JUnit discovery descriptor: ${id}`);
    }
    entries.get(owner).nodes.push({ id, kind, parent, disabled: disabled === 'true' });
  }
  const discovered = [...entries.values()].filter((t) => t.nodes.length);
  try {
    expectedNodes(discovered);
  } catch (error) {
    throw new Error(`Invalid JUnit discovery descriptor: ${error.message}`, { cause: error });
  }
  return {
    discovered,
    excluded: [...entries.values()].filter((t) => !t.nodes.length).map((t) => t.classname),
  };
}

const dependency = 'org.apache.maven.plugins:maven-dependency-plugin:3.8.1';

export function discoverCompiled(project, mavenArgs, output) {
  const cwd = resolve(project);
  const { goal, options } = mavenOptions(mavenArgs);
  const temp = mkdtempSync(join(tmpdir(), 'junit-discovery-'));
  const run = (command, ...args) => {
    const result = spawnSync(command, args, { cwd, stdio: 'inherit' });
    if (result.status !== 0) throw new Error(`${command} failed during compiled JUnit discovery`, { cause: result.error });
  };
  const mvn = (...args) => run('mvn', '-B', '-ntp', ...options, ...args);
  try {
    const model = join(temp, 'model.xml');
    const cp = join(temp, 'classpath');
    mvn('test-compile', `${dependency}:build-classpath`, `-Dmdep.outputFile=${cp}`,
      'org.apache.maven.plugins:maven-help-plugin:3.5.1:effective-pom', `-Doutput=${model}`);
    validateModel(readFileSync(model, 'utf8'), goal, cwd);
    const root = join(cwd, 'target/test-classes');
    const tests = candidates(root, goal);
    const deps = readFileSync(cp, 'utf8').trim();
    const engine = deps.split(delimiter).find((p) => basename(p).startsWith('junit-platform-engine-'));
    if (!engine) throw new Error('JUnit Platform engine missing from Maven test classpath');
    if (!launcherClasspath(deps)) {
      mvn(`${dependency}:get`, `-Dartifact=org.junit.platform:junit-platform-launcher:${basename(dirname(engine))}`, '-Dtransitive=false');
    }
    const resolved = launcherClasspath(deps);
    if (!resolved) throw new Error('Could not resolve the matching JUnit Platform launcher');
    const listener = resolve(output, 'listener');
    mkdirSync(listener, { recursive: true });
    const args = join(temp, 'args');
    const names = join(temp, 'names');
    const result = join(temp, 'inventory');
    const classpath = [listener, root, join(cwd, 'target/classes'), resolved].join(delimiter);
    writeFileSync(args, `--class-path ${JSON.stringify(classpath)}\n`);
    writeFileSync(names, tests.map((t) => t.classname).join('\n'));
    run('javac', `@${args}`, '-proc:none', '-d', listener, protocol, source);
    run('java', `@${args}`, 'sharding.Discover', names, result);
    return inventory(tests, new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(result)));
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
