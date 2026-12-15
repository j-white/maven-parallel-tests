package io.github.mavenparallel;

import static io.github.mavenparallel.Model.*;
import static io.github.mavenparallel.Protocol.END;
import static io.github.mavenparallel.Protocol.INVENTORY_HEADER;
import static io.github.mavenparallel.Protocol.SEPARATOR;

import java.io.File;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.text.Collator;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;
import java.util.stream.Collectors;

/** Compiles the consumer project and inventories its tests in a separate Jupiter JVM. */
public final class Discovery {
    private static final String DEPENDENCY = "org.apache.maven.plugins:maven-dependency-plugin:3.8.1";
    private static final String ENGINE = "junit-platform-engine";
    private static final String LAUNCHER = "junit-platform-launcher";
    private static final String CLASS_SUFFIX = ".class";
    private static final String EFFECTIVE_POM = "org.apache.maven.plugins:maven-help-plugin:3.5.1:effective-pom";
    private static final Set<String> WITH_VALUE = Set.of("-s", "--settings", "-P", "--activate-profiles");
    private static final Pattern OPTION = Pattern.compile(
            "-D.+|-P.+|-B|-ntp|-q|-e|-U|--batch-mode|--no-transfer-progress");
    private static final Pattern FILTER = Pattern.compile(
            "-D(?:test(?:$|=)|it\\.test|.*(?:skipTests|skipITs|test\\.skip|test\\.failure\\.ignore)"
                    + "|(?:surefire|failsafe|junit)\\.|groups|excludedGroups|includeJUnit5Engines"
                    + "|excludeJUnit5Engines|rerunFailingTestsCount|failIfNoTests|skipAfterFailureCount)",
            Pattern.CASE_INSENSITIVE);

    private final Path cwd;
    private final Options options;
    private final Runner runner;

    @FunctionalInterface
    interface Runner {
        int run(ProcessBuilder command) throws IOException, InterruptedException;
    }

    Discovery(Path project, Options options, Runner runner) {
        this.cwd = project.toAbsolutePath().normalize();
        this.options = options;
        this.runner = runner;
    }

    public static Options options(String args) {
        List<String> flags = new ArrayList<>();
        List<String> goals = new ArrayList<>();
        for (String arg : args.strip().split("(?U)\\s+")) {
            if (arg.equals(TEST_GOAL) || arg.equals(VERIFY_GOAL)) goals.add(arg);
            else flags.add(arg);
        }
        if (goals.size() != 1) {
            throw new IllegalArgumentException("Specify exactly one Maven goal: test or verify");
        }
        for (int i = 0; i < flags.size(); i++) {
            String arg = flags.get(i);
            if (WITH_VALUE.contains(arg) && i + 1 < flags.size() && !flags.get(i + 1).startsWith("-")) {
                i++;
            } else if (arg.startsWith("-D" + ADDITIONAL_CLASSPATH)
                    || FILTER.matcher(arg).lookingAt() || !OPTION.matcher(arg).matches()) {
                throw new IllegalArgumentException("Unsupported Maven option or test filter: " + arg.split("=", 2)[0]);
            }
        }
        return new Options(goals.get(0), List.copyOf(flags));
    }

    record Candidate(String classname, String provider) {}

    static List<Candidate> candidates(Path root, String goal) throws IOException {
        List<Candidate> tests = new ArrayList<>();
        try (var paths = Files.find(root, Integer.MAX_VALUE, (path, attrs) -> attrs.isRegularFile())) {
            for (var it = paths.iterator(); it.hasNext(); ) {
                Path path = it.next();
                String file = root.relativize(path).toString().replace(File.separatorChar, '/');
                if (!file.endsWith(CLASS_SUFFIX) || file.contains("$")) continue;
                String name = file.substring(0, file.length() - CLASS_SUFFIX.length());
                String simple = name.substring(name.lastIndexOf('/') + 1);
                boolean unit = simple.startsWith("Test") || simple.endsWith("Test")
                        || simple.endsWith("Tests") || simple.endsWith("TestCase");
                boolean integration = goal.equals(VERIFY_GOAL)
                        && (simple.startsWith("IT") || simple.endsWith("IT") || simple.endsWith("ITCase"));
                if (unit && integration) {
                    throw new IllegalArgumentException("Class matches both plugins: " + file);
                }
                if (unit || integration) {
                    tests.add(new Candidate(name.replace('/', '.'), integration ? FAILSAFE : SUREFIRE));
                }
            }
        }
        if (tests.isEmpty()) throw new IllegalArgumentException("No compiled Maven test candidates in " + root);
        tests.sort(Comparator.comparing(Candidate::classname, Collator.getInstance(Locale.ENGLISH))
                .thenComparing(Candidate::classname));
        return tests;
    }

    static Inventory inventory(List<Candidate> tests, String text) {
        String[] lines = text.stripTrailing().split("\\r?\\n");
        if (lines.length < 3 || !lines[0].equals(INVENTORY_HEADER)
                || !lines[lines.length - 1].equals(END + SEPARATOR + tests.size() + SEPARATOR + (lines.length - 2))) {
            throw new IllegalArgumentException("Incomplete JUnit discovery descriptors or candidate count");
        }
        Map<String, List<Node>> entries = new HashMap<>();
        for (Candidate test : tests) entries.put(test.classname(), new ArrayList<>());
        for (int i = 1; i < lines.length - 1; i++) {
            String[] fields = lines[i].split(SEPARATOR, -1);
            if (fields.length != 5 || !entries.containsKey(fields[3])
                    || !(fields[4].equals("true") || fields[4].equals("false"))) {
                throw new IllegalArgumentException("Unsupported or missing JUnit discovery descriptor: " + fields[0]);
            }
            entries.get(fields[3]).add(new Node(fields[0], fields[1], fields[2], Boolean.parseBoolean(fields[4])));
        }
        List<TestClass> discovered = new ArrayList<>();
        List<String> excluded = new ArrayList<>();
        for (Candidate test : tests) {
            List<Node> nodes = entries.get(test.classname());
            if (nodes.isEmpty()) excluded.add(test.classname());
            else discovered.add(new TestClass(test.classname(), List.copyOf(nodes), 1, true, test.provider()));
        }
        try {
            Evidence.validateInventory(discovered);
        } catch (IllegalArgumentException e) {
            throw new IllegalArgumentException("Invalid JUnit discovery descriptor: " + e.getMessage(), e);
        }
        return new Inventory(List.copyOf(discovered), List.copyOf(excluded));
    }

    public static Inventory discover(Path project, Options options, Path listenerJar)
            throws IOException, InterruptedException {
        return new Discovery(project, options, command -> {
            Process process = command.start();
            try {
                return process.waitFor();
            } catch (InterruptedException e) {
                process.destroyForcibly();
                throw e;
            }
        }).discover(listenerJar);
    }

    Inventory discover(Path listenerJar) throws IOException, InterruptedException {
        Path temp = Files.createTempDirectory("junit-discovery-").toAbsolutePath();
        try {
            Path model = temp.resolve("model.xml");
            Path cp = temp.resolve("classpath");
            mvn("test-compile", DEPENDENCY + ":build-classpath", "-Dmdep.outputFile=" + cp,
                    EFFECTIVE_POM, "-Doutput=" + model);
            MavenModel.validate(Files.readString(model), options.goal(), cwd);
            Path root = cwd.resolve(TEST_CLASSES);
            List<Candidate> tests = candidates(root, options.goal());
            // Never inherit the CLI's dependencies, including its own JUnit or Maven libraries.
            String classpath = String.join(File.pathSeparator, listenerJar.toAbsolutePath().normalize().toString(),
                    root.toString(), cwd.resolve(CLASSES).toString(), launcherClasspath(Files.readString(cp)));
            Path args = temp.resolve("args");
            Path names = temp.resolve("names");
            Path result = temp.resolve("inventory");
            Files.writeString(args, "--class-path \"" + classpath.replace("\\", "\\\\").replace("\"", "\\\"")
                    .replace("\n", "\\n").replace("\r", "\\r") + "\"\n");
            Files.writeString(names, tests.stream().map(Candidate::classname).collect(Collectors.joining("\n")));
            run(List.of("java", "@" + args, "sharding.Discover", names.toString(), result.toString()));
            return inventory(tests, Files.readString(result));
        } finally {
            try (var paths = Files.walk(temp)) {
                for (Path path : paths.sorted(Comparator.reverseOrder()).toList()) Files.delete(path);
            }
        }
    }

    // Surefire can provide the launcher outside the test classpath. Resolve only the engine's version.
    String launcherClasspath(String classpath) throws IOException, InterruptedException {
        List<Path> paths = Pattern.compile(File.pathSeparator).splitAsStream(classpath.strip())
                .filter(s -> !s.isEmpty()).map(Path::of).toList();
        Path engine = paths.stream()
                .filter(p -> p.getFileName().toString().startsWith(ENGINE + "-"))
                .findFirst().orElseThrow(() -> new IllegalArgumentException(
                        "JUnit Platform engine missing from Maven test classpath"));
        List<Path> launchers = paths.stream()
                .filter(p -> p.getFileName().toString().startsWith(LAUNCHER + "-")).toList();
        String expected = engine.getFileName().toString().replace(ENGINE, LAUNCHER);
        String deps = paths.stream().map(Path::toString).collect(Collectors.joining(File.pathSeparator));
        if (!launchers.isEmpty()) {
            if (launchers.size() != 1 || !launchers.get(0).getFileName().toString().equals(expected)) {
                throw new IllegalArgumentException("Expected one JUnit Platform launcher matching the engine version");
            }
            return deps;
        }
        Path versionDir = cwd.resolve(engine).getParent();
        String version = versionDir.getFileName().toString();
        Path launcher = versionDir.resolve("../../" + LAUNCHER).normalize().resolve(version)
                .resolve(LAUNCHER + "-" + version + ".jar");
        if (!Files.isRegularFile(launcher)) {
            mvn(DEPENDENCY + ":get", "-Dartifact=org.junit.platform:" + LAUNCHER + ":" + version,
                    "-Dtransitive=false");
        }
        if (!Files.isRegularFile(launcher)) {
            throw new IllegalArgumentException("Could not resolve the matching JUnit Platform launcher");
        }
        return deps + File.pathSeparator + launcher;
    }

    private void mvn(String... goals) throws IOException, InterruptedException {
        List<String> command = new ArrayList<>(List.of(MAVEN, "-B", "-ntp"));
        command.addAll(options.options());
        command.addAll(List.of(goals));
        run(command);
    }

    private void run(List<String> command) throws IOException, InterruptedException {
        String message = command.get(0) + " failed during compiled JUnit discovery";
        int status;
        try {
            status = runner.run(new ProcessBuilder(command).directory(cwd.toFile()).inheritIO());
        } catch (IOException e) {
            throw new IOException(message, e);
        }
        if (status != 0) throw new IOException(message + " (exit " + status + ")");
    }
}
