package org.acme;

import org.junit.jupiter.api.Disabled;
import org.junit.jupiter.api.Nested;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

import static org.junit.jupiter.api.Assertions.assertTrue;

class ExampleIT extends BaseTest {
    @Nested
    class Inputs {
        @ParameterizedTest
        @ValueSource(ints = {1, 2})
        void positive(int value) {
            Mark.record("ExampleIT.Inputs.positive:" + value);
            assertTrue(value > 0);
        }

        @Disabled("Exercise skipped test reporting")
        @Test
        void disabled() {
        }
    }
}
