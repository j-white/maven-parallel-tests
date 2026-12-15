package org.acme;

import static org.junit.jupiter.api.Assertions.assertInstanceOf;

import java.util.logging.LogManager;
import org.junit.jupiter.api.Test;

class FrameworkTest {
    @Test
    void usesJBossLogManager() {
        assertInstanceOf(org.jboss.logmanager.LogManager.class, LogManager.getLogManager());
    }
}
