package alu.aiplayer.task;

import java.util.Map;

import com.google.gson.JsonElement;
import com.google.gson.JsonObject;

import alu.aiplayer.act.Inventories;
import alu.aiplayer.act.ItemFilter;
import alu.aiplayer.bot.Bot;
import alu.aiplayer.bot.Json;
import alu.aiplayer.nav.Navigator;
import alu.aiplayer.util.J;

/**
 * Something a bot spends game time on. A task is created from its JSON params, ticked once per server tick while
 * it is the bot's active task, and ends itself by calling {@link #done} or {@link #fail}.
 * <p>
 * Tasks keep no state that must survive a restart beyond their params: on reload they start again and work out
 * from the world what is left to do.
 */
public abstract class Task {

    public enum State {
        QUEUED,
        RUNNING,
        DONE,
        FAILED,
        CANCELED
    }

    public String id;
    public final String type;
    public final JsonObject params;
    private final boolean ignoreThreats;
    public State state = State.QUEUED;
    public long createdAt = System.currentTimeMillis();
    public long startedAt;
    public long finishedAt;
    /**
     * Set when the task starts again from its params: after a server restart, or after the bot was offline. What it
     * did before is in the world, not in what this run counts.
     */
    public boolean resumed;
    /** The screen the bot had open and closed to start this task, as {@code Screens.putAway} tells it; null when none. */
    public JsonObject closedScreen;

    protected Bot bot;
    protected int progressDone;
    protected int progressTotal;
    protected String phase = "";
    protected String note = "";
    private JsonObject result;
    private String errorCode;
    private String errorMessage;
    private JsonObject errorDetail;

    protected Task(String type, JsonObject params) {
        this.type = type;
        this.params = params;
        this.ignoreThreats = params != null && J.bool(params, "ignoreThreats", false);
    }

    /** Whether automatic fighting and fleeing stands aside while this task runs. */
    public final boolean ignoresThreats() {
        return ignoreThreats;
    }

    /** Whether a player could do this with a screen open; the open screen is closed before any other task starts. */
    public boolean keepsScreen() {
        return false;
    }

    /** Called once when the task becomes the active one. */
    public void start(Bot bot) {
        this.bot = bot;
    }

    /** The dimension the task started in. */
    public int startDim;

    /** Whether the task is tied to the place it started in; a bot carried to another dimension then stops. */
    public boolean dimensionBound() {
        return true;
    }

    /**
     * Whether a destination is within walking distance. Fails the task and returns false when it is not, so a
     * mistyped coordinate cannot send the bot off across the map, generating terrain as it goes.
     */
    protected final boolean withinTravel(int x, int z) {
        int max = bot.manager()
            .config().maxTravel;
        long dx = (long) x - bot.blockX(), dz = (long) z - bot.blockZ();
        if (dx * dx + dz * dz <= (long) max * max) return true;
        fail(
            "unreachable",
            "that is " + (long) Math.sqrt((double) dx * dx + (double) dz * dz)
                + " blocks away and the bot walks at most "
                + max
                + " in one go (the server's maxTravel); walk there in legs, or teleport closer first");
        return false;
    }

    /** Called every server tick while running. */
    public abstract void tick();

    /**
     * Whether the task ended in {@link #tick()} without doing anything with that tick. The queue then starts the task
     * waiting behind it in the same tick instead of the next.
     */
    public boolean leftTickUnused() {
        return false;
    }

    /** Called once when the task stops for any reason; release whatever it holds (open chests, digging). */
    public void cleanup() {}

    /** What has been accomplished so far; reported for finished, failed and canceled tasks alike. */
    protected JsonObject summary() {
        return null;
    }

    /**
     * Whether {@link #summary()} itself says what the task's walking did to the world (walks and area tasks do).
     * For the rest the result gets it here: a trip to a chest, a machine or a liquid can put down climbing blocks
     * and dig its way too.
     */
    protected boolean reportsTerrain() {
        return false;
    }

    /** The summary, with what the walking did to the world when the task does not say it itself. */
    private JsonObject finalResult() {
        JsonObject r = summary();
        if (reportsTerrain() || !online()) return r;
        JsonObject t = new JsonObject();
        bot.terrain()
            .addTo(t, bot.player().worldObj);
        if (t.entrySet()
            .isEmpty()) return r;
        if (r == null) return t;
        for (Map.Entry<String, JsonElement> e : t.entrySet()) {
            if (!r.has(e.getKey())) r.add(e.getKey(), e.getValue());
        }
        return r;
    }

    public final boolean finished() {
        return state == State.DONE || state == State.FAILED || state == State.CANCELED;
    }

    protected final void done() {
        if (finished()) return;
        state = State.DONE;
        result = finalResult();
    }

    protected final void fail(String code, String message) {
        fail(code, message, null);
    }

    /** Ends the task with the failure a walk ended in. */
    final void fail(Navigator nav, String prefix) {
        fail(nav.failCode, prefix + nav.failMessage);
    }

    protected final void fail(String code, String message, JsonObject detail) {
        if (finished()) return;
        state = State.FAILED;
        errorCode = code;
        errorMessage = message;
        errorDetail = detail;
        result = finalResult();
    }

    /** Ends the task with the failure a trip to a container ended in. */
    final void fail(ContainerTrip trip) {
        fail(trip.failCode, trip.failMessage, trip.failDetail);
    }

    public final void cancel() {
        if (finished()) return;
        state = State.CANCELED;
        result = finalResult();
    }

    protected final boolean online() {
        return bot != null && bot.online();
    }

    /** For a result's freeSlots; null while the bot is offline. */
    protected final Integer freeSlots() {
        return online() ? Inventories.freeSlots(bot.player()) : null;
    }

    /** Takes a matching stack in hand, unless one is there. False when none is carried. */
    protected final boolean hold(ItemFilter item) {
        if (item.matches(bot.player().inventory.getCurrentItem())) return true;
        int slot = carriedSlot(item);
        if (slot >= 0) Inventories.hold(bot, slot);
        return slot >= 0;
    }

    /** The first hotbar or backpack slot with a matching stack, or -1. */
    protected final int carriedSlot(ItemFilter item) {
        for (int i = 0; i < Inventories.CARRY_SLOTS; i++) if (item.matches(bot.player().inventory.mainInventory[i])) return i;
        return -1;
    }

    public final JsonObject info() {
        // The turn it waits for at a block someone else holds: only the running task stands in a line.
        JsonObject waiting = state == State.RUNNING && bot != null ? bot.turn : null;
        JsonObject error = errorCode == null ? null : Json.of("code", errorCode, "message", J.prim(errorMessage), "detail", errorDetail);
        return Json.of(
            "id", id,
            "type", type,
            "params", params,
            "state", state.name().toLowerCase(),
            "resumed", resumed ? Boolean.TRUE : null,
            "closedScreen", closedScreen,
            "progress", Json.of("done", progressDone, "total", progressTotal, "phase", phase, "note", waiting == null ? note : J.str(waiting, "text", note), "turn", waiting),
            "createdAt", createdAt,
            "startedAt", startedAt > 0 ? startedAt : null,
            "finishedAt", finishedAt > 0 ? finishedAt : null,
            "result", finished() ? result : summary(),
            "error", error);
    }
}
