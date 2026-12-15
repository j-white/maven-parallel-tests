import { expect, it } from 'vitest';
import { validateModel } from '../scripts/model.js';

// Reduced from the generated sample effective POM. target/ is not checked in.
const cwd = '/work/sample-maven';
const surefire = `<plugin>
  <artifactId>maven-surefire-plugin</artifactId><version>3.5.4</version>
  <executions><execution><id>default-test</id><phase>test</phase>
    <goals><goal>test</goal></goals>
  </execution></executions>
</plugin>`;
const failsafe = `<plugin>
  <groupId>org.apache.maven.plugins</groupId>
  <artifactId>maven-failsafe-plugin</artifactId><version>3.5.4</version>
  <executions><execution>
    <goals><goal>integration-test</goal><goal>verify</goal></goals>
  </execution></executions>
</plugin>`;

function model({ plugins = surefire + failsafe, properties = '', build = '', extra = '' } = {}) {
  return `<project xmlns="http://maven.apache.org/POM/4.0.0">
    ${extra}<properties>${properties}</properties>
    <build>${build}<plugins>${plugins}</plugins></build>
  </project>`;
}

function configure(plugin, options, scope = 'plugin') {
  return plugin.replace(`</${scope}>`, `<configuration>${options}</configuration></${scope}>`);
}

it('accepts standard compiled paths and reports with separate Failsafe executions', () => {
  const separate = failsafe.replace('<goal>verify', '</goals></execution><execution><goals><goal>verify');
  const xml = model({
    build: `<directory>${cwd}/target</directory><outputDirectory>target/classes</outputDirectory>
      <testOutputDirectory>${cwd}/target/test-classes</testOutputDirectory>`,
    plugins: configure(surefire, '<reportsDirectory>target/surefire-reports</reportsDirectory>') +
      configure(separate, `<testClassesDirectory>target/test-classes</testClassesDirectory>
        <reportsDirectory>${cwd}/target/failsafe-reports</reportsDirectory>`, 'execution'),
    properties: '<skipTests>false</skipTests><skipITs>false</skipITs><surefire.version>3.5.4</surefire.version>',
  });
  expect(() => validateModel(xml, 'verify', cwd)).not.toThrow();
});

it('allows Quarkus unit tests with skipITs and unrelated configuration', () => {
  const xml = model({
    properties: '<skipITs>true</skipITs>',
    plugins: configure(surefire, `<argLine>@{argLine}</argLine>
      <systemPropertyVariables><java.util.logging.manager>org.jboss.logmanager.LogManager</java.util.logging.manager>
      </systemPropertyVariables>`) + failsafe,
    build: `<pluginManagement><plugins>${configure(surefire, '<includes/>')}</plugins></pluginManagement>`,
    extra: '<profiles><profile><properties><skipTests>true</skipTests></properties></profile></profiles>',
  });
  expect(() => validateModel(xml, 'test', cwd)).not.toThrow();
  expect(() => validateModel(xml, 'verify', cwd)).toThrow(/skipITs/);
});

it('requires real Apache build plugins for the requested lifecycle', () => {
  const managed = `<pluginManagement><plugins>${surefire}</plugins></pluginManagement>`;
  expect(() => validateModel(model({ plugins: '', build: managed }), 'test', cwd)).toThrow(/surefire/);
  const other = surefire.replace('<plugin>', '<plugin><groupId>org.other</groupId>');
  expect(() => validateModel(model({ plugins: other }), 'test', cwd)).toThrow(/surefire/);
  const unitOnly = model({ plugins: surefire });
  expect(() => validateModel(unitOnly, 'test', cwd)).not.toThrow();
  expect(() => validateModel(unitOnly, 'verify', cwd)).toThrow(/failsafe/);
});

it.each([
  [surefire.replace('3.5.4', '2.22.2') + failsafe, /surefire.*3\.x/],
  [surefire + failsafe.replace('3.5.4', '4.0.0'), /failsafe.*3\.x/],
  [surefire.replace('<goal>test</goal>', '') + failsafe, /surefire.*test/],
  [surefire.replace('<phase>test', '<phase>none') + failsafe, /surefire.*test/],
  [surefire + failsafe.replace('<goal>integration-test</goal>', ''), /failsafe.*integration-test/],
  [surefire + failsafe.replace('<goal>verify</goal>', ''), /failsafe.*verify/],
  [surefire + failsafe.replace('<goal>verify', '<goal>verify</goal><goal>verify'), /failsafe.*verify/],
])('rejects incompatible plugins or lifecycle bindings (%#)', (plugins, message) => {
  expect(() => validateModel(model({ plugins }), 'verify', cwd)).toThrow(message);
});

it.each([
  'includes', 'excludes', 'includesFile', 'excludesFile', 'test', 'suiteXmlFiles',
  'groups', 'excludedGroups', 'includeJUnit5Engines', 'excludeJUnit5Engines',
  'skipTests', 'skip', 'skipExec', 'disableXmlReport', 'testFailureIgnore',
  'skipAfterFailureCount', 'rerunFailingTestsCount', 'reportNameSuffix',
  'reportsDirectory', 'testClassesDirectory', 'statelessTestsetReporter', 'dependenciesToScan',
  'failIfNoTests', 'failIfNoSpecifiedTests',
])('rejects %s on plugins and executions', (key) => {
  const values = {
    includes: '<include>**/Foo.java</include>', excludes: '<exclude>**/Bar.java</exclude>',
    statelessTestsetReporter: '<disable>true</disable>', reportsDirectory: 'target/other-reports',
    testClassesDirectory: 'target/other-classes', skipAfterFailureCount: '1', rerunFailingTestsCount: '2',
    failIfNoTests: 'false', failIfNoSpecifiedTests: 'false',
  };
  const value = values[key] ?? 'true';
  const option = `<${key}>${value}</${key}>`;
  const unit = model({ plugins: configure(surefire, option) });
  const integration = model({ plugins: surefire + configure(failsafe, option, 'execution') });
  expect(() => validateModel(unit, 'test', cwd)).toThrow(key);
  expect(() => validateModel(integration, 'test', cwd)).not.toThrow();
  expect(() => validateModel(integration, 'verify', cwd)).toThrow(key);
});

it.each([
  'surefire.includesFile', 'failsafe.excludes', 'groups', 'excludedGroups', 'it.test',
  'maven.test.skip', 'maven.test.skip.exec', 'maven.test.failure.ignore', 'surefire.disableXmlReport',
])('checks Maven property %s', (key) => {
  const properties = `<${key}><![CDATA[ true ]]></${key}>`;
  expect(() => validateModel(model({ properties }), 'verify', cwd)).toThrow(key);
});

it.each(['directory', 'outputDirectory', 'testOutputDirectory'])('rejects a custom build %s', (key) => {
  const xml = model({ build: `<${key}>other</${key}>` });
  expect(() => validateModel(xml, 'test', cwd)).toThrow(key);
});

it('rejects reactors, aggregators and invalid XML', () => {
  for (const xml of [
    `<projects>${model()}${model()}</projects>`,
    model({ extra: '<modules><module>sub</module></modules>' }),
    model({ extra: '<packaging>pom</packaging>' }),
  ]) {
    expect(() => validateModel(xml, 'test', cwd)).toThrow(/single-module/);
  }
  expect(() => validateModel(`<!DOCTYPE project>${model()}`, 'test', cwd)).toThrow(/DOCTYPE/);
  expect(() => validateModel('<project>', 'test', cwd)).toThrow(/unclosed/);
});
