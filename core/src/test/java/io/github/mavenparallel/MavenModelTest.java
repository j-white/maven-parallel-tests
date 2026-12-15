package io.github.mavenparallel;

import static org.junit.jupiter.api.Assertions.*;

import java.nio.file.Path;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

class MavenModelTest {
    private static final Path PROJECT = Path.of("/work/sample-maven");
    private static final String SUREFIRE = """
            <plugin>
              <artifactId>maven-surefire-plugin</artifactId><version>3.5.4</version>
              <executions><execution><id>default-test</id><phase>test</phase>
                <goals><goal>test</goal></goals>
              </execution></executions>
            </plugin>
            """;
    private static final String FAILSAFE = """
            <plugin>
              <groupId>org.apache.maven.plugins</groupId>
              <artifactId>maven-failsafe-plugin</artifactId><version>3.5.4</version>
              <executions><execution>
                <goals><goal>integration-test</goal><goal>verify</goal></goals>
              </execution></executions>
            </plugin>
            """;

    private static String pom(String plugins) {
        return """
                <project xmlns="http://maven.apache.org/POM/4.0.0"
                         xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
                         xsi:schemaLocation="http://maven.apache.org/POM/4.0.0 https://maven.apache.org/xsd/maven-4.0.0.xsd">
                  <modelVersion>4.0.0</modelVersion>
                  <build><plugins>%s</plugins></build>
                </project>
                """.formatted(plugins);
    }

    private static String withProperties(String properties) {
        return pom(SUREFIRE + FAILSAFE).replace("<build>", "<properties>" + properties + "</properties><build>");
    }

    private static String configure(String plugin, String scope, String options) {
        String end = "</" + scope + ">";
        return plugin.replace(end, "<configuration>" + options + "</configuration>" + end);
    }

    private static void reject(String xml, String goal, String message) {
        var error = assertThrows(IllegalArgumentException.class, () -> MavenModel.validate(xml, goal, PROJECT));
        assertTrue(error.getMessage().contains(message), error::getMessage);
    }

    @Test
    void rejectsConflictsWithTheListenerClasspath() {
        reject(withProperties("<maven.test.additionalClasspath>other.jar</maven.test.additionalClasspath>"),
                "test", "maven.test.additionalClasspath");
        reject(pom(SUREFIRE + configure(FAILSAFE, "execution", "<additionalClasspathElements/>")),
                "verify", "additionalClasspathElements");
        assertThrows(IllegalArgumentException.class,
                () -> Discovery.options("test -Dmaven.test.additionalClasspath=other.jar"));
    }

    @Test
    void acceptsStandardPathsAndSeparateFailsafeExecutions() {
        String separate = FAILSAFE.replace("<goal>verify",
                "</goals></execution><execution><phase>verify</phase><goals><goal>verify");
        String xml = pom(configure(SUREFIRE, "plugin", "<reportsDirectory>target/surefire-reports</reportsDirectory>")
                + configure(separate, "execution", """
                        <testClassesDirectory>target/test-classes</testClassesDirectory>
                        <reportsDirectory>/work/sample-maven/target/failsafe-reports</reportsDirectory>
                        """)).replace("<build>", """
                        <packaging>war</packaging><build>
                          <directory>/work/sample-maven/target</directory>
                          <outputDirectory>./target/other/../classes</outputDirectory>
                          <testOutputDirectory>/work/sample-maven/target/test-classes</testOutputDirectory>
                        """);
        assertDoesNotThrow(() -> MavenModel.validate(xml, "verify", PROJECT));
    }

    @Test
    void ignoresInactiveProfilesManagedPluginsNestedSettingsAndUnrelatedGoals() {
        String plugin = configure(SUREFIRE, "plugin", """
                <argLine>@{argLine}</argLine>
                <systemPropertyVariables>
                  <java.util.logging.manager>org.jboss.logmanager.LogManager</java.util.logging.manager>
                  <skipTests>true</skipTests>
                </systemPropertyVariables>
                """).replace("</executions>", """
                        <execution><goals><goal>help</goal></goals>
                          <configuration><includes/></configuration>
                        </execution></executions>
                        """);
        String xml = pom(plugin + FAILSAFE)
                .replace("<build>", """
                        <properties><skipITs>true</skipITs></properties>
                        <profiles><profile><properties><skipTests>true</skipTests></properties></profile></profiles>
                        <build><pluginManagement><plugins>%s</plugins></pluginManagement>
                        """.formatted(configure(SUREFIRE, "plugin", "<includes/>")));
        assertDoesNotThrow(() -> MavenModel.validate(xml, "test", PROJECT));
        reject(xml, "verify", "skipITs");
    }

    @Test
    void acceptsNeutralSettingsAndDefaultPhase() {
        String xml = withProperties("""
                <skipITs>false</skipITs><skipTests>FALSE</skipTests>
                <maven.test.failure.ignore>False</maven.test.failure.ignore>
                <surefire.version>3.5.4</surefire.version>
                <surefire.skipAfterFailureCount>0</surefire.skipAfterFailureCount>
                <failsafe.rerunFailingTestsCount>0</failsafe.rerunFailingTestsCount>
                <failsafe.reportsDirectory>target/failsafe-reports</failsafe.reportsDirectory>
                """).replace("<phase>test</phase>", "");
        assertDoesNotThrow(() -> MavenModel.validate(xml, "verify", PROJECT));
    }

    @Test
    void requiresApachePluginsInTheRequestedLifecycle() {
        String managed = pom("").replace("<build>",
                "<build><pluginManagement><plugins>" + SUREFIRE + "</plugins></pluginManagement>");
        reject(managed, "test", "surefire");
        reject(pom(SUREFIRE.replace("<plugin>", "<plugin><groupId>org.other</groupId>")), "test", "surefire");
        reject("<project/>", "test", "surefire");
        assertDoesNotThrow(() -> MavenModel.validate(pom(SUREFIRE), "test", PROJECT));
        reject(pom(SUREFIRE), "verify", "failsafe");
        reject(pom(SUREFIRE), "install", "Expected Maven test or verify");
    }

    @Test
    void rejectsIncompatibleOrAbsentVersions() {
        reject(pom(SUREFIRE.replace("3.5.4", "2.22.2")), "test", "maven-surefire-plugin 3.x");
        reject(pom(SUREFIRE.replace("<version>3.5.4</version>", "")), "test", "maven-surefire-plugin 3.x");
        reject(pom(SUREFIRE + FAILSAFE.replace("3.5.4", "4.0.0")), "verify", "maven-failsafe-plugin 3.x");
    }

    @Test
    void requiresEachMojoExactlyOnceInItsOwnPhase() {
        reject(pom(SUREFIRE.replace("<goal>test</goal>", "")), "test", "Missing maven-surefire-plugin:test");
        reject(pom(SUREFIRE.replace("<phase>test", "<phase>none")), "test", "execution in the test phase");
        for (String goal : new String[] {"integration-test", "verify"}) {
            String element = "<goal>" + goal + "</goal>";
            reject(pom(SUREFIRE + FAILSAFE.replace(element, "")), "verify", "Missing maven-failsafe-plugin:" + goal);
            reject(pom(SUREFIRE + FAILSAFE.replace(element, element + element)), "verify",
                    "Expected one maven-failsafe-plugin:" + goal);
        }
    }

    @ParameterizedTest
    @ValueSource(strings = {
            "includes", "excludes", "includesFile", "excludesFile", "test", "suiteXmlFiles", "groups",
            "excludedGroups", "includeJUnit5Engines", "excludeJUnit5Engines", "skipTests", "skip", "skipExec",
            "disableXmlReport", "testFailureIgnore", "skipAfterFailureCount", "rerunFailingTestsCount",
            "reportNameSuffix", "reportsDirectory", "testClassesDirectory", "statelessTestsetReporter",
            "dependenciesToScan", "failIfNoTests", "failIfNoSpecifiedTests"
    })
    void rejectsSelectionAndReportOverridesAtPluginAndExecutionScope(String key) {
        String value = switch (key) {
            case "includes" -> "<include>**/Foo.java</include>";
            case "excludes" -> "<exclude>**/Bar.java</exclude>";
            case "statelessTestsetReporter" -> "<disable>true</disable>";
            case "reportsDirectory", "testClassesDirectory" -> "target/custom";
            case "skipAfterFailureCount", "rerunFailingTestsCount" -> "1";
            case "failIfNoTests", "failIfNoSpecifiedTests" -> "false";
            default -> "true";
        };
        String option = "<%s>%s</%s>".formatted(key, value, key);
        for (String scope : new String[] {"plugin", "execution"}) {
            reject(pom(configure(SUREFIRE, scope, option)), "test", key);
            String integration = pom(SUREFIRE + configure(FAILSAFE, scope, option));
            assertDoesNotThrow(() -> MavenModel.validate(integration, "test", PROJECT));
            reject(integration, "verify", key);
        }
    }

    @ParameterizedTest
    @ValueSource(strings = {
            "surefire.includesFile", "failsafe.excludes", "groups", "excludedGroups", "it.test", "skipITs",
            "maven.test.skip", "maven.test.skip.exec", "maven.test.failure.ignore", "surefire.disableXmlReport",
            "failsafe.reportsDirectory", "surefire.testClassesDirectory"
    })
    void checksMavenPropertiesIncludingProviderAliases(String key) {
        String xml = withProperties("<%s><![CDATA[ true ]]></%s>".formatted(key, key));
        reject(xml, "verify", key);
        if (key.startsWith("failsafe.") || key.equals("it.test") || key.equals("skipITs")) {
            assertDoesNotThrow(() -> MavenModel.validate(xml, "test", PROJECT));
        }
    }

    @ParameterizedTest
    @ValueSource(strings = {"directory", "outputDirectory", "testOutputDirectory"})
    void rejectsNonstandardBuildDirectories(String key) {
        String xml = pom(SUREFIRE).replace("<build>", "<build><%s>other</%s>".formatted(key, key));
        reject(xml, "test", "Unsupported Maven " + key);
    }

    @Test
    void rejectsReactorsAndMalformedDocuments() {
        String xml = pom(SUREFIRE);
        reject("<projects>" + xml + xml + "</projects>", "test", "single-module");
        reject(xml.replace("<build>", "<modules><module>sub</module></modules><build>"), "test", "single-module");
        reject(xml.replace("<build>", "<packaging>pom</packaging><build>"), "test", "single-module");
        reject("<!DOCTYPE project>" + xml, "test", "DOCTYPE");
        reject("<project>", "test", "unclosed");
        reject(xml + xml, "test", "XML");
    }
}
