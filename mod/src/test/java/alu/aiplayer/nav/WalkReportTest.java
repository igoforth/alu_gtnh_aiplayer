package alu.aiplayer.nav;

import static alu.aiplayer.Checks.number;
import static alu.aiplayer.Checks.text;
import static alu.aiplayer.Checks.yes;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import org.junit.jupiter.api.Test;

import com.google.gson.JsonObject;

class WalkReportTest {

    @Test
    void aWalkThatWasNeverBlockedSaysOnlyWhereItStoppedAndThatNothingMovedIt() {
        WalkReport r = new WalkReport();
        assertEquals(
            "stopped at (10,64,-3); the server did not move the bot during this walk",
            r.sentence(10, 64, -3, false, false));
        JsonObject o = r.toJson(10, 64, -3, false, false);
        assertEquals("{\"at\":{\"x\":10,\"y\":64,\"z\":-3},\"blockedTimes\":0,\"serverMoves\":0}", o.toString());
    }

    @Test
    void theLastBlockedStepIsNamedWithTheCellAndBlockInItsWay() {
        WalkReport r = new WalkReport();
        r.blocked("walk", 1, 60, 1, "timed out", null, null);
        r.blocked("step up", 185, 64, -644, "this walk may not dig what is in the way", new int[] { 185, 65, -644 },
            "minecraft:stone/0");
        assertEquals(2, r.blockedTimes());
        assertEquals(
            "stopped at (184,63,-644); last blocked step: step up to (185,64,-644), this walk may not dig what is in"
                + " the way at (185,65,-644) (minecraft:stone/0); steps blocked on this walk: 2; the server did not"
                + " move the bot during this walk",
            r.sentence(184, 63, -644, false, false));
        JsonObject b = r.toJson(184, 63, -644, false, false)
            .getAsJsonObject("blocked");
        assertEquals("step up", text(b, "move"));
        assertEquals(185, number(b, "x"));
        assertEquals(65, number(b.getAsJsonObject("by"), "y"));
        assertEquals("minecraft:stone/0", text(b.getAsJsonObject("by"), "block"));
    }

    @Test
    void aStepThatOnlyTimedOutNamesNoCell() {
        WalkReport r = new WalkReport();
        r.blocked("walk", 220, 60, -626, "not completed within 50 ticks", null, "minecraft:water/3");
        JsonObject o = r.toJson(221, 60, -626, true, true);
        assertFalse(o.getAsJsonObject("blocked").has("by"));
        assertTrue(yes(o, "inWater"));
        assertTrue(yes(o, "waterFlows"));
        assertEquals(
            "stopped at (221,60,-626) in flowing water, which pushes the bot; last blocked step: walk to"
                + " (220,60,-626), not completed within 50 ticks; steps blocked on this walk: 1; the server did not"
                + " move the bot during this walk",
            r.sentence(221, 60, -626, true, true));
    }

    @Test
    void stillWaterIsNotCalledACurrent() {
        WalkReport r = new WalkReport();
        assertEquals(
            "stopped at (0,62,0) in water; the server did not move the bot during this walk",
            r.sentence(0, 62, 0, true, false));
        assertFalse(yes(r.toJson(0, 62, 0, true, false), "waterFlows"));
    }

    @Test
    void movesByTheServerAreCountedAndTheLastOneIsGiven() {
        WalkReport r = new WalkReport();
        r.movedByServer(200, 70, -600, 100, 64, 100);
        r.movedByServer(230, 66, -620, 218, 60, -626);
        assertEquals(2, r.serverMoves());
        assertEquals(
            "stopped at (218,60,-626); the server moved the bot 2 times during this walk, last from (230,66,-620)"
                + " to (218,60,-626)",
            r.sentence(218, 60, -626, false, false));
        JsonObject m = r.toJson(218, 60, -626, false, false)
            .getAsJsonObject("lastServerMove");
        assertEquals(230, number(m.getAsJsonObject("from"), "x"));
        assertEquals(-626, number(m.getAsJsonObject("to"), "z"));
    }
}
