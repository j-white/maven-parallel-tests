package io.github.mavenparallel;

import static io.github.mavenparallel.Model.*;
import static org.junit.jupiter.api.Assertions.*;

import io.github.mavenparallel.Discovery.Candidate;
import java.io.File;
import java.io.IOException;
import java.nio.charset.MalformedInputException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

class DiscoveryTest {
    private static final Candidate UNIT = new Candidate("acme.SquareTest", "surefire");
    private static final Candidate IT = new Candidate("acme.WebIT", "failsafe");
    private static final String ROOT = "suite:42\tcontainer\t\tacme.SquareTest\tfalse";
    private static final String ENGINE = "junit-platform-engine-1.10.3.jar";
    private static final String LAUNCHER = "junit-platform-launcher-1.10.3.jar";
    private static final String MODEL = """
            <project><build><plugins><plugin>
              <artifactId>maven-surefire-plugin</artifactId><version>3.5.4</version>
              <executions><execution><goals><goal>test</goal></goals></execution></executions>
            </plugin></plugins></build></project>
            """;

    @TempDir Path dir;

    @Test
    void extractsTheGoalAndPreservesBuildOptionsInOrder() {
        assertEquals(new Options("test", List.of()), Discovery.options("test"));
        assertEquals(new Options("verify", List.of("-B", "-s", "ci.xml", "-Pci", "-Dcolor=never", "-ntp")),
                Discovery.options("  -B -s ci.xml verify\n-Pci   -Dcolor=never -ntp  "));
        assertEquals(new Options("test", List.of("--settings", "ci.xml", "--activate-profiles", "ci", "-q")),
                Discovery.options("test --settings ci.xml --activate-profiles ci -q"));
        assertEquals(new Options("test", List.of("-P", "ci,more", "-Dspotless.check.skip=true", "-U", "-e",
                        "--batch-mode", "--no-transfer-progress")),
                Discovery.options("test -P ci,more -Dspotless.check.skip=true -U -e --batch-mode --no-transfer-progress"));
    }

    @ParameterizedTest
    @ValueSource(strings = {"", "install", "test verify", "test test", "verify verify", "-Pci"})
    void requiresExactlyOneSupportedGoal(String args) {
        var error = assertThrows(IllegalArgumentException.class, () -> Discovery.options(args));
        assertTrue(error.getMessage().contains("exactly one Maven goal"));
    }

    @ParameterizedTest
    @ValueSource(strings = {
            "clean", "-s", "-P -B", "--settings -q", "--activate-profiles", "-f other.xml", "-D", "-Dtest",
            "-Dtest=FooTest", "-Dit.test=FooIT", "-DskipTests", "-DskipITs", "-Dmaven.test.skip=true",
            "-Dmaven.test.failure.ignore=true", "-Dsurefire.includesFile=custom", "-Dfailsafe.excludes=FooIT",
            "-Djunit.jupiter.tags=fast", "-Dgroups=fast", "-DexcludedGroups=slow", "-DincludeJUnit5Engines=junit-jupiter",
            "-DexcludeJUnit5Engines=junit-vintage", "-DrerunFailingTestsCount=2", "-DfailIfNoTests=false",
            "-DskipAfterFailureCount=1", "-DSUREFIRE.enabled=false", "-Dcustom.skipTests=false"
    })
    void rejectsOtherGoalsAndTestFiltersWithoutEchoingValues(String option) {
        var error = assertThrows(IllegalArgumentException.class, () -> Discovery.options("verify " + option));
        assertEquals("Unsupported Maven option or test filter: " + option.split("[= ]", 2)[0], error.getMessage());
    }

    private static void touch(Path file) throws IOException {
        Files.createDirectories(file.getParent());
        Files.createFile(file);
    }

    @Test
    void selectsTopLevelCompiledTestsBySimpleNameAndSortsByClassname() throws IOException {
        for (String file : List.of("FooTest.class", "com/acme/BarTests.class", "com/acme/TestBaz.class",
                "com/acme/SquareTest.class", "com/acme/MoreCases.class", "com/acme/MathTestCase.class",
                "com/acme/TestBothTest.class", "com/acme/SquareTest$NestedTest.class", "TestBaz$1.class",
                "TestPackage/Plain.class", "OtherTest.java", "OtherTestxclass", "ExampleIT.class")) {
            touch(dir.resolve(file));
        }
        assertEquals(List.of(
                new Candidate("com.acme.BarTests", "surefire"),
                new Candidate("com.acme.MathTestCase", "surefire"),
                new Candidate("com.acme.SquareTest", "surefire"),
                new Candidate("com.acme.TestBaz", "surefire"),
                new Candidate("com.acme.TestBothTest", "surefire"),
                new Candidate("FooTest", "surefire")), Discovery.candidates(dir, "test"));
    }

    @Test
    void verifyAddsEveryFailsafePatternWithoutReassigningUnitTests() throws IOException {
        for (String name : List.of("FooIT", "ITBar", "WebITCase", "UnitTest")) {
            touch(dir.resolve("acme/" + name + ".class"));
        }
        assertEquals(List.of(
                new Candidate("acme.FooIT", "failsafe"),
                new Candidate("acme.ITBar", "failsafe"),
                new Candidate("acme.UnitTest", "surefire"),
                new Candidate("acme.WebITCase", "failsafe")), Discovery.candidates(dir, "verify"));
    }

    @Test
    void failsOnEmptyOrAmbiguousSelectionOnlyForTheActiveProviders() throws IOException {
        touch(dir.resolve("OnlyIT.class"));
        touch(dir.resolve("BaseTest$NestedTest.class"));
        var empty = assertThrows(IllegalArgumentException.class, () -> Discovery.candidates(dir, "test"));
        assertTrue(empty.getMessage().contains("No compiled Maven test candidates"));
        touch(dir.resolve("ITExampleTest.class"));
        assertEquals(List.of(new Candidate("ITExampleTest", "surefire")), Discovery.candidates(dir, "test"));
        var overlap = assertThrows(IllegalArgumentException.class, () -> Discovery.candidates(dir, "verify"));
        assertTrue(overlap.getMessage().contains("both plugins: ITExampleTest.class"));
    }

    @Test
    void groupsOpaqueIdsByExplicitOwnerPreservingParentsDisabledFlagsAndExclusions() {
        List<Candidate> tests = List.of(UNIT, new Candidate("acme.BaseTest", "surefire"),
                new Candidate("acme.TestContract", "surefire"), IT);
        String text = String.join("\r\n",
                "INVENTORY\t3",
                "suite:51\tcontainer\t\tacme.WebIT\ttrue",
                ROOT,
                "case:17\ttest\tnested:8\tacme.SquareTest\ttrue",
                "nested:8\tcontainer\tsuite:42\tacme.SquareTest\tfalse",
                "factory\tgenerator\tsuite:42\tacme.SquareTest\tfalse",
                "template\tgenerator\tsuite:42\tacme.SquareTest\tfalse",
                "END\t4\t6", "");
        assertEquals(new Inventory(List.of(
                new TestClass("acme.SquareTest", List.of(
                        new Node("suite:42", "container", "", false),
                        new Node("case:17", "test", "nested:8", true),
                        new Node("nested:8", "container", "suite:42", false),
                        new Node("factory", "generator", "suite:42", false),
                        new Node("template", "generator", "suite:42", false)), 1, true, "surefire"),
                new TestClass("acme.WebIT", List.of(new Node("suite:51", "container", "", true)),
                        1, true, "failsafe")), List.of("acme.BaseTest", "acme.TestContract")),
                Discovery.inventory(tests, text));
    }

    private static void rejectInventory(List<Candidate> tests, String text) {
        var error = assertThrows(IllegalArgumentException.class, () -> Discovery.inventory(tests, text));
        assertTrue(error.getMessage().contains("discovery descriptor"), error::getMessage);
    }

    @ParameterizedTest
    @ValueSource(strings = {
            "", "suite:42\tcontainer\t\tacme.SquareTest", "\tcontainer\t\tacme.SquareTest\tfalse",
            "s\tcontainer\t\tacme.SquareTest\tTRUE", "s\tother\t\tacme.SquareTest\tfalse",
            "s\tcontainer\t\t\tfalse", ROOT + "\t", ROOT + "\textra",
            ROOT + "\ns\tcontainer\t\tacme.WebIT\tfalse", ROOT + "\n" + ROOT,
            ROOT + "\nloop\tcontainer\tloop\tacme.SquareTest\tfalse",
            ROOT + "\nchild\ttest\tmissing\tacme.SquareTest\tfalse",
            ROOT + "\nfactory\tgenerator\tsuite:42\tacme.SquareTest\tfalse\ncase\ttest\tfactory\tacme.SquareTest\tfalse"
    })
    void rejectsInvalidDescriptorsAndTrees(String rows) {
        rejectInventory(List.of(UNIT), "INVENTORY\t3\n" + rows + "\nEND\t1\t" + rows.split("\n", -1).length);
    }

    @Test
    void rejectsParentFromADifferentOwner() {
        rejectInventory(List.of(UNIT, IT), "INVENTORY\t3\n" + ROOT
                + "\nweb\tcontainer\t\tacme.WebIT\tfalse\ncase\ttest\tweb\tacme.SquareTest\tfalse\nEND\t2\t3");
    }

    @ParameterizedTest
    @ValueSource(strings = {
            "", "INVENTORY\t3\nEND\t1\t0", ROOT + "\nEND\t1\t1", "INVENTORY\t2\n" + ROOT + "\nEND\t1\t1",
            "BEGIN\t3\n" + ROOT + "\nEND\t1\t1", "INVENTORY\t3\n" + ROOT,
            "INVENTORY\t3\n" + ROOT + "\nEND\t1\t2", "INVENTORY\t3\n" + ROOT + "\nEND\t2\t1"
    })
    void rejectsMissingOrIncompatibleProtocolAndCounts(String text) {
        rejectInventory(List.of(UNIT), text);
    }

    @Test
    void acceptsOneMatchingLauncherOnly() throws Exception {
        var discovery = new Discovery(dir, Discovery.options("test"), command -> fail("Unexpected subprocess"));
        String deps = String.join(File.pathSeparator, ENGINE, LAUNCHER);
        assertEquals(deps, discovery.launcherClasspath(deps));
        for (String bad : List.of(deps.replace(LAUNCHER, "junit-platform-launcher-1.10.4.jar"),
                deps + File.pathSeparator + LAUNCHER)) {
            var error = assertThrows(IllegalArgumentException.class, () -> discovery.launcherClasspath(bad));
            assertTrue(error.getMessage().contains("matching the engine version"));
        }
        var missing = assertThrows(IllegalArgumentException.class, () -> discovery.launcherClasspath("other.jar"));
        assertTrue(missing.getMessage().contains("engine missing"));
    }

    @Test
    void resolvesMissingLauncherInSameRepositoryWithSameSettingsAndProfiles() throws Exception {
        Path engine = dir.resolve("junit-platform-engine/1.10.3/" + ENGINE);
        Path launcher = dir.resolve("junit-platform-launcher/1.10.3/" + LAUNCHER);
        touch(engine);
        touch(dir.resolve("junit-platform-launcher/1.10.4/junit-platform-launcher-1.10.4.jar"));
        var options = Discovery.options("test -s ci.xml -Pci");
        var unresolved = new Discovery(dir, options, command -> 0);
        var error = assertThrows(IllegalArgumentException.class, () -> unresolved.launcherClasspath(engine.toString()));
        assertTrue(error.getMessage().contains("Could not resolve the matching"));
        var discovery = new Discovery(dir, options, command -> {
            assertEquals(dir, command.directory().toPath());
            assertEquals(List.of("mvn", "-B", "-ntp", "-s", "ci.xml", "-Pci",
                    "org.apache.maven.plugins:maven-dependency-plugin:3.8.1:get",
                    "-Dartifact=org.junit.platform:junit-platform-launcher:1.10.3", "-Dtransitive=false"),
                    command.command());
            touch(launcher);
            return 0;
        });
        String expected = engine + File.pathSeparator + launcher;
        assertEquals(expected, discovery.launcherClasspath(engine.toString()));
        assertEquals(expected, discovery.launcherClasspath(engine.toString()));
    }

    private static Path output(List<String> args, String prefix) {
        return Path.of(args.stream().filter(arg -> arg.startsWith(prefix)).findFirst().orElseThrow()
                .substring(prefix.length()));
    }

    @Test
    void invokesOnlyMavenAndTheIsolatedListenerAndCleansUp() throws Exception {
        Path project = Files.createDirectories(dir.resolve("consumer project"));
        Path listener = dir.resolve("precompiled listener.jar");
        Path root = project.resolve("target/test-classes");
        String deps = String.join(File.pathSeparator, ENGINE, LAUNCHER);
        List<String> calls = new ArrayList<>();
        List<Path> temporary = new ArrayList<>();
        var discovery = new Discovery(project, Discovery.options("-Pci test -s ci.xml"), process -> {
            assertEquals(project, process.directory().toPath());
            List<String> args = process.command();
            calls.add(args.get(0));
            if (args.get(0).equals("mvn")) {
                Path model = output(args, "-Doutput=");
                Path cp = output(args, "-Dmdep.outputFile=");
                temporary.add(model.getParent());
                assertEquals(List.of("mvn", "-B", "-ntp", "-Pci", "-s", "ci.xml", "test-compile",
                        "org.apache.maven.plugins:maven-dependency-plugin:3.8.1:build-classpath", "-Dmdep.outputFile=" + cp,
                        "org.apache.maven.plugins:maven-help-plugin:3.5.1:effective-pom", "-Doutput=" + model), args);
                touch(root.resolve("acme/SquareTest.class"));
                touch(root.resolve("acme/TestClientFactory.class"));
                Files.writeString(model, MODEL);
                Files.writeString(cp, deps + "\n");
            } else {
                assertEquals("java", args.get(0));
                assertEquals(5, args.size());
                assertEquals("sharding.Discover", args.get(2));
                String expected = String.join(File.pathSeparator, listener.toString(), root.toString(),
                        project.resolve("target/classes").toString(), deps);
                assertEquals("--class-path \"" + expected.replace("\\", "\\\\") + "\"\n",
                        Files.readString(output(args, "@")));
                assertEquals("acme.SquareTest\nacme.TestClientFactory", Files.readString(Path.of(args.get(3))));
                Files.writeString(Path.of(args.get(4)), "INVENTORY\t3\n" + ROOT + "\nEND\t2\t1\n");
            }
            return 0;
        });
        Inventory result = discovery.discover(listener);
        assertEquals(List.of("mvn", "java"), calls);
        assertEquals(List.of("acme.SquareTest"), result.discovered().stream().map(TestClass::classname).toList());
        assertEquals(List.of("acme.TestClientFactory"), result.excluded());
        assertFalse(Files.exists(temporary.get(0)));
    }

    @ParameterizedTest
    @ValueSource(strings = {"mvn", "java", "malformed", "model", "interrupted"})
    void propagatesFailuresAndRemovesTemporaryFiles(String failure) throws IOException {
        touch(dir.resolve("target/test-classes/acme/SquareTest.class"));
        List<Path> temporary = new ArrayList<>();
        var discovery = new Discovery(dir, Discovery.options("test"), process -> {
            List<String> args = process.command();
            if (args.get(0).equals("mvn")) {
                Path model = output(args, "-Doutput=");
                temporary.add(model.getParent());
                if (failure.equals("mvn")) return 1;
                Files.writeString(model, failure.equals("model") ? "<project/>" : MODEL);
                Files.writeString(output(args, "-Dmdep.outputFile="), ENGINE + File.pathSeparator + LAUNCHER);
                return 0;
            }
            assertNotEquals("model", failure);
            if (failure.equals("interrupted")) throw new InterruptedException();
            if (failure.equals("java")) return 1;
            Files.write(Path.of(args.get(4)), new byte[] {(byte) 0xff});
            return 0;
        });
        Path listener = dir.resolve("listener.jar");
        switch (failure) {
            case "malformed" -> assertThrows(MalformedInputException.class, () -> discovery.discover(listener));
            case "interrupted" -> assertThrows(InterruptedException.class, () -> discovery.discover(listener));
            case "model" -> assertThrows(IllegalArgumentException.class, () -> discovery.discover(listener));
            default -> {
                var error = assertThrows(IOException.class, () -> discovery.discover(listener));
                assertTrue(error.getMessage().contains(failure + " failed during compiled JUnit discovery"));
            }
        }
        assertFalse(Files.exists(temporary.get(0)));
    }
}
