package alu.aiplayer.task;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.List;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonNull;
import com.google.gson.JsonObject;

import alu.aiplayer.AiPlayerMod;
import alu.aiplayer.act.Claims;
import alu.aiplayer.act.Screens;
import alu.aiplayer.bot.Bot;
import alu.aiplayer.bot.Json;
import alu.aiplayer.util.J;

/** A bot's active task, the tasks waiting behind it, and the last few that ended. */
public final class TaskQueue {

    public interface Listener {

        /** A task started or ended. */
        void onTaskUpdate(Bot bot, Task task);

        /** The set of pending tasks changed and should be saved. */
        void onQueueChanged(Bot bot);
    }

    private static final int RECENT = 10;
    private static final int MAX_QUEUED = 32;
    // Starting from the clock keeps ids from repeating across restarts, where saved tasks keep their old ids.
    private static long counter = System.currentTimeMillis();

    private static String nextId() {
        return "t" + Long.toString(++counter, 36);
    }

    private final Bot bot;
    private final Listener listener;
    private Task active;
    private final ArrayDeque<Task> queue = new ArrayDeque<>();
    private final ArrayDeque<JsonObject> recent = new ArrayDeque<>();

    public TaskQueue(Bot bot, Listener listener) {
        this.bot = bot;
        this.listener = listener;
    }

    public Task active() {
        return active;
    }

    /** The task that runs now, or the one that would start next; null when there is none. */
    public Task next() {
        return active != null ? active : queue.peekFirst();
    }

    public boolean idle() {
        return active == null && queue.isEmpty();
    }

    /** Queues a task. Unless appending, whatever was pending is canceled first; those ids are returned. */
    public List<String> add(Task task, boolean append) {
        if (append && queue.size() >= MAX_QUEUED) {
            throw alu.aiplayer.bridge.RpcException.tooLarge("at most " + MAX_QUEUED + " tasks may wait in the queue");
        }
        bot.stopApproach();
        List<String> replaced = append ? new ArrayList<String>() : cancel(null);
        task.id = nextId();
        queue.addLast(task);
        // It starts with the next tick: the screen is closed now, so that the answer to this request can say so.
        if (active == null && queue.size() == 1 && bot.online()) closeScreenFor(task, true);
        listener.onQueueChanged(bot);
        return replaced;
    }

    /**
     * A player closes the screen they have open before doing anything else: so does the body, as close_screen does
     * (a sign's lines and a book's pages are written, what is on the cursor goes back into the inventory), and the
     * task says so. {@code atRequest}: closed as the task was asked for, so the answer to that request carries it.
     */
    private void closeScreenFor(Task task, boolean atRequest) {
        if (task.keepsScreen()) return;
        JsonObject closed = Screens.putAway(bot);
        if (closed == null) return;
        if (atRequest) closed.addProperty("atRequest", true);
        task.closedScreen = closed;
    }

    /** Cancels one task by id, or everything when id is null. Returns the ids of the tasks it canceled. */
    public List<String> cancel(String id) {
        if (id == null) bot.stopApproach();
        List<String> canceled = new ArrayList<>();
        if (active != null && (id == null || id.equals(active.id))) {
            canceled.add(active.id);
            active.cancel();
            endActive();
        }
        List<Task> keep = new ArrayList<>();
        for (Task t : queue) {
            if (id == null || id.equals(t.id)) {
                canceled.add(t.id);
                t.cancel();
                ended(t);
            } else {
                keep.add(t);
            }
        }
        queue.clear();
        queue.addAll(keep);
        if (!canceled.isEmpty()) listener.onQueueChanged(bot);
        return canceled;
    }

    /** Fails the running task and drops the queue, e.g. because the bot died. */
    public void interrupt(String message) {
        bot.stopApproach();
        if (active != null) {
            active.fail("interrupted", message);
            endActive();
        }
        if (!queue.isEmpty()) cancel(null);
        listener.onQueueChanged(bot);
    }

    /** Lets a running task release what it holds without ending it; used when the bot goes offline. */
    public void suspend() {
        bot.stopApproach();
        if (active == null) return;
        release(active);
        Claims.taskEnded(bot);
        // Back to the head of the queue: it starts afresh when the bot is online again.
        Task t = active;
        active = null;
        t.state = Task.State.QUEUED;
        t.resumed = true;
        queue.addFirst(t);
    }

    public void tick() {
        if (settling > 0) {
            settling--;
            return;
        }
        // A task that ends without using its tick hands the tick to the one behind it. Each round takes a task out of
        // the queue, which holds at most MAX_QUEUED.
        while (runActive() && !queue.isEmpty()) {}
    }

    /** One task's share of a tick. Returns whether that task ended and left the tick unused. */
    private boolean runActive() {
        if (active == null) {
            active = queue.pollFirst();
            if (active == null) return false;
            active.state = Task.State.RUNNING;
            active.startedAt = System.currentTimeMillis();
            active.startDim = bot.player().dimension;
            bot.beginTerrainLog();
            closeScreenFor(active, false);
            attempt(() -> active.start(bot), "Task {} failed to start");
            // A task that failed while starting is announced once, as ended, further down.
            if (!active.finished()) listener.onTaskUpdate(bot, active);
        }
        if (!active.finished() && active.dimensionBound() && bot.player().dimension != active.startDim) {
            active.fail("interrupted", "the bot was moved to another dimension");
        }
        if (!active.finished()) attempt(active::tick, "Task {} crashed");
        if (!active.finished()) return false;
        boolean unused = active.state == Task.State.DONE && active.leftTickUnused();
        endActive();
        listener.onQueueChanged(bot);
        return unused;
    }

    /** Runs a step of the active task, which fails when the step throws. */
    private void attempt(Runnable step, String logged) {
        try {
            step.run();
        } catch (Throwable t) {
            AiPlayerMod.LOG.error(logged, active.type, t);
            active.fail("internal", String.valueOf(t));
        }
    }

    private static void release(Task task) {
        try {
            task.cleanup();
        } catch (Throwable t) {
            AiPlayerMod.LOG.warn("Task cleanup failed", t);
        }
    }

    private void endActive() {
        Task finished = active;
        release(finished);
        // Whatever block the task was at, or waited for, is the next one's: a batch it left in a machine keeps its claim.
        Claims.taskEnded(bot);
        bot.motion.clear();
        active = null;
        ended(finished);
        // Queued tasks build on the ones ahead of them: when a task fails, drop what waited behind it.
        if (finished.state == Task.State.FAILED && !queue.isEmpty()) {
            cancel(null);
        }
    }

    private void ended(Task task) {
        task.finishedAt = System.currentTimeMillis();
        recent.addFirst(task.info());
        while (recent.size() > RECENT) recent.removeLast();
        listener.onTaskUpdate(bot, task);
    }

    public JsonElement activeInfo() {
        return active == null ? JsonNull.INSTANCE : active.info();
    }

    public JsonArray queueInfo() {
        JsonArray a = new JsonArray();
        for (Task t : queue) a.add(t.info());
        return a;
    }

    public JsonObject list() {
        JsonArray r = new JsonArray();
        for (JsonObject t : recent) r.add(t);
        return Json.of("active", activeInfo(), "queue", queueInfo(), "recent", r);
    }

    /** Pending tasks in execution order, for the save file. */
    /**
     * How long saved tasks wait after a server start before the first of them runs: blocks and machines around the
     * bot take a moment to be what they were, and a click in the first ticks can open nothing.
     */
    private static final int SETTLE_TICKS = 100;
    private int settling;

    public JsonArray save() {
        JsonArray a = new JsonArray();
        if (active != null && !active.finished()) a.add(Json.put(saveOne(active), "resumed", true));
        for (Task t : queue) a.add(saveOne(t));
        return a;
    }

    private static JsonObject saveOne(Task t) {
        return Json.of("id", t.id, "type", t.type, "params", t.params, "createdAt", t.createdAt, "resumed", t.resumed ? Boolean.TRUE : null);
    }

    public void load(JsonArray saved) {
        if (saved == null) return;
        for (JsonElement e : saved) {
            try {
                JsonObject o = e.getAsJsonObject();
                Task t = TaskFactory.create(J.reqStr(o, "type"), J.object(o, "params"));
                t.id = J.str(o, "id", nextId());
                t.createdAt = J.l(o, "createdAt", t.createdAt);
                // Only one that had been running did anything before; those behind it start for the first time.
                t.resumed = J.bool(o, "resumed", false);
                queue.addLast(t);
                settling = SETTLE_TICKS;
            } catch (Exception ex) {
                AiPlayerMod.LOG.warn("Dropping saved task that no longer loads: {}", e, ex);
            }
        }
    }
}
