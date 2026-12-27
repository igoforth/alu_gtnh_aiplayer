package alu.aiplayer.task;

import java.util.List;

import com.google.gson.JsonObject;

import alu.aiplayer.act.ContainerSession;
import alu.aiplayer.act.Inventories;
import alu.aiplayer.act.ItemFilter;
import alu.aiplayer.bot.Bot;
import alu.aiplayer.util.J;

/** One trip to one container, or to a bag the bot carries. Subclasses say what is done there and what it came to. */
abstract class ContainerTask extends TripTask {

    protected final int[] at;
    protected final ItemFilter bag;
    protected final List<ItemFilter> items;

    ContainerTask(String type, JsonObject params) {
        super(type, params);
        bag = Params.carried(params, "container");
        at = bag != null ? null : Params.pos(params, "container");
        items = Inventories.filters(J.array(params, "items"));
    }

    /** Tells the session what to do once the container is open. */
    protected abstract void prepare(ContainerSession session);

    /** The session has done what it could: ends the task. */
    protected abstract void conclude(ContainerSession session);

    @Override
    public void start(Bot bot) {
        super.start(bot);
        if (bag != null) {
            phase = "opening the bag";
            trip = new ContainerTrip(bot, bag);
        } else {
            if (!withinTravel(at[0], at[2])) return;
            phase = "going to the container";
            int[] face = Params.face(params, "container");
            if (face[0] >= 0 || face[1] == 1) trip = new ContainerTrip(bot, at, face[0], face[1] == 1, Params.walkDig(params)).turns(Params.failIfBusy(params), false);
            else goTo(at);
        }
        prepare(trip.session);
    }

    @Override
    public void tick() {
        if (trip == null) return;
        ContainerTrip.Status st = trip.tick();
        progressDone = trip.session.moved;
        if (st == ContainerTrip.Status.FAILED) fail(trip);
        else if (st == ContainerTrip.Status.DONE) conclude(trip.session);
    }
}
