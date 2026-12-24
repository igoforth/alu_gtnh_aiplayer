package alu.aiplayer.nav;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

import org.junit.jupiter.api.Test;

class LeapsTest {

    private static Leaps.Jump straight(int gap, double rise, boolean canRun, int behind) {
        Leaps.Offset o = Leaps.offset(gap + 1, 0);
        return o == null ? null : Leaps.jump(o, rise, canRun, behind, 1);
    }

    private static boolean passesOver(Leaps.Offset o, int cx, int cz) {
        for (int[] c : o.over) if (c[0] == cx && c[1] == cz) return true;
        return false;
    }

    @Test
    void aLevelJumpCrossesThreeCellsAndNotFourWhichIsOnlyMadeFromAnExactStart() {
        assertNotNull(straight(3, 0, true, 0));
        // Four cells are crossed with a run from one start and missed from a tenth of a block off it: not planned.
        assertNull(straight(4, 0, true, 2));
        assertNull(straight(5, 0, true, 2));
    }

    @Test
    void ontoAFloorOneHigherItCrossesTwoCellsAndNeverGoesUpTwo() {
        assertNotNull(straight(2, 1, true, 0));
        assertNull(straight(3, 1, true, 2));
        assertNull(straight(1, 2, true, 2));
    }

    @Test
    void aJumpToALowerFloorGoesFurther() {
        assertNull(straight(4, 0, true, 2));
        assertNotNull(straight(4, -1, true, 0));
        assertNotNull(straight(5, -6, true, 0));
        assertNull(straight(5, -1, true, 2));
    }

    @Test
    void aBodyThatCannotRunMakesOnlyTheShortJumps() {
        Leaps.Jump one = straight(1, 0, false, 2);
        assertNotNull(one);
        assertFalse(one.run);
        assertNotNull(straight(2, 0, false, 2));
        assertNull(straight(3, 0, false, 2));
        assertNull(straight(2, 1, false, 2));
        // A slowed body that can still run crosses less than one at its usual pace.
        Leaps.Offset three = Leaps.offset(4, 0);
        Leaps.Jump slowed = Leaps.jump(three, 0, true, 0, 0.7);
        assertTrue(slowed == null || slowed.spare < Leaps.jump(three, 0, true, 0, 1).spare);
    }

    @Test
    void aShortJumpIsWalkedSoThatItDoesNotRunIntoTheSideOfAHigherFloor() {
        Leaps.Jump up = straight(1, 1, true, 2);
        assertNotNull(up);
        assertFalse(up.run);
        assertEquals(0, up.back);
        // Two cells on the level are walked where there is height to spare, and run under a low ceiling's margin.
        assertTrue(straight(2, 0, true, 0).spare >= 0.45);
    }

    @Test
    void halfABlockOfHeightCountsForSlabs() {
        // Onto a slab is half a block up: three cells are still crossed at a run, with less to spare than on the
        // level, and a block and a half is too high.
        assertNotNull(straight(3, 0.5, true, 2));
        assertTrue(straight(3, 0.5, true, 2).spare < straight(3, 0, true, 2).spare);
        assertNull(straight(1, 1.5, true, 2));
    }

    @Test
    void aJumpAtAnAngleIsPlannedAlongItsOwnLine() {
        assertNotNull(Leaps.offset(2, -3));
        assertNotNull(Leaps.jump(Leaps.offset(2, -3), 0, true, 0, 1));
        assertNotNull(Leaps.jump(Leaps.offset(2, -2), 1, true, 0, 1));
        assertNull(Leaps.offset(1, 1));
        assertNull(Leaps.offset(6, 6));
    }

    @Test
    void theBodyPassesOverTheCellsBetweenAndThoseItsWidthReachesBesideTheLine() {
        Leaps.Offset straight = Leaps.offset(3, 0);
        assertEquals(2, straight.over.length);
        assertTrue(passesOver(straight, 1, 0) && passesOver(straight, 2, 0));
        Leaps.Offset angled = Leaps.offset(2, 2);
        assertTrue(passesOver(angled, 1, 1));
        assertTrue(passesOver(angled, 1, 0) && passesOver(angled, 0, 1));
        assertFalse(passesOver(angled, 2, 0));
    }

    @Test
    void theHalfOfACellSaysWhichFloorItIsNearer() {
        Leaps.Offset o = Leaps.offset(4, 0);
        for (int[] c : o.over) assertEquals(c[0] >= 3 ? 1 : 0, c[2], "cell " + c[0]);
    }

    @Test
    void aJumpIsInTheAirLongerTheFurtherDownItLands() {
        assertTrue(straight(2, 1, true, 0).airTicks < straight(2, 0, true, 0).airTicks);
        assertTrue(straight(2, -5, true, 0).airTicks > straight(2, -1, true, 0).airTicks);
    }

    @Test
    void aBodyStandsOnABlockUntilItsMiddleIsEightTenthsPastTheBlocksMiddle() {
        assertEquals(0.8, straight(3, 0, true, 0).last, 1e-9);
        assertEquals(0.8 * Math.sqrt(2), Leaps.jump(Leaps.offset(2, 2), 0, true, 0, 1).last, 1e-9);
    }

    @Test
    void howFarAJumpClearsTheEdgeIsWhatDecidesWhetherItIsPlanned() {
        Leaps.Offset three = Leaps.offset(4, 0), five = Leaps.offset(6, 0);
        assertTrue(Leaps.clears(three, 0, true, 1, Leaps.Ground.flat(three, 0)) >= 0);
        // Five open blocks on the level: no way of making it comes down on the other floor.
        assertNull(Leaps.jump(five, 0, true, 2, 1));
        assertTrue(Leaps.clears(five, 0, true, 1, Leaps.Ground.flat(five, 2)) < 0);
    }

    /** The upper step of a stair with its low step toward the jump, and whole blocks level with its top behind. */
    private static Leaps.Ground stairTop(int behind) {
        return Leaps.Ground.of(behind, new double[] { -0.8, 0.3, 0 }, new double[] { -0.3, 0.8, -0.5 }, new double[] { -behind - 0.8, -0.2, 0 });
    }

    @Test
    void fromAStairsUpperStepTheJumpLeavesWhereThatStepEndsAndReachesLess() {
        Leaps.Offset two = Leaps.offset(3, 0), three = Leaps.offset(4, 0);
        Leaps.Jump whole = Leaps.jump(two, 0, true, 2, 1), part = Leaps.jump(two, 0, true, 1, stairTop(2));
        assertNotNull(whole);
        assertNotNull(part);
        // At a run the low step is too short to come down on before its end: the jump leaves from the top's end.
        assertEquals(0.3, part.last, 1e-9);
        assertFalse(part.level);
        assertTrue(part.spare < whole.spare);
        // Three across needs the run that floor behind the stair gives.
        assertNull(Leaps.jump(three, 0, true, 1, stairTop(0)));
        Leaps.Jump run = Leaps.jump(three, 0, true, 1, stairTop(1));
        assertNotNull(run);
        assertEquals(1, run.back);
    }

    @Test
    void aRunDownAFlightOfStairsIsWorkedOutStepByStep() {
        // Stage 2-1's last gap: two stairs coming down toward the jump, a whole block behind them a block up, three
        // open blocks to a floor level with the last stair's upper step.
        Leaps.Ground flight = Leaps.Ground.of(2,
            new double[] { -0.8, 0.3, 0 }, new double[] { -0.3, 0.8, -0.5 },
            new double[] { -1.8, -0.7, 1 }, new double[] { -1.3, -0.2, 0.5 },
            new double[] { -2.8, -1.2, 1 });
        Leaps.Offset three = Leaps.offset(4, 0);
        Leaps.Jump down = Leaps.jump(three, 0, true, 1, flight);
        assertNotNull(down);
        // From the stair above, at a run, down half a block at a time.
        assertEquals(1, down.back);
        assertTrue(down.run);
        // The stair alone, with nothing behind it to come over, is not enough for three across.
        assertNull(Leaps.jump(three, 0, true, 1, Leaps.Ground.of(0, new double[] { -0.8, 0.3, 0 }, new double[] { -0.3, 0.8, -0.5 })));
        // A whole block down in the run-up ends it: the body does not go on over that at a run.
        Leaps.Ground ledge = Leaps.Ground.of(1, new double[] { -0.8, 0.8, 0 }, new double[] { -1.8, -0.2, 1 });
        assertEquals(0, Leaps.jump(three, 0, true, 1, ledge).back);
        // A step up of a whole block in the run-up is a wall: from behind it no jump starts.
        Leaps.Ground wall = Leaps.Ground.of(1, new double[] { -0.8, 0.8, 0 }, new double[] { -1.8, -0.2, -1 });
        assertEquals(0, Leaps.jump(three, 0, true, 1, wall).back);
    }

}
