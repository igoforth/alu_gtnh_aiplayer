package alu.aiplayer.bot;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.util.ArrayList;
import java.util.List;

import org.junit.jupiter.api.Test;

import com.google.gson.JsonObject;

class HandoversTest {

    private static JsonObject stack(String id, int count) {
        JsonObject o = new JsonObject();
        o.addProperty("id", id);
        o.addProperty("meta", 0);
        o.addProperty("count", count);
        return o;
    }

    private static List<JsonObject> run(Handovers h, int ticks) {
        List<JsonObject> out = new ArrayList<>();
        for (int i = 0; i < ticks; i++) out.addAll(h.tick());
        return out;
    }

    @Test
    void stacksTakenOverAFewTicksAreOneReport() {
        Handovers h = new Handovers();
        h.add("Alpha", "Steve", false, stack("minecraft:iron_ingot", 64));
        assertTrue(run(h, 5).isEmpty());
        h.add("Alpha", "Steve", false, stack("minecraft:iron_ingot", 10));
        h.add("Alpha", "Steve", false, stack("minecraft:stick", 2));
        assertTrue(run(h, Handovers.QUIET_TICKS - 1).isEmpty());
        List<JsonObject> due = run(h, 1);
        assertEquals(1, due.size());
        assertEquals(
            "{\"bot\":\"Alpha\",\"from\":\"Steve\",\"isBot\":false,\"items\":[{\"id\":\"minecraft:iron_ingot\",\"meta\":0,\"count\":74},{\"id\":\"minecraft:stick\",\"meta\":0,\"count\":2}]}",
            due.get(0)
                .toString());
        assertTrue(run(h, 200).isEmpty());
    }

    @Test
    void eachBotAndPlayerHasItsOwnReport() {
        Handovers h = new Handovers();
        h.add("Alpha", "Steve", false, stack("minecraft:stick", 1));
        h.add("Beta", "Steve", false, stack("minecraft:stick", 1));
        h.add("Alpha", "Zeta", true, stack("minecraft:stick", 1));
        assertEquals(3, run(h, Handovers.QUIET_TICKS).size());
    }

    @Test
    void aStreamThatNeverPausesIsStillReported() {
        Handovers h = new Handovers();
        List<JsonObject> due = new ArrayList<>();
        for (int i = 0; i < Handovers.LONGEST_TICKS; i++) {
            h.add("Alpha", "Steve", false, stack("minecraft:stick", 1));
            due.addAll(h.tick());
        }
        assertEquals(1, due.size());
        assertEquals(
            Handovers.LONGEST_TICKS,
            due.get(0)
                .getAsJsonArray("items")
                .get(0)
                .getAsJsonObject()
                .get("count")
                .getAsInt());
    }

    @Test
    void kindsPastTheLimitAreCounted() {
        Handovers h = new Handovers();
        for (int i = 0; i < Handovers.MAX_KINDS + 3; i++) h.add("Alpha", "Steve", false, stack("mod:item" + i, 1));
        JsonObject data = run(h, Handovers.QUIET_TICKS).get(0);
        assertEquals(
            Handovers.MAX_KINDS,
            data.getAsJsonArray("items")
                .size());
        assertEquals(
            3,
            data.get("moreKinds")
                .getAsInt());
        assertFalse(
            data.get("isBot")
                .getAsBoolean());
    }
}
