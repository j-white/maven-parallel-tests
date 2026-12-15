package io.github.mavenparallel;

import static io.github.mavenparallel.Model.*;
import static org.junit.jupiter.api.Assertions.assertDoesNotThrow;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.function.Executable;
import org.junit.jupiter.api.io.TempDir;

class EvidenceTest {
    private static final String CLASS = "acme.SquareTest";
    private static final String ENGINE = "engine-A\tengine\t\t";
    private static final String OWNER = "c\tcontainer\t\t" + CLASS;
    private static final String METHOD = "m\ttest\tc\t" + CLASS;
    private static final String FACTORY = "g\tgenerator\tc\t" + CLASS;
    private static final String DYNAMIC = "d\ttest\tg\t" + CLASS;
    private static final String REGISTER = "REGISTER\t" + DYNAMIC;
    private static final Node ROOT = new Node("c", "container", "", false);
    private static final Node TEST = new Node("m", "test", "c", false);
    private static final Node GENERATOR = new Node("g", "generator", "c", false);
    private static final List<TestClass> SIMPLE = List.of(owner(ROOT, TEST));
    private static final List<TestClass> GENERATED = List.of(owner(ROOT, GENERATOR));
    private static final Case PASS = xml(CLASS, "passed");
    private static final Case SKIP = xml(CLASS, "skipped");

    @TempDir Path dir;
    private Path file;

    @BeforeEach
    void createEvents() throws IOException {
        file = Files.createDirectory(dir.resolve("events")).resolve("plan.tsv");
    }

    private static TestClass owner(Node... nodes) {
        return new TestClass(CLASS, List.of(nodes), 1, false, "surefire");
    }

    private static Case xml(String classname, String outcome) {
        return new Case(classname, "same display name", outcome, null, null, null, null);
    }

    private static String start(String descriptor) {
        return "START\t" + descriptor;
    }

    private static String finish(String descriptor) {
        return "SUCCESSFUL\t" + descriptor;
    }

    private static String plan(String... body) {
        var lines = new ArrayList<>(List.of("BEGIN\t3", start(ENGINE)));
        Collections.addAll(lines, body);
        lines.add(finish(ENGINE));
        lines.add("END");
        return String.join("\n", lines);
    }

    private static void rejects(String message, Executable action) {
        var error = assertThrows(IllegalArgumentException.class, action);
        assertTrue(error.getMessage().contains(message), () -> "Expected " + message + ", got " + error.getMessage());
    }

    @Test
    void inventoryRequiresOneRootAndUniqueIdsWithSameOwnerContainerAncestors() {
        Evidence.validateInventory(List.of(owner(TEST, ROOT)));
        rejects("Missing JUnit inventory", () -> Evidence.validateInventory(List.of(owner(TEST))));
        Node other = new Node("other", "container", "", false);
        rejects("Missing JUnit inventory", () -> Evidence.validateInventory(List.of(owner(ROOT, other))));
        for (Node invalid : List.of(TEST, new Node("", "test", "c", false), new Node("x", "engine", "c", false))) {
            rejects("Invalid or duplicate JUnit inventory ID",
                    () -> Evidence.validateInventory(List.of(owner(ROOT, TEST, invalid))));
        }
        rejects("Invalid or duplicate JUnit inventory ID",
                () -> Evidence.validateInventory(List.of(owner(new Node("m", "test", "", false)))));
        rejects("Invalid JUnit parent", () -> Evidence.validateInventory(List.of(owner(ROOT,
                new Node("a", "container", "b", false), new Node("b", "container", "a", false)))));
        for (String parent : List.of("missing", "g", "m", "other")) {
            var first = owner(ROOT, TEST, GENERATOR, new Node("child", "test", parent, false));
            var second = new TestClass("OtherTest", List.of(other), 1, false, "surefire");
            rejects("Invalid JUnit parent for child", () -> Evidence.validateInventory(List.of(first, second)));
        }
    }

    private void checkFactory(List<String> events, List<Case> cases) throws IOException {
        var body = new ArrayList<>(List.of(start(OWNER), start(FACTORY)));
        body.addAll(events);
        body.add(finish(FACTORY));
        body.add(finish(OWNER));
        Files.writeString(file, plan(body.toArray(String[]::new)));
        Evidence.validate(dir, GENERATED, cases);
    }

    private void rejectFactory(String message, String... events) {
        rejects(message, () -> checkFactory(List.of(events), List.of(PASS)));
    }

    @Test
    void runtimeInvocationsRequireRegistrationAndExactlyOneExecution() throws IOException {
        checkFactory(List.of(REGISTER, start(DYNAMIC), finish(DYNAMIC)), List.of(PASS));
        rejectFactory("No registered invocations for g");
        rejectFactory("Missing JUnit execution: d", REGISTER);
        rejectFactory("Unexpected dynamic registration", REGISTER, REGISTER);
        rejectFactory("Unexpected or duplicate JUnit ID", start(DYNAMIC), finish(DYNAMIC));
        rejectFactory("Unexpected or duplicate JUnit ID", REGISTER, start(DYNAMIC), finish(DYNAMIC), start(DYNAMIC));
        rejectFactory("Unexpected JUnit start", REGISTER, start(DYNAMIC), start(DYNAMIC));
        rejectFactory("Invalid JUnit outcome SUCCESSFUL", REGISTER, finish(DYNAMIC));
        rejectFactory("Unexplained JUnit skip", REGISTER, "SKIPPED\t" + DYNAMIC);
        rejectFactory("Invalid JUnit outcome ABORTED", REGISTER, start(DYNAMIC), "ABORTED\t" + DYNAMIC);
        rejectFactory("Failed JUnit container: g", REGISTER, start(DYNAMIC), finish(DYNAMIC), "FAILED\t" + FACTORY);
    }

    @Test
    void registrationBindsKindOwnerAndActiveGenerator() {
        rejectFactory("Unexpected dynamic registration", REGISTER.replace(CLASS, "other"));
        rejectFactory("Unexpected dynamic registration", REGISTER.replace("\tg\t", "\tc\t"));
        rejectFactory("Unexpected dynamic registration", REGISTER.replace("test", "container"));
        rejectFactory("Unexpected dynamic registration", REGISTER.replace("\td\t", "\tengine-A\t"));
        rejectFactory("Unexpected dynamic registration", REGISTER.replace("\td\t", "\tc\t"));
        rejectFactory("JUnit event outside its parent", finish(FACTORY), REGISTER);
        rejectFactory("Unexpected or duplicate JUnit ID", REGISTER, start(DYNAMIC).replace("\tg\t", "\tc\t"));
        rejectFactory("Unexpected or duplicate JUnit ID", REGISTER, start(DYNAMIC).replace(CLASS, "other"));
        rejectFactory("Unexpected or duplicate JUnit ID", REGISTER, start(DYNAMIC).replace("test", "generator"));
    }

    @Test
    void dynamicContainersAreGeneratorsToo() throws IOException {
        String nested = "n\tgenerator\tg\t" + CLASS;
        String child = "d\ttest\tn\t" + CLASS;
        checkFactory(List.of("REGISTER\t" + nested, start(nested), "REGISTER\t" + child, start(child),
                finish(child), finish(nested)), List.of(PASS));
        rejectFactory("No registered invocations for n", "REGISTER\t" + nested, start(nested), finish(nested));
    }

    @Test
    void disabledClassAllowsOnlyOneToLeafCountSkippedCases() throws IOException {
        Node disabled = new Node("c", "container", "", true);
        var one = List.of(owner(disabled, TEST));
        var two = List.of(owner(disabled, TEST, new Node("second", "test", "c", false)));
        Files.writeString(file, plan("SKIPPED\t" + OWNER));
        Evidence.validate(dir, one, List.of(SKIP));
        rejects("outcomes disagree", () -> Evidence.validate(dir, one, List.of(PASS)));
        rejects("outcomes disagree", () -> Evidence.validate(dir, one, List.of(SKIP, SKIP)));
        Evidence.validate(dir, two, List.of(SKIP, SKIP));
        Evidence.validate(dir, two, List.of(SKIP));
        rejects("outcomes disagree", () -> Evidence.validate(dir, two, List.of()));
        Files.writeString(file, plan(start(OWNER), finish(OWNER)));
        rejects("Unexpected JUnit start: c", () -> Evidence.validate(dir, one, List.of(SKIP)));
    }

    @Test
    void disabledNestedSubtreeCoversOnlyItsLeavesAndNotItsSiblings() throws IOException {
        String nested = "n\tcontainer\tc\t" + CLASS;
        var tests = List.of(owner(ROOT, TEST, new Node("n", "container", "c", true),
                new Node("inner", "container", "n", false), new Node("g", "generator", "inner", false),
                new Node("second", "test", "inner", false)));
        Case skip = xml(CLASS + "$Nested$Inner", "skipped");
        Files.writeString(file, plan(start(OWNER), "SKIPPED\t" + nested, start(METHOD), finish(METHOD), finish(OWNER)));
        Evidence.validate(dir, tests, List.of(PASS, skip));
        Evidence.validate(dir, tests, List.of(PASS, skip, skip));
        rejects("outcomes disagree", () -> Evidence.validate(dir, tests, List.of(PASS, skip, skip, skip)));
        Files.writeString(file, plan(start(OWNER), "SKIPPED\t" + nested, finish(OWNER)));
        rejects("Missing JUnit execution: m", () -> Evidence.validate(dir, tests, List.of(PASS, skip)));
    }

    @Test
    void disabledMethodsAndFactoriesStillRequireExplicitSkips() throws IOException {
        var tests = List.of(owner(ROOT, new Node("m", "test", "c", true), new Node("g", "generator", "c", true)));
        Files.writeString(file, plan(start(OWNER), "SKIPPED\t" + METHOD, "SKIPPED\t" + FACTORY, finish(OWNER)));
        Evidence.validate(dir, tests, List.of(SKIP, SKIP));
        Files.writeString(file, plan(start(OWNER), "SKIPPED\t" + METHOD, finish(OWNER)));
        rejects("Missing JUnit execution: g", () -> Evidence.validate(dir, tests, List.of(SKIP, SKIP)));
    }

    @Test
    void independentPlansMayReuseOnlyEngineAndMustMatchEachOwnersXml() throws IOException {
        String other = "other\tcontainer\t\tOtherTest";
        String method = "second\ttest\tother\tOtherTest";
        var tests = List.of(owner(ROOT, TEST), new TestClass("OtherTest", List.of(
                new Node("other", "container", "", false), new Node("second", "test", "other", false)),
                1, false, "failsafe"));
        Files.writeString(file, plan(start(OWNER), start(METHOD), "FAILED\t" + METHOD, finish(OWNER)));
        Files.writeString(file.resolveSibling("other.tsv"), plan(start(other), start(method), finish(method), finish(other)));
        for (String outcome : List.of("errors", "failures")) {
            Evidence.validate(dir, tests, List.of(xml(CLASS, outcome), xml("OtherTest", "passed")));
            rejects("listener and XML outcomes disagree for " + CLASS,
                    () -> Evidence.validate(dir, tests, List.of(PASS, xml("OtherTest", outcome))));
        }
        rejects("Unassigned XML case: Unknown", () -> Evidence.validate(dir, tests, List.of(xml("Unknown", "passed"))));
    }

    private void rejectPlan(String message, String text) throws IOException {
        Files.writeString(file, text);
        rejects(message, () -> Evidence.validate(dir, SIMPLE, List.of(PASS)));
    }

    @Test
    void greenXmlCannotReplaceMissingTruncatedStaleOrRepeatedPlans() throws IOException {
        String good = plan(start(OWNER), start(METHOD), finish(METHOD), finish(OWNER));
        rejects("Missing JUnit listener output", () -> Evidence.validate(dir, SIMPLE, List.of(PASS)));
        rejectPlan("Incomplete JUnit listener record", good.replace("\nEND", ""));
        rejectPlan("incompatible protocol", good.replace("BEGIN\t3", "BEGIN\t2"));
        rejectPlan("Incomplete JUnit listener record", good + "\nINVALID");
        Files.writeString(file, good.replace("\n", "\r\n") + "\r\n");
        Evidence.validate(dir, SIMPLE, List.of(PASS));
        Path duplicate = Files.copy(file, file.resolveSibling("second.tsv"));
        rejects("Unexpected or duplicate JUnit ID", () -> Evidence.validate(dir, SIMPLE, List.of(PASS)));
        Files.move(duplicate, file.resolveSibling("extra.txt"));
        rejects("Unexpected listener file", () -> Evidence.validate(dir, SIMPLE, List.of(PASS)));
    }

    @Test
    void rejectsMalformedRecordsAndInvalidEngineLifetimes() throws IOException {
        for (String line : List.of("", "START\tm\ttest\tc", start(OWNER) + "\t", "START\t\ttest\tc\t" + CLASS,
                "START\tm\tunknown\tc\t" + CLASS)) {
            rejectPlan("Malformed JUnit listener event", plan(line));
        }
        rejectPlan("Invalid JUnit engine metadata", plan().replace(ENGINE, "c\tengine\t\t"));
        rejectPlan("Invalid JUnit engine metadata", plan().replace(ENGINE, ENGINE + CLASS));
        rejectPlan("Unexpected Jupiter engine outcome", plan(start(ENGINE)));
        rejectPlan("Unexpected Jupiter engine outcome", plan().replace("SUCCESSFUL", "FAILED"));
        rejectPlan("Incomplete JUnit listener plan", "BEGIN\t3\n" + start(ENGINE) + "\nEND");
        rejectPlan("Incomplete JUnit execution: c", plan(start(OWNER)));
        rejectPlan("JUnit event outside its parent", plan(start(METHOD)));
        rejectPlan("JUnit event outside its parent", plan(finish(ENGINE), start(OWNER)));
        Files.write(file, new byte[] {(byte) 0xff});
        rejects("invalid UTF-8", () -> Evidence.validate(dir, SIMPLE, List.of(PASS)));
    }

    // Match integrity.test.js's unsigned 32-bit LCG so MPT_SEED replays the same event stream.
    private static final class RandomOrder {
        private int state;

        RandomOrder(long seed) {
            state = (int) seed;
        }

        int next(int limit) {
            state = state * 1664525 + 1013904223;
            return (int) ((Integer.toUnsignedLong(state) * limit) >>> 32);
        }
    }

    @Test
    void interleavedInvocationsRejectAnyLostOrDuplicatedEvent() {
        long seed = Long.parseLong(System.getenv().getOrDefault("MPT_SEED", "739391"));
        var random = new RandomOrder(seed);
        for (int run = 0; run < 60; run++) {
            int size = 2 + random.next(15);
            var cases = Collections.nCopies(size, PASS);
            var pending = new ArrayList<ArrayDeque<String>>();
            for (int i = 0; i < size; i++) {
                String descriptor = "opaque:" + i + "\ttest\tg\t" + CLASS;
                pending.add(new ArrayDeque<>(List.of("REGISTER\t" + descriptor, start(descriptor), finish(descriptor))));
            }
            var body = new ArrayList<String>();
            while (!pending.isEmpty()) {
                int i = random.next(pending.size());
                body.add(pending.get(i).removeFirst());
                if (pending.get(i).isEmpty()) pending.remove(i);
            }
            int index = random.next(body.size());
            String context = "MPT_SEED=" + seed + ", run=" + run + ", event=" + index;
            assertDoesNotThrow(() -> checkFactory(body, cases), context);
            var incomplete = new ArrayList<>(body);
            incomplete.remove(index);
            assertThrows(IllegalArgumentException.class, () -> checkFactory(incomplete, cases), "lost: " + context);
            body.add(index, body.get(index));
            assertThrows(IllegalArgumentException.class, () -> checkFactory(body, cases), "duplicate: " + context);
        }
    }
}
