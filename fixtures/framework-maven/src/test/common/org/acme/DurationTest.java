package org.acme;

import static org.junit.jupiter.api.Assertions.assertEquals;

import java.time.Duration;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;

class DurationTest {
    @ParameterizedTest
    @CsvSource({"PT0.125S, 125", "PT1M, 60000"})
    void convertsToMilliseconds(String duration, long milliseconds) {
        assertEquals(milliseconds, Duration.parse(duration).toMillis());
    }
}
