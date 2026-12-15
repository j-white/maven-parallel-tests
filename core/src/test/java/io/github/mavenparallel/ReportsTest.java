package io.github.mavenparallel;

import static io.github.mavenparallel.Model.*;
import static org.junit.jupiter.api.Assertions.*;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

class ReportsTest {
    private static final Path FIXTURES = Path.of("..", "fixtures");
    private static final Path REPORTS = FIXTURES.resolve("junit-reports");

    private static Path fixture(String name) {
        return FIXTURES.resolve("validation/TEST-" + name + ".xml");
    }

    private static Suite single(Path path) throws IOException {
        List<Suite> suites = Reports.parse(path);
        assertEquals(1, suites.size());
        assertEquals(path, suites.get(0).path());
        return suites.get(0);
    }

    @Test
    void requiresActualCasesForPositiveCounters() throws IOException {
        assertTrue(single(fixture("empty")).cases().isEmpty());
        IOException missing = assertThrows(IOException.class, () -> Reports.parse(fixture("counter-only")));
        assertTrue(missing.getMessage().contains("Missing test cases"));
        IOException partial = assertThrows(IOException.class, () -> Reports.parse(fixture("partial")));
        assertTrue(partial.getMessage().contains("Inconsistent tests in org.acme.AlphaTest: declared 2, found 1"));
    }

    @ParameterizedTest
    @ValueSource(strings = {"failures=\"1\"", "errors=\"1\"", "skipped=\"1\"", "tests=\"-1\"",
            "tests=\"0.5\"", "tests=\"bad\"", "tests=\"9007199254740992\""})
    void rejectsInvalidOrUnsupportedTotals(String counter, @TempDir Path dir) throws IOException {
        String xml = Files.readString(fixture("empty")).replace("tests=\"0\"", counter);
        Path report = Files.writeString(dir.resolve("TEST-counts.xml"), xml);
        assertThrows(IOException.class, () -> Reports.parse(report));
    }

    @Test
    void usesRealOutcomesEvenWhenCountersAreMissingOrZero() throws IOException {
        List<Case> cases = single(fixture("cases-only")).cases();
        assertEquals(List.of("passed", "failures", "errors", "skipped"), cases.stream().map(Case::outcome).toList());
        assertEquals(List.of(new Case("org.acme.AlphaTest", "cheap", "failures", null, null, null, null)),
                single(fixture("hidden-failure")).cases());
        List<Case> nested = single(fixture("org.acme.ExampleIT")).cases();
        assertEquals(4, nested.size());
        assertEquals("skipped", nested.get(1).outcome());
    }

    @Test
    void preservesSuiteOrderAndNestedIdentities() throws IOException {
        Path path = fixture("org.acme.OuterTest");
        List<Suite> suites = Reports.parse(path);
        assertEquals(2, suites.size());
        assertEquals(new Suite(path, "org.acme.OuterTest", List.of(), 0.25), suites.get(0));
        Suite nested = suites.get(1);
        assertEquals(path, nested.path());
        assertEquals("org.acme.OuterTest$Inputs", nested.name());
        assertEquals(0.75, nested.time());
        assertEquals(List.of("example[1]", "example[2]"), nested.cases().stream().map(Case::name).toList());
        assertEquals(suites.get(0).name(), Reports.outerClass(nested.name() + "$Inner"));
    }

    @Test
    void preservesDisabledNestedClassesAndRepeatedEmptyNames(@TempDir Path dir) throws IOException {
        Path path = fixture("org.acme.DisabledTest");
        List<Case> expected = List.of("Delivery", "StateTransitions", "Cancellation", "Retry").stream()
                .map(name -> new Case("org.acme.DisabledTest$" + name, "", "skipped", null, null, null, null))
                .toList();
        assertEquals(expected, single(path).cases());

        String repeated = Files.readString(path).replace("StateTransitions", "Delivery");
        List<Case> cases = single(Files.writeString(dir.resolve("TEST-repeated.xml"), repeated)).cases();
        assertEquals(List.of(expected.get(0), expected.get(0), expected.get(2), expected.get(3)), cases);
    }

    @ParameterizedTest
    @ValueSource(strings = {"empty-passed", "empty-failed", "empty-error", "empty-top-level",
            "missing-name", "blank-name", "empty-classname"})
    void rejectsInvalidCaseIdentities(String name) {
        IOException error = assertThrows(IOException.class, () -> Reports.parse(fixture(name)));
        assertTrue(error.getMessage().contains("Invalid JUnit testcase"));
    }

    @ParameterizedTest
    @ValueSource(strings = {"flakyFailure", "flakyError", "rerunFailure", "rerunError"})
    void rejectsRetriesIncludingEventualPasses(String tag, @TempDir Path dir) throws IOException {
        String xml = Files.readString(fixture("flaky")).replace("flakyFailure", tag);
        Path path = Files.writeString(dir.resolve("TEST-retry.xml"), xml);
        IOException error = assertThrows(IOException.class, () -> Reports.parse(path));
        assertTrue(error.getMessage().contains(tag + "): org.acme.RetryTest#eventuallyPasses"));
    }

    @Test
    void rejectsMalformedXmlAndDoctypes(@TempDir Path dir) throws IOException {
        assertThrows(IOException.class, () -> Reports.parse(fixture("truncated")));
        String xml = "<!DOCTYPE testsuite>\n" + Files.readString(fixture("cases-only"));
        Path path = Files.writeString(dir.resolve("TEST-doctype.xml"), xml);
        assertThrows(IOException.class, () -> Reports.parse(path));
    }

    @ParameterizedTest
    @ValueSource(strings = {"<skipped/><error/>", "<failure/><failure/>", "<wrapper><error/></wrapper>"})
    void rejectsConflictingOrMisplacedOutcomes(String outcomes, @TempDir Path dir) throws IOException {
        String xml = Files.readString(fixture("hidden-failure")).replace("<failure/>", outcomes);
        Path path = Files.writeString(dir.resolve("TEST-outcomes.xml"), xml);
        assertThrows(IOException.class, () -> Reports.parse(path));
    }

    @Test
    void parsesIndividualFailuresAndErrors() throws IOException {
        Suite suite = single(REPORTS.resolve("TEST-org.example.FailingTest.xml"));
        assertEquals(2.103, suite.time());
        String owner = "org.example.FailingTest";
        assertEquals(List.of(
                new Case(owner, "passes", "passed", null, null, null, null),
                new Case(owner, "failsAssertion", "failures", "org.opentest4j.AssertionFailedError",
                        "expected: <true> but was: <false>", null, "FailingTest.java:42"),
                new Case(owner, "throwsException", "errors", "java.lang.RuntimeException",
                        "boom", null, "FailingTest.java:58")), suite.cases());
    }

    @Test
    void preservesMultilineCdataButPrefersExplicitMessages() throws IOException {
        List<Case> cases = single(fixture("assertions")).cases();
        assertEquals("Expected: <ready> & available\n     but: was <pending>", cases.get(0).message());
        assertEquals("AlphaTest.java:19", cases.get(0).location());
        assertEquals("bad </td> | <script> & input\ntry again", cases.get(1).message());
    }

    @Test
    void extractsExceptionTestFrameAndDeepestCauseWithoutTheTrace() throws IOException {
        assertEquals(List.of(
                new Case("org.acme.ExceptionTest$Client", "connect", "errors",
                        "java.util.concurrent.CompletionException", "Client initialization failed",
                        "java.net.SocketTimeoutException: Read timed out", "ExceptionTest.java:47"),
                new Case("org.acme.ExceptionTest", "empty", "errors",
                        "java.lang.NullPointerException", null, null, null)),
                single(fixture("org.acme.ExceptionTest")).cases());
    }

    @Test
    void preservesNamedSkips() throws IOException {
        List<Case> cases = single(REPORTS.resolve("TEST-org.example.SkippedTest.xml")).cases();
        assertEquals(List.of("disabled", "assumptionFailed"), cases.stream().map(Case::name).toList());
        assertEquals(List.of("skipped", "skipped"), cases.stream().map(Case::outcome).toList());
    }

    @Test
    void readsRealSurefireReports() {
        var issues = new ArrayList<String>();
        List<Suite> suites = Reports.read(REPORTS, issues);
        assertEquals(List.of(), issues);
        assertTrue(suites.size() >= 10);
        assertTrue(suites.stream().allMatch(s -> s.time() > 0 && !s.cases().isEmpty()));
        assertEquals(suites.size(), suites.stream().map(Suite::path).distinct().count());
    }

    @Test
    void collectsEveryBadFileWithoutDroppingReadableShards(@TempDir Path dir) throws IOException {
        var issues = new ArrayList<String>();
        assertTrue(Reports.read(dir.resolve("absent"), issues).isEmpty());
        assertTrue(issues.isEmpty());
        Files.copy(fixture("truncated"), dir.resolve("other.xml"));
        Files.copy(fixture("truncated"), dir.resolve("TEST-other.xml.bak"));
        for (int i = 0; i < 2; i++) {
            Path shard = Files.createDirectories(dir.resolve("shard-" + i + "/surefire-reports"));
            Path good = fixture(i == 0 ? "org.acme.AlphaTest" : "org.acme.BetaTest");
            Files.copy(good, shard.resolve(good.getFileName()));
            Files.copy(fixture("truncated"), shard.resolve("TEST-invalid-" + i + ".xml"));
        }

        List<Suite> suites = Reports.read(dir, issues);

        assertEquals(List.of(0.077, 0.327), suites.stream().map(Suite::time).toList());
        assertEquals(3, suites.stream().mapToInt(s -> s.cases().size()).sum());
        assertEquals(2, issues.size());
        assertTrue(issues.get(0).contains("TEST-invalid-0.xml"));
        assertTrue(issues.get(1).contains("TEST-invalid-1.xml"));
    }
}
