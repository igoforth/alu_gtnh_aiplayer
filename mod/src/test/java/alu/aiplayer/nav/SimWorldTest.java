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

    /**
     * Work on the search's speed must leave every way as it was. When a change is meant to plan differently, this
     * fails: look at the new ways, and put their numbers here.
     */
    @Test
    void theWaysAreTheOnesRecorded() {
        int[] recorded = { 0x04d56a73, 0xea1bbb93, 0x3df8c6f0, 0xfa5044d2, 0x24d7f5f9, 0x0000268d, 0x0c4a5760, 0x00000216 };
        java.util.List<SimWorld.Scenario> all = SimWorld.all();
        for (int i = 0; i < all.size(); i++) {
            PathSearch search = run(all.get(i));
            assertEquals(String.format("%08x", recorded[i]), String.format("%08x", SimWorld.print(search, search.step(1))), all.get(i).name);
        }
    }

    @Test
    void theParkourCourseIsCrossedByJumps() {
        PathSearch search = run(SimWorld.parkour());
        long jumps = search.path().stream().filter(step -> PathSearch.leaps(step.move)).count();
        assertTrue(jumps >= 20, jumps + " jumps");
    }
}
