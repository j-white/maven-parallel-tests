package io.github.mavenparallel;

import static io.github.mavenparallel.Model.*;
import static io.github.mavenparallel.Protocol.*;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class IntegrityRegressionTest {
    private static final String OWNER = "acme.FactoryTest";
    private static final String RUN = "local";
    private static final Node ROOT = new Node("c", CONTAINER, "", false);
    private static final Node FACTORY = new Node("g", GENERATOR, "c", false);
    private static final Node SIBLING = new Node("m", TEST, "c", false);
    private static final Case PASSING_CASE = new Case(OWNER, "sibling", PASSED, null, null, null, null);

    @TempDir Path dir;

    @Test
    void rejectsDuplicateAssignmentsEvenWithDistinctInventoryIds() {
        var first = new TestClass(OWNER, List.of(ROOT, SIBLING), 1, false, SUREFIRE);
        var second = new TestClass(OWNER, List.of(new Node("other", CONTAINER, "", false),
                new Node("second", TEST, "other", false)), 1, false, SUREFIRE);
        var plan = new Manifest(Model.VERSION, RUN, "a".repeat(64), false, List.of(), 2, 2,
                List.of(new Bucket(0, 1, 1, List.of(first)), new Bucket(1, 1, 1, List.of(second))));

        var error = assertThrows(IllegalArgumentException.class, () -> Planner.check(plan, RUN));
        assertEquals("Invalid or duplicate assignment for " + OWNER, error.getMessage());
    }

    @Test
    void passingSiblingCannotHideEmptyFactory() throws IOException {
        rejectsFactory(List.of(), "No registered invocations for g");
    }

    @Test
    void passingSiblingCannotHideLostInvocation() throws IOException {
        var child = new Node("d", TEST, "g", false);
        rejectsFactory(List.of(event(REGISTER, child)), "Missing JUnit execution: d (" + OWNER + ")");
    }

    private static String event(String action, Node node) {
        return String.join(SEPARATOR, action, node.id(), node.kind(), node.parent(), OWNER);
    }

    private void rejectsFactory(List<String> registrations, String expected) throws IOException {
        var owner = new TestClass(OWNER, List.of(ROOT, SIBLING, FACTORY), 1, false, SUREFIRE);
        String engine = String.join(SEPARATOR, "e", ENGINE, "", "");
        var lines = new ArrayList<>(List.of(PLAN_HEADER, START + SEPARATOR + engine,
                event(START, ROOT), event(START, SIBLING), event(PASS, SIBLING), event(START, FACTORY)));
        lines.addAll(registrations);
        lines.addAll(List.of(event(PASS, FACTORY), event(PASS, ROOT), PASS + SEPARATOR + engine, END));
        Files.write(Files.createDirectory(dir.resolve(EVENTS_DIR)).resolve("plan" + EXTENSION), lines);

        // XML exactly matches the completed tests, so reconciliation alone cannot catch the loss.
        var error = assertThrows(IllegalArgumentException.class,
                () -> Evidence.validate(dir, List.of(owner), List.of(PASSING_CASE)));
        assertEquals(expected, error.getMessage());
    }
}
