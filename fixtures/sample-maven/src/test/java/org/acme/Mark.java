package org.acme;

import java.io.IOException;
import java.io.UncheckedIOException;
import java.nio.file.Files;
import java.nio.file.Path;

final class Mark {
    static void record(String marker) {
        String directory = System.getenv("MPT_MARKERS");
        if (directory == null) {
            return;
        }
        try {
            Path dir = Files.createDirectories(Path.of(directory));
            // A duplicate invocation must leave a second file, even across forks.
            Files.writeString(Files.createTempFile(dir, "invocation-", ".txt"), marker);
        } catch (IOException e) {
            throw new UncheckedIOException(e);
        }
    }
}
