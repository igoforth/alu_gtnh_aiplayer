package alu.aiplayer.task;

import java.util.LinkedHashMap;
import java.util.Map;

import net.minecraft.item.ItemStack;

import com.google.gson.JsonObject;

import alu.aiplayer.act.ContainerSession;
import alu.aiplayer.util.Kinds;

/** Base for tasks that work at containers, one trip at a time. */
abstract class TripTask extends Task {

    protected ContainerTrip trip;

    TripTask(String type, JsonObject params) {
        super(type, params);
    }

    /** Sets out for a container; what to do there is said to the session returned. */
    protected final ContainerSession goTo(int[] at) {
        trip = new ContainerTrip(bot, at, Params.walkDig(params)).turns(Params.failIfBusy(params), keepsTurnAt(at));
        return trip.session;
    }

    /** Whether a block stays the bot's between this task's trips to it, until the task ends. */
    protected boolean keepsTurnAt(int[] at) {
        return false;
    }

    /** Ticks the trip. True once it has done what it was for; when it fails, so does the task. */
    protected final boolean tripDone() {
        ContainerTrip.Status st = trip.tick();
        if (st == ContainerTrip.Status.FAILED) fail(trip);
        return st == ContainerTrip.Status.DONE;
    }

    /** How many of each kind ("id@meta") the bot carries. */
    protected final Map<String, Integer> carried() {
        Map<String, Integer> out = new LinkedHashMap<>();
        for (ItemStack s : bot.player().inventory.mainInventory) {
            if (s != null) out.merge(Kinds.key(s), s.stackSize, Integer::sum);
        }
        return out;
    }

    @Override
    public void cleanup() {
        if (trip != null) trip.stop();
    }
}
