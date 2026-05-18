package org.acme;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertNotNull;

class GammaTest {

    @Test
    void firstSlice() throws Exception {
        Thread.sleep(200);
        assertNotNull("payload");
    }

    @Test
    void secondSlice() throws Exception {
        Thread.sleep(150);
        assertNotNull("payload");
    }
}
