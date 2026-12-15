package io.github.mavenparallel;

import static io.github.mavenparallel.Model.*;
import static org.junit.jupiter.api.Assertions.*;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.Random;
import java.util.stream.IntStream;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class PlannerTest {
    private static final String RUN = "repo:sha:42:1";
    private static final String SLOW = "example.SlowTest";
    private static final String FAST = "example.FastTest";
    private static final String NEW = "example.NewIT";
    private static final String REMOVED = "example.RemovedTest";
    private static final Options OPTIONS = new Options(VERIFY_GOAL, List.of("-B"));
    private static final Inventory INVENTORY = inventory(List.of(FAST, NEW, SLOW));
    private static final Map<String, Double> PRIOR = Map.of(FAST, 1d, SLOW, 9d, REMOVED, 500d);
    @TempDir Path tmp;

    private static Inventory inventory(List<String> names) {
        return new Inventory(names.stream().map(name -> new TestClass(name,
                List.of(new Node(name, Protocol.CONTAINER, "", false)), 1, true,
                name.endsWith("IT") ? FAILSAFE : SUREFIRE)).toList(), List.of("example.TestHelper"));
    }

    @Test
    void schedulesLongestFirstAndIgnoresRemovedTestsWhenEstimatingNewOnes() throws IOException {
        var plan = Planner.split(INVENTORY, OPTIONS, RUN, 2, false, PRIOR);
        var first = plan.buckets().get(0);
        var second = plan.buckets().get(1);

        assertEquals(9, first.totalDuration());
        assertEquals(6, second.totalDuration());
        assertEquals(List.of(NEW, FAST), second.tests().stream().map(TestClass::classname).toList());
        assertTrue(second.tests().get(0).isNew());
        assertEquals(5, second.tests().get(0).duration());
        assertFalse(second.tests().get(1).isNew());
        Planner.write(plan, tmp, true);
        assertEquals("example/SlowTest.java\n", Files.readString(tmp.resolve("shard-0.txt")));
        assertEquals("%regex[(?!).*]\n", Files.readString(tmp.resolve("failsafe-0.txt")));
        assertEquals("example/NewIT.java\n", Files.readString(tmp.resolve("failsafe-1.txt")));
        assertEquals(plan, JSON.readValue(tmp.resolve(MANIFEST_FILE).toFile(), Manifest.class));
    }

    @Test
    void neverAddsEmptyShardsAndPartitionsEachInventoryExactlyOnce() throws IOException {
        var random = new Random(739391);
        for (int count = 1; count <= 80; count++) {
            var names = IntStream.range(0, count).mapToObj(i -> "T" + i + "Test").sorted().toList();
            var shuffled = new ArrayList<>(names);
            Collections.shuffle(shuffled, random);
            int requested = random.nextInt(1, count + 5);
            var plan = Planner.split(inventory(shuffled), OPTIONS, RUN, requested, false, Map.of());

            assertEquals(Math.min(requested, count), plan.splitTotal());
            assertEquals(names, plan.buckets().stream().flatMap(b -> b.tests().stream())
                    .map(TestClass::classname).sorted().toList());
            assertEquals(plan, Planner.split(inventory(names), OPTIONS, RUN, requested, false, Map.of()));
        }
    }

    @Test
    void rejectsEmptyDuplicateOrStaleAssignmentsEvenWhenUnsharded() throws IOException {
        var plan = Planner.split(INVENTORY, OPTIONS, RUN, 4, true, PRIOR);
        assertEquals(1, plan.splitTotal());
        assertEquals(3, plan.totalTests());
        assertThrows(IllegalArgumentException.class, () -> Planner.check(plan, "repo:sha:42:2"));
        for (var invalid : List.of(inventory(List.of()), inventory(List.of(FAST, FAST)))) {
            assertThrows(IllegalArgumentException.class, () -> Planner.split(invalid, OPTIONS, RUN, 2, true, PRIOR));
        }
        assertThrows(IllegalArgumentException.class, () -> Planner.split(INVENTORY, OPTIONS, RUN, 0, false, PRIOR));
    }

    @Test
    void discardsCorruptHistoryAndBoundsSpikesWithoutLosingExistingTimes() throws IOException {
        var file = tmp.resolve("history.json");
        Files.writeString(file, "{broken");
        assertTrue(Planner.history(file).isEmpty());
        Files.writeString(file, "{\"durations\":{\"bad\":-1,\"slow\":999999,\"ok\":2}}");
        assertEquals(Map.of("ok", 2d), Planner.history(file));

        var plan = Planner.split(INVENTORY, OPTIONS, RUN, 2, false, PRIOR);
        Planner.saveTimings(file, plan, Map.of(FAST, 800d, NEW, 2d));
        assertEquals(Map.of(FAST, 1.5, NEW, 2d, SLOW, 9d), Planner.history(file));
    }
}
