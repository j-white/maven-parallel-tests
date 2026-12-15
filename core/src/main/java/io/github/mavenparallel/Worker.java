package io.github.mavenparallel;

import static io.github.mavenparallel.Model.*;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.TimeUnit;

public final class Worker {
    private Worker() {}

    public record Result(int status, Path shardFile) {}

    public static Result execute(Path project, Path planDir, Manifest plan, String hash, Options options,
                                 String index, Path results, Path listener) throws IOException, InterruptedException {
        if (!digest(JSON.writeValueAsBytes(options)).equals(plan.optionsHash())) {
            throw new IllegalArgumentException("Use the same Maven arguments for setup and execute");
        }
        if (!Files.isRegularFile(listener) || listener.toString().contains(",")) {
            throw new IllegalArgumentException("Missing or invalid JUnit listener JAR: " + listener);
        }
        var args = new ArrayList<>(List.of(MAVEN, "--batch-mode", "--no-transfer-progress", options.goal()));
        args.addAll(options.options());
        // Only the service JAR is added to test JVMs. Never overwrite the
        // caller's service files, put CLI dependencies in forks, or edit a POM.
        args.add("-D" + ADDITIONAL_CLASSPATH + "=" + listener.toAbsolutePath());
        Path shardFile = null;
        if (!index.equals(SERIAL)) {
            Bucket bucket = plan.buckets().stream().filter(b -> Integer.toString(b.index()).equals(index))
                    .findFirst().orElseThrow(() -> new IllegalArgumentException("Invalid shard index: " + index));
            if (!plan.unsharded()) {
                shardFile = include(args, bucket, SUREFIRE, planDir);
                if (options.goal().equals(VERIFY_GOAL)) include(args, bucket, FAILSAFE, planDir);
            }
        }
        Files.createDirectories(results.toAbsolutePath().getParent());
        Files.createDirectory(results);
        Path events = Files.createDirectory(results.resolve(EVENTS_DIR));
        Path target = project.resolve(TARGET);
        for (Path old : reports(target)) {
            Path saved = target.resolve("previous-reports").resolve(old.getParent().getFileName());
            Files.createDirectories(saved);
            Files.move(old, Files.createTempFile(saved, "previous-", REPORT_SUFFIX),
                    java.nio.file.StandardCopyOption.REPLACE_EXISTING);
        }
        var command = new ProcessBuilder(args).directory(project.toFile()).inheritIO();
        command.environment().put(Protocol.EVENTS_ENV, events.toAbsolutePath().toString());
        long started = System.currentTimeMillis();
        long clock = System.nanoTime();
        int mavenStatus = command.start().waitFor();
        long elapsed = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - clock);
        List<Path> reports = reports(target);
        for (Path report : reports) {
            Path folder = Files.createDirectories(results.resolve(report.getParent().getFileName()));
            Files.copy(report, folder.resolve(report.getFileName()));
        }
        int status = mavenStatus;
        try (var files = Files.list(events)) {
            if (reports.isEmpty() || files.findAny().isEmpty()) {
                System.err.println(reports.isEmpty() ? "Maven produced no JUnit reports" : "Missing JUnit listener output");
                if (status == 0) status = 1;
            }
        }
        JSON.writeValue(results.resolve(EXECUTION_FILE).toFile(),
                new Execution(index, status, started, elapsed, hash, mavenStatus));
        return new Result(status, shardFile);
    }

    private static Path include(List<String> args, Bucket bucket, String provider, Path dir) throws IOException {
        Path file = Planner.includeFile(dir, bucket, provider);
        if (!Files.readString(file).equals(Planner.includes(bucket, provider))) {
            throw new IllegalArgumentException("Empty or mismatched includes for " + provider);
        }
        args.add("-D" + provider + ".includesFile=" + file.toAbsolutePath());
        return file.toAbsolutePath();
    }

    private static List<Path> reports(Path target) throws IOException {
        var result = new ArrayList<Path>();
        for (String folder : REPORT_DIRS) {
            Path dir = target.resolve(folder);
            if (!Files.exists(dir)) continue;
            try (var entries = Files.newDirectoryStream(dir, REPORT_PREFIX + "*" + REPORT_SUFFIX)) {
                entries.forEach(result::add);
            }
        }
        return result;
    }
}
