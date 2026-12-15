package io.github.mavenparallel;

import static io.github.mavenparallel.Model.*;
import static java.nio.charset.StandardCharsets.UTF_8;
import static java.util.Locale.ROOT;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;

/** Keep the full CLI diagnostics separate from the bounded GitHub step summary. */
final class Summary {
    private static final int MAX_FAILURE_ROW_BYTES = 192 * 1024;
    private static final int MAX_DIAGNOSTIC_CHARS = 64_000;
    private static final double MILLIS_PER_SECOND = 1_000.0;
    private static final String LINE_BREAK = "<br>";

    record Shard(int index, double estimated, double actual, Execution execution) {}

    record Comparison(long serialMs, long parallelMs) {
        double speedup() {
            return (double) serialMs / parallelMs;
        }
    }

    record Failure(String run, Case test) {
        String kind() {
            return test.outcome().equals(ERRORS) ? "Error" : "Failure";
        }

        String line() {
            return run + " - " + kind() + " in " + test.classname() + "#" + test.name();
        }

        String row() {
            var details = new ArrayList<String>();
            if (present(test.type())) details.add("<strong><code>" + cell(test.type()) + "</code></strong>");
            if (present(test.message())) details.add(cell(test.message()));
            if (present(test.cause())) details.add("<strong>Caused by</strong> " + cell(test.cause()));
            if (details.isEmpty()) details.add("No exception details in the JUnit report.");
            String source = present(test.location()) ? LINE_BREAK + cell(test.location()) : "";
            return "<tr><td>" + cell(run) + LINE_BREAK + kind() + "</td><td><code>"
                    + cell(test.classname()) + "#" + cell(test.name()) + "</code>" + source
                    + "</td><td>" + String.join(LINE_BREAK, details) + "</td></tr>";
        }
    }

    final List<Shard> shards = new ArrayList<>();
    final List<Failure> failures = new ArrayList<>();
    final List<String> coverage = new ArrayList<>();
    final List<String> serial = new ArrayList<>();
    private final List<String> maven = new ArrayList<>();
    Comparison comparison;

    void addShard(Bucket bucket, double actual, Execution execution) {
        shards.add(new Shard(bucket.index(), bucket.totalDuration(), actual, execution));
        if (execution != null && execution.exitCode() != 0) {
            if (execution.mavenExitCode() == 0) {
                coverage.add("Worker failed on shard " + bucket.index() + " after Maven succeeded");
            } else {
                maven.add("Maven failed on shard " + bucket.index() + " with exit code " + execution.exitCode());
            }
        }
    }

    boolean validated() {
        return coverage.isEmpty() && serial.isEmpty();
    }

    List<String> issues() {
        var issues = new ArrayList<String>();
        if (validated() && !failures.isEmpty()) issues.add("Tests failed or errored");
        for (Failure failure : failures) issues.add(failure.line());
        issues.addAll(maven);
        issues.addAll(coverage);
        if (!serial.isEmpty()) {
            issues.add("Serial comparison failed.");
            issues.addAll(serial);
        }
        return issues;
    }

    String markdown(Manifest manifest, Map<String, Object> outputs) {
        var out = new StringBuilder();
        appendFailures(out);
        diagnostics(out, "Test coverage validation failed", coverage);
        diagnostics(out, "Serial comparison failed", serial);
        diagnostics(out, "Maven execution failed", maven);
        if (validated()) appendTotals(out, manifest, outputs);
        else out.append("Timings were not saved.\n");
        return out.toString();
    }

    private static boolean present(String text) {
        return text != null && !text.isEmpty();
    }

    private static String escape(String text) {
        return text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;");
    }

    private static String cell(String text) {
        return escape(text).replace("\r\n", "\n").replace('\r', '\n').replace("\n", LINE_BREAK);
    }

    private void appendFailures(StringBuilder out) {
        if (failures.isEmpty()) return;
        out.append("### Test failures\n\n<table>\n<tr><th>Run</th><th>Test</th><th>Exception</th></tr>\n");
        int remaining = MAX_FAILURE_ROW_BYTES;
        int shown = 0;
        for (Failure failure : failures) {
            String row = failure.row();
            remaining -= row.getBytes(UTF_8).length + 1;
            if (remaining < 0) break;
            out.append(row).append('\n');
            shown++;
        }
        out.append("</table>\n\n");
        if (shown < failures.size()) {
            out.append("Showing ").append(shown).append(" of ").append(failures.size())
                    .append(" failures and errors. See the JUnit artifacts for the full reports.\n\n");
        }
    }

    private static void diagnostics(StringBuilder out, String title, List<String> issues) {
        if (issues.isEmpty()) return;
        String text = escape(String.join("\n", issues));
        out.append("### ").append(title).append("\n\n<pre>");
        if (text.length() > MAX_DIAGNOSTIC_CHARS) {
            out.append(text, 0, MAX_DIAGNOSTIC_CHARS).append("\n… See the merge log for all discrepancies.");
        } else {
            out.append(text);
        }
        out.append("</pre>\n\n");
    }

    private static String count(long number, String unit) {
        return number + " " + unit + (number == 1 ? "" : unit.endsWith("class") ? "es" : "s");
    }

    private static String seconds(double seconds) {
        return String.format(ROOT, "%.2fs", seconds);
    }

    private void appendTotals(StringBuilder out, Manifest manifest, Map<String, Object> outputs) {
        long fresh = manifest.buckets().stream().flatMap(bucket -> bucket.tests().stream())
                .filter(TestClass::isNew).count();
        out.append("### Aggregated test results\n\nCoverage validated for **")
                .append(count(manifest.totalTests(), "class")).append("** on **")
                .append(count(shards.size(), "shard")).append("**. ").append(count(fresh, "new class")).append(".\n\n");
        for (String name : manifest.excluded()) {
            out.append("- No tests found for `").append(escape(name)).append("` (JUnit Platform)\n");
        }
        if (!manifest.excluded().isEmpty()) out.append('\n');
        int total = (int) outputs.get(TOTAL);
        out.append(count(total, "test")).append(" · ").append(outputs.get(PASSED)).append(" passed · ")
                .append(outputs.get(FAILED)).append(" failed · ").append(count((int) outputs.get(ERRORS), "error"))
                .append(" · ").append(outputs.get(SKIPPED)).append(" skipped\n\n")
                .append("| Shard | Estimated JUnit time | Actual JUnit time | Maven elapsed | Exit code |\n")
                .append("|---:|---:|---:|---:|---:|\n");
        double sum = 0;
        double slowest = 0;
        for (Shard shard : shards) {
            sum += shard.actual();
            slowest = Math.max(slowest, shard.actual());
            out.append("| ").append(shard.index()).append(" | ").append(seconds(shard.estimated()))
                    .append(" | ").append(seconds(shard.actual())).append(" | ")
                    .append(seconds(shard.execution().elapsedMs() / MILLIS_PER_SECOND)).append(" | ")
                    .append(shard.execution().exitCode()).append(" |\n");
        }
        out.append('\n');
        if (comparison != null) {
            out.append("Serial comparison passed for **").append(count(total, "test case"))
                    .append("**, including outcomes.\n\n")
                    .append(String.format(ROOT, "**Measured Maven speedup: %.2f×** · Serial ", comparison.speedup()))
                    .append(seconds(comparison.serialMs() / MILLIS_PER_SECOND)).append(" · Parallel ")
                    .append(seconds(comparison.parallelMs() / MILLIS_PER_SECOND))
                    .append(" (first Maven start to last shard finish).\n\n");
        } else if (slowest > 0) {
            out.append(String.format(ROOT, "Estimated test speedup **%.2f×** ", sum / slowest))
                    .append("(sum of JUnit times / slowest shard, excluding setup).\n\n");
        }
        if (slowest > 0) {
            out.append(String.format(ROOT, "Slowest shard **%.1f%%** above average by JUnit time.\n",
                    (slowest * shards.size() / sum - 1) * 100));
        } else {
            out.append("JUnit timings unavailable.\n");
        }
    }
}
