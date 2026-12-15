package io.github.mavenparallel;

import com.fasterxml.jackson.core.StreamReadFeature;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.MapperFeature;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.json.JsonMapper;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.HexFormat;
import java.util.List;
import java.util.Map;
import java.util.Set;

public final class Model {
    private Model() {}

    public static final int VERSION = Protocol.VERSION;
    public static final String MANIFEST_FILE = "manifest.json";
    public static final String EXECUTION_FILE = "execution.json";
    public static final String EVENTS_DIR = "events";
    public static final String SERIAL = "serial";
    public static final String GITHUB_ACTIONS = "GITHUB_ACTIONS";
    private static final List<String> RUN_KEYS =
            List.of("GITHUB_REPOSITORY", "GITHUB_SHA", "GITHUB_RUN_ID", "GITHUB_RUN_ATTEMPT");

    public static final String TEST_GOAL = "test";
    public static final String VERIFY_GOAL = "verify";
    public static final String SUREFIRE = "surefire";
    public static final String FAILSAFE = "failsafe";
    static final String REPORT_DIR_SUFFIX = "-reports";
    static final Set<String> REPORT_DIRS = Set.of(SUREFIRE + REPORT_DIR_SUFFIX, FAILSAFE + REPORT_DIR_SUFFIX);
    static final String REPORT_PREFIX = "TEST-";
    static final String REPORT_SUFFIX = ".xml";
    static final int MAX_SUITE_SECONDS = 86_400;
    // Preserve exact integer values for JSON consumers, including the JavaScript reference.
    static final long MAX_SAFE_INTEGER = 9_007_199_254_740_991L;
    public static final String ADDITIONAL_CLASSPATH = "maven.test.additionalClasspath";
    public static final String MAVEN = "mvn";
    public static final String TARGET = "target";
    public static final String TEST_CLASSES = TARGET + "/test-classes";
    public static final String CLASSES = TARGET + "/classes";

    public static final String TOTAL = "total";
    public static final String PASSED = "passed";
    public static final String FAILED = "failed";
    public static final String FAILURES = "failures";
    public static final String ERRORS = "errors";
    public static final String SKIPPED = "skipped";
    public static final String SUCCESS = "success";

    public static final ObjectMapper JSON = JsonMapper.builder()
            .enable(StreamReadFeature.STRICT_DUPLICATE_DETECTION)
            .enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS)
            .enable(DeserializationFeature.FAIL_ON_MISSING_CREATOR_PROPERTIES)
            .enable(DeserializationFeature.FAIL_ON_NULL_CREATOR_PROPERTIES)
            .enable(DeserializationFeature.FAIL_ON_NULL_FOR_PRIMITIVES)
            .disable(DeserializationFeature.ACCEPT_FLOAT_AS_INT)
            .disable(MapperFeature.ALLOW_COERCION_OF_SCALARS)
            .build();

    public record Node(String id, String kind, String parent, boolean disabled) {}
    public record TestClass(String classname, List<Node> nodes, double duration, boolean isNew, String provider) {}
    public record Inventory(List<TestClass> discovered, List<String> excluded) {}
    public record Options(String goal, List<String> options) {}
    public record Bucket(int index, double totalDuration, int testCount, List<TestClass> tests) {}
    public record Manifest(int version, String run, String optionsHash, boolean unsharded,
                           List<String> excluded, int splitTotal, int totalTests, List<Bucket> buckets) {}
    public record Execution(String index, int exitCode, long startedAtMs, long elapsedMs, String manifestHash,
                            int mavenExitCode) {
        public Execution(String index, int exitCode, long startedAtMs, long elapsedMs, String manifestHash) {
            this(index, exitCode, startedAtMs, elapsedMs, manifestHash, exitCode);
        }
    }
    public record Case(String classname, String name, String outcome, String type, String message,
                       String cause, String location) {}
    public record Suite(Path path, String name, List<Case> cases, double time) {}

    public static String digest(byte[] data) {
        try {
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(data));
        } catch (NoSuchAlgorithmException impossible) {
            throw new AssertionError(impossible);
        }
    }

    public static String runIdentity(Map<String, String> env) {
        var parts = RUN_KEYS.stream().map(k -> env.getOrDefault(k, "")).toList();
        if (!env.containsKey(GITHUB_ACTIONS) && parts.stream().allMatch(String::isBlank)) return "local";
        if (parts.stream().anyMatch(String::isBlank)) throw new IllegalArgumentException("Incomplete GitHub run identity");
        return String.join(":", parts);
    }
}
