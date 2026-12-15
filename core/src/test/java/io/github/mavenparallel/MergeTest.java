package io.github.mavenparallel;

import static io.github.mavenparallel.Model.*;
import static java.nio.charset.StandardCharsets.UTF_8;
import static org.junit.jupiter.api.Assertions.*;

import com.fasterxml.jackson.databind.node.ObjectNode;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

class MergeTest {
    private static final String ALPHA = "org.acme.AlphaTest";
    private static final String BETA = "org.acme.BetaTest";
    private static final String IT = "org.acme.ExampleIT";
    private static final String OUTER = "org.acme.OuterTest";
    private static final String ENGINE = "[engine:junit-jupiter]\tengine\t\t";

    @TempDir Path temp;
    private Manifest manifest;
    private String hash;

    private Path reports() {
        return temp.resolve("reports");
    }

    private Path shard(int index) {
        return reports().resolve("test-results-" + index);
    }

    private static Path fixture(String name) {
        return Path.of("..", "fixtures", "validation", "TEST-" + name + ".xml");
    }

    private record Sample(Path source, TestClass test, List<Case> cases) {}

    // Capture the inventory before individual tests alter the uploaded evidence.
    private static Sample sample(String name) throws IOException {
        Path source = fixture(name);
        List<Suite> suites = Reports.parse(source);
        List<Case> cases = suites.stream().flatMap(s -> s.cases().stream()).toList();
        String owner = suites.get(0).name();
        List<Node> nodes = new ArrayList<>();
        nodes.add(new Node(owner, "container", "", false));
        for (Case test : cases) {
            nodes.add(new Node(owner + "/" + test.name() + ":" + nodes.size(), "test", owner,
                    test.outcome().equals("skipped")));
        }
        var test = new TestClass(owner, nodes, 1, true, owner.endsWith("IT") ? "failsafe" : "surefire");
        return new Sample(source, test, cases);
    }

    private void plan(String... names) throws IOException {
        List<Sample> samples = new ArrayList<>();
        List<Bucket> buckets = new ArrayList<>();
        for (String name : names) {
            var sample = sample(name);
            samples.add(sample);
            buckets.add(new Bucket(buckets.size(), 1, 1, List.of(sample.test())));
        }
        manifest = new Manifest(VERSION, "local", "a".repeat(64), false, List.of("org.acme.TestHelper"),
                buckets.size(), samples.size(), buckets);
        hash = digest(JSON.writerWithDefaultPrettyPrinter().writeValueAsBytes(manifest));
        for (int i = 0; i < samples.size(); i++) {
            artifact(shard(i), String.valueOf(i), List.of(samples.get(i)));
        }
    }

    private Path baseline(String... names) throws IOException {
        Path dir = temp.resolve("serial");
        List<Sample> samples = new ArrayList<>();
        for (String name : names) samples.add(sample(name));
        artifact(dir, "serial", samples);
        return dir;
    }

    private void artifact(Path dir, String index, List<Sample> samples) throws IOException {
        boolean serial = index.equals("serial");
        List<String> lines = new ArrayList<>(List.of("BEGIN\t" + VERSION, "START\t" + ENGINE));
        for (Sample sample : samples) {
            TestClass test = sample.test();
            Path folder = serial ? dir : dir.resolve(test.provider() + "-reports");
            Files.createDirectories(folder);
            Files.copy(sample.source(), folder.resolve("TEST-" + test.classname() + ".xml"));
            String owner = test.classname() + "\tcontainer\t\t" + test.classname();
            lines.add("START\t" + owner);
            for (int i = 0; i < sample.cases().size(); i++) {
                Node method = test.nodes().get(i + 1);
                String descriptor = method.id() + "\ttest\t" + method.parent() + "\t" + test.classname();
                if (method.disabled()) {
                    lines.add("SKIPPED\t" + descriptor);
                } else {
                    lines.add("START\t" + descriptor);
                    String outcome = sample.cases().get(i).outcome().equals("passed") ? "SUCCESSFUL" : "FAILED";
                    lines.add(outcome + "\t" + descriptor);
                }
            }
            lines.add("SUCCESSFUL\t" + owner);
        }
        lines.add("SUCCESSFUL\t" + ENGINE);
        lines.add("END");
        Files.write(Files.createDirectories(dir.resolve("events")).resolve("plan.tsv"), lines);
        completion(dir, new Execution(index, 0, serial ? 1000 : 1000 + Integer.parseInt(index) * 100,
                serial ? 2500 : 900, hash));
    }

    private static void completion(Path dir, Execution execution) throws IOException {
        JSON.writeValue(dir.resolve("execution.json").toFile(), execution);
    }

    private Merge.Result merge() {
        return Merge.validate(manifest, hash, reports(), null, true);
    }

    private static void rejected(Merge.Result result, String... expected) {
        assertEquals(false, result.outputs().get("success"));
        String log = String.join("\n", result.issues());
        for (String message : expected) assertTrue(log.contains(message), () -> message + " not in " + log);
    }

    @Test
    void comparesSerialCasesAndMeasuresFromFirstStartToLastFinish() throws IOException {
        plan(OUTER, IT);
        Path serial = baseline(IT, OUTER);

        var result = Merge.validate(manifest, hash, reports(), serial, true);

        assertEquals(List.of(), result.issues());
        assertEquals(Map.of("files", 2, "total", 6, "passed", 5, "failed", 0, "errors", 0,
                "skipped", 1, "success", true, "speedup", 2.5), result.outputs());
        assertEquals(Map.of(OUTER, 1.0, IT, 0.078), result.durations());
        assertTrue(result.summary().contains("Serial comparison passed for **6 test cases**"));
        assertTrue(result.summary().contains("Measured Maven speedup: 2.50×"));
        assertFalse(result.summary().contains("Estimated test speedup"));
    }

    @Test
    void acceptsSingleExtractedArtifactAndReportsExcludedClasses() throws IOException {
        plan(ALPHA);
        var result = Merge.validate(manifest, hash, shard(0), null, true);
        assertEquals(true, result.outputs().get("success"));
        assertFalse(result.outputs().containsKey("speedup"));
        assertEquals(Map.of(ALPHA, 0.077), result.durations());
        assertTrue(result.summary().contains("Coverage validated for **1 class** on **1 shard**. 1 new class."));
        assertTrue(result.summary().contains("`org.acme.TestHelper` (JUnit Platform)"));
        assertTrue(result.summary().contains("Estimated test speedup"));
    }

    @Test
    void usesActualIndexOfOnlySurvivingArtifact() throws IOException {
        plan(BETA, "hidden-failure");
        var result = Merge.validate(manifest, hash, shard(1), null, true);
        rejected(result, "Shard 1 - Failure in org.acme.AlphaTest#cheap", "Missing results artifact for shard 0");
    }

    @Test
    void cannotHideFailureWithZeroSuiteFailuresAndSuccessfulMavenExit() throws IOException {
        plan("hidden-failure");
        var result = merge();
        rejected(result, "Tests failed or errored", "Shard 0 - Failure in org.acme.AlphaTest#cheap");
        assertEquals(1, result.outputs().get("failed"));
        assertEquals(0, result.outputs().get("passed"));
        assertTrue(result.summary().startsWith("### Test failures"));
        assertTrue(result.summary().contains("No exception details in the JUnit report."));
        assertTrue(result.summary().contains("### Aggregated test results"));
    }

    @Test
    void rejectsListenerFailureHiddenByPassingXmlAndSuccessfulExit() throws IOException {
        plan(ALPHA);
        Path events = shard(0).resolve("events/plan.tsv");
        Files.writeString(events, Files.readString(events).replaceFirst("SUCCESSFUL\t", "FAILED\t"));
        var result = merge();
        rejected(result, "Shard 0 listener validation failed: JUnit listener and XML outcomes disagree for " + ALPHA);
        assertEquals(2, result.outputs().get("passed"));
    }

    @Test
    void preservesFailureThenMavenExitThenMissingExecutionEvenWithBadXml() throws IOException {
        plan("org.acme.ExceptionTest");
        completion(shard(0), new Execution("0", 1, 1000, 900, hash));
        Path events = shard(0).resolve("events/plan.tsv");
        Files.write(events, Files.readAllLines(events).stream().filter(line -> !line.contains("/connect:")).toList());
        Files.copy(fixture("truncated"), shard(0).resolve("surefire-reports/TEST-bad.xml"));

        var result = Merge.validate(manifest, hash, reports(), null, false);

        rejected(result, "Shard 0 - Error in org.acme.ExceptionTest$Client#connect",
                "Maven failed on shard 0 with exit code 1", "Missing JUnit execution: org.acme.ExceptionTest/connect",
                "TEST-bad.xml", "required Maven workers did not succeed");
        String log = String.join("\n", result.issues());
        assertTrue(log.indexOf("#connect") < log.indexOf("Maven failed on shard"));
        assertTrue(log.indexOf("Maven failed on shard") < log.indexOf("Missing JUnit execution"));
        assertEquals(2, result.outputs().get("errors"));
        String text = result.summary();
        assertTrue(text.startsWith("### Test failures"));
        assertTrue(text.contains("ExceptionTest.java:47"));
        assertTrue(text.contains("java.util.concurrent.CompletionException"));
        assertTrue(text.contains("<strong>Caused by</strong> java.net.SocketTimeoutException: Read timed out"));
        assertFalse(text.contains("Transport.java"));
        assertTrue(text.contains("### Test coverage validation failed"));
        assertTrue(text.contains("### Maven execution failed"));
        assertTrue(text.contains("Timings were not saved."));
    }

    @Test
    void separatesSerialOnlyFailuresAndEscapesDetailsDespiteMatchingTotals() throws IOException {
        plan(ALPHA);
        var result = Merge.validate(manifest, hash, reports(), baseline("assertions"), true);
        rejected(result, "Serial baseline - Failure in org.acme.AlphaTest#cheap", "Serial comparison failed.",
                "Missing on shards (1): [\"org.acme.AlphaTest\",\"cheap\",\"failures\"]",
                "Extra on shards (1): [\"org.acme.AlphaTest\",\"cheap\",\"passed\"]");
        assertEquals(2, result.outputs().get("passed"));
        assertEquals(0, result.outputs().get("failed"));
        assertFalse(result.outputs().containsKey("speedup"));
        String text = result.summary();
        assertTrue(text.startsWith("### Test failures"));
        assertTrue(text.contains("Serial baseline"));
        assertTrue(text.contains("Expected: &lt;ready&gt; &amp; available<br>"));
        assertTrue(text.contains("bad &lt;/td&gt; | &lt;script&gt; &amp; input<br>try again"));
        assertFalse(text.contains("<script>"));
        assertTrue(text.contains("AlphaTest.java:19"));
        assertTrue(text.indexOf("AlphaTest.java:19") < text.indexOf("### Serial comparison failed"));
    }

    @Test
    void comparesRepeatedInvocationsAsAMultiset() throws IOException {
        plan(ALPHA);
        Path serial = baseline(ALPHA);
        Path report = shard(0).resolve("surefire-reports/TEST-" + ALPHA + ".xml");
        Files.writeString(report, Files.readString(report).replace("cheaper", "cheap"));
        assertEquals(true, merge().outputs().get("success"));

        var result = Merge.validate(manifest, hash, reports(), serial, true);
        rejected(result, "Missing on shards (1): [\"org.acme.AlphaTest\",\"cheaper\",\"passed\"]",
                "Extra on shards (1): [\"org.acme.AlphaTest\",\"cheap\",\"passed\"]");
    }

    @Test
    void rejectsFailedWorkerEvenWhenAllArtifactsPass() throws IOException {
        plan(ALPHA);
        rejected(Merge.validate(manifest, hash, reports(), null, false), "required Maven workers did not succeed");
    }

    @Test
    void rejectsNonzeroMavenExitEvenWhenTestsPass() throws IOException {
        plan(ALPHA);
        completion(shard(0), new Execution("0", 2, 1000, 900, hash));
        rejected(merge(), "Maven failed on shard 0 with exit code 2");
    }

    @Test
    void distinguishesWorkerFailureFromMavenFailure() throws IOException {
        plan(ALPHA);
        Path serial = baseline(ALPHA);
        completion(shard(0), new Execution("0", 1, 1000, 900, hash, 0));
        completion(serial, new Execution("serial", 1, 1000, 2500, hash, 0));

        var result = Merge.validate(manifest, hash, reports(), serial, true);

        rejected(result, "Worker failed on shard 0 after Maven succeeded", "Serial worker failed");
        assertFalse(result.summary().contains("Maven execution failed"));
    }

    @Test
    void cannotHideMavenFailureWithSuccessfulWorkerStatus() throws IOException {
        plan(ALPHA);
        completion(shard(0), new Execution("0", 0, 1000, 900, hash, 17));
        rejected(merge(), "Shard 0 has no valid Maven completion record");
    }

    @Test
    void rejectsStaleShardAndSerialRecordsAndBadTimingTogether() throws IOException {
        plan(ALPHA);
        Path serial = baseline(ALPHA);
        completion(shard(0), new Execution("0", 0, 0, 900, "stale"));
        completion(serial, new Execution("serial", 1, 1000, 2500, "stale"));
        var result = Merge.validate(manifest, hash, reports(), serial, true);
        rejected(result, "Shard 0 used a different or stale manifest", "Serial baseline used a different or stale manifest",
                "Serial Maven run failed with exit code 1", "Missing or invalid Maven timing");
        assertFalse(result.outputs().containsKey("speedup"));
    }

    @ParameterizedTest
    @ValueSource(strings = {"exitCode", "elapsedMs", "index"})
    void doesNotCoerceMissingCompletionFieldsToZero(String field) throws IOException {
        plan(ALPHA);
        Path path = shard(0).resolve("execution.json");
        var record = (ObjectNode) JSON.readTree(path.toFile());
        record.remove(field);
        JSON.writeValue(path.toFile(), record);
        rejected(merge(), "Shard 0 has no valid Maven completion record");
    }

    @Test
    void rejectsAllSkippedRun() throws IOException {
        plan("org.acme.DisabledTest");
        var result = merge();
        rejected(result, "No tests executed: all missing or skipped");
        assertEquals(4, result.outputs().get("skipped"));
    }

    @Test
    void rejectsDuplicateSuitesAndCasesAcrossSuites() throws IOException {
        plan(ALPHA, IT);
        Path folder = shard(1).resolve("failsafe-reports");
        Files.copy(fixture(ALPHA), folder.resolve("TEST-copy.xml"));
        Files.copy(fixture("duplicate-nested"), folder.resolve("TEST-duplicate.xml"));
        rejected(merge(), "Duplicate test suite " + ALPHA + " on shard 1",
                "Duplicate test case org.acme.ExampleIT$Inputs#positive(int)[1] across suites");
    }

    @Test
    void rejectsReportsFromWrongProviderDespiteCorrectListenerEvidence() throws IOException {
        plan(IT);
        Files.move(shard(0).resolve("failsafe-reports"), shard(0).resolve("surefire-reports"));
        rejected(merge(), "wrong shard/plugin for " + IT + " on shard 0", "Shard 0 missing test classes: " + IT);
    }

    @Test
    void rejectsSwappedShardsWithMatchingTotals() throws IOException {
        plan(ALPHA, BETA);
        Path first = shard(0).resolve("surefire-reports");
        Path second = shard(1).resolve("surefire-reports");
        Files.move(first, temp.resolve("swap"));
        Files.move(second, first);
        Files.move(temp.resolve("swap"), second);
        rejected(merge(), "wrong shard/plugin for " + BETA + " on shard 0",
                "wrong shard/plugin for " + ALPHA + " on shard 1");
    }

    @Test
    void boundsMarkdownByUtf8RowsWithoutTruncatingCliDiagnostics() {
        var summary = new Summary();
        for (int i = 0; i < 500; i++) {
            var test = new Case(ALPHA, "check[" + i + "]", "errors", "Problem<T>", "⚠".repeat(1000), null, null);
            summary.failures.add(new Summary.Failure("Shard 0", test));
        }
        summary.coverage.add("Missing shard");
        summary.serial.add("Invalid timing");
        String text = summary.markdown(null, Map.of());
        assertTrue(text.contains("Problem&lt;T&gt;"));
        assertTrue(text.contains("</table>\n\nShowing "));
        assertTrue(text.contains("of 500 failures and errors."));
        assertTrue(text.contains("Missing shard"));
        assertTrue(text.contains("Invalid timing"));
        assertTrue(text.getBytes(UTF_8).length < 256 * 1024);
        assertTrue(summary.issues().get(499).endsWith("#check[499]"));
    }
}
