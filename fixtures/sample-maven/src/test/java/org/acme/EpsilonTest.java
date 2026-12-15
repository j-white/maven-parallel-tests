package org.acme;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertFalse;

class EpsilonTest {

    @Test
    void quick() {
        Mark.record("EpsilonTest.quick");
        assertFalse(false);
    }

    @Test
    void quicker() {
        Mark.record("EpsilonTest.quicker");
        assertFalse(false);
    }

    @Test
    void quickest() {
        Mark.record("EpsilonTest.quickest");
        assertFalse(false);
    }
}
