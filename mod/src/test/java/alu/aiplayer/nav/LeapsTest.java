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

    /** Whether a level jump along this line, from standing, comes over this cell. */
    private static boolean passesOver(Leaps.Offset o, int cx, int cz) {
        return Leaps.jump(o, 0, true, 0, 1).sweep.over(cell(o, cx, cz));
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
        assertTrue(passesOver(straight, 0, 0) && passesOver(straight, 3, 0));
        assertFalse(passesOver(straight, 1, 1) || passesOver(straight, 2, -1));
        assertTrue(passesOver(straight, 1, 0) && passesOver(straight, 2, 0));
        Leaps.Offset angled = Leaps.offset(2, 2);
        assertTrue(passesOver(angled, 1, 1));
        assertTrue(passesOver(angled, 1, 0) && passesOver(angled, 0, 1));
        assertFalse(passesOver(angled, 2, 0));
    }

    private static int cell(Leaps.Offset o, int cx, int cz) {
        for (int i = 0; i < o.cells.length; i++) if (o.cells[i][0] == cx && o.cells[i][1] == cz) return i;
        throw new AssertionError("not come over: " + cx + "," + cz);
    }

    @Test
    void whatHasToBeOpenIsWhereTheBodyIsOverEachCellAndNoMore() {
        // Three across on the level: over the gap the head goes into a fourth cell of height, and the feet never
        // come under the floor.
        Leaps.Offset o = Leaps.offset(4, 0);
        Leaps.Sweep level = Leaps.jump(o, 0, true, 0, 1).sweep;
        assertTrue(level.high[cell(o, 2, 0)] > 3 && level.high[cell(o, 2, 0)] < 3.1);
        for (int i = 0; i < o.cells.length; i++) assertTrue(!level.over(i) || level.low[i] >= 0, "cell " + i);
        // Where it leaves and where it lands it is lower than at the top of the jump.
        assertTrue(level.high[cell(o, 0, 0)] < level.high[cell(o, 2, 0)]);
        assertTrue(level.high[cell(o, 4, 0)] < level.high[cell(o, 2, 0)]);
        // To a floor a block down through a window two high: over the cell it lands in, the head is under the
        // third cell above that floor only if the jump comes in low enough. The sweep says how high it is there.
        Leaps.Sweep down = Leaps.jump(o, -1, true, 0, 1).sweep;
        assertEquals(-1, down.low[cell(o, 4, 0)], 1e-9);
        assertTrue(down.low[cell(o, 3, 0)] < 0);
        assertTrue(down.low[cell(o, 1, 0)] >= 0);
        // It comes in over the cell it lands in with its head still in the third cell above the floor it left.
        assertTrue(down.high[cell(o, 4, 0)] > 2 && down.high[cell(o, 4, 0)] < 3);
        // One across to the side and three along: the cells beside the line are come over only where the body is.
        Leaps.Offset slant = Leaps.offset(3, 3);
        Leaps.Sweep s = Leaps.jump(slant, 0, true, 0, 1).sweep;
        // Right by the floor it leaves it is not yet high: three cells of height do there, where the middle of the
        // jump takes four.
        assertTrue(s.high[cell(slant, 0, 1)] < 3);
        assertTrue(s.high[cell(slant, 1, 1)] > 3 || s.high[cell(slant, 2, 2)] > 3);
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

    @Test
    void aJumpMadeOnFromTheOneBeforeKeepsItsSpeedAndReachesFurther() {
        Leaps.Offset three = Leaps.offset(4, 0);
        Leaps.Jump before = Leaps.jump(three, 0, true, 0, 1);
        Leaps.Ground floor = Leaps.Ground.flat(three, 0);
        // Three across again: on from the first it comes down further onto the other floor than from standing.
        Leaps.Jump on = Leaps.chain(three, 0, 1, floor, before, three);
        assertNotNull(on);
        assertTrue(on.chained);
        assertTrue(on.spare > Leaps.jump(three, 0, true, 2, 1).spare);
        // Three across and one up is out of reach from a run of two blocks, and reached on from a jump.
        assertNull(Leaps.jump(three, 1, true, 2, 1));
        assertNotNull(Leaps.chain(three, 1, 1, floor, before, three));
        // A third jump is made on from the second in the same way.
        assertNotNull(Leaps.chain(three, 0, 1, floor, on, three));
        // Four across on the level stays out of reach after one jump.
        Leaps.Offset four = Leaps.offset(5, 0);
        assertNull(Leaps.chain(four, 0, 1, Leaps.Ground.flat(four, 0), before, three));
        // Nothing is made on from a jump at a walk, or from one that with forward held comes down past its floor.
        assertNull(Leaps.chain(three, 0, 1, floor, Leaps.jump(Leaps.offset(2, 0), 0, false, 0, 1), Leaps.offset(2, 0)));
        Leaps.Offset two = Leaps.offset(3, 0);
        assertNull(Leaps.chain(three, 0, 1, floor, Leaps.jump(two, 0, true, 0, 1), two));
    }
    @Test
    void aBodyAlreadyRunningAtAJumpGoesStraightOnWhereThatLands() {
        Leaps.Offset three = Leaps.offset(4, 0);
        Leaps.Ground floor = Leaps.Ground.flat(three, 2);
        Leaps.Jump jump = Leaps.jump(three, 0, true, 2, 1);
        // At a run, a block and a half short of the edge: it lands, with no stop to line up.
        assertTrue(Leaps.carries(three, 0, 1, floor, jump, -0.7, 0, 0.15, 0) >= 0);
        // Past where the jump leaves from there is no going on.
        assertTrue(Leaps.carries(three, 0, 1, floor, jump, 0.9, 0, 0.15, 0) < 0);
        // Over a stair's upper step the jump planned with a block of run is also made by a body that comes running.
        Leaps.Jump stair = Leaps.jump(three, 0, true, 1, stairTop(1));
        assertNotNull(stair);
        assertTrue(Leaps.carries(three, 0, 1, stairTop(1), stair, -0.6, 0, 0.15, 0) >= 0);
        // Barely moving and right at the edge, it does not: that body lines up and takes its run.
        assertTrue(Leaps.carries(three, 0, 1, stairTop(1), stair, 0.25, 0, 0.0, 0) < 0);
    }
    @Test
    void speedIsCarriedThroughATurnFromOneJumpIntoTheNext() {
        // A zigzag: four along and one to the right, then four along and one to the left.
        Leaps.Offset right = Leaps.offset(1, 4), left = Leaps.offset(-1, 4);
        Leaps.Jump before = Leaps.jump(right, 0, true, 0, 1);
        Leaps.Jump on = Leaps.chain(left, 0, 1, Leaps.Ground.flat(left, 0), before, right);
        assertNotNull(on);
        assertTrue(on.chained);
        // Further than the same jump from standing, and less far than with no turn in it.
        assertTrue(on.spare > Leaps.jump(left, 0, true, 0, 1).spare);
        assertTrue(on.spare < Leaps.chain(right, 0, 1, Leaps.Ground.flat(right, 0), before, right).spare);
        // Through a right angle it still comes down on the other floor.
        Leaps.Offset ahead = Leaps.offset(4, 0), aside = Leaps.offset(0, 4);
        assertNotNull(Leaps.chain(aside, 0, 1, Leaps.Ground.flat(aside, 0), Leaps.jump(ahead, 0, true, 0, 1), ahead));
        // The body is over other cells in a jump it turns into than in the same jump made along its line.
        Leaps.Sweep turned = on.sweep, straight = Leaps.jump(left, 0, true, 0, 1).sweep;
        int differ = 0;
        for (int i = 0; i < left.cells.length; i++) if (turned.over(i) != straight.over(i)) differ++;
        assertTrue(differ > 0);
    }

    @Test
    void aBodyRunningAcrossAnIslandTurnsIntoAJumpThatLiesAnotherWay() {
        // Running along +x at a run, into a jump three along and three to the side: it goes straight on.
        Leaps.Offset o = Leaps.offset(3, 3);
        Leaps.Jump jump = Leaps.jump(o, 0, true, 0, 1);
        double speed = 0.153 * o.ux, drift = -0.153 * o.uz;
        assertTrue(Leaps.carries(o, 0, 1, Leaps.Ground.flat(o, 1), jump, 0, 0, speed, drift) >= 0);
        // Carried off the side of the floor it runs on before it has turned, it does not.
        assertTrue(Leaps.carries(o, 0, 1, Leaps.Ground.flat(o, 1), jump, 0, 0.7, 0, 0.3) < 0);
    }
    @Test
    void whatLiesPastTheMiddleOfTheCellItLandsInIsNotInTheWayOfAJump() {
        // Three across to a floor half a block down: worked out with forward held, the body comes down past the
        // middle of that floor. The cell behind it, where an island's stairs go on up, is not come over.
        Leaps.Offset o = Leaps.offset(4, 0);
        Leaps.Jump jump = Leaps.jump(o, -0.5, true, 0, 1);
        assertTrue(jump.spare > 0.8);
        assertFalse(jump.sweep.over(cell(o, 5, 0)));
        assertTrue(jump.sweep.over(cell(o, 4, 0)));
    }
}
