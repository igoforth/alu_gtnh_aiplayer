package alu.aiplayer.nav;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import org.junit.jupiter.api.Test;

/** The route search on terrain kept in memory: each simulated terrain ends as it was built to. */
class SimWorldTest {

    private static PathSearch run(SimWorld.Scenario s) {
        PathSearch search = s.search();
        PathSearch.Status st = PathSearch.Status.RUNNING;
        for (int slice = 0; slice < 200000 && st == PathSearch.Status.RUNNING; slice++) st = search.step(2_500_000L);
        assertFalse(st == PathSearch.Status.RUNNING, s.name + " did not end");
        return search;
    }

    @Test
    void everyTerrainWithAWayIsCrossedAndEveryOneWithoutIsGivenUp() {
        for (SimWorld.Scenario s : SimWorld.all()) {
            PathSearch search = run(s);
            PathSearch.Status st = search.step(1);
            if (s.reachable) assertEquals(PathSearch.Status.FOUND, st, s.name + ": " + search.closest());
            else assertTrue(st == PathSearch.Status.NONE || st == PathSearch.Status.PARTIAL, s.name + " ended " + st);
        }
    }

    @Test
    void theParkourCourseIsCrossedByJumps() {
        PathSearch search = run(SimWorld.parkour());
        long jumps = search.path().stream().filter(step -> PathSearch.leaps(step.move)).count();
        assertTrue(jumps >= 20, jumps + " jumps");
    }
}
