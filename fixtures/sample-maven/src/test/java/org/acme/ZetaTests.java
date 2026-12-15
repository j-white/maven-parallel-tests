package org.acme;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;

class ZetaTests {

    @Test
    void mediumOne() throws Exception {
        Mark.record("ZetaTests.mediumOne");
        Thread.sleep(120);
        assertEquals(1, 1);
    }

    @Test
    void mediumTwo() throws Exception {
        Mark.record("ZetaTests.mediumTwo");
        Thread.sleep(120);
        assertEquals(1, 1);
    }
}
