package alu.aiplayer.queue;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.util.Arrays;
import java.util.Collections;

import org.junit.jupiter.api.Test;

import com.google.gson.JsonObject;

import alu.aiplayer.queue.BlockQueue.Ended;
import alu.aiplayer.queue.BlockQueue.Key;
import alu.aiplayer.queue.BlockQueue.Turn;

class BlockQueueTest {

    private static final Key CHEST = new Key(0, 10, 64, 10);
    private static final Key MACHINE = new Key(0, 20, 64, 20);

    private final BlockQueue q = new BlockQueue();

    private static String holder(JsonObject view) {
        JsonObject h = view.getAsJsonObject("holder");
        return h.has("bot") ? h.get("bot").getAsString() : "player " + h.get("player").getAsString();
    }

    private static String waiting(JsonObject view, int i) {
        return view.getAsJsonArray("waiting").get(i).getAsJsonObject().get("bot").getAsString();
    }

    @Test
    void theFirstToComeHoldsTheBlockAndTheRestWaitInTheOrderTheyCame() {
        assertEquals(Turn.MINE, q.ask(CHEST, "Alpha", "task", 0));
        assertEquals(Turn.WAIT, q.ask(CHEST, "Beta", "task", 1));
        assertEquals(Turn.WAIT, q.ask(CHEST, "Gamma", "screen", 2));
        // Asking again changes nobody's place.
        assertEquals(Turn.WAIT, q.ask(CHEST, "Gamma", "screen", 3));
        assertEquals(Turn.WAIT, q.ask(CHEST, "Beta", "task", 3));
        JsonObject view = q.view(CHEST, 3);
        assertEquals("Alpha", holder(view));
        assertEquals("task", view.getAsJsonObject("holder").get("how").getAsString());
        assertEquals("Beta", waiting(view, 0));
        assertEquals("Gamma", waiting(view, 1));
        assertEquals(0, q.place(CHEST, "Alpha"));
        assertEquals(1, q.place(CHEST, "Beta"));
        assertEquals(2, q.place(CHEST, "Gamma"));
        assertFalse(q.free(CHEST, "Beta", 3));
        assertTrue(q.free(CHEST, "Alpha", 3));
    }

    @Test
    void leavingHandsTheBlockToTheNextInLine() {
        q.ask(CHEST, "Alpha", "screen", 0);
        q.ask(CHEST, "Beta", "task", 1);
        q.ask(CHEST, "Gamma", "task", 2);
        q.leave(CHEST, "Alpha");
        // Gamma came later: it still waits behind Beta.
        assertEquals(Turn.WAIT, q.ask(CHEST, "Gamma", "task", 3));
        assertEquals(Turn.MINE, q.ask(CHEST, "Beta", "task", 3));
        q.leave(CHEST, "Beta");
        assertEquals(Turn.MINE, q.ask(CHEST, "Gamma", "task", 4));
        q.leave(CHEST, "Gamma");
        assertNull(q.view(CHEST, 5));
        assertTrue(q.free(CHEST, "Delta", 5));
    }

    @Test
    void aWaitingBotThatStopsAskingLosesItsPlace() {
        q.ask(CHEST, "Alpha", "task", 0);
        q.ask(CHEST, "Beta", "task", 0);
        q.ask(CHEST, "Gamma", "task", 0);
        // Gamma keeps asking, Beta does not.
        long later = BlockQueue.ASK_EVERY + 1;
        assertEquals(Turn.WAIT, q.ask(CHEST, "Gamma", "task", later));
        assertEquals(1, q.place(CHEST, "Gamma"));
        assertEquals(0, q.place(CHEST, "Beta"));
        // The holder does not have to ask to keep the block.
        assertEquals("Alpha", holder(q.view(CHEST, later + 1000)));
    }

    @Test
    void aTaskThatEndsGivesUpItsBlocksAndItsWaitingButNotAScreenTheBotHasOpen() {
        q.ask(CHEST, "Alpha", "screen", 0);
        q.ask(MACHINE, "Alpha", "task", 0);
        q.ask(MACHINE, "Beta", "task", 0);
        q.ask(CHEST, "Beta", "task", 0);
        q.leaveAll("Alpha", "task");
        assertEquals("Alpha", holder(q.view(CHEST, 1)));
        assertEquals(Turn.MINE, q.ask(MACHINE, "Beta", "task", 1));
        q.leaveAll("Beta", "task");
        assertNull(q.view(MACHINE, 2));
        assertFalse(q.view(CHEST, 2).has("waiting"));
    }

    @Test
    void aBotThatIsGoneHoldsAndWaitsForNothing() {
        q.ask(CHEST, "Alpha", "task", 0);
        q.ask(MACHINE, "Alpha", "task", 0);
        q.run(MACHINE, "Alpha", 0);
        q.ask(CHEST, "Beta", "task", 0);
        q.ask(MACHINE, "Beta", "task", 0);
        q.drop("Alpha");
        assertEquals(Turn.MINE, q.ask(CHEST, "Beta", "task", 1));
        assertEquals(Turn.MINE, q.ask(MACHINE, "Beta", "task", 1));
        q.drop("Beta");
        assertNull(q.view(CHEST, 2));
        assertNull(q.view(MACHINE, 2));
    }

    @Test
    void aBatchLeftInAMachineKeepsItUntilItsProductsAreOut() {
        q.ask(MACHINE, "Alpha", "task", 0);
        assertTrue(q.run(MACHINE, "Alpha", 0));
        q.leave(MACHINE, "Alpha");
        JsonObject view = q.view(MACHINE, 10);
        assertEquals("Alpha", holder(view));
        assertEquals("batch", view.getAsJsonObject("holder").get("how").getAsString());
        assertEquals(Turn.WAIT, q.ask(MACHINE, "Beta", "task", 10));
        assertEquals(Collections.singletonList(MACHINE), q.watched());
        // It works, then stops with its products in it: still Alpha's.
        assertNull(q.observe(MACHINE, true, true, 20));
        assertNull(q.observe(MACHINE, false, true, 600));
        assertNull(q.observe(MACHINE, false, true, 600 + BlockQueue.SETTLE));
        assertEquals(Turn.WAIT, q.ask(MACHINE, "Beta", "task", 600 + BlockQueue.SETTLE));
        // Alpha comes back and takes them out: the machine is the next one's as soon as it leaves.
        assertEquals(Turn.MINE, q.ask(MACHINE, "Alpha", "task", 800));
        q.collected(MACHINE);
        q.leave(MACHINE, "Alpha");
        assertEquals(Turn.MINE, q.ask(MACHINE, "Beta", "task", 801));
        assertTrue(q.watched().isEmpty());
    }

    @Test
    void aMachineWhoseOutputEmptiesByItselfIsFreeWithNobodyCollecting() {
        q.ask(MACHINE, "Alpha", "task", 0);
        q.run(MACHINE, "Alpha", 0);
        q.leave(MACHINE, "Alpha");
        assertNull(q.observe(MACHINE, true, true, 100));
        // Between two rounds it stands still for a moment with nothing in its output: not over yet.
        assertNull(q.observe(MACHINE, false, false, 200));
        assertNull(q.observe(MACHINE, true, false, 220));
        assertNull(q.observe(MACHINE, false, false, 400));
        assertEquals(Ended.EMPTIED, q.observe(MACHINE, false, false, 400 + BlockQueue.SETTLE));
        assertNull(q.view(MACHINE, 600));
        assertTrue(q.free(MACHINE, "Beta", 600));
    }

    @Test
    void productsLeftUntouchedLapseTheClaimAndTheNextIsToldWhoseTheyAre() {
        q.ask(MACHINE, "Alpha", "task", 0);
        q.run(MACHINE, "Alpha", 0);
        q.leave(MACHINE, "Alpha");
        q.ask(MACHINE, "Beta", "task", 0);
        // A batch of 30 seconds: the floor of two minutes applies.
        long done = 600;
        assertNull(q.observe(MACHINE, true, true, 300));
        assertNull(q.observe(MACHINE, false, true, done));
        long grace = BlockQueue.lapseAfter(done);
        assertEquals(BlockQueue.LAPSE_FLOOR, grace);
        q.ask(MACHINE, "Beta", "task", done + grace - 20);
        assertNull(q.observe(MACHINE, false, true, done + grace - 1));
        assertEquals(Ended.LAPSED, q.observe(MACHINE, false, true, done + grace));
        assertEquals(Turn.MINE, q.ask(MACHINE, "Beta", "task", done + grace));
        JsonObject view = q.view(MACHINE, done + grace + 40);
        assertEquals("Beta", holder(view));
        assertEquals("Alpha", view.getAsJsonObject("lapsed").get("bot").getAsString());
        assertEquals(40, view.getAsJsonObject("lapsed").get("ticks").getAsLong());
        // Once the products are gone, so is the note.
        q.observe(MACHINE, false, false, done + grace + 60);
        assertFalse(q.view(MACHINE, done + grace + 60).has("lapsed"));
    }

    @Test
    void theTimeProductsMaySitGoesByHowLongTheBatchRan() {
        assertEquals(2 * 60 * 20, BlockQueue.lapseAfter(0));
        assertEquals(2 * 60 * 20, BlockQueue.lapseAfter(60 * 20));
        assertEquals(6 * 60 * 20, BlockQueue.lapseAfter(5 * 60 * 20));
        assertEquals(15 * 60 * 20, BlockQueue.lapseAfter(14 * 60 * 20));
        assertEquals(15 * 60 * 20, BlockQueue.lapseAfter(3 * 60 * 60 * 20));
    }

    @Test
    void aClaimDoesNotLapseWhileItsHolderIsAtTheMachine() {
        q.ask(MACHINE, "Alpha", "task", 0);
        q.run(MACHINE, "Alpha", 0);
        assertNull(q.observe(MACHINE, false, true, 100));
        assertNull(q.observe(MACHINE, false, true, 100 + BlockQueue.LAPSE_CEILING + 1));
        assertEquals("Alpha", holder(q.view(MACHINE, 100 + BlockQueue.LAPSE_CEILING + 1)));
        assertTrue(q.view(MACHINE, 0).getAsJsonObject("holder").get("batch").getAsBoolean());
    }

    @Test
    void onlyTheBotWhoseTurnItIsCanLeaveABatch() {
        q.ask(MACHINE, "Alpha", "task", 0);
        q.ask(MACHINE, "Beta", "task", 0);
        assertFalse(q.run(MACHINE, "Beta", 0));
        assertFalse(q.runs(MACHINE, "Beta"));
        assertTrue(q.run(MACHINE, "Alpha", 0));
        assertTrue(q.runs(MACHINE, "Alpha"));
    }

    @Test
    void aPlayerWithTheScreenOpenHoldsTheBlockAndBotsWaitBehind() {
        q.playerOpened(CHEST, "Ian", 0);
        assertEquals(Turn.WAIT, q.ask(CHEST, "Alpha", "task", 5));
        JsonObject view = q.view(CHEST, 5);
        assertEquals("player Ian", holder(view));
        assertEquals("Alpha", waiting(view, 0));
        assertEquals(1, q.place(CHEST, "Alpha"));
        assertFalse(q.free(CHEST, "Alpha", 5));
        q.playerClosed(CHEST, "Ian");
        assertEquals(Turn.MINE, q.ask(CHEST, "Alpha", "task", 6));
    }

    @Test
    void aPlayerOpeningABlockABotHoldsIsNotKeptOutAndTheBotWaitsToOpenItAgain() {
        assertEquals(Turn.MINE, q.ask(MACHINE, "Alpha", "task", 0));
        q.playerOpened(MACHINE, "Ian", 10);
        JsonObject view = q.view(MACHINE, 10);
        // The block is still the bot's; the player is there too.
        assertEquals("Alpha", holder(view));
        assertEquals("Ian", view.getAsJsonArray("players").get(0).getAsString());
        assertEquals(Turn.WAIT, q.ask(MACHINE, "Alpha", "task", 11));
        assertEquals(1, q.place(MACHINE, "Alpha"));
        assertEquals(Turn.WAIT, q.ask(MACHINE, "Beta", "task", 11));
        assertEquals(1, q.place(MACHINE, "Beta"));
        q.playerClosed(MACHINE, "Ian");
        assertEquals(Turn.MINE, q.ask(MACHINE, "Alpha", "task", 12));
        assertEquals(Turn.WAIT, q.ask(MACHINE, "Beta", "task", 12));
    }

    @Test
    void aClaimOnAControllerCoversItsBusesAndHatchesAndTheOtherWayRound() {
        Key bus = new Key(0, 21, 64, 20), hatch = new Key(0, 19, 65, 20), elsewhere = new Key(0, 30, 64, 30);
        q.cover(MACHINE, Arrays.asList(bus, hatch));
        assertEquals(MACHINE, q.of(bus));
        assertEquals(elsewhere, q.of(elsewhere));
        assertEquals(Turn.MINE, q.ask(MACHINE, "Alpha", "task", 0));
        assertEquals(Turn.WAIT, q.ask(bus, "Beta", "task", 1));
        assertEquals("Alpha", holder(q.view(hatch, 1)));
        q.leave(bus, "Alpha");
        // Reached through a hatch, the claim is the controller's.
        assertEquals(Turn.MINE, q.ask(hatch, "Beta", "screen", 2));
        assertEquals("Beta", holder(q.view(MACHINE, 2)));
        assertEquals(Turn.WAIT, q.ask(MACHINE, "Gamma", "task", 2));
        // A different set of parts: the bus that is no longer one stands for itself.
        q.cover(MACHINE, Collections.singletonList(hatch));
        assertEquals(bus, q.of(bus));
        assertTrue(q.free(bus, "Gamma", 3));
    }

    @Test
    void aLineThatFormedAtAPartMovesToItsControllerOnceThatIsKnown() {
        Key bus = new Key(0, 21, 64, 20);
        assertEquals(Turn.MINE, q.ask(bus, "Alpha", "task", 0));
        q.cover(MACHINE, Collections.singletonList(bus));
        assertEquals("Alpha", holder(q.view(MACHINE, 1)));
        assertEquals(Turn.WAIT, q.ask(MACHINE, "Beta", "task", 1));
    }

    @Test
    void aRenamedBotKeepsItsPlaces() {
        q.ask(MACHINE, "Alpha", "task", 0);
        q.run(MACHINE, "Alpha", 0);
        q.leave(MACHINE, "Alpha");
        q.rename("Alpha", "Alfa");
        assertEquals("Alfa", holder(q.view(MACHINE, 1)));
        assertTrue(q.runs(MACHINE, "Alfa"));
        assertEquals(Turn.MINE, q.ask(MACHINE, "Alfa", "task", 2));
    }

    @Test
    void aBlockThatIsGoneHasNoLine() {
        q.ask(MACHINE, "Alpha", "task", 0);
        q.run(MACHINE, "Alpha", 0);
        q.forget(MACHINE);
        assertNull(q.view(MACHINE, 1));
        assertTrue(q.watched().isEmpty());
    }
}
