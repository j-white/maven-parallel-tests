package io.github.mavenparallel;

import static io.github.mavenparallel.Model.*;

import java.io.IOException;
import java.io.StringReader;
import java.nio.file.Path;
import java.util.HashSet;
import java.util.List;
import java.util.Objects;
import java.util.Set;
import org.apache.maven.model.Build;
import org.apache.maven.model.ConfigurationContainer;
import org.apache.maven.model.Model;
import org.apache.maven.model.Plugin;
import org.apache.maven.model.PluginExecution;
import org.apache.maven.model.io.xpp3.MavenXpp3Reader;
import org.codehaus.plexus.util.xml.Xpp3Dom;
import org.codehaus.plexus.util.xml.pull.MXParser;
import org.codehaus.plexus.util.xml.pull.XmlPullParser;
import org.codehaus.plexus.util.xml.pull.XmlPullParserException;

/** Checks the effective lifecycle, not inactive profiles, reporting or plugin management. */
final class MavenModel {
    private static final String SINGLE_MODULE = "Expected a single-module Java project (jar or war)";
    private static final String IT_TEST = "it.test";
    private static final String SKIP_ITS = "skipITs";
    private static final Set<String> UNSUPPORTED = Set.of(
            "includes", "excludes", "includesFile", "excludesFile", TEST_GOAL, IT_TEST, "suiteXmlFiles",
            ADDITIONAL_CLASSPATH, "additionalClasspathElements",
            "groups", "excludedGroups", "includeJUnit5Engines", "excludeJUnit5Engines", "dependenciesToScan",
            "reportNameSuffix", "statelessTestsetReporter", "failIfNoTests", "failIfNoSpecifiedTests");
    private static final Set<String> SWITCHES = Set.of(
            "skip", "skipExec", "skipTests", SKIP_ITS, "maven.test.skip", "maven.test.skip.exec",
            "testFailureIgnore", "maven.test.failure.ignore", "disableXmlReport");

    private MavenModel() {}

    static void validate(String xml, String goal, Path project) {
        if (!TEST_GOAL.equals(goal) && !VERIFY_GOAL.equals(goal)) {
            throw new IllegalArgumentException("Expected Maven test or verify");
        }
        Model model = parse(xml);
        if (!model.getModules().isEmpty() || !Set.of("jar", "war").contains(model.getPackaging())) {
            throw new IllegalArgumentException(SINGLE_MODULE);
        }
        Path cwd = project.toAbsolutePath().normalize();
        Build build = model.getBuild();
        if (build != null) {
            checkPath(cwd, "directory", build.getDirectory(), TARGET);
            checkPath(cwd, "outputDirectory", build.getOutputDirectory(), CLASSES);
            checkPath(cwd, "testOutputDirectory", build.getTestOutputDirectory(), TEST_CLASSES);
        }
        checkPlugin(model, cwd, SUREFIRE, List.of(TEST_GOAL));
        if (goal.equals(VERIFY_GOAL)) {
            checkPlugin(model, cwd, FAILSAFE, List.of("integration-test", VERIFY_GOAL));
        }
    }

    private static Model parse(String xml) {
        try {
            // Inspect the prolog before handing the same parser to Maven at the root tag.
            XmlPullParser parser = new MXParser();
            parser.setInput(new StringReader(xml));
            while (parser.nextToken() != XmlPullParser.START_TAG) {
                if (parser.getEventType() == XmlPullParser.DOCDECL) {
                    throw new IllegalArgumentException("DOCTYPE is unsupported in the effective POM");
                }
                if (parser.getEventType() == XmlPullParser.END_DOCUMENT) {
                    throw new IllegalArgumentException(SINGLE_MODULE);
                }
            }
            if (!"project".equals(parser.getName())) {
                throw new IllegalArgumentException(SINGLE_MODULE);
            }
            return new MavenXpp3Reader().read(parser, true);
        } catch (IOException | XmlPullParserException e) {
            throw new IllegalArgumentException("Invalid or unclosed effective POM XML", e);
        }
    }

    private static void checkPlugin(Model model, Path cwd, String provider, List<String> goals) {
        String artifact = "maven-" + provider + "-plugin";
        List<Plugin> plugins = model.getBuild() == null ? List.of() : model.getBuild().getPlugins();
        Plugin plugin = plugins.stream()
                .filter(p -> artifact.equals(p.getArtifactId()))
                .filter(p -> "org.apache.maven.plugins".equals(p.getGroupId()))
                .findFirst().orElse(null);
        if (plugin == null || plugin.getVersion() == null || !plugin.getVersion().matches("3\\.\\d.*")) {
            throw new IllegalArgumentException("Expected " + artifact + " 3.x in build/plugins");
        }
        for (String name : model.getProperties().stringPropertyNames()) {
            String key = name.startsWith(provider + ".") ? name.substring(provider.length() + 1) : name;
            checkOption(cwd, provider, name, key, model.getProperties().getProperty(name).strip());
        }
        checkConfiguration(plugin, cwd, provider);
        Set<String> bound = new HashSet<>();
        for (PluginExecution execution : plugin.getExecutions()) {
            for (String goal : execution.getGoals()) {
                if (!goals.contains(goal)) continue;
                // Each supported mojo's default phase is its own goal.
                if (!goal.equals(Objects.requireNonNullElse(execution.getPhase(), goal)) || !bound.add(goal)) {
                    throw new IllegalArgumentException(
                            "Expected one " + artifact + ":" + goal + " execution in the " + goal + " phase");
                }
                checkConfiguration(execution, cwd, provider);
            }
        }
        for (String goal : goals) {
            if (!bound.contains(goal)) {
                throw new IllegalArgumentException("Missing " + artifact + ":" + goal + " execution");
            }
        }
    }

    private static void checkConfiguration(ConfigurationContainer source, Path cwd, String provider) {
        if (source.getConfiguration() instanceof Xpp3Dom configuration) {
            for (Xpp3Dom option : configuration.getChildren()) {
                String name = option.getName();
                checkOption(cwd, provider, name, name, Objects.toString(option.getValue(), "").strip());
            }
        }
    }

    private static void checkOption(Path cwd, String provider, String name, String key, String value) {
        if (provider.equals(SUREFIRE) && (key.equals(SKIP_ITS) || key.equals(IT_TEST))) return;
        if (UNSUPPORTED.contains(key)
                || (SWITCHES.contains(key) && !value.equalsIgnoreCase("false"))
                || ((key.equals("skipAfterFailureCount") || key.equals("rerunFailingTestsCount"))
                        && !value.equals("0"))) {
            throw new IllegalArgumentException("Unsupported " + provider + " option: " + name);
        }
        if (key.equals("testClassesDirectory")) {
            checkPath(cwd, name, value, TEST_CLASSES);
        }
        if (key.equals("reportsDirectory")) {
            checkPath(cwd, name, value, TARGET + "/" + provider + REPORT_DIR_SUFFIX);
        }
    }

    private static void checkPath(Path cwd, String name, String path, String expected) {
        if (path != null && !cwd.resolve(path).normalize().equals(cwd.resolve(expected))) {
            throw new IllegalArgumentException("Unsupported Maven " + name + ": expected " + expected);
        }
    }
}
