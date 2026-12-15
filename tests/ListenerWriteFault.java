import java.io.UncheckedIOException;
import java.nio.file.Files;
import java.nio.file.Path;
import org.junit.platform.engine.TestExecutionResult;
import org.junit.platform.engine.discovery.DiscoverySelectors;
import org.junit.platform.launcher.core.LauncherDiscoveryRequestBuilder;
import org.junit.platform.launcher.core.LauncherFactory;
import sharding.Discover;

// Exercise the compiled listener itself, including the case where JUnit
// catches a callback exception and continues delivering later events.
class ListenerWriteFault {
    public static void main(String[] args) throws Exception {
        var request = LauncherDiscoveryRequestBuilder.request()
                .selectors(DiscoverySelectors.selectClass("org.acme.GeneratedTest")).build();
        var plan = LauncherFactory.create().discover(request);
        var engine = plan.getRoots().iterator().next();
        var listener = new Discover();
        listener.testPlanExecutionStarted(plan);
        Path file;
        try (var entries = Files.list(Path.of(System.getenv("MPT_EVENTS")))) {
            file = entries.findFirst().orElseThrow();
        }
        Path saved = Files.move(file, file.resolveSibling("saved"));
        Files.createDirectory(file);
        try {
            listener.executionStarted(engine);
            throw new AssertionError("Listener did not encounter the injected I/O fault");
        } catch (UncheckedIOException expected) {
            Files.delete(file);
            Files.move(saved, file);
        }
        listener.executionStarted(engine);
        listener.executionFinished(engine, TestExecutionResult.successful());
        listener.testPlanExecutionFinished(plan);
        if (!Files.readString(file).endsWith("INVALID\n")) {
            throw new AssertionError("Listener recovered after losing a callback");
        }
    }
}
