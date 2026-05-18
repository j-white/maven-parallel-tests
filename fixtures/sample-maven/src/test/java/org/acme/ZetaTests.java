package org.acme;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;

class ZetaTests {

    @Test
    void mediumOne() throws Exception {
        Thread.sleep(120);
        assertEquals(1, 1);
    }

    @Test
    void mediumTwo() throws Exception {
        Thread.sleep(120);
        assertEquals(1, 1);
    }
}
