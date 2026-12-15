package io.github.mavenparallel;

import static io.github.mavenparallel.Model.*;
import static java.nio.file.LinkOption.NOFOLLOW_LINKS;
import static java.nio.file.StandardOpenOption.APPEND;
import static org.junit.jupiter.api.Assertions.*;

import java.io.File;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.TimeUnit;
import java.util.regex.Pattern;
import java.util.stream.Collectors;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Nested;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;

class MainTest {
    private static final String JAVA = Path.of(System.getProperty("java.home"), "bin", "java").toString();
    private static final String CLASSPATH = Pattern.compile(Pattern.quote(File.pathSeparator))
            .splitAsStream(System.getProperty("surefire.test.class.path", System.getProperty("java.class.path")))
            .map(entry -> Path.of(entry).toAbsolutePath().normalize().toString())
            .collect(Collectors.joining(File.pathSeparator));
    private static final String EXECUTE = "execute";
    private static final String SPLIT = "split";
    private static final String SHARD = "--shard";
    private static final String FIRST = "0";
    private static final String MAVEN_ARGS = "--maven-args";

    @TempDir Path temp;
    private final Map<String, String> env = new HashMap<>();
    private Path project;
    private Path output;

    @BeforeEach
    void workspace() throws IOException {
        project = Files.createDirectory(temp.resolve("sample project"));
        output = Files.createFile(temp.resolve("github output"));
        env.put("GITHUB_WORKSPACE", project.toString());
        env.put("GITHUB_OUTPUT", output.toString());
        env.put("PATH", temp.toString());
    }

    private record Result(int status, String stdout, String stderr) {
        void expect(int code, String diagnostic) {
            assertEquals(code, status, stderr);
            assertTrue(stderr.contains(diagnostic), () -> "Expected " + diagnostic + " in: " + stderr);
        }
    }

    private Result cli(String... args) throws Exception {
        var command = new ArrayList<>(List.of(JAVA, "-cp", CLASSPATH, Main.class.getName()));
        command.addAll(List.of(args));
        Path stdout = temp.resolve("stdout");
        Path stderr = temp.resolve("stderr");
        var builder = new ProcessBuilder(command).directory(temp.toFile())
                .redirectOutput(stdout.toFile()).redirectError(stderr.toFile());
        // Never inherit a hosted runner's identity, action inputs, output files or real Maven.
        builder.environment().clear();
        builder.environment().putAll(env);
        Process process = builder.start();
        if (!process.waitFor(30, TimeUnit.SECONDS)) {
            process.destroyForcibly();
            fail("CLI timed out: " + List.of(args));
        }
        return new Result(process.exitValue(), Files.readString(stdout), Files.readString(stderr));
    }

    @Test
    void printsUsageOnStdoutWithDistinctHelpAndMissingCommandStatuses() throws Exception {
        var help = cli("--help");
        assertEquals(0, help.status(), help.stderr());
        assertTrue(help.stdout().contains("execute --shard"));
        var missing = cli();
        assertEquals(2, missing.status());
        assertEquals(help.stdout(), missing.stdout());
    }

    @Test
    void rejectsInvalidArgumentsBeforeInvokingMaven() throws Exception {
        cli(EXECUTE, "--shards", "2").expect(1, "Unsupported argument: --shards");
        cli(EXECUTE, SHARD).expect(1, "Missing or duplicate --shard");
        cli(EXECUTE, SHARD, FIRST, "--shard=1").expect(1, "Missing or duplicate --shard");
        cli(SPLIT, "--shards=0").expect(1, "positive shard count");
        cli(SPLIT, "--unsharded=yes").expect(1, "Expected true or false");
    }

    @Nested
    class LinkSetup {
        private static final String ACTION = "./.github/actions/test setup";
        private static final String METADATA = "action.yml";
        private static final String LOCAL_ACTION = "local action.yml or action.yaml";
        private static final String TARGET = ".maven-parallel-tests";
        private Path action;
        private Path alias;

        @BeforeEach
        void checkout() throws IOException {
            action = Files.createDirectories(project.resolve(ACTION));
            alias = Files.createDirectory(project.resolve(TARGET)).resolve("caller-setup");
        }

        private Result link(String path) throws Exception {
            env.put("SETUP_ACTION", path);
            return cli("link-setup");
        }

        @ParameterizedTest
        @ValueSource(strings = {METADATA, "action.yaml"})
        void linksTheWholeActionIncludingSiblingScripts(String metadata) throws Exception {
            Files.writeString(action.resolve(metadata), "name: setup");
            Files.writeString(action.resolve("prepare.sh"), "echo ok");

            var result = link(ACTION);

            assertEquals(0, result.status(), result.stderr());
            assertTrue(Files.isSymbolicLink(alias));
            assertEquals(action.toRealPath(), alias.toRealPath());
            assertEquals("echo ok", Files.readString(alias.resolve("prepare.sh")));
        }

        @Test
        void rejectsMissingMetadataAbsolutePathsAndTraversal() throws Exception {
            link(ACTION).expect(1, LOCAL_ACTION);
            Files.writeString(action.resolve(METADATA), "name: setup");
            link(action.toAbsolutePath().toString()).expect(1, "relative");
            link("../outside").expect(1, "relative");
            assertFalse(Files.exists(alias, NOFOLLOW_LINKS));
        }

        @Test
        void rejectsActionAndMetadataSymlinksOutsideCheckout() throws Exception {
            Path outside = Files.writeString(temp.resolve(METADATA), "name: outside");
            Files.createSymbolicLink(project.resolve("outside"), temp);
            Files.createSymbolicLink(action.resolve(METADATA), outside);

            link("outside").expect(1, LOCAL_ACTION);
            link(ACTION).expect(1, LOCAL_ACTION);
            assertFalse(Files.exists(alias, NOFOLLOW_LINKS));
        }

        @Test
        void rejectsDestinationDirectoryLinkedOutsideCheckout() throws Exception {
            Files.writeString(action.resolve(METADATA), "name: setup");
            Files.delete(alias.getParent());
            Files.createSymbolicLink(alias.getParent(), temp);

            link(ACTION).expect(1, LOCAL_ACTION);
            assertFalse(Files.exists(alias, NOFOLLOW_LINKS));
        }

        @Test
        void preservesAnExistingSetupTarget() throws Exception {
            Files.writeString(action.resolve(METADATA), "name: setup");
            Files.writeString(alias, "existing");

            link(ACTION).expect(1, "caller-setup");
            assertEquals("existing", Files.readString(alias));
        }
    }

    @Nested
    class Execute {
        private static final String ALPHA = "org.acme.AlphaTest";
        private static final String REPORT = "TEST-" + ALPHA + ".xml";
        private static final String REPORTS = SUREFIRE + "-reports";
        private static final String PLAN = "plan.tsv";
        private static final String PROFILE = "-Pci";
        private static final String VERIFY_CI = VERIFY_GOAL + " " + PROFILE;
        private static final String BATCH = "--batch-mode";
        private static final String NO_PROGRESS = "--no-transfer-progress";
        private static final String LISTENER_ARG = "-Dmaven.test.additionalClasspath=";
        private static final String TEST_CLASSES = "target/test-classes";
        private static final String EXTRA = "-Dvalue=*.txt";
        private static final String STATUS = "FAKE_EXIT";
        private static final String SHARD_FILE = "shard-0.txt";
        private static final String FAILSAFE_FILE = "failsafe-0.txt";
        private static final String FAKE_MAVEN = """
                #!/bin/sh
                set -eu
                printf '%s\\n' "$@" > args
                test ! -e target/test-classes
                if [ -f plan.tsv ]; then
                  /bin/cp plan.tsv "$MPT_EVENTS/"
                fi
                if [ -f "$REPORT" ]; then
                  /bin/mkdir -p target/surefire-reports
                  /bin/cp "$REPORT" target/surefire-reports/
                fi
                exit "${FAKE_EXIT:-0}"
                """;
        private static final String EVENTS = """
                BEGIN\t%1$d
                START\t[engine:junit-jupiter]\tengine\t\t
                START\tclass\tcontainer\t\t%2$s
                START\tcheap\ttest\tclass\t%2$s
                SUCCESSFUL\tcheap\ttest\tclass\t%2$s
                START\tcheaper\ttest\tclass\t%2$s
                SUCCESSFUL\tcheaper\ttest\tclass\t%2$s
                SUCCESSFUL\tclass\tcontainer\t\t%2$s
                SUCCESSFUL\t[engine:junit-jupiter]\tengine\t\t
                END
                """.formatted(VERSION, ALPHA);
        private static final Inventory INVENTORY = new Inventory(List.of(new TestClass(ALPHA, List.of(
                new Node("class", "container", "", false),
                new Node("cheap", "test", "class", false),
                new Node("cheaper", "test", "class", false)), 1, true, SUREFIRE)), List.of());

        private Path shards;
        private Path results;
        private Path args;
        private Path listener;

        @BeforeEach
        void worker() throws IOException {
            shards = temp.resolve("shard files");
            results = temp.resolve("worker results");
            args = project.resolve("args");
            listener = Files.createFile(temp.resolve("junit listener.jar"));
            Path mvn = Files.writeString(temp.resolve(MAVEN), FAKE_MAVEN);
            assertTrue(mvn.toFile().setExecutable(true));
            Files.writeString(project.resolve(PLAN), EVENTS);
            Path fixture = Path.of("fixtures", "validation", REPORT);
            Files.copy(Files.exists(fixture) ? fixture : Path.of("..").resolve(fixture), project.resolve(REPORT));
            env.put("REPORT", REPORT);
            env.put("INPUT_WORKING_DIRECTORY", project.toString());
            env.put("MPT_LISTENER_JAR", listener.toString());
            env.put("SHARDS_DIR", shards.toString());
            env.put("RESULTS_DIR", results.toString());
            env.put("SPLIT_INDEX", FIRST);
        }

        private void plan(String arguments, boolean unsharded) throws IOException {
            Options options = Discovery.options(arguments);
            Manifest manifest = Planner.split(INVENTORY, options, runIdentity(env), 1, unsharded, Map.of());
            Planner.write(manifest, shards, VERIFY_GOAL.equals(options.goal()));
        }

        private Execution completion() throws IOException {
            return JSON.readValue(results.resolve(EXECUTION_FILE).toFile(), Execution.class);
        }

        @Test
        void forwardsLiteralOptionsAndPathsWithSpacesWithoutInstallingClasses() throws Exception {
            plan(VERIFY_CI + " " + EXTRA, false);
            env.put("INPUT_MAVEN_ARGS", VERIFY_GOAL + "\n" + PROFILE);
            env.put("INPUT_MAVEN_EXTRA_ARGS", EXTRA);
            Path include = shards.resolve(SHARD_FILE);

            var result = cli(EXECUTE);

            assertEquals(0, result.status(), result.stderr());
            assertEquals(List.of(BATCH, NO_PROGRESS, VERIFY_GOAL, PROFILE, EXTRA, LISTENER_ARG + listener,
                    "-Dsurefire.includesFile=" + include, "-Dfailsafe.includesFile=" + shards.resolve(FAILSAFE_FILE)),
                    Files.readAllLines(args));
            assertEquals(List.of("shard-file=" + include), Files.readAllLines(output));
            assertFalse(Files.exists(project.resolve(TEST_CLASSES), NOFOLLOW_LINKS));
        }

        @Test
        void retainsReportsListenerAndCompletionOnMavenFailure() throws Exception {
            plan(TEST_GOAL, false);
            env.put(STATUS, "17");

            var result = cli(EXECUTE);

            assertEquals(17, result.status(), result.stderr());
            var record = completion();
            assertEquals(17, record.exitCode());
            assertEquals(FIRST, record.index());
            assertEquals(-1L, Files.mismatch(project.resolve(REPORT), results.resolve(REPORTS).resolve(REPORT)));
            assertEquals(EVENTS, Files.readString(results.resolve(EVENTS_DIR).resolve(PLAN)));
            assertFalse(Files.exists(project.resolve(TEST_CLASSES), NOFOLLOW_LINKS));
        }

        @ParameterizedTest
        @ValueSource(strings = {SUREFIRE, FAILSAFE})
        void staleReportsCannotSatisfyAnEmptyRun(String provider) throws Exception {
            plan(TEST_GOAL, false);
            Path folder = Files.createDirectories(project.resolve("target/" + provider + "-reports"));
            Files.move(project.resolve(REPORT), folder.resolve("TEST-old.xml"));

            cli(EXECUTE).expect(1, "no JUnit reports");
            assertFalse(Files.exists(results.resolve(provider + "-reports")));
            assertEquals(1, completion().exitCode());
            assertEquals(0, completion().mavenExitCode());
        }

        @ParameterizedTest
        @CsvSource({"0,1", "17,17"})
        void missingListenerFailsWithoutMaskingMavenFailure(int status, int expected) throws Exception {
            plan(TEST_GOAL, false);
            Files.delete(project.resolve(PLAN));
            env.put(STATUS, String.valueOf(status));

            cli(EXECUTE).expect(expected, "Missing JUnit listener output");
            assertEquals(expected, completion().exitCode());
            assertEquals(status, completion().mavenExitCode());
            assertFalse(Files.exists(project.resolve(TEST_CLASSES), NOFOLLOW_LINKS));
        }

        @ParameterizedTest
        @ValueSource(strings = {FIRST, SERIAL})
        void unshardedAndSerialRunsRecordTimingAndHashWithoutIncludes(String index) throws Exception {
            plan(VERIFY_CI, !SERIAL.equals(index));
            Files.delete(shards.resolve(SHARD_FILE));
            Files.delete(shards.resolve(FAILSAFE_FILE));

            var result = cli(EXECUTE, SHARD, index, MAVEN_ARGS, VERIFY_CI);

            assertEquals(0, result.status(), result.stderr());
            assertEquals(List.of(BATCH, NO_PROGRESS, VERIFY_GOAL, PROFILE, LISTENER_ARG + listener),
                    Files.readAllLines(args));
            assertEquals("", Files.readString(output));
            var record = completion();
            assertEquals(index, record.index());
            assertEquals(0, record.exitCode());
            assertEquals(digest(Files.readAllBytes(shards.resolve(MANIFEST_FILE))), record.manifestHash());
            assertTrue(record.startedAtMs() > 0);
            assertTrue(record.elapsedMs() > 0);
        }

        @ParameterizedTest
        @ValueSource(strings = {"-1", "1", "00", "other"})
        void rejectsInvalidIndicesBeforeMaven(String index) throws Exception {
            plan(TEST_GOAL, false);
            cli(EXECUTE, SHARD, index).expect(1, "Invalid shard index");
            assertFalse(Files.exists(args));
        }

        @Test
        void rejectsMismatchedOptionsHashOrRunBeforeMaven() throws Exception {
            plan(TEST_GOAL, false);
            cli(EXECUTE, MAVEN_ARGS, VERIFY_GOAL).expect(1, "same Maven arguments");
            env.putAll(Map.of(GITHUB_ACTIONS, "true", "GITHUB_REPOSITORY", "example/project",
                    "GITHUB_SHA", "abc", "GITHUB_RUN_ID", "123", "GITHUB_RUN_ATTEMPT", "1"));
            cli(EXECUTE).expect(1, "Stale or unsupported shard manifest");
            assertFalse(Files.exists(args));
        }

        @ParameterizedTest
        @ValueSource(strings = {SHARD_FILE, FAILSAFE_FILE})
        void rejectsEmptyOrMismatchedIncludesBeforeMaven(String file) throws Exception {
            plan(VERIFY_GOAL, false);
            Files.writeString(shards.resolve(file), file.equals(SHARD_FILE) ? "" : "other/ExampleIT.java\n");
            cli(EXECUTE, MAVEN_ARGS, VERIFY_GOAL).expect(1, "Empty or mismatched includes");
            assertFalse(Files.exists(args));
        }

        @ParameterizedTest
        @ValueSource(booleans = {false, true})
        void mergePublishesSuccessOnlyForTheOriginalManifestBytes(boolean stale) throws Exception {
            plan(TEST_GOAL, false);
            var worker = cli(EXECUTE);
            assertEquals(0, worker.status(), worker.stderr());
            if (stale) Files.writeString(shards.resolve(MANIFEST_FILE), "\n", APPEND);

            var merge = cli("merge", "--reports-dir", results.toString());

            if (stale) merge.expect(1, "different or stale manifest");
            else assertEquals(0, merge.status(), merge.stderr());
            var expected = Map.of("files", 1, TOTAL, 2, PASSED, 2, FAILED, 0, ERRORS, 0, SKIPPED, 0, SUCCESS, !stale);
            assertEquals(JSON.valueToTree(expected), JSON.readTree(merge.stdout()));
            var lines = Files.readAllLines(output);
            assertEquals(expected.size() + 1, lines.size());
            assertEquals("shard-file=" + shards.resolve(SHARD_FILE), lines.get(0));
            expected.forEach((key, value) -> assertTrue(lines.contains(key + "=" + value), lines::toString));
        }
    }
}
