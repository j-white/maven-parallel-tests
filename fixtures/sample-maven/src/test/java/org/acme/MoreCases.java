package org.acme;

import java.util.List;
import org.junit.jupiter.api.DynamicNode;
import org.junit.jupiter.api.Nested;
import org.junit.jupiter.api.RepeatedTest;
import org.junit.jupiter.api.RepetitionInfo;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.TestFactory;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.DynamicContainer.dynamicContainer;
import static org.junit.jupiter.api.DynamicTest.dynamicTest;

class MoreCases {
    static int square(int value) {
        return value * value;
    }
}

abstract class SquareCases {
    @RepeatedTest(2)
    void oneSquared(RepetitionInfo repetition) {
        Mark.record("SquareTest.oneSquared:" + repetition.getCurrentRepetition());
        assertEquals(1, MoreCases.square(1));
    }
}

class SquareTest extends SquareCases {

    @Nested
    class Zero {
        @Test
        void squaresToZero() {
            Mark.record("SquareTest.Zero.squaresToZero");
            assertEquals(0, MoreCases.square(0));
        }
    }

    @ParameterizedTest
    @ValueSource(ints = {-2, 2})
    void bothSignsSquareToFour(int value) {
        Mark.record("SquareTest.bothSignsSquareToFour:" + value);
        assertEquals(4, MoreCases.square(value));
    }

    @TestFactory
    List<DynamicNode> positiveSquares() {
        return List.of(
                dynamicTest("three squared", () -> {
                    Mark.record("dynamic:three");
                    assertEquals(9, MoreCases.square(3));
                }),
                dynamicTest("four squared", () -> {
                    Mark.record("dynamic:four");
                    assertEquals(16, MoreCases.square(4));
                }),
                dynamicContainer("duplicate names", List.of(
                        branch("dynamic:left", 5, 25),
                        branch("dynamic:right", 6, 36))));
    }

    private DynamicNode branch(String marker, int value, int expected) {
        return dynamicContainer("branch", List.of(
                dynamicTest("square", () -> {
                    Mark.record(marker);
                    assertEquals(expected, MoreCases.square(value));
                })));
    }
}
