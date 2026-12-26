package alu.aiplayer.bot;

import java.util.ArrayList;
import java.util.Collections;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;

/**
 * What a bot picked up of the things a player dropped, gathered into one report per bot and player: someone handing
 * over a few stacks drops them one after another, and the bot takes them over several ticks. A report goes out once
 * nothing more has come for a second, and after five seconds at the latest. Free of Minecraft imports.
 */
public final class Handovers {

    static final int QUIET_TICKS = 20;
    static final int LONGEST_TICKS = 100;
    static final int MAX_KINDS = 24;

    private static final class Batch {

        final String bot;
        final String from;
        final boolean isBot;
        final Map<String, JsonObject> kinds = new LinkedHashMap<>();
        int moreKinds;
        final long first;
        long last;

        Batch(String bot, String from, boolean isBot, long now) {
            this.bot = bot;
            this.from = from;
            this.isBot = isBot;
            this.first = now;
        }
    }

    private final Map<String, Batch> open = new LinkedHashMap<>();
    private long now;

    /** item: one stack as the body describes stacks, with the count that was taken. */
    public void add(String bot, String from, boolean isBot, JsonObject item) {
        Batch b = open.computeIfAbsent(bot + '\n' + from, k -> new Batch(bot, from, isBot, now));
        b.last = now;
        int count = item.get("count")
            .getAsInt();
        // Stacks that differ only in their count are one kind.
        JsonObject kind = new JsonObject();
        for (Map.Entry<String, JsonElement> e : item.entrySet()) if (!e.getKey()
            .equals("count")) kind.add(e.getKey(), e.getValue());
        String key = kind.toString();
        JsonObject known = b.kinds.get(key);
        if (known != null) {
            known.addProperty(
                "count",
                known.get("count")
                    .getAsInt() + count);
        } else if (b.kinds.size() < MAX_KINDS) {
            b.kinds.put(key, item);
        } else {
            b.moreKinds++;
        }
    }

    /** Once a server tick. Returns the data of each {@code bot.given} event that is due. */
    public List<JsonObject> tick() {
        now++;
        if (open.isEmpty()) return Collections.emptyList();
        List<JsonObject> due = new ArrayList<>();
        for (Iterator<Batch> it = open.values()
            .iterator(); it.hasNext();) {
            Batch b = it.next();
            if (now - b.last < QUIET_TICKS && now - b.first < LONGEST_TICKS) continue;
            it.remove();
            JsonObject data = new JsonObject();
            data.addProperty("bot", b.bot);
            data.addProperty("from", b.from);
            data.addProperty("isBot", b.isBot);
            JsonArray items = new JsonArray();
            for (JsonObject kind : b.kinds.values()) items.add(kind);
            data.add("items", items);
            if (b.moreKinds > 0) data.addProperty("moreKinds", b.moreKinds);
            due.add(data);
        }
        return due;
    }
}
