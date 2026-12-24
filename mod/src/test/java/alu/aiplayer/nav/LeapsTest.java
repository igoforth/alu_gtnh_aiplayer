package alu.aiplayer.nav;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

import org.junit.jupiter.api.Test;

class LeapsTest {

    private static Leaps.Offset offset(int dx, int dz) {
        for (Leaps.Offset o : Leaps.OFFSETS) if (o.dx == dx && o.dz == dz) return o;
        return null;
    }

    private static boolean passesOver(Leaps.Offset o, int cx, int cz) {
        for (int[] c : o.over) if (c[0] == cx && c[1] == cz) return true;
        return false;
    }

    @Test
    void aStraightJumpCrossesUpToThreeCellsLevelAndTwoOntoAFloorOneHigher() {
        assertTrue(Leaps.within(offset(4, 0), 0));
        assertNull(offset(6, 0));
        assertTrue(Leaps.within(offset(3, 0), 1));
        assertFalse(Leaps.within(offset(4, 0), 1));
        assertFalse(Leaps.within(offset(2, 0), 2));
        assertTrue(Leaps.within(offset(2, 0), -6));
    }

    @Test
    void aJumpAtAnAngleCountsTheOpenDistanceBetweenTheNearestEdges() {
        Leaps.Offset o = offset(2, -3);
        assertNotNull(o);
        assertEquals(Math.hypot(1, 2), o.edge, 1e-9);
        assertTrue(Leaps.within(o, 0));
        assertFalse(Leaps.within(o, 1));
        assertNull(offset(1, 1));
    }

    @Test
    void theBodyPassesOverTheCellsBetweenAndThoseItsWidthReachesBesideTheLine() {
        Leaps.Offset straight = offset(3, 0);
        assertEquals(2, straight.over.length);
        assertTrue(passesOver(straight, 1, 0) && passesOver(straight, 2, 0));
        Leaps.Offset angled = offset(2, 2);
        assertTrue(passesOver(angled, 1, 1));
        // A body 0.6 wide on the diagonal passes over the two cells beside the middle one.
        assertTrue(passesOver(angled, 1, 0) && passesOver(angled, 0, 1));
        assertFalse(passesOver(angled, 2, 0));
    }

    @Test
    void theHalfOfACellSaysWhichFloorItIsNearer() {
        Leaps.Offset o = offset(4, 0);
        for (int[] c : o.over) assertEquals(c[0] >= 3 ? 1 : 0, c[2], "cell " + c[0]);
    }

    @Test
    void aJumpIsInTheAirLongerTheFurtherDownItLands() {
        assertEquals(12, Leaps.airTicks(0));
        assertTrue(Leaps.airTicks(1) < 12 && Leaps.airTicks(1) >= 7);
        assertTrue(Leaps.airTicks(-5) > Leaps.airTicks(-1));
    }

    @Test
    void theJumpIsMadeJustBeforeTheLineLeavesTheFloor() {
        assertEquals(0.4, Leaps.takeOff(3, 0), 1e-9);
        assertEquals(0.5 * Math.sqrt(2) - 0.1, Leaps.takeOff(2, 2), 1e-9);
    }

    @Test
    void onlyTheLongJumpsAreRunAtAndOnlyTheLongestFromFurtherBack() {
        assertFalse(Leaps.runs(2, 0, 0));
        assertTrue(Leaps.runs(3, 0, 0));
        assertFalse(Leaps.runs(2, 2, 0));
        assertTrue(Leaps.runs(2, 2, 1));
        assertFalse(Leaps.needsRunUp(offset(3, 0), 0));
        assertTrue(Leaps.needsRunUp(offset(4, 0), 0));
        assertTrue(Leaps.needsRunUp(offset(3, 0), 1));
    }
}
