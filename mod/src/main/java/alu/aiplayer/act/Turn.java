package alu.aiplayer.act;

import java.util.ArrayList;
import java.util.List;

import net.minecraft.world.World;

import com.google.gson.JsonElement;
import com.google.gson.JsonObject;

import alu.aiplayer.bot.Bot;
import alu.aiplayer.queue.BlockQueue;
import alu.aiplayer.queue.BlockQueue.Key;
import alu.aiplayer.util.J;

/**
 * One bot's turn at one block with a screen: asked for when the bot is at the block and about to use it, and asked
 * again each tick until the block is its own. Every task that works a block and every screen opened on one goes
 * through this, so they all wait, or fail, the same way.
 */
public final class Turn {

    /** The two ways of being at a block. */
    public static final String SCREEN = "screen", TASK = "task";

    public enum State {
        /** The block is the bot's to use. */
        MINE,
        /** Someone holds it or came first: ask again next tick. */
        WAITING,
        /** The same, and the caller asked not to wait: {@link #refusal} and {@link #detail} say who. */
        REFUSED
    }

    /** The error code of a turn that was not waited for. */
    public static final String BUSY = "block_busy";

    private final Bot bot;
    private final int[] at;
    private final String how;
    private final boolean failIfBusy;
    private Key key;
    public String refusal;
    public JsonObject detail;

    public Turn(Bot bot, int[] at, String how, boolean failIfBusy) {
        this.bot = bot;
        this.at = at;
        this.how = how;
        this.failIfBusy = failIfBusy;
    }

    /** The block the claim is kept at (a multiblock's controller for its buses and hatches); null before {@link #ask}. */
    public Key key() {
        return key;
    }

    /**
     * Whether the bot could take its turn right now, without joining the line: for a caller that would rather not
     * walk to a block it will not wait at.
     */
    public boolean free() {
        World w = bot.player().worldObj;
        Key k = Claims.key(w, at[0], at[1], at[2]);
        if (Claims.queue().free(k, bot.name, Claims.now())) return true;
        refuse(k);
        return false;
    }

    public State ask() {
        if (key == null) key = Claims.key(bot.player().worldObj, at[0], at[1], at[2]);
        if (Claims.queue().ask(key, bot.name, how, Claims.now()) == BlockQueue.Turn.MINE) {
            bot.turn = null;
            return State.MINE;
        }
        if (failIfBusy) {
            refuse(key);
            // A place that was only waited in is given up; a block that is the bot's own stays so.
            if (Claims.queue().place(key, bot.name) > 0 && !holds()) Claims.queue().leave(key, bot.name);
            bot.turn = null;
            return State.REFUSED;
        }
        bot.turn = waiting(key);
        return State.WAITING;
    }

    /** Whether the block is the bot's own, though a player has its screen open just now. */
    private boolean holds() {
        JsonObject view = Claims.queue().view(key, Claims.now());
        JsonObject holder = view == null ? null : J.object(view, "holder");
        return holder != null && bot.name.equals(J.str(holder, "bot", null));
    }

    /** The bot is done at the block. A batch it left in a machine keeps the block until its products are out. */
    public void leave() {
        bot.turn = null;
        if (key == null) return;
        Claims.queue().leave(key, bot.name);
        Claims.settle(key);
    }

    /** What the bot waits for: {x, y, z, place, holder?, players?, waiting?, lapsed?, text}. */
    private JsonObject waiting(Key k) {
        JsonObject o = Claims.described(k);
        int place = Claims.queue().place(k, bot.name);
        o.addProperty("place", place);
        o.addProperty("text", "waiting for a turn at " + text(o, bot.name) + "; place " + place + " in line");
        return o;
    }

    private void refuse(Key k) {
        detail = Claims.described(k);
        detail.addProperty("place", Claims.queue().place(k, bot.name));
        refusal = "it is not this bot's turn at " + text(detail, bot.name) + "; nothing was done there";
    }

    private static String seconds(long ticks) {
        long s = ticks / 20;
        return s < 90 ? s + " s" : (s / 60) + " min";
    }

    /** "(x, y, z): held by …; ahead: …" in the words a result uses. */
    static String text(JsonObject line, String self) {
        StringBuilder s = new StringBuilder("(" + J.i(line, "x", 0) + ", " + J.i(line, "y", 0) + ", " + J.i(line, "z", 0) + ")");
        JsonObject holder = J.object(line, "holder");
        if (holder != null) {
            boolean player = J.has(holder, "player");
            String who = J.str(holder, player ? "player" : "bot", "?");
            String how = J.str(holder, "how", "");
            s.append(": held by ")
                .append(who.equals(self) ? "this bot" : (player ? "the player " : "") + who)
                .append("batch".equals(how) ? " (a batch it left in the machine" : SCREEN.equals(how) ? " (its screen is open" : " (a task is working there")
                .append(", for ")
                .append(seconds(J.l(holder, "ticks", 0)))
                .append(")");
        }
        List<String> with = new ArrayList<>();
        if (J.array(line, "players") != null) for (JsonElement e : J.array(line, "players")) with.add(e.getAsString());
        if (!with.isEmpty()) s.append("; ").append(String.join(", ", with)).append(with.size() == 1 ? " (a player) has" : " (players) have").append(" its screen open");
        List<String> ahead = new ArrayList<>();
        if (J.array(line, "waiting") != null) for (JsonElement e : J.array(line, "waiting")) {
            String who = J.str(e.getAsJsonObject(), "bot", "?");
            if (who.equals(self)) break;
            ahead.add(who);
        }
        if (!ahead.isEmpty()) s.append("; ahead in line: ").append(String.join(", ", ahead));
        return s.toString();
    }
}
