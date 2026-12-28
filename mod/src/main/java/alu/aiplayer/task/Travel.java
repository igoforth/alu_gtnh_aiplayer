package alu.aiplayer.task;

import com.google.gson.JsonObject;

import alu.aiplayer.bot.Bot;
import alu.aiplayer.nav.Navigator;
import alu.aiplayer.util.J;

/** What a task says its walking may do to get somewhere: its {@code dig}, {@code climb}, {@code maxDrop} and {@code maxWalk}. */
final class Travel {

    final boolean dig;
    /** Whether filler blocks may be stacked to climb on the way (true when not given). */
    final boolean climb;
    /** -1 when not given. */
    private final int maxDrop;
    /** -1 when not given. */
    private final int maxWalk;

    Travel(JsonObject params) {
        dig = J.bool(params, "dig", true);
        climb = J.bool(params, "climb", true);
        maxDrop = J.has(params, "maxDrop") ? J.i(params, "maxDrop", 3) : -1;
        if (J.has(params, "maxDrop") && (maxDrop < 0 || maxDrop > 40)) throw new IllegalArgumentException("maxDrop must be 0..40");
        maxWalk = J.has(params, "maxWalk") ? J.i(params, "maxWalk", -1) : -1;
        if (J.has(params, "maxWalk") && (maxWalk < 1 || maxWalk > 256)) throw new IllegalArgumentException("maxWalk must be 1..256");
    }

    Navigator navigator(Bot bot) {
        Navigator nav = new Navigator(bot);
        nav.terrain(dig, climb);
        limitDrop(nav);
        return nav;
    }

    /** Applies the task's drop and walk-length limits to a navigator, when given. */
    void limitDrop(Navigator nav) {
        if (maxDrop >= 0) nav.maxDrop(maxDrop);
        if (maxWalk > 0) nav.maxWalk(maxWalk);
    }
}
