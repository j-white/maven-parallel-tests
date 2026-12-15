package sharding;

import static io.github.mavenparallel.Protocol.*;

import java.io.IOException;
import java.io.UncheckedIOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.util.UUID;
import org.junit.jupiter.api.Disabled;
import org.junit.platform.commons.support.AnnotationSupport;
import org.junit.platform.engine.TestExecutionResult;
import org.junit.platform.engine.UniqueId;
import org.junit.platform.engine.discovery.DiscoverySelectors;
import org.junit.platform.engine.support.descriptor.ClassSource;
import org.junit.platform.engine.support.descriptor.MethodSource;
import org.junit.platform.launcher.Launcher;
import org.junit.platform.launcher.TestExecutionListener;
import org.junit.platform.launcher.TestIdentifier;
import org.junit.platform.launcher.TestPlan;
import org.junit.platform.launcher.core.LauncherConfig;
import org.junit.platform.launcher.core.LauncherDiscoveryRequestBuilder;
import org.junit.platform.launcher.core.LauncherFactory;

// Both discovery and test forks load this class against the consumer's JUnit Platform.
public final class Discover implements TestExecutionListener {
    private static final String JUPITER = "junit-jupiter";
    private static final String DYNAMIC_CONTAINER = "dynamic-container";
    private TestPlan running;
    private Path events;
    private boolean poisoned;

    private static boolean disabled(TestIdentifier test) {
        Object source = test.getSource().orElse(null);
        if (source instanceof ClassSource) {
            return AnnotationSupport.isAnnotated(((ClassSource) source).getJavaClass(), Disabled.class);
        }
        return source instanceof MethodSource
                && AnnotationSupport.isAnnotated(((MethodSource) source).getJavaMethod(), Disabled.class);
    }

    private static String field(String value) {
        if (value.isEmpty() || value.contains(SEPARATOR) || value.contains("\n") || value.contains("\r")) {
            throw new IllegalArgumentException("Invalid JUnit descriptor field");
        }
        return value;
    }

    private static void requireJupiter(TestIdentifier root) {
        if (!UniqueId.parse(root.getUniqueId()).getEngineId().orElse("").equals(JUPITER)) {
            throw new IllegalStateException("JUnit Jupiter engine required");
        }
    }

    // Keep the Jupiter-specific distinction here. A method container (factory
    // or template) and a runtime DynamicContainer must register children.
    private static String kind(TestIdentifier test) {
        if (test.isTest() && !test.isContainer()) return TEST;
        if (test.isTest() || !test.isContainer()) throw new IllegalArgumentException("Ambiguous JUnit node");
        if (test.getSource().orElse(null) instanceof MethodSource
                || UniqueId.parse(test.getUniqueId()).getLastSegment().getType().equals(DYNAMIC_CONTAINER)) {
            return GENERATOR;
        }
        if (test.getSource().orElse(null) instanceof ClassSource) return CONTAINER;
        throw new IllegalArgumentException("Unsupported JUnit container: " + test.getUniqueId());
    }

    private static String descriptor(TestPlan plan, TestIdentifier test) {
        String id = field(test.getUniqueId());
        if (test.getParentId().isEmpty()) {
            requireJupiter(test);
            return String.join(SEPARATOR, id, ENGINE, "", "");
        }
        TestIdentifier owner = test;
        TestIdentifier parent = plan.getParent(owner).orElseThrow();
        while (parent.getParentId().isPresent()) {
            owner = parent;
            parent = plan.getParent(owner).orElseThrow();
        }
        requireJupiter(parent);
        ClassSource source = (ClassSource) owner.getSource().orElseThrow();
        String parentId = owner == test ? "" : field(test.getParentId().orElseThrow());
        return String.join(SEPARATOR, id, kind(test), parentId, field(source.getClassName()));
    }

    public static void main(String[] args) throws Exception {
        // A project-supplied post-discovery filter must not silently shrink
        // both our independent inventory and the worker's suite.
        Launcher launcher = LauncherFactory.create(LauncherConfig.builder()
                .enableTestExecutionListenerAutoRegistration(false)
                .enablePostDiscoveryFilterAutoRegistration(false).build());
        var request = LauncherDiscoveryRequestBuilder.request();
        var candidates = Files.readAllLines(Path.of(args[0]));
        for (String name : candidates) {
            request.selectors(DiscoverySelectors.selectClass(Class.forName(name, false,
                    Thread.currentThread().getContextClassLoader())));
        }
        TestPlan plan = launcher.discover(request.build());
        if (plan.getRoots().size() != 1) {
            throw new IllegalStateException("Only the JUnit Jupiter engine is supported");
        }
        var root = plan.getRoots().iterator().next();
        requireJupiter(root);
        try (var out = Files.newBufferedWriter(Path.of(args[1]))) {
            out.write(INVENTORY_HEADER);
            out.newLine();
            var descriptors = plan.getDescendants(root);
            for (var test : descriptors) {
                out.write(descriptor(plan, test) + SEPARATOR + disabled(test));
                out.newLine();
            }
            out.write(END + SEPARATOR + candidates.size() + SEPARATOR + descriptors.size());
            out.newLine();
        }
    }

    // JUnit can swallow exceptions from listener callbacks. A single failed
    // write or descriptor conversion permanently prevents this plan's END.
    private synchronized void emit(String event, TestIdentifier test) {
        if (poisoned) return;
        poisoned = true;
        try {
            String line = test == null ? event : event + SEPARATOR + descriptor(running, test);
            Files.writeString(events, line + "\n", StandardOpenOption.APPEND);
            poisoned = false;
        } catch (IOException ex) {
            throw new UncheckedIOException(ex);
        }
    }

    @Override
    public synchronized void testPlanExecutionStarted(TestPlan plan) {
        poisoned = true;
        running = plan;
        events = Path.of(System.getenv(EVENTS_ENV), UUID.randomUUID() + EXTENSION);
        try {
            Files.writeString(events, PLAN_HEADER + "\n", StandardOpenOption.CREATE_NEW);
            poisoned = false;
        } catch (IOException ex) {
            throw new UncheckedIOException(ex);
        }
    }

    @Override
    public void dynamicTestRegistered(TestIdentifier test) {
        emit(REGISTER, test);
    }

    @Override
    public void executionStarted(TestIdentifier test) {
        emit(START, test);
    }

    @Override
    public void executionSkipped(TestIdentifier test, String reason) {
        emit(SKIP, test);
    }

    @Override
    public void executionFinished(TestIdentifier test, TestExecutionResult result) {
        emit(result.getStatus().name(), test);
    }

    @Override
    public synchronized void testPlanExecutionFinished(TestPlan plan) {
        if (poisoned || plan != running) {
            try {
                Files.writeString(events, INVALID + "\n", StandardOpenOption.CREATE, StandardOpenOption.APPEND);
            } catch (IOException ex) {
                throw new UncheckedIOException(ex);
            }
        } else {
            emit(END, null);
        }
        running = null;
    }
}
