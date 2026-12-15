package io.github.mavenparallel;

import static io.github.mavenparallel.Model.*;
import static java.nio.file.LinkOption.NOFOLLOW_LINKS;

import com.fasterxml.jackson.databind.JsonNode;
import java.io.IOException;
import java.io.UncheckedIOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;

public final class Merge {
    public record Result(Map<String, Object> outputs, Map<String, Double> durations,
                         String summary, List<String> issues) {}

    private static final Pattern ARTIFACT = Pattern.compile("-(\\d+)$");
    private static final String INDEX = "index";
    private static final String EXIT_CODE = "exitCode";
    private static final String MAVEN_EXIT_CODE = "mavenExitCode";
    private static final String ELAPSED_MS = "elapsedMs";
    private static final String STARTED_AT_MS = "startedAtMs";
    private static final String MANIFEST_HASH = "manifestHash";

    private static final String FILES = "files";
    private static final String SPEEDUP = "speedup";
    private static final double SPEEDUP_SCALE = 10_000.0;

    private final Summary summary = new Summary();
    private final Map<String, Double> durations = new LinkedHashMap<>();
    private final Set<Path> files = new HashSet<>();
    private final List<Case> cases = new ArrayList<>();
    private final String hash;

    private Merge(String hash) {
        this.hash = hash;
    }

    /** The caller validates the manifest and supplies the digest of its original bytes. */
    public static Result validate(Manifest manifest, String hash, Path reportsDir, Path serialDir,
                                  boolean workersSuccess) {
        return new Merge(hash).merge(manifest, reportsDir, serialDir, workersSuccess);
    }

    private Result merge(Manifest manifest, Path reportsDir, Path serialDir, boolean workersSuccess) {
        var directories = artifacts(reportsDir, manifest.splitTotal(), summary.coverage);
        var seen = new Seen();
        for (Bucket bucket : manifest.buckets()) {
            Path dir = directories.get(bucket.index());
            if (dir == null) {
                summary.coverage.add("Missing results artifact for shard " + bucket.index());
                continue;
            }
            Run run = readRun(dir, String.valueOf(bucket.index()), bucket.tests(), seen);
            cases.addAll(run.cases());
            double actual = 0;
            for (Suite suite : run.suites()) {
                files.add(suite.path());
                if (suite.time() > 0) {
                    durations.merge(Reports.outerClass(suite.name()), suite.time(), Double::sum);
                    actual += suite.time();
                }
            }
            summary.addShard(bucket, actual, run.execution());
        }

        if (serialDir != null) {
            var tests = manifest.buckets().stream().flatMap(b -> b.tests().stream()).toList();
            Run serial = readRun(serialDir, SERIAL, tests, new Seen());
            compare(serial, cases, summary);
        }
        var counts = new HashMap<String, Integer>();
        for (Case test : cases) counts.merge(test.outcome(), 1, Integer::sum);
        int skipped = counts.getOrDefault(SKIPPED, 0);
        if (cases.size() == skipped) summary.coverage.add("No tests executed: all missing or skipped");
        if (!workersSuccess) summary.coverage.add("One or more required Maven workers did not succeed");

        List<String> issues = summary.issues();
        var outputs = new LinkedHashMap<String, Object>();
        outputs.put(FILES, files.size());
        outputs.put(TOTAL, cases.size());
        outputs.put(PASSED, counts.getOrDefault(PASSED, 0));
        outputs.put(FAILED, counts.getOrDefault(FAILURES, 0));
        outputs.put(ERRORS, counts.getOrDefault(ERRORS, 0));
        outputs.put(SKIPPED, skipped);
        outputs.put(SUCCESS, issues.isEmpty());
        if (summary.comparison != null && summary.validated()) {
            outputs.put(SPEEDUP, Math.round(summary.comparison.speedup() * SPEEDUP_SCALE) / SPEEDUP_SCALE);
        }
        return new Result(outputs, durations, summary.markdown(manifest, outputs), issues);
    }

    private static Map<Integer, Path> artifacts(Path dir, int splitTotal, List<String> issues) {
        Map<Integer, Path> result = new HashMap<>();
        if (Files.notExists(dir)) return result;
        List<Path> entries;
        try (var children = Files.list(dir)) {
            entries = children.sorted().toList();
        } catch (IOException | UncheckedIOException e) {
            issues.add("Cannot list files in " + dir + ": " + e.getMessage());
            return result;
        }

        // download-artifact extracts a single match directly into the destination.
        // It can be the only surviving shard, not necessarily shard zero.
        if (Files.isRegularFile(dir.resolve(EXECUTION_FILE), NOFOLLOW_LINKS)) {
            for (Path entry : entries) {
                String name = entry.getFileName().toString();
                if (name.equals(EXECUTION_FILE)) continue;
                if (!Files.isDirectory(entry, NOFOLLOW_LINKS)
                        || !(REPORT_DIRS.contains(name) || name.equals(EVENTS_DIR))) {
                    issues.add("Unexpected entry in single shard artifact: " + name);
                }
            }
            try {
                int index = Integer.parseInt(completionRecord(dir).path(INDEX).asText());
                if (index < 0 || index >= splitTotal) throw new IllegalArgumentException("Unexpected shard index");
                result.put(index, dir);
            } catch (IOException | IllegalArgumentException e) {
                issues.add("Invalid single shard completion record: " + e.getMessage());
            }
            return result;
        }
        for (Path entry : entries) {
            String name = entry.getFileName().toString();
            var match = ARTIFACT.matcher(name);
            if (Files.isDirectory(entry, NOFOLLOW_LINKS) && match.find()) {
                try {
                    int index = Integer.parseInt(match.group(1));
                    if (index < splitTotal && result.putIfAbsent(index, entry) == null) continue;
                } catch (NumberFormatException ignored) {
                    // Out-of-range suffixes are unexpected artifacts too.
                }
            }
            issues.add("Unexpected or duplicate shard artifact: " + name);
        }
        return result;
    }

    private static JsonNode completionRecord(Path dir) throws IOException {
        return JSON.readTree(dir.resolve(EXECUTION_FILE).toFile());
    }

    private Execution completion(Path dir, String index, String label, List<String> issues) {
        try {
            // Do not let Jackson coerce a missing exit code to a successful zero.
            JsonNode data = completionRecord(dir);
            JsonNode exit = data.path(EXIT_CODE);
            // Earlier records used exitCode for Maven alone.
            JsonNode mavenExit = data.has(MAVEN_EXIT_CODE) ? data.get(MAVEN_EXIT_CODE) : exit;
            JsonNode elapsed = data.path(ELAPSED_MS);
            JsonNode started = data.path(STARTED_AT_MS);
            if (!index.equals(data.path(INDEX).asText()) || !exit.isIntegralNumber() || !exit.canConvertToInt()
                    || !mavenExit.isIntegralNumber() || !mavenExit.canConvertToInt()
                    || (mavenExit.intValue() != 0 && mavenExit.intValue() != exit.intValue())
                    || !elapsed.isIntegralNumber() || !elapsed.canConvertToLong()
                    || elapsed.longValue() < 0 || elapsed.longValue() > MAX_SAFE_INTEGER) {
                throw new IllegalArgumentException("Invalid timing, exit code or index");
            }
            String manifestHash = data.path(MANIFEST_HASH).textValue();
            if (!hash.equals(manifestHash)) issues.add(label + " used a different or stale manifest");
            long start = started.isIntegralNumber() && started.canConvertToLong() ? started.longValue() : 0;
            return new Execution(index, exit.intValue(), start, elapsed.longValue(), manifestHash, mavenExit.intValue());
        } catch (IOException | IllegalArgumentException e) {
            issues.add(label + " has no valid Maven completion record: " + e.getMessage());
            return null;
        }
    }

    private record Run(List<Suite> suites, List<Case> cases, Execution execution) {}

    private Run readRun(Path dir, String index, List<TestClass> tests, Seen seen) {
        boolean serial = index.equals(SERIAL);
        String label = serial ? "Serial baseline" : "Shard " + index;
        List<String> issues = serial ? summary.serial : summary.coverage;
        List<Suite> suites = Reports.read(dir, issues);
        List<Case> results = suites.stream().flatMap(suite -> suite.cases().stream()).toList();
        Execution execution = completion(dir, index, label, issues);
        try {
            Evidence.validate(dir, tests, results);
        } catch (IOException | UncheckedIOException | IllegalArgumentException e) {
            issues.add(label + " listener validation failed: " + e.getMessage());
        }
        for (Case test : results) {
            if (test.outcome().equals(FAILURES) || test.outcome().equals(ERRORS)) {
                summary.failures.add(new Summary.Failure(label, test));
            }
        }
        if (results.isEmpty()) {
            issues.add(serial ? "Serial Maven run produced no test cases" : label + " has no test results");
        }
        seen.check(suites, tests, index, issues);
        return new Run(suites, results, execution);
    }

    // All shards share one set of identities; the serial run has its own.
    private static final class Seen {
        private final Set<String> suites = new HashSet<>();
        private final Map<List<String>, String> cases = new HashMap<>();

        void check(List<Suite> reports, List<TestClass> tests, String index, List<String> issues) {
            boolean serial = index.equals(SERIAL);
            String label = serial ? "serial baseline" : "shard " + index;
            var providers = new HashMap<String, String>();
            for (TestClass test : tests) providers.put(test.classname(), test.provider() + REPORT_DIR_SUFFIX);
            var covered = new HashSet<String>();
            for (Suite suite : reports) {
                String owner = Reports.outerClass(suite.name());
                if (!suites.add(suite.name())) issues.add("Duplicate test suite " + suite.name() + " on " + label);
                String folder = suite.path().getParent().getFileName().toString();
                boolean flat = serial && !REPORT_DIRS.contains(folder);
                boolean assigned = providers.containsKey(owner) && (flat || folder.equals(providers.get(owner)));
                if (!assigned) issues.add("Unexpected class or wrong shard/plugin for " + suite.name() + " on " + label);
                for (Case test : suite.cases()) {
                    if (!Reports.outerClass(test.classname()).equals(owner)) {
                        issues.add("Unexpected test case " + test.classname() + " in " + suite.path());
                    } else if (assigned) {
                        covered.add(owner);
                    }
                    // Repeated display names are valid within one suite, not across suites.
                    String previous = cases.put(List.of(test.classname(), test.name()), suite.name());
                    if (previous != null && !previous.equals(suite.name())) {
                        issues.add("Duplicate test case " + test.classname() + "#" + test.name() + " across suites");
                    }
                }
            }
            if (!serial) {
                for (TestClass test : tests) {
                    if (!covered.contains(test.classname())) {
                        issues.add("Shard " + index + " missing test classes: " + test.classname());
                    }
                }
            }
        }
    }

    private static List<String> identity(Case test) {
        return List.of(test.classname(), test.name(), test.outcome());
    }

    private static void compare(Run serial, List<Case> cases, Summary summary) {
        Execution baseline = serial.execution();
        if (baseline != null && baseline.exitCode() != 0) {
            String stage = baseline.mavenExitCode() == 0 ? "worker" : "Maven run";
            summary.serial.add("Serial " + stage + " failed with exit code " + baseline.exitCode());
        }
        var differences = new LinkedHashMap<List<String>, Integer>();
        for (Case test : serial.cases()) differences.merge(identity(test), 1, Integer::sum);
        for (Case test : cases) differences.merge(identity(test), -1, Integer::sum);
        differences.forEach((key, delta) -> {
            if (delta != 0) {
                summary.serial.add((delta > 0 ? "Missing" : "Extra") + " on shards (" + Math.abs(delta)
                        + "): " + JSON.valueToTree(key));
            }
        });

        // Include staggered starts and runner contention in the parallel wall time.
        long start = Long.MAX_VALUE;
        long end = 0;
        for (var shard : summary.shards) {
            Execution run = shard.execution();
            if (run == null || run.startedAtMs() <= 0 || run.elapsedMs() <= 0
                    || run.startedAtMs() > MAX_SAFE_INTEGER) {
                summary.serial.add("Missing or invalid Maven timing for serial comparison");
                return;
            }
            start = Math.min(start, run.startedAtMs());
            end = Math.max(end, run.startedAtMs() + run.elapsedMs());
        }
        if (baseline == null || baseline.elapsedMs() <= 0 || summary.shards.isEmpty()) {
            summary.serial.add("Missing or invalid Maven timing for serial comparison");
        } else {
            summary.comparison = new Summary.Comparison(baseline.elapsedMs(), end - start);
        }
    }
}
