import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import org.junit.platform.engine.discovery.DiscoverySelectors;
import org.junit.platform.launcher.Launcher;
import org.junit.platform.launcher.TestPlan;
import org.junit.platform.launcher.core.LauncherDiscoveryRequestBuilder;
import org.junit.platform.launcher.core.LauncherFactory;

// Run directly in JDK source-file mode, using the project's own JUnit engines.
class Discover {
    public static void main(String[] args) throws Exception {
        Launcher launcher = LauncherFactory.create();
        BufferedReader names = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
        String name;
        while ((name = names.readLine()) != null) {
            Class<?> candidate = Class.forName(name, false, Thread.currentThread().getContextClassLoader());
            TestPlan plan = launcher.discover(LauncherDiscoveryRequestBuilder.request()
                    .selectors(DiscoverySelectors.selectClass(candidate)).build());
            // Templates and dynamic tests may only have container descriptors until execution.
            boolean found = plan.getRoots().stream().anyMatch(root -> !plan.getChildren(root).isEmpty());
            System.out.println(name + "\t" + found);
        }
    }
}
