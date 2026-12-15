package io.github.mavenparallel;

import static io.github.mavenparallel.Model.*;
import static io.github.mavenparallel.Protocol.*;

import java.io.IOException;
import java.nio.charset.CharacterCodingException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

/** Reconciles discovered Platform IDs, per-plan listener events and XML outcomes. */
public final class Evidence {
    private static final Set<String> KINDS = Set.of(CONTAINER, GENERATOR, TEST);

    private Evidence() {}

    private static final class NodeState {
        final Node node;
        final String classname;
        String outcome;
        boolean registered;
        int skippedLeaves;

        NodeState(Node node, String classname) {
            this.node = node;
            this.classname = classname;
        }
    }

    public static void validateInventory(List<TestClass> tests) {
        inventory(tests);
    }

    private static Map<String, NodeState> inventory(List<TestClass> tests) {
        Map<String, NodeState> nodes = new LinkedHashMap<>();
        for (TestClass test : tests) {
            if (test == null || test.classname() == null || test.classname().isBlank()) {
                throw new IllegalArgumentException("Missing JUnit inventory owner");
            }
            if (test.nodes() == null || test.nodes().stream()
                    .filter(n -> n != null && "".equals(n.parent())).count() != 1) {
                throw new IllegalArgumentException("Missing JUnit inventory for " + test.classname());
            }
            for (Node node : test.nodes()) {
                if (node == null || node.id() == null || node.id().isEmpty() || nodes.containsKey(node.id())
                        || node.parent() == null || node.kind() == null || !KINDS.contains(node.kind())
                        || (node.parent().isEmpty() && !node.kind().equals(CONTAINER))) {
                    throw new IllegalArgumentException("Invalid or duplicate JUnit inventory ID: "
                            + (node == null ? null : node.id()));
                }
                nodes.put(node.id(), new NodeState(node, test.classname()));
            }
        }
        // Discovery need not list parents first. Generators only acquire children at runtime.
        for (NodeState execution : nodes.values()) {
            Set<String> seen = new HashSet<>();
            seen.add(execution.node.id());
            String parent = execution.node.parent();
            while (!parent.isEmpty()) {
                NodeState ancestor = nodes.get(parent);
                if (!seen.add(parent) || ancestor == null || !ancestor.node.kind().equals(CONTAINER)
                        || !ancestor.classname.equals(execution.classname)) {
                    throw new IllegalArgumentException("Invalid JUnit parent for " + execution.node.id());
                }
                parent = ancestor.node.parent();
            }
        }
        return nodes;
    }

    public static void validate(Path dir, List<TestClass> tests, List<Case> cases) throws IOException {
        Map<String, NodeState> nodes = inventory(tests);
        Path folder = dir.resolve(EVENTS_DIR);
        if (!Files.isDirectory(folder)) {
            throw new IllegalArgumentException("Missing JUnit listener output");
        }
        List<Path> files;
        try (var paths = Files.list(folder)) {
            files = paths.sorted().toList();
        }
        if (files.isEmpty()) {
            throw new IllegalArgumentException("Missing JUnit listener output");
        }
        for (Path file : files) {
            if (!file.getFileName().toString().endsWith(EXTENSION) || !Files.isRegularFile(file)) {
                throw new IllegalArgumentException("Unexpected listener file: " + file.getFileName());
            }
            new Plan(nodes).read(file);
        }
        checkCoverage(nodes);
        reconcile(tests, nodes, cases);
    }

    // Forks may reuse an engine ID, but registrations and terminal outcomes are global.
    private static final class Plan {
        private final Map<String, NodeState> nodes;
        private final Set<String> active = new LinkedHashSet<>();
        private String engine;
        private boolean done;

        Plan(Map<String, NodeState> nodes) {
            this.nodes = nodes;
        }

        void read(Path file) throws IOException {
            String text;
            try {
                text = Files.readString(file);
            } catch (CharacterCodingException e) {
                throw new IllegalArgumentException("Malformed JUnit listener event: invalid UTF-8 in " + file, e);
            }
            if (text.startsWith("\uFEFF")) text = text.substring(1);
            String[] lines = text.stripTrailing().split("\\r?\\n");
            if (!lines[0].equals(PLAN_HEADER) || !lines[lines.length - 1].equals(END)) {
                throw new IllegalArgumentException("Incomplete JUnit listener record or incompatible protocol: " + file);
            }
            for (int i = 1; i < lines.length - 1; i++) {
                accept(lines[i]);
            }
            if (!done) throw new IllegalArgumentException("Incomplete JUnit listener plan");
        }

        private void accept(String line) {
            String[] fields = line.split(SEPARATOR, -1);
            if (fields.length != 5 || fields[1].isEmpty()
                    || (!fields[2].equals(ENGINE) && !KINDS.contains(fields[2]))) {
                throw new IllegalArgumentException("Malformed JUnit listener event");
            }
            String event = fields[0];
            String id = fields[1];
            String kind = fields[2];
            String parent = fields[3];
            String classname = fields[4];
            if (kind.equals(ENGINE)) {
                if (!parent.isEmpty() || !classname.isEmpty() || nodes.containsKey(id)) {
                    throw new IllegalArgumentException("Invalid JUnit engine metadata");
                }
                if (event.equals(START) && engine == null) {
                    engine = id;
                } else if (event.equals(PASS) && id.equals(engine) && !done) {
                    if (!active.isEmpty()) {
                        throw new IllegalArgumentException("Incomplete JUnit execution: " + String.join(", ", active));
                    }
                    done = true;
                } else {
                    throw new IllegalArgumentException("Unexpected Jupiter engine outcome: " + event);
                }
                return;
            }
            if (engine == null || done || (!parent.isEmpty() && !active.contains(parent))) {
                throw new IllegalArgumentException("JUnit event outside its parent: " + id);
            }
            if (event.equals(REGISTER)) {
                NodeState source = nodes.get(parent);
                if (source == null || !source.node.kind().equals(GENERATOR) || !classname.equals(source.classname)
                        || kind.equals(CONTAINER) || nodes.containsKey(id) || id.equals(engine)) {
                    throw new IllegalArgumentException("Unexpected dynamic registration: " + id);
                }
                nodes.put(id, new NodeState(new Node(id, kind, parent, false), classname));
                source.registered = true;
                return;
            }
            NodeState execution = nodes.get(id);
            if (execution == null || !kind.equals(execution.node.kind()) || !parent.equals(execution.node.parent())
                    || !classname.equals(execution.classname) || execution.outcome != null) {
                throw new IllegalArgumentException("Unexpected or duplicate JUnit ID: " + id + " (" + classname + ")");
            }
            switch (event) {
                case START -> {
                    if (execution.node.disabled() || !active.add(id)) {
                        throw new IllegalArgumentException("Unexpected JUnit start: " + id);
                    }
                }
                case SKIP -> {
                    if (!execution.node.disabled() || active.contains(id)) {
                        throw new IllegalArgumentException("Unexplained JUnit skip: " + id);
                    }
                    execution.outcome = event;
                }
                case PASS, FAIL -> {
                    if (!active.remove(id)) throw invalidOutcome(event, id);
                    if (event.equals(FAIL) && !kind.equals(TEST)) {
                        throw new IllegalArgumentException("Failed JUnit container: " + id);
                    }
                    execution.outcome = event;
                }
                default -> throw invalidOutcome(event, id);
            }
        }

        private IllegalArgumentException invalidOutcome(String event, String id) {
            return new IllegalArgumentException("Invalid JUnit outcome " + event + ": " + id);
        }
    }

    private static void checkCoverage(Map<String, NodeState> nodes) {
        Set<String> parents = new HashSet<>();
        for (NodeState execution : nodes.values()) parents.add(execution.node.parent());
        for (NodeState execution : nodes.values()) {
            if (execution.outcome != null) continue;
            NodeState ancestor = nodes.get(execution.node.parent());
            while (ancestor != null && !SKIP.equals(ancestor.outcome)) {
                ancestor = nodes.get(ancestor.node.parent());
            }
            if (ancestor == null) {
                throw new IllegalArgumentException("Missing JUnit execution: " + execution.node.id()
                        + " (" + execution.classname + ")");
            }
            if (!parents.contains(execution.node.id())) ancestor.skippedLeaves++;
        }
    }

    private static final class Tally {
        int passed;
        int failed;
        int skipped;
        int extraSkips;
    }

    private static void reconcile(List<TestClass> tests, Map<String, NodeState> nodes, List<Case> cases) {
        Map<String, Tally> counts = new LinkedHashMap<>();
        for (TestClass test : tests) counts.put(test.classname(), new Tally());
        for (NodeState execution : nodes.values()) {
            if (execution.outcome == null) continue;
            Tally tally = counts.get(execution.classname);
            if (execution.node.kind().equals(TEST)) {
                switch (execution.outcome) {
                    case PASS -> tally.passed++;
                    case FAIL -> tally.failed++;
                    case SKIP -> tally.skipped++;
                }
            } else if (execution.outcome.equals(SKIP)) {
                // Surefire may collapse a disabled subtree to one skip, or emit one per leaf.
                tally.skipped++;
                tally.extraSkips += Math.max(0, execution.skippedLeaves - 1);
            } else if (execution.node.kind().equals(GENERATOR) && !execution.registered) {
                throw new IllegalArgumentException("No registered invocations for " + execution.node.id());
            }
        }
        for (Case test : cases) {
            if (test == null || test.classname() == null || test.outcome() == null) {
                throw new IllegalArgumentException("Invalid XML case");
            }
            Tally tally = counts.get(Reports.outerClass(test.classname()));
            if (tally == null) throw new IllegalArgumentException("Unassigned XML case: " + test.classname());
            switch (test.outcome()) {
                case PASSED -> tally.passed--;
                case SKIPPED -> tally.skipped--;
                case FAILURES, ERRORS -> tally.failed--;
                default -> throw new IllegalArgumentException("Invalid XML case outcome: " + test.outcome());
            }
        }
        counts.forEach((name, tally) -> {
            if (tally.passed != 0 || tally.failed != 0 || tally.skipped > 0 || tally.skipped < -tally.extraSkips) {
                throw new IllegalArgumentException("JUnit listener and XML outcomes disagree for " + name);
            }
        });
    }
}
