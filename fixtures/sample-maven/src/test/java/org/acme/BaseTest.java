package org.acme;

import org.junit.jupiter.api.Test;

abstract class BaseTest {
    @Test
    void inherited() {
        Mark.record("ExampleIT.inherited");
    }
}
