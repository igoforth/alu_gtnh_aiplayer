package alu.aiplayer.task;

import net.minecraft.tileentity.TileEntity;

import com.google.gson.JsonObject;

import alu.aiplayer.act.ItemFilter;
import alu.aiplayer.act.OrderDesk;
import alu.aiplayer.act.Turn;
import alu.aiplayer.bot.Bot;
import alu.aiplayer.bot.Json;
import alu.aiplayer.nav.Goal;
import alu.aiplayer.nav.Navigator;
import alu.aiplayer.nav.Rules;
import alu.aiplayer.util.J;

/**
 * Walks to a place where a network takes orders (an ME terminal, a Logistics Pipes request pipe) and orders one
 * thing there: the network's quote first, then the order itself unless only the quote was asked for or the network
 * lacks something. It does not wait for what was ordered, nor fetch it: the result says where it arrives. As
 * "cancel_order" it walks there and takes an order back instead.
 */
public final class OrderTask extends Task {

    private final int[] at;
    private final int side;
    /** What to order; null for a task that takes an order back. */
    private final OrderDesk.Ask ask;
    private Navigator nav;
    private boolean arrived;
    private boolean soughtSight;
    private OrderDesk desk;
    private Turn turn;
    private OrderDesk.Session session;

    public OrderTask(String type, JsonObject params) {
        super(type, params);
        at = Params.pos(params, "at");
        side = Params.face(params, "at")[0];
        if (type.equals("cancel_order")) {
            ask = null;
            return;
        }
        JsonObject item = J.object(params, "item");
        String fluid = J.str(params, "fluid", null);
        if ((item == null) == (fluid == null)) throw new IllegalArgumentException("say what to order: item {id, meta?}, or fluid (its registry name; count is then millibuckets)");
        ItemFilter filter = item == null ? null : ItemFilter.parse(item);
        long count = J.l(params, "count", 0);
        if (count < 1) throw new IllegalArgumentException("count is how many to order, at least 1");
        ask = new OrderDesk.Ask(filter, fluid, count, J.bool(params, "quoteOnly", false), J.object(params, "choices"));
    }

    @Override
    public void start(Bot bot) {
        super.start(bot);
        if (!withinTravel(at[0], at[2])) return;
        phase = "going to where orders are taken";
        nav = new Navigator(bot);
        boolean dig = Params.walkDig(params);
        nav.terrain(dig, false);
        nav.go(side >= 2 ? Goal.reachFacing(at[0], at[1], at[2], side) : Goal.reach(at[0], at[1], at[2], false), dig ? Rules.NATURAL_ONLY : Rules.NO_BREAK, false);
    }

    @Override
    public void tick() {
        if (nav == null) return;
        if (!arrived) {
            Navigator.Status st = nav.tick();
            if (st == Navigator.Status.WORKING) return;
            if (st == Navigator.Status.FAILED) {
                fail(nav, "cannot get there: ");
                return;
            }
            TileEntity te = bot.player().worldObj.getTileEntity(at[0], at[1], at[2]);
            desk = OrderDesk.at(te, side);
            if (desk == null) {
                fail("invalid", "nothing at that position takes orders: it is neither an ME terminal nor a Logistics Pipes request pipe or table");
                return;
            }
            // The click is made on a face that is seen (a terminal's own face): once more, to where it is.
            int face = side >= 0 ? side : desk.side();
            if (!soughtSight && alu.aiplayer.act.Sight.lookPoint(bot.player(), at[0], at[1], at[2], face, null, false) == null) {
                soughtSight = true;
                nav.go(alu.aiplayer.act.Sight.seeing(bot.player().worldObj, at[0], at[1], at[2], face, false), Rules.NO_BREAK, false);
                desk = null;
                return;
            }
            // A terminal or request pipe is used in turns, like every block with a screen.
            if (turn == null) turn = new Turn(bot, at, Turn.TASK, Params.failIfBusy(params));
            Turn.State mine = turn.ask();
            if (mine == Turn.State.WAITING) return;
            if (mine == Turn.State.REFUSED) {
                fail(Turn.BUSY, turn.refusal, turn.detail);
                return;
            }
            arrived = true;
            phase = ask == null ? "taking an order back" : ask.quoteOnly() ? "asking for a quote" : "ordering";
            session = ask == null ? desk.cancel(bot, params) : desk.order(bot, ask);
        }
        if (session.tick()) return;
        if (session.failCode != null) fail(session.failCode, session.failMessage);
        else done();
    }

    @Override
    public void cleanup() {
        if (nav != null) nav.stop();
        if (session != null) session.abort();
    }

    @Override
    protected JsonObject summary() {
        if (session == null) return null;
        JsonObject r = Json.copy(session.result, new JsonObject());
        JsonObject where = Json.of("kind", desk.kind(), "x", at[0], "y", at[1], "z", at[2]);
        if (desk.side() >= 0) where.addProperty("side", Params.SIDES[desk.side()]);
        r.add("desk", where);
        if (ask != null) r.add("arrives", desk.arrives());
        return r;
    }
}
