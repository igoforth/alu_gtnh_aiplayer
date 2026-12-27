package alu.aiplayer.task;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;

import alu.aiplayer.act.ContainerSession;
import alu.aiplayer.bot.Json;
import alu.aiplayer.util.J;

/** Walks to a container and takes the listed items out. */
public final class WithdrawTask extends ContainerTask {

    private final boolean fromInputs;

    public WithdrawTask(JsonObject params) {
        super("withdraw", params);
        if (items.isEmpty()) throw new IllegalArgumentException("items must list what to take");
        fromInputs = J.bool(params, "fromInputs", false);
    }

    @Override
    protected void prepare(ContainerSession session) {
        session.withdraw(items);
        // At a machine a plain withdrawal takes products. A mould or shape left in its input slots is taken out
        // the same way a player does it, by reaching into those slots, when the caller says so.
        if (fromInputs) session.fromInputSlots();
    }

    @Override
    protected void conclude(ContainerSession session) {
        if (session.inventoryFull) fail("inventory_full", "not enough inventory capacity for the requested items or this slot's native pickup; missing lists what was not collected");
        else if (session.pickupLimited) fail("invalid", "the output slot cannot accept a surplus back: its smallest native pickup is "
            + session.smallestPickup + " but only " + session.wantedPickup + " more were requested; that stack was left untouched");
        else if (session.moved == 0 && session.passedOver > 0) fail("invalid", fromInputs
            ? session.passedOver + " of what was asked for sit in the block's output slots, and fromInputs takes only from its other slots; nothing was taken"
            : session.passedOver + " of what was asked for sit in the block's input slots, and a plain withdrawal takes only its products; fromInputs: true takes them. Nothing was taken");
        else if (session.networkRefused && session.moved == 0) fail("denied", "the ME terminal lists the items but gave none of them: its network's security does not let this player take things out");
        else {
            // At a machine the bot left a batch in: a circuit it left set there goes back, now that it is here.
            if (at != null && session.moved > 0) bot.manager().collectedAt(bot, at);
            done();
        }
    }

    @Override
    protected JsonObject summary() {
        if (trip == null) return null;
        JsonArray missing = new JsonArray();
        for (int i = 0; i < items.size(); i++) {
            int n = trip.session.withdrawMissing(i);
            if (n > 0) missing.add(Json.put(items.get(i).toJson(), "count", n));
        }
        return Json.of(
            "moved", trip.session.moved,
            "pickupLimited", trip.session.pickupLimited ? trip.pickupLimit() : null,
            // Wanted items left where they were because of the kind of slot they are in.
            "passedOver", Json.some(trip.session.passedOver),
            // Requested items not actually received (absence, capacity or native slot limits).
            "missing", Json.some(missing));
    }
}
