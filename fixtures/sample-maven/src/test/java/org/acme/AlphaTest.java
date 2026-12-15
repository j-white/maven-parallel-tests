package org.acme;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;

class AlphaTest {

    @Test
    void cheap() throws Exception {
        Mark.record("AlphaTest.cheap");
        Thread.sleep(50);
        assertEquals(2, 1 + 1);
    }

    @Test
    void cheaper() {
        Mark.record("AlphaTest.cheaper");
        assertEquals(4, 2 + 2);
    }
}
