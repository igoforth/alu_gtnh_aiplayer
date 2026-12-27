package alu.aiplayer.queue;

import java.util.ArrayList;
import java.util.Collection;
import java.util.HashMap;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import com.google.gson.JsonPrimitive;

/**
 * Who uses a block with a screen, and who waits for it. One line per block, shared by every bot and player: a bot
 * holds the block while it is at it (a screen it has open, a task working there) and, after it left a batch in a
 * machine, until that batch's products are out; the bots that came later wait in the order they came. A player is
 * never kept out: one who has the block's screen open counts as holding it, and the bots wait until it is closed.
 * <p>
 * Nothing here knows the game. Time is the server's tick count, handed in by the caller; what a machine is doing is
 * told to {@link #observe}. A multiblock is one block here: its controller, which its buses and hatches stand for
 * ({@link #cover}).
 */
public final class BlockQueue {

    /** A waiting bot that has not asked for this many ticks has gone: its place is given up. */
    public static final long ASK_EVERY = 40;
    /** A machine that has not worked for this long has finished its batch (rounds follow each other within it). */
    public static final long SETTLE = 100;
    /** How long products may sit untouched after their batch: as long as the batch ran, and this much more. */
    public static final long LAPSE_MARGIN = 60 * 20;
    /** The least and the most of that time. */
    public static final long LAPSE_FLOOR = 2 * 60 * 20, LAPSE_CEILING = 15 * 60 * 20;

    /** A block, by dimension and position. */
    public static final class Key {

        public final int dim, x, y, z;

        public Key(int dim, int x, int y, int z) {
            this.dim = dim;
            this.x = x;
            this.y = y;
            this.z = z;
        }

        @Override
        public boolean equals(Object o) {
            return o instanceof Key k && k.dim == dim && k.x == x && k.y == y && k.z == z;
        }

        @Override
        public int hashCode() {
            return ((dim * 31 + x) * 31 + y) * 31 + z;
        }

        @Override
        public String toString() {
            return dim + ":" + x + "," + y + "," + z;
        }
    }

    /** What asking for a turn came to. */
    public enum Turn {
        /** The block is the asker's to use now. */
        MINE,
        /** Someone holds it, or came first. */
        WAIT
    }

    /** What looking at a machine with a batch in it came to. */
    public enum Ended {
        /** Its batch is done and nothing of it is left in the machine: the claim is over. */
        EMPTIED,
        /** Its products sat untouched for too long: the claim is over, and they are still there. */
        LAPSED
    }

    /** A batch a bot left in a machine. */
    private static final class Run {

        final long since;
        /** When the machine was first seen not working, with nothing seen working since; -1 while it works. */
        long idleSince = -1;

        Run(long since) {
            this.since = since;
        }
    }

    private static final class Entry {

        final String bot;
        final long since;
        long asked;
        /** It has had the answer MINE. */
        boolean granted;
        /** It is at the block: a screen open, a task working there. */
        boolean visiting;
        /** "screen" or "task", for a visit. */
        String how;
        Run run;

        Entry(String bot, long now) {
            this.bot = bot;
            since = now;
            asked = now;
        }
    }

    private static final class Line {

        final List<Entry> bots = new ArrayList<>();
        /** Players with the block's screen open, and since when. */
        final Map<String, Long> players = new LinkedHashMap<>();
        /** The bot whose claim lapsed with its products still in the machine; null once they are gone. */
        String lapsedBot;
        long lapsedAt;

        boolean unused() {
            return bots.isEmpty() && players.isEmpty() && lapsedBot == null;
        }

        Entry of(String bot) {
            for (Entry e : bots) if (e.bot.equals(bot)) return e;
            return null;
        }
    }

    private final Map<Key, Line> lines = new HashMap<>();
    /** A multiblock's buses and hatches, each to its controller. */
    private final Map<Key, Key> partOf = new HashMap<>();
    private final Map<Key, List<Key>> parts = new HashMap<>();

    // ---- multiblocks ----------------------------------------------------------------------------------------

    /** Says which blocks a controller stands for; what it stood for before and no longer does is forgotten. */
    public void cover(Key controller, Collection<Key> its) {
        List<Key> was = parts.remove(controller);
        if (was != null) for (Key k : was) if (controller.equals(partOf.get(k))) partOf.remove(k);
        if (its.isEmpty()) return;
        List<Key> now = new ArrayList<>(its);
        parts.put(controller, now);
        for (Key k : now) {
            partOf.put(k, controller);
            // A line that formed at a part before it was known to be one goes on at the controller.
            Line at = lines.remove(k);
            if (at != null) merge(controller, at);
        }
    }

    private void merge(Key into, Line from) {
        Line line = lines.computeIfAbsent(into, k -> new Line());
        for (Entry e : from.bots) if (line.of(e.bot) == null) line.bots.add(e);
        for (Map.Entry<String, Long> p : from.players.entrySet()) line.players.putIfAbsent(p.getKey(), p.getValue());
        if (line.lapsedBot == null) {
            line.lapsedBot = from.lapsedBot;
            line.lapsedAt = from.lapsedAt;
        }
    }

    /** The block a claim on this one is kept at: a part's controller, anything else itself. */
    public Key of(Key k) {
        Key controller = partOf.get(k);
        return controller != null ? controller : k;
    }

    /** Whether the block is known as a part of a multiblock. */
    public boolean isPart(Key k) {
        return partOf.containsKey(k);
    }

    // ---- bots -----------------------------------------------------------------------------------------------

    /**
     * A bot asks for its turn at a block, to be there as {@code how} ("screen", "task"). The first time it joins the
     * line; it keeps its place by asking again at least every {@link #ASK_EVERY} ticks until the answer is MINE.
     * After that the block is its own until it {@link #leave}s, and a later ask says WAIT only while a player has the
     * screen open.
     */
    public Turn ask(Key at, String bot, String how, long now) {
        Key k = of(at);
        Line line = lines.computeIfAbsent(k, x -> new Line());
        Entry e = line.of(bot);
        if (e == null) {
            e = new Entry(bot, now);
            line.bots.add(e);
        }
        e.asked = now;
        e.how = how;
        expire(line, now);
        if (line.bots.get(0) != e || !line.players.isEmpty()) return Turn.WAIT;
        e.granted = true;
        e.visiting = true;
        return Turn.MINE;
    }

    /** Drops the waiting bots that stopped asking. */
    private static void expire(Line line, long now) {
        for (Iterator<Entry> i = line.bots.iterator(); i.hasNext();) {
            Entry e = i.next();
            if (!e.visiting && e.run == null && now - e.asked > ASK_EVERY) i.remove();
        }
    }

    /** Whether the bot may take a turn at once: nobody else holds the block or stands before it. */
    public boolean free(Key at, String bot, long now) {
        Line line = lines.get(of(at));
        if (line == null) return true;
        expire(line, now);
        if (!line.players.isEmpty()) return false;
        return line.bots.isEmpty() || line.bots.get(0).bot.equals(bot);
    }

    /**
     * The bot is no longer at the block: its screen closed, its task left. A batch it left in the machine keeps its
     * claim ({@link #run}); otherwise the block goes to the next in line. Leaving a line it only waited in gives up
     * its place.
     */
    public void leave(Key at, String bot) {
        Key k = of(at);
        Line line = lines.get(k);
        if (line == null) return;
        Entry e = line.of(bot);
        if (e == null) return;
        e.visiting = false;
        if (e.run == null) line.bots.remove(e);
        if (line.unused()) lines.remove(k);
    }

    /**
     * Ends every visit of a bot that is of one kind ("screen", "task"), and its waiting for such a visit, everywhere;
     * the batches it left keep their claims.
     */
    public void leaveAll(String bot, String how) {
        for (Key k : new ArrayList<>(lines.keySet())) {
            Entry e = lines.get(k).of(bot);
            if (e != null && how.equals(e.how) && (e.visiting || e.run == null)) leave(k, bot);
        }
    }

    /** The bot is gone (dead, logged out, its brain stopped): everything it held or waited for is given up. */
    public void drop(String bot) {
        for (Iterator<Map.Entry<Key, Line>> i = lines.entrySet().iterator(); i.hasNext();) {
            Line line = i.next().getValue();
            Entry e = line.of(bot);
            if (e != null) line.bots.remove(e);
            if (line.unused()) i.remove();
        }
    }

    /** A bot was renamed: its places go with it. */
    public void rename(String was, String now) {
        for (Line line : lines.values()) {
            Entry e = line.of(was);
            if (e == null) continue;
            Entry moved = new Entry(now, e.since);
            moved.asked = e.asked;
            moved.granted = e.granted;
            moved.visiting = e.visiting;
            moved.how = e.how;
            moved.run = e.run;
            line.bots.set(line.bots.indexOf(e), moved);
            if (was.equals(line.lapsedBot)) line.lapsedBot = now;
        }
    }

    // ---- batches left in machines ---------------------------------------------------------------------------

    /**
     * The bot whose turn it is has put a batch in the machine and it runs: the block stays the bot's after it leaves,
     * until {@link #observe} or {@link #collected} ends that. False when it is not the bot's turn.
     */
    public boolean run(Key at, String bot, long now) {
        Line line = lines.get(of(at));
        Entry e = line == null ? null : line.of(bot);
        if (e == null || !e.granted) return false;
        e.run = new Run(now);
        return true;
    }

    /** Whether the bot has a batch of its own in the machine. */
    public boolean runs(Key at, String bot) {
        Line line = lines.get(of(at));
        Entry e = line == null ? null : line.of(bot);
        return e != null && e.run != null;
    }

    /** The blocks that have to be looked at: a batch was left there, or products of a lapsed claim. */
    public List<Key> watched() {
        List<Key> out = new ArrayList<>();
        for (Map.Entry<Key, Line> l : lines.entrySet()) {
            Line line = l.getValue();
            boolean run = line.lapsedBot != null;
            for (Entry e : line.bots) run |= e.run != null;
            if (run) out.add(l.getKey());
        }
        return out;
    }

    /** How long products may sit untouched after a batch that ran this many ticks. */
    public static long lapseAfter(long ranTicks) {
        return Math.max(LAPSE_FLOOR, Math.min(LAPSE_CEILING, ranTicks + LAPSE_MARGIN));
    }

    /**
     * What a machine is seen doing now: whether it runs a recipe, and whether it holds anything (inputs still to go,
     * products). A batch is done once the machine has not worked for {@link #SETTLE} ticks. Then, with nothing left
     * in it, the claim ends (the holder took the products, or they left by themselves); with something left, the
     * claim lapses after {@link #lapseAfter}. A holder that is at the block is left to finish its visit. Null while
     * the claim goes on.
     */
    public Ended observe(Key at, boolean working, boolean holds, long now) {
        Key k = of(at);
        Line line = lines.get(k);
        if (line == null) return null;
        if (!holds && line.lapsedBot != null) {
            line.lapsedBot = null;
            if (line.unused()) lines.remove(k);
        }
        Entry e = null;
        for (Entry each : line.bots) if (each.run != null) e = each;
        if (e == null) return null;
        Run run = e.run;
        if (working) {
            run.idleSince = -1;
            return null;
        }
        if (run.idleSince < 0) run.idleSince = now;
        if (now - run.idleSince < SETTLE) return null;
        if (!holds) {
            endRun(k, line, e);
            return Ended.EMPTIED;
        }
        if (e.visiting || now - run.idleSince < lapseAfter(run.idleSince - run.since)) return null;
        line.lapsedBot = e.bot;
        line.lapsedAt = now;
        endRun(k, line, e);
        return Ended.LAPSED;
    }

    /**
     * The machine is seen idle with nothing in it right after someone was at it: a batch left there is over without
     * waiting for it to settle, and so is the note of a lapsed claim's products.
     */
    public void collected(Key at) {
        Key k = of(at);
        Line line = lines.get(k);
        if (line == null) return;
        line.lapsedBot = null;
        for (Entry e : new ArrayList<>(line.bots)) if (e.run != null) endRun(k, line, e);
        if (line.unused()) lines.remove(k);
    }

    private void endRun(Key k, Line line, Entry e) {
        e.run = null;
        if (!e.visiting) line.bots.remove(e);
        if (line.unused()) lines.remove(k);
    }

    /** The block is gone: so is its line. */
    public void forget(Key at) {
        lines.remove(of(at));
    }

    // ---- players --------------------------------------------------------------------------------------------

    /** A player opened the block's screen. */
    public void playerOpened(Key at, String player, long now) {
        lines.computeIfAbsent(of(at), x -> new Line()).players.putIfAbsent(player, now);
    }

    /** A player closed it. */
    public void playerClosed(Key at, String player) {
        Key k = of(at);
        Line line = lines.get(k);
        if (line == null) return;
        line.players.remove(player);
        if (line.unused()) lines.remove(k);
    }

    // ---- reading it -----------------------------------------------------------------------------------------

    /**
     * Who holds the block and who waits, in order, as the protocol gives it: {holder?: {bot | player, how, since},
     * players?: [names], waiting?: [{bot, since}], lapsed?: {bot, ticksAgo}}. {@code how} is "screen" or "task"
     * for someone at the block and "batch" for a bot that left one in the machine; {@code since} is in ticks ago.
     * {@code players} are the players with the screen open besides the holder. Null when nobody is there.
     */
    public JsonObject view(Key at, long now) {
        Line line = lines.get(of(at));
        if (line == null) return null;
        expire(line, now);
        JsonObject out = new JsonObject();
        JsonArray waiting = new JsonArray(), others = new JsonArray();
        String holder = null;
        Entry head = line.bots.isEmpty() ? null : line.bots.get(0);
        if (head != null && head.granted) {
            holder = head.bot;
            JsonObject h = new JsonObject();
            h.addProperty("bot", head.bot);
            h.addProperty("how", head.visiting ? head.how : "batch");
            if (head.run != null && head.visiting) h.addProperty("batch", true);
            h.addProperty("ticks", now - head.since);
            out.add("holder", h);
        }
        for (Map.Entry<String, Long> p : line.players.entrySet()) {
            if (holder == null) {
                holder = p.getKey();
                JsonObject h = new JsonObject();
                h.addProperty("player", p.getKey());
                h.addProperty("how", "screen");
                h.addProperty("ticks", now - p.getValue());
                out.add("holder", h);
            } else {
                others.add(new JsonPrimitive(p.getKey()));
            }
        }
        for (Entry e : line.bots) {
            if (e == head && head.granted) continue;
            JsonObject w = new JsonObject();
            w.addProperty("bot", e.bot);
            w.addProperty("ticks", now - e.since);
            waiting.add(w);
        }
        if (others.size() > 0) out.add("players", others);
        if (waiting.size() > 0) out.add("waiting", waiting);
        if (line.lapsedBot != null) {
            JsonObject l = new JsonObject();
            l.addProperty("bot", line.lapsedBot);
            l.addProperty("ticks", now - line.lapsedAt);
            out.add("lapsed", l);
        }
        return out.entrySet().isEmpty() ? null : out;
    }

    /**
     * The bot's place among those waiting, from 1 (the next to have the block); 0 when the block is its own now or
     * it is not in the line. A bot whose block a player has opened meanwhile is the next.
     */
    public int place(Key at, String bot) {
        Line line = lines.get(of(at));
        if (line == null) return 0;
        int waiting = 0;
        for (Entry e : line.bots) {
            boolean holds = e == line.bots.get(0) && e.granted;
            if (e.bot.equals(bot)) return !holds ? waiting + 1 : line.players.isEmpty() ? 0 : 1;
            if (!holds) waiting++;
        }
        return 0;
    }
}
