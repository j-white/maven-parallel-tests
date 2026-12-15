import static java.nio.charset.StandardCharsets.UTF_8;
import static java.util.jar.Attributes.Name.MAIN_CLASS;
import static java.util.jar.JarFile.MANIFEST_NAME;

import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.LocalDateTime;
import java.util.Arrays;
import java.util.Map;
import java.util.TreeMap;
import java.util.jar.JarEntry;
import java.util.jar.JarFile;
import java.util.jar.JarOutputStream;

/** Run after a clean JDK 17 build. No repository JAR is executed during verification. */
class Distribution {
    private static final Path DIST = Path.of("dist");
    private static final String CLI = "io.github.mavenparallel.Main";
    private static final String LISTENER = "sharding.Discover";
    private static final String SERVICE = "META-INF/services/org.junit.platform.launcher.TestExecutionListener";
    private static final int JAVA_17_CLASS_VERSION = 61;
    private static final String WRITE = "--write";
    private static final LocalDateTime EPOCH = LocalDateTime.of(2026, 1, 1, 0, 0);

    public static void main(String[] args) throws IOException {
        if (args.length > 1 || (args.length == 1 && !args[0].equals(WRITE))) {
            throw new IllegalArgumentException("Usage: java tests/Distribution.java [--write]");
        }
        check(Path.of("cli/target/maven-parallel-tests.jar"), true, args.length == 1);
        check(Path.of("junit-listener/target/junit-listener.jar"), false, args.length == 1);
    }

    private static void check(Path built, boolean cli, boolean write) throws IOException {
        var expected = contents(built);
        String entryPoint = (cli ? CLI : LISTENER).replace('.', '/') + ".class";
        byte[] code = expected.get(entryPoint);
        if (code == null || code.length < 8 || ByteBuffer.wrap(code).getShort(6) != JAVA_17_CLASS_VERSION) {
            throw new IOException("Expected Java 17 bytecode for " + entryPoint);
        }
        try (var jar = new JarFile(built.toFile())) {
            var attrs = jar.getManifest().getMainAttributes();
            if (cli && !CLI.equals(attrs.getValue(MAIN_CLASS))) throw new IOException("Missing CLI entry point");
        }
        if (!cli && !LISTENER.equals(new String(expected.getOrDefault(SERVICE, new byte[0]), UTF_8).strip())) {
            throw new IOException("Missing JUnit listener registration");
        }
        for (String name : expected.keySet()) {
            if (name.endsWith(".class") && (cli
                    ? name.startsWith("org/junit/") || name.startsWith("sharding/")
                    : !name.equals(entryPoint))) {
                throw new IOException("Unexpected class in " + built + ": " + name);
            }
        }
        // Remove builder metadata; preserve the CLI's multi-release dependencies.
        String manifest = "Manifest-Version: 1.0\r\n"
                + (cli ? "Main-Class: " + CLI + "\r\nMulti-Release: true\r\n" : "") + "\r\n";
        expected.put(MANIFEST_NAME, manifest.getBytes(UTF_8));
        Path shipped = DIST.resolve(built.getFileName());
        if (write) {
            Files.createDirectories(DIST);
            try (var out = new JarOutputStream(Files.newOutputStream(shipped))) {
                entry(out, MANIFEST_NAME, expected.get(MANIFEST_NAME));
                for (var e : expected.entrySet()) {
                    if (!e.getKey().equals(MANIFEST_NAME)) entry(out, e.getKey(), e.getValue());
                }
            }
        }
        // Compression can vary by platform. Compare every payload byte, including the manifest.
        var actual = contents(shipped);
        for (var e : expected.entrySet()) {
            if (!Arrays.equals(e.getValue(), actual.remove(e.getKey()))) {
                throw new IOException("Rebuild " + shipped + ": stale or missing " + e.getKey());
            }
        }
        if (!actual.isEmpty()) throw new IOException("Unexpected entries in " + shipped + ": " + actual.keySet());
        System.out.println("Verified " + shipped + " (" + expected.size() + " entries)");
    }

    private static Map<String, byte[]> contents(Path file) throws IOException {
        var entries = new TreeMap<String, byte[]>();
        try (var jar = new JarFile(file.toFile())) {
            for (var it = jar.entries(); it.hasMoreElements(); ) {
                var entry = it.nextElement();
                if (entry.isDirectory()) continue;
                try (var input = jar.getInputStream(entry)) {
                    if (entries.put(entry.getName(), input.readAllBytes()) != null) {
                        throw new IOException("Duplicate entry: " + entry.getName());
                    }
                }
            }
        }
        return entries;
    }

    private static void entry(JarOutputStream out, String name, byte[] bytes) throws IOException {
        var entry = new JarEntry(name);
        entry.setTimeLocal(EPOCH);
        out.putNextEntry(entry);
        out.write(bytes);
        out.closeEntry();
    }
}
