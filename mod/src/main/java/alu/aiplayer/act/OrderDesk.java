package alu.aiplayer.act;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

import net.minecraft.item.ItemStack;
import net.minecraft.tileentity.TileEntity;

import com.github.bsideup.jabel.Desugar;
import com.google.gson.JsonArray;
import com.google.gson.JsonObject;

import alu.aiplayer.bot.Bot;
import alu.aiplayer.util.J;
import alu.aiplayer.util.Names;

/**
 * A place where a player asks a network for things and the network delivers or makes them: an ME terminal, a
 * Logistics Pipes request pipe. Each kind of network is one implementation; what they have in common is here, and
 * where they differ is said in what they answer, not left out: a network that cannot quote, track or cancel says so.
 * <p>
 * Reading ({@link #offers}, {@link #orders}, {@link #arrives}) opens nothing and changes nothing. Ordering
 * ({@link #order}) is done the way a player does it, at the block, through its screen and the network's own rules.
 */
public interface OrderDesk {

    /** What kind of desk this is, as answers name it: "me_terminal", "logistics_request_pipe". */
    String kind();

    /** The face a player clicks to open it (0 down .. 5 east), or -1 when any face does. */
    int side();

    /** One thing the network offers. */
    @Desugar
    record Offer(
        /** One item of the kind; null for a fluid. */
        ItemStack prototype,
        /** A fluid's registry name, and the name it is shown by; null for an item. */
        String fluid, String fluidName,
        /** How many the network has now; millibuckets of a fluid. */
        long stock,
        /** Whether the network can make more of it. */
        boolean craftable) {}

    /**
     * Everything the network offers now: what it has and what it can make.
     *
     * @return null when the desk cannot be read (dark, not joined to a network)
     */
    List<Offer> offers();

    /**
     * What the network is working on, as far as the desk shows it. Always says in {@code tracked} whether this kind
     * of network shows its orders at all.
     */
    JsonObject orders();

    /** Where what is ordered here arrives: {@code where} is "network", "inventory", "table" or "ground". */
    JsonObject arrives();

    /** What to order, and how. */
    @Desugar
    record Ask(
        /** The item to order; null when a fluid is ordered. */
        ItemFilter item,
        /** The registry name of the fluid to order, counted in millibuckets; null when an item is ordered. */
        String fluid, long count,
        /** Stop after the quote: nothing is started. */
        boolean quoteOnly,
        /** The choices this kind of desk gives the player, by name; null for none. */
        JsonObject choices) {

        /** How messages name what is wanted. */
        public String label() {
            return fluid != null ? "the fluid " + fluid : item.label();
        }
    }

    /** Starts one order: the steps a player takes at the desk, one {@link Session#tick} at a time. */
    Session order(Bot bot, Ask ask);

    /**
     * Takes an order back, the way a player does at the desk. {@code which} names it as this kind of desk names its
     * orders (an ME network: {@code cpu}, the crafting CPU working on it). A kind of network that lets no order be
     * taken back answers with a session that fails saying so.
     */
    Session cancel(Bot bot, JsonObject which);

    /** One visit to a desk, to order or to take an order back. It ends with a result; a failure also names its code and says why. */
    abstract class Session {

        public String failCode;
        public String failMessage;
        /** What the quote said and what was started; filled in as far as the order got. */
        public final JsonObject result = new JsonObject();

        /** One server tick of work. False once there is nothing left to do. */
        public abstract boolean tick();

        /** Closes whatever is open; nothing more is clicked. */
        public abstract void abort();

        protected final boolean fail(String code, String message) {
            failCode = code;
            failMessage = message;
            return false;
        }
    }

    /** A session that does nothing and fails at once: for what a kind of desk cannot do. */
    static Session refused(String code, String message) {
        return new Session() {

            @Override
            public boolean tick() {
                return fail(code, message);
            }

            @Override
            public void abort() {}
        };
    }

    /** The desk on this block, opened from that face when one is given (-1 for whichever there is); null for none. */
    static OrderDesk at(TileEntity te, int side) {
        if (te == null) return null;
        OrderDesk desk = MeOrders.at(te, side);
        return desk != null ? desk : LogisticsOrders.at(te);
    }

    /** One page of offers as an answer: those whose name or id contains {@code match}, what can be made first. */
    static JsonObject page(OrderDesk desk, List<Offer> offers, String match, int offset, int limit) {
        String want = match == null ? "" : match.trim().toLowerCase(Locale.ROOT);
        List<Offer> kept = new ArrayList<>();
        for (Offer o : offers) {
            String id = o.fluid() != null ? o.fluid() : Names.itemId(o.prototype().getItem());
            String name = o.fluid() != null ? String.valueOf(o.fluidName()) : Names.displayName(o.prototype());
            if (want.isEmpty() || id.toLowerCase(Locale.ROOT).contains(want) || name.toLowerCase(Locale.ROOT).contains(want)) kept.add(o);
        }
        kept.sort((a, b) -> a.craftable() != b.craftable() ? (a.craftable() ? -1 : 1) : Long.compare(b.stock(), a.stock()));
        JsonArray out = new JsonArray();
        for (int i = offset; i < kept.size() && out.size() < limit; i++) {
            Offer o = kept.get(i);
            out.add(o.fluid() != null ? fluid(o.fluid(), o.fluidName(), o.stock(), o.craftable()) : describe(o.prototype(), o.stock(), o.craftable()));
        }
        JsonObject o = J.obj("kind", desk.kind(), "total", kept.size(), "offers", out, "arrives", desk.arrives());
        if (offset + out.size() < kept.size()) o.addProperty("more", kept.size() - offset - out.size());
        return o;
    }

    /** A fluid of an answer: its registry name, the name it is shown by, and millibuckets. */
    static JsonObject fluid(String fluid, String name, long millibuckets, Boolean craftable) {
        JsonObject o = J.obj("fluid", fluid, "name", name, "count", millibuckets);
        if (craftable != null) o.addProperty("craftable", craftable);
        return o;
    }

    /** An item of an answer with a count that may be past an int, and whether it can be made when that is known. */
    static JsonObject describe(ItemStack prototype, long count, Boolean craftable) {
        ItemStack one = prototype.copy();
        one.stackSize = 1;
        JsonObject o = Names.describe(one);
        o.addProperty("count", count);
        if (craftable != null) o.addProperty("craftable", craftable);
        return o;
    }
}
