package io.github.mavenparallel;

/** Compile-time constants only: the listener must remain standalone in consumer JVMs. */
public final class Protocol {
    private Protocol() {}

    public static final int VERSION = 3;
    public static final String EVENTS_ENV = "MPT_EVENTS";
    public static final String EXTENSION = ".tsv";
    public static final String SEPARATOR = "\t";
    public static final String INVENTORY_HEADER = "INVENTORY" + SEPARATOR + VERSION;
    public static final String PLAN_HEADER = "BEGIN" + SEPARATOR + VERSION;
    public static final String END = "END";
    public static final String INVALID = "INVALID";

    public static final String ENGINE = "engine";
    public static final String CONTAINER = "container";
    public static final String GENERATOR = "generator";
    public static final String TEST = "test";

    public static final String REGISTER = "REGISTER";
    public static final String START = "START";
    public static final String SKIP = "SKIPPED";
    public static final String PASS = "SUCCESSFUL";
    public static final String FAIL = "FAILED";
}
