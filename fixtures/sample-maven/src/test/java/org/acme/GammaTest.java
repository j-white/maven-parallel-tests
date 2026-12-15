package org.acme;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertNotNull;

class GammaTest {

    @Test
    void firstSlice() throws Exception {
        Mark.record("GammaTest.firstSlice");
        Thread.sleep(200);
        assertNotNull("payload");
    }

    @Test
    void secondSlice() throws Exception {
        Mark.record("GammaTest.secondSlice");
        Thread.sleep(150);
        assertNotNull("payload");
    }
}
