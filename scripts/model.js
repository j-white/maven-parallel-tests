import { resolve } from 'node:path';
import { SaxesParser } from 'saxes';

// Only walk direct children: profiles, pluginManagement and reporting can
// contain the same plugin names without binding anything to the lifecycle.
function parseProject(xml) {
  const stack = [{ text: '', children: [] }];
  const parser = new SaxesParser({ xmlns: true });
  parser.on('doctype', () => { throw new Error('DOCTYPE is unsupported in the effective POM'); });
  parser.on('opentag', ({ local }) => {
    const node = { name: local, text: '', children: [] };
    stack.at(-1).children.push(node);
    stack.push(node);
  });
  const append = (text) => { stack.at(-1).text += text; };
  parser.on('text', append);
  parser.on('cdata', append);
  parser.on('closetag', () => {
    const node = stack.pop();
    node.text = node.text.trim();
  });
  parser.write(xml).close();
  return stack[0].children[0];
}

const child = (node, name) => node?.children.find((item) => item.name === name);
const value = (node, name) => child(node, name)?.text;
const items = (node, list, name) => child(node, list)?.children.filter((item) => item.name === name) ?? [];

function checkPath(cwd, name, path, expected) {
  if (path !== undefined && resolve(cwd, path) !== resolve(cwd, expected)) {
    throw new Error(`Unsupported Maven ${name}: expected ${expected}`);
  }
}

const unsupported = new Set([
  'includes', 'excludes', 'includesFile', 'excludesFile', 'test', 'it.test', 'suiteXmlFiles',
  'groups', 'excludedGroups', 'includeJUnit5Engines', 'excludeJUnit5Engines', 'dependenciesToScan',
  'reportNameSuffix', 'statelessTestsetReporter', 'failIfNoTests', 'failIfNoSpecifiedTests',
]);
const switches = new Set([
  'skip', 'skipExec', 'skipTests', 'skipITs', 'maven.test.skip', 'maven.test.skip.exec',
  'testFailureIgnore', 'maven.test.failure.ignore', 'disableXmlReport',
]);

function checkOptions(options, provider, cwd) {
  for (const { name, text } of options?.children ?? []) {
    // Maven accepts both common properties and plugin-specific names such
    // as surefire.includesFile. A Failsafe selector doesn't affect mvn test.
    const prefixed = options.name === 'properties' && name.startsWith(`${provider}.`);
    const key = prefixed ? name.slice(provider.length + 1) : name;
    if (provider === 'surefire' && ['skipITs', 'it.test'].includes(key)) continue;
    if (unsupported.has(key) || (switches.has(key) && text.toLowerCase() !== 'false') ||
        (['skipAfterFailureCount', 'rerunFailingTestsCount'].includes(key) && text !== '0')) {
      throw new Error(`Unsupported ${provider} option: ${name}`);
    }
    if (key === 'testClassesDirectory') checkPath(cwd, name, text, 'target/test-classes');
    if (key === 'reportsDirectory') checkPath(cwd, name, text, `target/${provider}-reports`);
  }
}

function checkPlugin(project, plugins, provider, goals, cwd) {
  const artifact = `maven-${provider}-plugin`;
  const plugin = plugins.find((p) => value(p, 'artifactId') === artifact &&
    (value(p, 'groupId') ?? 'org.apache.maven.plugins') === 'org.apache.maven.plugins');
  if (!/^3\.\d/.test(value(plugin, 'version'))) {
    throw new Error(`Expected ${artifact} 3.x in build/plugins`);
  }
  checkOptions(child(project, 'properties'), provider, cwd);
  checkOptions(child(plugin, 'configuration'), provider, cwd);
  const bound = new Set();
  for (const execution of items(plugin, 'executions', 'execution')) {
    for (const { text: goal } of items(execution, 'goals', 'goal')) {
      if (!goals.includes(goal)) continue;
      // Without an explicit phase each supported mojo defaults to its namesake.
      if ((value(execution, 'phase') ?? goal) !== goal || bound.has(goal)) {
        throw new Error(`Expected one ${artifact}:${goal} execution in the ${goal} phase`);
      }
      bound.add(goal);
      checkOptions(child(execution, 'configuration'), provider, cwd);
    }
  }
  for (const goal of goals) {
    if (!bound.has(goal)) throw new Error(`Missing ${artifact}:${goal} execution`);
  }
}

export function validateModel(xml, goal, cwd) {
  if (!['test', 'verify'].includes(goal)) throw new Error('Expected Maven test or verify');
  const project = parseProject(xml);
  if (project.name !== 'project' || items(project, 'modules', 'module').length ||
      !['jar', 'war'].includes(value(project, 'packaging') ?? 'jar')) {
    throw new Error('Expected a single-module Java project (jar or war)');
  }
  const build = child(project, 'build');
  checkPath(cwd, 'directory', value(build, 'directory'), 'target');
  checkPath(cwd, 'outputDirectory', value(build, 'outputDirectory'), 'target/classes');
  checkPath(cwd, 'testOutputDirectory', value(build, 'testOutputDirectory'), 'target/test-classes');
  const plugins = items(build, 'plugins', 'plugin');
  checkPlugin(project, plugins, 'surefire', ['test'], cwd);
  if (goal === 'verify') checkPlugin(project, plugins, 'failsafe', ['integration-test', 'verify'], cwd);
}
