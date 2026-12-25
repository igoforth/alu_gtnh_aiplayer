package alu.aiplayer.task;

import com.google.gson.JsonObject;

import alu.aiplayer.bot.Bot;
import alu.aiplayer.nav.Navigator;
import alu.aiplayer.util.J;

/** What a task says its walking may do to get somewhere: its {@code dig}, {@code climb} and {@code maxDrop}. */
final class Travel {

    final boolean dig;
    /** Whether filler blocks may be stacked to climb on the way (true when not given). */
    final boolean climb;
    /** -1 when not given. */
    private final int maxDrop;

    Travel(JsonObject params) {
        dig = J.bool(params, "dig", true);
        climb = J.bool(params, "climb", true);
        maxDrop = J.has(params, "maxDrop") ? J.i(params, "maxDrop", 3) : -1;
        if (J.has(params, "maxDrop") && (maxDrop < 0 || maxDrop > 40)) throw new IllegalArgumentException("maxDrop must be 0..40");
    }

    Navigator navigator(Bot bot) {
        Navigator nav = new Navigator(bot);
        nav.terrain(dig, climb);
        limitDrop(nav);
        return nav;
    }

    /** Has a walk plan no larger drop than the task was given, when it was given one. */
    void limitDrop(Navigator nav) {
        if (maxDrop >= 0) nav.maxDrop(maxDrop);
    }
}
