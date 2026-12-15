package io.github.mavenparallel;

import static io.github.mavenparallel.Model.*;
import static io.github.mavenparallel.Option.*;
import static java.nio.file.StandardOpenOption.APPEND;
import static java.nio.file.StandardOpenOption.CREATE;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.EnumMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

/** Environment variables preserve the three composite actions' public contracts. */
public final class Main {
    private static final String SPLIT = "split";
    private static final String EXECUTE = "execute";
    private static final String MERGE = "merge";
    private static final String LINK_SETUP = "link-setup";
    private static final String HELP = "--help";

    private static final String GITHUB_STEP_SUMMARY = "GITHUB_STEP_SUMMARY";
    private static final String GITHUB_OUTPUT = "GITHUB_OUTPUT";
    private static final String GITHUB_WORKSPACE = "GITHUB_WORKSPACE";
    private static final String INPUT_MAVEN_EXTRA_ARGS = "INPUT_MAVEN_EXTRA_ARGS";
    private static final String SETUP_ACTION = "SETUP_ACTION";

    private static final String MATRIX_JSON = "matrix-json";
    private static final String TOTAL_TESTS = "total-tests";
    private static final String NEW_TESTS = "new-tests";
    private static final String SHARD_FILE = "shard-file";
    private static final String JSON_MATRIX = "matrixJson";
    private static final String JSON_DISCOVERED = "discovered";
    private static final String JSON_SPLIT_TOTAL = "splitTotal";
    private static final String JSON_NEW_TESTS = "newTests";
    private static final String JSON_HISTORICAL_ENTRIES = "historicalEntries";

    private static final String DEFAULT_PROJECT = ".";
    private static final String DEFAULT_SHARDS_DIR = "shards";
    private static final String DEFAULT_REPORTS_DIR = "merged-reports";
    private static final String DEFAULT_SERIAL_RESULTS = "baseline-serial";
    private static final String SHARD_RESULTS_PREFIX = DEFAULT_REPORTS_DIR + "/test-results-";
    private static final String DEFAULT_DURATIONS = "test-durations/durations.json";
    private static final String LISTENER_FILE = "junit-listener.jar";
    private static final String ACTION_DIR = ".maven-parallel-tests";
    private static final String ACTION_YML = "action.yml";
    private static final String ACTION_YAML = "action.yaml";
    private static final String SETUP_LINK = "caller-setup";
    private static final String DEFAULT_SHARD_COUNT = "5";

    private static final String INVOCATION = "java -jar maven-parallel-tests.jar ";
    private static final String USAGE = String.join("\n",
            INVOCATION + SPLIT + " [%s 4] [%s true] [%s %s]".formatted(
                    SHARDS, UNSHARDED, OUTPUT_DIR, DEFAULT_SHARDS_DIR),
            INVOCATION + EXECUTE + " %s 0|%s [%s path]".formatted(SHARD, SERIAL, RESULTS_DIR),
            INVOCATION + MERGE + " [%s %s] [%s path]".formatted(REPORTS_DIR, DEFAULT_REPORTS_DIR, SERIAL_DIR),
            "All: %s DIR. Split/execute: %s DIR %s \"%s|%s [options]\"".formatted(
                    SHARDS_DIR, WORKING_DIRECTORY, MAVEN_ARGS, TEST_GOAL, VERIFY_GOAL),
            "Split: %s FILE. Merge: %s FILE %s FILE %s true|false".formatted(
                    DURATIONS_JSON, MANIFEST, DURATIONS_OUTPUT, WORKERS_SUCCESS),
            "Use %s FILE to override the sibling %s.".formatted(LISTENER_JAR, LISTENER_FILE));

    private final Map<String, String> env;
    private final Map<Option, String> flags = new EnumMap<>(Option.class);

    private Main(Map<String, String> env) {
        this.env = env;
    }

    public static void main(String[] args) {
        System.exit(new Main(System.getenv()).run(args));
    }

    private int run(String[] args) {
        try {
            if (args.length == 0 || args[0].equals(HELP)) {
                System.out.println(USAGE);
                return args.length == 0 ? 2 : 0;
            }
            Set<Option> allowed = switch (args[0]) {
                case SPLIT -> Set.of(SHARDS, UNSHARDED, OUTPUT_DIR, DURATIONS_JSON, WORKING_DIRECTORY,
                        MAVEN_ARGS, LISTENER_JAR, SHARDS_DIR);
                case EXECUTE -> Set.of(SHARD, RESULTS_DIR, WORKING_DIRECTORY, MAVEN_ARGS, LISTENER_JAR, SHARDS_DIR);
                case MERGE -> Set.of(REPORTS_DIR, SERIAL_DIR, MANIFEST, DURATIONS_OUTPUT, WORKERS_SUCCESS, SHARDS_DIR);
                case LINK_SETUP -> Set.of();
                default -> throw new IllegalArgumentException(USAGE);
            };
            for (int i = 1; i < args.length; i++) {
                String[] pair = args[i].split("=", 2);
                Option option = Option.parse(pair[0], allowed);
                String value = pair.length == 2 ? pair[1] : ++i < args.length ? args[i] : "";
                if (!option.acceptsValue(value) || flags.put(option, value) != null) {
                    throw new IllegalArgumentException("Missing or duplicate " + option);
                }
            }
            return switch (args[0]) {
                case SPLIT -> split();
                case EXECUTE -> execute();
                case MERGE -> merge();
                default -> linkSetup();
            };
        } catch (Exception error) {
            String reason = error.getMessage() == null ? error.toString() : error.getMessage();
            System.err.println(reason);
            try {
                append(GITHUB_STEP_SUMMARY, "### Maven parallel tests failed\n\n<pre>"
                        + reason.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;") + "</pre>\n");
            } catch (IOException ignored) {
                // The command already failed. Preserve its diagnostic.
            }
            return 1;
        }
    }

    private String value(Option option, String fallback) {
        String value = flags.getOrDefault(option, env.getOrDefault(option.variable, ""));
        return value.isEmpty() ? fallback : value;
    }

    private boolean bool(Option option, boolean fallback) {
        return switch (value(option, String.valueOf(fallback))) {
            case "true" -> true;
            case "false" -> false;
            default -> throw new IllegalArgumentException("Expected true or false for " + option.key);
        };
    }

    private void append(String name, String text) throws IOException {
        String file = env.get(name);
        if (file != null && !file.isEmpty()) Files.writeString(Path.of(file), text, CREATE, APPEND);
    }

    private void output(String name, Object value) throws IOException {
        String line = name + "=" + value;
        if (line.contains("\n") || line.contains("\r")) throw new IOException("Invalid output: " + name);
        append(GITHUB_OUTPUT, line + "\n");
    }

    private Path project() {
        return Path.of(value(WORKING_DIRECTORY, DEFAULT_PROJECT)).toAbsolutePath().normalize();
    }

    private Path listener() throws Exception {
        var jar = Path.of(Main.class.getProtectionDomain().getCodeSource().getLocation().toURI());
        Path path = Path.of(value(LISTENER_JAR, jar.resolveSibling(LISTENER_FILE).toString()));
        if (!Files.isRegularFile(path)) throw new IOException("Missing JUnit listener JAR: " + path);
        return path.toAbsolutePath().normalize();
    }

    private Path shards() {
        return Path.of(value(SHARDS_DIR, DEFAULT_SHARDS_DIR)).toAbsolutePath().normalize();
    }

    private int split() throws Exception {
        int count = Integer.parseInt(value(SHARDS, DEFAULT_SHARD_COUNT));
        if (count < 1) throw new IllegalArgumentException("Expected a positive shard count");
        boolean unsharded = bool(UNSHARDED, false);
        String run = runIdentity(env);
        Options options = Discovery.options(value(MAVEN_ARGS, TEST_GOAL));
        Path output = Path.of(value(OUTPUT_DIR, shards().toString()));
        Path timings = Path.of(value(DURATIONS_JSON, DEFAULT_DURATIONS));
        var inventory = Discovery.discover(project(), options, listener());
        var plan = Planner.split(inventory, options, run, count, unsharded, Planner.history(timings));
        Planner.write(plan, output, options.goal().equals(VERIFY_GOAL));
        String matrix = JSON.writeValueAsString(plan.buckets().stream().map(Bucket::index).toList());
        long fresh = plan.buckets().stream().flatMap(b -> b.tests().stream()).filter(TestClass::isNew).count();
        output(MATRIX_JSON, matrix);
        output(TOTAL_TESTS, plan.totalTests());
        output(NEW_TESTS, fresh);
        var summary = new StringBuilder("### Compiled JUnit inventory\n\n")
                .append(plan.totalTests()).append(" test classes · ").append(fresh).append(" new · ")
                .append(plan.excluded().size()).append(" non-test candidates\n\n")
                .append("| Shard | Classes | Estimated time |\n|---:|---:|---:|\n");
        for (var b : plan.buckets()) {
            summary.append("| %d | %d | %.3fs |\n".formatted(b.index(), b.testCount(), b.totalDuration()));
        }
        append(GITHUB_STEP_SUMMARY, summary.toString());
        System.out.println(JSON.writeValueAsString(Map.of(
                JSON_MATRIX, matrix,
                JSON_DISCOVERED, plan.totalTests(),
                JSON_SPLIT_TOTAL, plan.splitTotal(),
                JSON_NEW_TESTS, fresh,
                JSON_HISTORICAL_ENTRIES, plan.totalTests() - fresh)));
        return 0;
    }

    private Manifest read(byte[] bytes) throws IOException {
        Manifest plan = JSON.readValue(bytes, Manifest.class);
        Planner.check(plan, runIdentity(env));
        return plan;
    }

    private int execute() throws Exception {
        String index = value(SHARD, "");
        Path results = Path.of(value(RESULTS_DIR, index.equals(SERIAL)
                ? DEFAULT_SERIAL_RESULTS : SHARD_RESULTS_PREFIX + index));
        byte[] bytes = Files.readAllBytes(shards().resolve(MANIFEST_FILE));
        Options options = Discovery.options(value(MAVEN_ARGS, TEST_GOAL) + " "
                + env.getOrDefault(INPUT_MAVEN_EXTRA_ARGS, ""));
        var result = Worker.execute(project(), shards(), read(bytes), digest(bytes), options, index, results, listener());
        if (result.shardFile() != null) output(SHARD_FILE, result.shardFile());
        return result.status();
    }

    private int merge() throws IOException {
        Path manifest = Path.of(value(MANIFEST, shards().resolve(MANIFEST_FILE).toString()));
        byte[] bytes = Files.readAllBytes(manifest);
        var plan = read(bytes);
        Path reports = Path.of(value(REPORTS_DIR, DEFAULT_REPORTS_DIR));
        String serial = value(SERIAL_DIR, "");
        var result = Merge.validate(plan, digest(bytes), reports, serial.isEmpty() ? null : Path.of(serial),
                bool(WORKERS_SUCCESS, !env.containsKey(GITHUB_ACTIONS)));
        append(GITHUB_STEP_SUMMARY, result.summary());
        boolean success = result.issues().isEmpty() && Boolean.TRUE.equals(result.outputs().get(SUCCESS));
        if (success) {
            Path timings = Path.of(value(DURATIONS_OUTPUT, DEFAULT_DURATIONS));
            Planner.saveTimings(timings, plan, result.durations());
        }
        for (var field : result.outputs().entrySet()) output(field.getKey(), field.getValue());
        System.out.println(JSON.writeValueAsString(result.outputs()));
        result.issues().forEach(System.err::println);
        return success ? 0 : 1;
    }

    private int linkSetup() throws IOException {
        Path root = Path.of(env.get(GITHUB_WORKSPACE)).toRealPath();
        String action = env.getOrDefault(SETUP_ACTION, "");
        if (action.isBlank() || Path.of(action).isAbsolute() || List.of(action.split("[/\\\\]")).contains("..")) {
            throw new IOException("setup-action must be relative to the caller repository");
        }
        Path dir = root.resolve(action).toRealPath();
        Path target = root.resolve(ACTION_DIR).toRealPath();
        Path metadata = dir.resolve(Files.exists(dir.resolve(ACTION_YML)) ? ACTION_YML : ACTION_YAML);
        if (!dir.startsWith(root) || !target.startsWith(root) || !Files.isRegularFile(metadata)
                || !metadata.toRealPath().startsWith(root)) {
            throw new IOException("setup-action must contain local " + ACTION_YML + " or " + ACTION_YAML);
        }
        Files.createSymbolicLink(target.resolve(SETUP_LINK), dir);
        return 0;
    }
}
