package io.github.mavenparallel;

import static io.github.mavenparallel.Model.*;

import com.fasterxml.jackson.databind.JsonNode;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.PriorityQueue;
import java.util.Set;
import java.util.TreeMap;
import java.util.stream.Collectors;

public final class Planner {
    private static final String DURATIONS = "durations";
    private static final String NO_MATCH = "%regex[(?!).*]";
    private static final Set<String> PROVIDERS = Set.of(SUREFIRE, FAILSAFE);
    private static final double OBSERVATION_WEIGHT = 0.25;
    private static final double SPIKE_LIMIT = 3;

    private Planner() {}

    private static final class Bin {
        final int index;
        final List<TestClass> tests = new ArrayList<>();
        double total;

        Bin(int index) {
            this.index = index;
        }

        Bucket finish() {
            return new Bucket(index, total, tests.size(), List.copyOf(tests));
        }
    }

    public static Manifest split(Inventory inventory, Options options, String run, int requested,
                                 boolean unsharded, Map<String, Double> timings) throws IOException {
        if (requested < 1) throw new IllegalArgumentException("Expected a positive shard count");
        var discovered = inventory.discovered();
        if (discovered.isEmpty()) throw new IllegalArgumentException("No tests found by JUnit discovery");
        double mean = discovered.stream().mapToDouble(t -> timings.getOrDefault(t.classname(), 0d))
                .filter(Planner::validTime).average().orElse(1);
        var queue = new PriorityQueue<>(Comparator.comparingDouble((Bin b) -> b.total)
                .thenComparingInt(b -> b.index));
        int count = unsharded ? 1 : Math.min(requested, discovered.size());
        for (int i = 0; i < count; i++) queue.add(new Bin(i));
        // Longest jobs first. No historical entry may add or remove a class.
        var ordered = discovered.stream().map(t -> {
            double prior = timings.getOrDefault(t.classname(), 0d);
            boolean fresh = !validTime(prior);
            return new TestClass(t.classname(), t.nodes(), fresh ? mean : prior, fresh, t.provider());
        }).sorted(Comparator.comparingDouble(TestClass::duration).reversed()
                .thenComparing(TestClass::classname)).toList();
        for (TestClass test : ordered) {
            Bin bin = queue.remove();
            bin.tests.add(test);
            bin.total += test.duration();
            queue.add(bin);
        }
        var buckets = queue.stream().sorted(Comparator.comparingInt(b -> b.index)).map(Bin::finish).toList();
        var manifest = new Manifest(VERSION, run, digest(JSON.writeValueAsBytes(options)), unsharded,
                inventory.excluded(), count, discovered.size(), buckets);
        check(manifest, run);
        return manifest;
    }

    public static void check(Manifest plan, String run) {
        if (plan.version() != VERSION || !run.equals(plan.run())) {
            throw new IllegalArgumentException("Stale or unsupported shard manifest; rerun the entire workflow");
        }
        if (plan.splitTotal() < 1 || plan.buckets().size() != plan.splitTotal()
                || (plan.unsharded() && plan.splitTotal() != 1) || !plan.optionsHash().matches("[a-f0-9]{64}")) {
            throw new IllegalArgumentException("Inconsistent shard count or settings");
        }
        var names = new HashSet<String>();
        List<TestClass> all = new ArrayList<>();
        for (int i = 0; i < plan.splitTotal(); i++) {
            Bucket bucket = plan.buckets().get(i);
            if (bucket.index() != i || bucket.tests().isEmpty() || bucket.testCount() != bucket.tests().size()) {
                throw new IllegalArgumentException("Invalid or empty manifest bucket " + i);
            }
            for (TestClass test : bucket.tests()) {
                if (test.classname().isBlank() || !names.add(test.classname())
                        || !PROVIDERS.contains(test.provider())) {
                    throw new IllegalArgumentException("Invalid or duplicate assignment for " + test.classname());
                }
                all.add(test);
            }
        }
        if (all.size() != plan.totalTests()) throw new IllegalArgumentException("Inconsistent manifest class count");
        for (String name : plan.excluded()) {
            if (name.isBlank() || !names.add(name)) throw new IllegalArgumentException("Invalid exclusion: " + name);
        }
        Evidence.validateInventory(all);
    }

    public static String includes(Bucket bucket, String provider) {
        String names = bucket.tests().stream().filter(t -> t.provider().equals(provider))
                .map(t -> t.classname().replace('.', '/') + ".java").sorted().collect(Collectors.joining("\n"));
        // An empty includes file would run the provider's full default suite.
        return (names.isEmpty() ? NO_MATCH : names) + "\n";
    }

    static Path includeFile(Path dir, Bucket bucket, String provider) {
        String prefix = provider.equals(SUREFIRE) ? "shard" : FAILSAFE;
        return dir.resolve(prefix + "-" + bucket.index() + ".txt");
    }

    public static void write(Manifest plan, Path dir, boolean verify) throws IOException {
        Files.createDirectories(dir);
        for (Bucket bucket : plan.buckets()) {
            Files.writeString(includeFile(dir, bucket, SUREFIRE), includes(bucket, SUREFIRE));
            if (verify) Files.writeString(includeFile(dir, bucket, FAILSAFE), includes(bucket, FAILSAFE));
        }
        JSON.writeValue(dir.resolve(MANIFEST_FILE).toFile(), plan);
    }

    private static boolean validTime(double seconds) {
        return seconds > 0 && seconds <= MAX_SUITE_SECONDS;
    }

    public static Map<String, Double> history(Path file) {
        if (!Files.isRegularFile(file)) return Map.of();
        var result = new HashMap<String, Double>();
        try {
            JsonNode data = JSON.readTree(file.toFile());
            if (data.has(DURATIONS)) data = data.get(DURATIONS);
            data.properties().forEach(entry -> {
                JsonNode value = entry.getValue();
                if (value.isNumber() && validTime(value.doubleValue())) result.put(entry.getKey(), value.doubleValue());
            });
        } catch (IOException ignored) {
            // The cache is never evidence of a test's existence.
        }
        return result;
    }

    public static void saveTimings(Path file, Manifest plan, Map<String, Double> fresh) throws IOException {
        var durations = new TreeMap<String, Double>();
        for (Bucket bucket : plan.buckets()) {
            for (TestClass test : bucket.tests()) {
                double now = fresh.getOrDefault(test.classname(), 0d);
                double prior = test.duration();
                if (validTime(now)) {
                    durations.put(test.classname(), test.isNew() ? now : (1 - OBSERVATION_WEIGHT) * prior
                            + OBSERVATION_WEIGHT * Math.min(now, SPIKE_LIMIT * prior));
                } else if (!test.isNew() && validTime(prior)) {
                    durations.put(test.classname(), prior);
                }
            }
        }
        Files.createDirectories(file.toAbsolutePath().getParent());
        JSON.writeValue(file.toFile(), Map.of("generatedAt", Instant.now().toString(),
                "classCount", durations.size(), DURATIONS, durations));
    }
}
