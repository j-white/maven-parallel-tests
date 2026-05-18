package org.acme;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertTrue;

class BetaTest {

    @Test
    void mediumWork() throws Exception {
        Thread.sleep(300);
        assertTrue(true);
    }
}
