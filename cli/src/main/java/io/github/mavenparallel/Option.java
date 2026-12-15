package io.github.mavenparallel;

import java.util.Set;

/** CLI flags and their corresponding composite action environment variables. */
enum Option {
    SHARDS("shards", "INPUT_SPLIT_TOTAL"),
    UNSHARDED("unsharded", "INPUT_UNSHARDED"),
    OUTPUT_DIR("output-dir", "INPUT_OUTPUT_DIR"),
    DURATIONS_JSON("durations-json", "INPUT_DURATIONS_JSON"),
    WORKING_DIRECTORY("working-directory", "INPUT_WORKING_DIRECTORY"),
    MAVEN_ARGS("maven-args", "INPUT_MAVEN_ARGS"),
    LISTENER_JAR("listener-jar", "MPT_LISTENER_JAR"),
    SHARDS_DIR("shards-dir", "SHARDS_DIR"),
    SHARD("shard", "SPLIT_INDEX"),
    RESULTS_DIR("results-dir", "RESULTS_DIR"),
    REPORTS_DIR("reports-dir", "INPUT_REPORTS_DIR"),
    SERIAL_DIR("serial-dir", "INPUT_SERIAL_DIR"),
    MANIFEST("manifest", "INPUT_MANIFEST"),
    DURATIONS_OUTPUT("durations-output", "INPUT_DURATIONS_OUTPUT"),
    WORKERS_SUCCESS("workers-success", "INPUT_WORKERS_SUCCESS");

    private static final String PREFIX = "--";
    private static final String BATCH_MODE = "--batch-mode";
    final String key;
    final String variable;
    private final String flag;

    Option(String key, String variable) {
        this.key = key;
        this.variable = variable;
        this.flag = PREFIX + key;
    }

    static Option parse(String flag, Set<Option> allowed) {
        for (Option option : allowed) {
            if (option.flag.equals(flag)) return option;
        }
        throw new IllegalArgumentException("Unsupported argument: " + flag);
    }

    boolean acceptsValue(String value) {
        if (value.isBlank()) return false;
        if (!value.startsWith(PREFIX)) return true;
        return this == MAVEN_ARGS && value.startsWith(BATCH_MODE) && value.length() > BATCH_MODE.length()
                && Character.isWhitespace(value.charAt(BATCH_MODE.length()));
    }

    @Override
    public String toString() {
        return flag;
    }
}
