package org.acme;

import static org.junit.jupiter.api.Assertions.assertTrue;

import io.quarkus.arc.Arc;
import io.quarkus.test.junit.QuarkusTest;
import org.junit.jupiter.api.Test;

@QuarkusTest
class FrameworkTest {
    @Test
    void startsCdiContainer() {
        assertTrue(Arc.container().isRunning());
    }
}
