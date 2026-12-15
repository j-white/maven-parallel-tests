package org.acme;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;

class DeltaTest {

    @Test
    void slowestInTheSuite() throws Exception {
        Mark.record("DeltaTest.slowestInTheSuite");
        Thread.sleep(800);
        assertEquals(42, 6 * 7);
    }
}
