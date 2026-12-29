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
        int[] recorded = { 0x04d56a73, 0xea1bbb93, 0x3df8c6f0, 0xfa5044d2, 0xbd7ba077, 0x0000268d, 0x0c4a5760, 0x00000216 };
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

    private static PathSearch.Status runAll(PathSearch search) {
        PathSearch.Status st = PathSearch.Status.RUNNING;
        for (int slice = 0; slice < 200000 && st == PathSearch.Status.RUNNING; slice++) st = search.step(2_500_000L);
        assertFalse(st == PathSearch.Status.RUNNING);
        return st;
    }

    @Test
    void maxWalkRefusesLongDetoursAroundAWall() {
        SimWorld w = new SimWorld().fill(-5, 63, -5, 25, 63, 25, NavWorld.SOLID);
        // Wall between z=0 and z=4 from x=-5..18; detour goes around x=19 (~44 blocks).
        w.fill(-5, 64, 2, 18, 66, 2, NavWorld.SOLID);
        PathSearch unconstrained = new PathSearch(w, 0, 64, 0, Goal.near(0, 64, 4, 0), false, 16000, 3, false, false);
        assertEquals(PathSearch.Status.FOUND, runAll(unconstrained));

        PathSearch capped = new PathSearch(w, 0, 64, 0, Goal.near(0, 64, 4, 0), false, 16000, 3, false, false).maxWalk(12);
        assertEquals(PathSearch.Status.NONE, runAll(capped));
        assertTrue(capped.closest().contains("maxWalk=12"), capped.closest());
    }

    @Test
    void nonSwimmingSearchAvoidsSubmergedOpenFloorAndEscapesFloodedCeiling() {
        // Flooded trench at x=2 with feet=OPEN (e.g. rail/torch) and head=WATER: dry walk must not enter it.
        SimWorld trench = new SimWorld().fill(0, 63, -1, 4, 63, 1, NavWorld.SOLID);
        trench.fill(2, 63, -1, 2, 63, 1, NavWorld.OPEN).fill(2, 62, -1, 2, 62, 1, NavWorld.SOLID);
        // Feet at y=63 are OPEN, head at y=64 is WATER -> eyes underwater!
        trench.fill(2, 64, -1, 2, 64, 1, NavWorld.WATER);
        // Block jumping over the 1-block trench so entering (2, 63, 0) would be the only route.
        trench.fill(2, 65, -1, 2, 67, 1, NavWorld.SOLID);
        PathSearch dry = new PathSearch(trench, 0, 64, 0, Goal.near(4, 64, 0, 0), false, 16000, 3, false, false);
        assertEquals(PathSearch.Status.NONE, runAll(dry));

        // Bot starting submerged at (0, 62, 0) under a ceiling at y=64 with open water column at x=2 rises to air.
        SimWorld flooded = new SimWorld().fill(-1, 61, -1, 4, 61, 1, NavWorld.SOLID);
        flooded.fill(0, 62, 0, 2, 63, 0, NavWorld.WATER);
        flooded.fill(0, 64, -1, 1, 64, 1, NavWorld.SOLID); // ceiling over x=0..1, open sky at x=2
        flooded.fill(3, 61, -1, 3, 63, 1, NavWorld.SOLID); // bank at x=3, stand at y=64
        PathSearch escape = new PathSearch(flooded, 0, 62, 0, Goal.near(3, 64, 0, 0), false, 16000, 3, false, false);
        assertEquals(PathSearch.Status.FOUND, runAll(escape), escape.closest());
    }

    @Test
    void ironDoorWithPressurePlateAllowsOneWayTraversal() {
        SimWorld w = new SimWorld().fill(0, 63, -1, 4, 63, 1, NavWorld.SOLID);
        w.fill(2, 64, -1, 2, 66, 1, NavWorld.SOLID);
        // Pressure plate at (1, 64, 0) opens iron door at (2, 64, 0); no plate on x=3 side.
        w.setPlateIronDoor(1, 64, 0, 2, 0);

        PathSearch fromPlateSide = new PathSearch(w, 0, 64, 0, Goal.near(4, 64, 0, 0), false, 16000, 3, false, false);
        assertEquals(PathSearch.Status.FOUND, runAll(fromPlateSide));

        PathSearch fromOtherSide = new PathSearch(w, 4, 64, 0, Goal.near(0, 64, 0, 0), false, 16000, 3, false, false);
        assertEquals(PathSearch.Status.NONE, runAll(fromOtherSide));
    }

    @Test
    void closestPointSkipsSealedUnderfloorCavitiesAndExplainsIceAndNarrowTops() {
        // Island at y=64 (floor y=63) with a sealed hollow cavity at (1, 61..62, 0) underneath solid (1, 63, 0),
        // and a narrow glass-pane ledge at (2, 63, 0) (feet at y=64).
        SimWorld w = new SimWorld().fill(0, 63, 0, 1, 63, 0, NavWorld.SOLID);
        w.set(1, 60, 0, NavWorld.SOLID); // cavity floor at y=60, air at 61..62, sealed by SOLID at y=63
        w.setNarrow(2, 63, 0);
        w.set(10, 63, 0, NavWorld.SOLID);
        PathSearch s = new PathSearch(w, 0, 64, 0, Goal.near(10, 64, 0, 0), false, 16000, 3, false, false);
        assertEquals(PathSearch.Status.NONE, runAll(s));
        assertFalse(s.closest().contains("(1,61,0)"), s.closest());
        assertTrue(s.closest().contains("narrow top sim:block under (2,64,0)"), s.closest());

        // Ice platform at x=-1..1 jumping across gap x=2..3 to (4, 63, 0).
        SimWorld ice = new SimWorld()
            .setSlippery(-1, 63, 0)
            .setSlippery(0, 63, 0)
            .setSlippery(1, 63, 0)
            .set(4, 63, 0, NavWorld.SOLID);
        PathSearch iceSearch = new PathSearch(ice, 0, 64, 0, Goal.near(4, 64, 0, 0), false, 16000, 3, false, false).body(true, 1);
        assertEquals(PathSearch.Status.NONE, runAll(iceSearch));
        assertTrue(iceSearch.closest().contains("it would take off from sim:block"), iceSearch.closest());
    }

    @Test
    void doorwayLaneCenters2x1HoleAndShiftsPastOpenDoorLeaf() {
        SimWorld w = new SimWorld().fill(8, 63, 3, 12, 63, 7, NavWorld.SOLID);
        // Wall at x=10 with a 2x1 hole at z=5 (y=64..65 open, y=66 lintel solid).
        w.fill(10, 64, 3, 10, 66, 7, NavWorld.SOLID).fill(10, 64, 5, 10, 65, 5, NavWorld.OPEN);

        double[] hole = w.doorwayLane(9, 64, 5, 10, 64, 5, 64.0, 0.3);
        assertEquals(5.3, hole[0], 1e-6);
        assertEquals(5.7, hole[1], 1e-6);
        assertEquals(5.5, hole[2], 1e-6);

        // Open door leaf hugging the -Z face of the 2x1 doorway (3/16 = 0.1875 thick).
        SimWorld door = new SimWorld().fill(8, 63, 3, 12, 63, 7, NavWorld.SOLID);
        door.fill(10, 64, 3, 10, 66, 7, NavWorld.SOLID).fill(10, 64, 5, 10, 65, 5, NavWorld.OPEN);
        door.setBox(10, 64, 5, NavWorld.OPEN, net.minecraft.util.AxisAlignedBB.getBoundingBox(10, 64, 5, 11, 65, 5.1875));
        door.setBox(10, 65, 5, NavWorld.OPEN, net.minecraft.util.AxisAlignedBB.getBoundingBox(10, 65, 5, 11, 66, 5.1875));

        double[] shifted = door.doorwayLane(9, 64, 5, 10, 64, 5, 64.0, 0.3);
        assertEquals(5.4875, shifted[0], 1e-6);
        assertEquals(5.7, shifted[1], 1e-6);
        assertEquals(5.59375, shifted[2], 1e-6);
    }

    @Test
    void slabTransitionIntoOrUnder2x1CeilingRequiresThirdCellHeadroom() {
        // Slab at (1,64,0) facing a 2x1 hole at (2,64..65,0) with solid lintel at (2,66,0): head at 66.3 hits lintel.
        SimWorld offSlabBlocked = new SimWorld().fill(0, 63, 0, 3, 63, 0, NavWorld.SOLID)
            .set(1, 64, 0, NavWorld.SLAB)
            .set(2, 66, 0, NavWorld.SOLID);
        assertEquals(
            PathSearch.Status.NONE,
            runAll(new PathSearch(offSlabBlocked, 1, 64, 0, Goal.near(3, 64, 0, 0), false, 16000, 3, false, false)));

        SimWorld offSlabClear = new SimWorld().fill(0, 63, 0, 3, 63, 0, NavWorld.SOLID)
            .set(1, 64, 0, NavWorld.SLAB);
        assertEquals(
            PathSearch.Status.FOUND,
            runAll(new PathSearch(offSlabClear, 1, 64, 0, Goal.near(3, 64, 0, 0), false, 16000, 3, false, false)));

        // Full floor at (1,64,0) under a 2-high ceiling at (1,66,0) stepping onto a slab at (2,64,0).
        SimWorld ontoSlabBlocked = new SimWorld().fill(0, 63, 0, 3, 63, 0, NavWorld.SOLID)
            .set(1, 66, 0, NavWorld.SOLID)
            .set(2, 64, 0, NavWorld.SLAB);
        assertEquals(
            PathSearch.Status.NONE,
            runAll(new PathSearch(ontoSlabBlocked, 1, 64, 0, Goal.near(3, 64, 0, 0), false, 16000, 3, false, false)));

        SimWorld ontoSlabClear = new SimWorld().fill(0, 63, 0, 3, 63, 0, NavWorld.SOLID)
            .set(2, 64, 0, NavWorld.SLAB);
        assertEquals(
            PathSearch.Status.FOUND,
            runAll(new PathSearch(ontoSlabClear, 1, 64, 0, Goal.near(3, 64, 0, 0), false, 16000, 3, false, false)));
    }

    private static void assertNoDamagingFalls(SimWorld w, int sx, int sy, int sz, PathSearch search, int limit) {
        double curY = sy + (w.cls(sx, sy, sz) == NavWorld.SLAB ? 0.5 : 0.0);
        for (PathSearch.Step step : search.path()) {
            double nextY = step.y + (w.cls(step.x, step.y, step.z) == NavWorld.SLAB ? 0.5 : 0.0);
            if (PathSearch.leaps(step.move)) {
                double drop = curY - nextY;
                if (drop > 1.0e-6) {
                    assertTrue(drop + Leaps.JUMP_RISE <= Math.max(PathSearch.SAFE_DROP, limit) + 1.0e-6,
                        "jump to (" + step.x + "," + step.y + "," + step.z + ") falls " + (drop + Leaps.JUMP_RISE));
                }
            } else if (step.move == PathSearch.DESCEND && w.cls(step.x, step.y, step.z) != NavWorld.WATER
                && w.cls(step.x, step.y, step.z) != NavWorld.CLIMB) {
                assertTrue(curY - nextY <= limit + 1.0e-6,
                    "step down to (" + step.x + "," + step.y + "," + step.z + ") drops " + (curY - nextY));
            }
            curY = nextY;
        }
    }

    @Test
    void downhillSlopesWalkWithoutJumpingOrDamagingDrops() {
        // Straight 1-in-2 downhill (reverse of SimWorld.hill).
        SimWorld.Scenario up = SimWorld.hill();
        PathSearch straightDown = new PathSearch(up.world, 68, 98, 0, Goal.near(0, 64, 0, 1), false, 16000, PathSearch.SAFE_DROP, true, false)
            .body(true, 1);
        assertEquals(PathSearch.Status.FOUND, runAll(straightDown));
        assertEquals(0L, straightDown.path().stream().filter(s -> PathSearch.leaps(s.move)).count());
        assertNoDamagingFalls(up.world, 68, 98, 0, straightDown, PathSearch.SAFE_DROP);

        // Diagonal 3D hillside sloping down across both X and Z (like walking down a mountain ridge to base).
        SimWorld diag = new SimWorld();
        for (int x = -4; x <= 54; x++) {
            for (int z = -4; z <= 54; z++) {
                int top = 63 + Math.max(0, (x + z) / 3);
                diag.column(x, z, top);
            }
        }
        PathSearch diagDown = new PathSearch(diag, 48, 96, 48, Goal.near(0, 64, 0, 1), false, 16000, PathSearch.SAFE_DROP, true, false)
            .body(true, 1);
        assertEquals(PathSearch.Status.FOUND, runAll(diagDown));
        assertEquals(0L, diagDown.path().stream().filter(s -> PathSearch.leaps(s.move)).count());
        assertNoDamagingFalls(diag, 48, 96, 48, diagDown, PathSearch.SAFE_DROP);

        // Stepped 2-block terraces descending: still walked via DESCEND without leaping.
        SimWorld terraces = new SimWorld();
        for (int x = -2; x <= 30; x++) {
            int top = 83 - (Math.max(0, x) / 3) * 2;
            for (int z = -4; z <= 4; z++) terraces.column(x, z, top);
        }
        PathSearch terraceDown = new PathSearch(terraces, 0, 84, 0, Goal.near(27, 66, 0, 0), false, 16000, PathSearch.SAFE_DROP, true, false)
            .body(true, 1);
        assertEquals(PathSearch.Status.FOUND, runAll(terraceDown));
        assertEquals(0L, terraceDown.path().stream().filter(s -> PathSearch.leaps(s.move)).count());
        assertNoDamagingFalls(terraces, 0, 84, 0, terraceDown, PathSearch.SAFE_DROP);

        // Rough terrain takes zero fall-damage drops at SAFE_DROP.
        SimWorld.Scenario rough = SimWorld.rough();
        PathSearch roughSearch = run(rough);
        assertNoDamagingFalls(rough.world, rough.from[0], rough.from[1], rough.from[2], roughSearch, PathSearch.SAFE_DROP);
    }

    @Test
    void downwardGapJumpsCountJumpRiseAgainstFallDamage() {
        // 2-block void gap (x=1..2 open) from (0,64,0) to (3, landY, 0).
        // 1 block lower (fall = 2.25 <= 3.0): safe at maxDrop=3 and maxDrop=1, refused at maxDrop=0.
        SimWorld downOne = new SimWorld().fill(-2, 63, 0, 0, 63, 0, NavWorld.SOLID).set(3, 62, 0, NavWorld.SOLID);
        assertEquals(PathSearch.Status.FOUND,
            runAll(new PathSearch(downOne, 0, 64, 0, Goal.near(3, 63, 0, 0), false, 16000, 3, false, false).body(true, 1)));
        assertEquals(PathSearch.Status.FOUND,
            runAll(new PathSearch(downOne, 0, 64, 0, Goal.near(3, 63, 0, 0), false, 16000, 1, false, false).body(true, 1)));
        assertEquals(PathSearch.Status.NONE,
            runAll(new PathSearch(downOne, 0, 64, 0, Goal.near(3, 63, 0, 0), false, 16000, 0, false, false).body(true, 1)));

        // 1.5 blocks lower onto a slab (fall = 2.75 <= 3.0): safe at maxDrop=3.
        SimWorld downOneHalf = new SimWorld().fill(-2, 63, 0, 0, 63, 0, NavWorld.SOLID).set(3, 62, 0, NavWorld.SLAB);
        assertEquals(PathSearch.Status.FOUND,
            runAll(new PathSearch(downOneHalf, 0, 64, 0, Goal.near(3, 62, 0, 0), false, 16000, 3, false, false).body(true, 1)));

        // 2 blocks lower onto full block (fall = 3.25 > 3.0 -> 1 fall damage): refused at maxDrop=3, allowed at maxDrop=4.
        SimWorld downTwo = new SimWorld().fill(-2, 63, 0, 0, 63, 0, NavWorld.SOLID).set(3, 61, 0, NavWorld.SOLID);
        PathSearch safeTwo = new PathSearch(downTwo, 0, 64, 0, Goal.near(3, 62, 0, 0), false, 16000, 3, false, false).body(true, 1);
        assertEquals(PathSearch.Status.NONE, runAll(safeTwo));
        assertTrue(safeTwo.closest().contains("falls 3.25 blocks from the top of the jump, past maxDrop=3"), safeTwo.closest());
        assertEquals(PathSearch.Status.FOUND,
            runAll(new PathSearch(downTwo, 0, 64, 0, Goal.near(3, 62, 0, 0), false, 16000, 4, false, false).body(true, 1)));

        // 3 blocks lower onto full block (fall = 4.25 > 4.0 -> 2 fall damage): refused at maxDrop=4, allowed at maxDrop=5.
        SimWorld downThree = new SimWorld().fill(-2, 63, 0, 0, 63, 0, NavWorld.SOLID).set(3, 60, 0, NavWorld.SOLID);
        assertEquals(PathSearch.Status.NONE,
            runAll(new PathSearch(downThree, 0, 64, 0, Goal.near(3, 61, 0, 0), false, 16000, 4, false, false).body(true, 1)));
        assertEquals(PathSearch.Status.FOUND,
            runAll(new PathSearch(downThree, 0, 64, 0, Goal.near(3, 61, 0, 0), false, 16000, 5, false, false).body(true, 1)));

        // Level slab-to-slab jump works at maxDrop=0; stepping off a slab 3.5 blocks down to a full block is refused at maxDrop=3.
        SimWorld slabLevel = new SimWorld().set(0, 64, 0, NavWorld.SLAB).set(2, 64, 0, NavWorld.SLAB);
        assertEquals(PathSearch.Status.FOUND,
            runAll(new PathSearch(slabLevel, 0, 64, 0, Goal.near(2, 64, 0, 0), false, 16000, 0, false, false).body(true, 1)));

        SimWorld slabDrop = new SimWorld().set(0, 64, 0, NavWorld.SLAB).set(1, 60, 0, NavWorld.SOLID);
        assertEquals(PathSearch.Status.NONE,
            runAll(new PathSearch(slabDrop, 0, 64, 0, Goal.near(1, 61, 0, 0), false, 16000, 3, false, false)));
    }

    @Test
    void ditchesCreeksAndCornerGapsStillLeap() {
        // 2-wide deep creek (water at x=1..2, y=61..62) with lower bank at (3, 63, 0): leaps dry across the creek.
        SimWorld creek = new SimWorld()
            .fill(-1, 63, 0, 0, 63, 0, NavWorld.SOLID)
            .fill(1, 60, 0, 2, 60, 0, NavWorld.SOLID).fill(1, 61, 0, 2, 62, 0, NavWorld.WATER)
            .set(3, 62, 0, NavWorld.SOLID);
        PathSearch overCreek = new PathSearch(creek, 0, 64, 0, Goal.near(3, 63, 0, 0), false, 16000, 3, false, false).body(true, 1);
        assertEquals(PathSearch.Status.FOUND, runAll(overCreek));
        assertTrue(overCreek.path().stream().anyMatch(s -> PathSearch.leaps(s.move)));

        // 2-block-deep dry trench (x=1..2 at feet y=62) between (0,64,0) and (3,64,0): cannot climb +2 out, leaps across.
        SimWorld trench = new SimWorld()
            .fill(-1, 63, 0, 0, 63, 0, NavWorld.SOLID)
            .fill(1, 61, 0, 2, 61, 0, NavWorld.SOLID)
            .set(3, 63, 0, NavWorld.SOLID);
        PathSearch overTrench = new PathSearch(trench, 0, 64, 0, Goal.near(3, 64, 0, 0), false, 16000, 3, false, false).body(true, 1);
        assertEquals(PathSearch.Status.FOUND, runAll(overTrench));
        assertEquals(1L, overTrench.path().stream().filter(s -> PathSearch.leaps(s.move)).count());

        // Checkerboard islands touching only at corners: (0,0), (1,1), (2,2) have floor, cardinal neighbours are void.
        SimWorld corners = new SimWorld()
            .set(0, 63, 0, NavWorld.SOLID)
            .set(1, 63, 1, NavWorld.SOLID)
            .set(2, 63, 2, NavWorld.SOLID);
        PathSearch diagJump = new PathSearch(corners, 0, 64, 0, Goal.near(2, 64, 2, 0), false, 16000, 3, false, false).body(true, 1);
        assertEquals(PathSearch.Status.FOUND, runAll(diagJump));
        assertEquals(1L, diagJump.path().stream().filter(s -> PathSearch.leaps(s.move)).count());
    }
}
