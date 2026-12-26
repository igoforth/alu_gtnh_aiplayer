package alu.aiplayer.act;

import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

import net.minecraft.entity.player.EntityPlayerMP;
import net.minecraft.inventory.IInventory;
import net.minecraft.item.ItemStack;
import net.minecraft.tileentity.TileEntity;
import net.minecraftforge.common.util.ForgeDirection;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;

import cpw.mods.fml.common.Loader;

import alu.aiplayer.AiPlayerMod;
import alu.aiplayer.bot.Bot;
import alu.aiplayer.bot.Motion;
import alu.aiplayer.util.J;
import alu.aiplayer.util.OptionalMod;

/**
 * Ordering from a Logistics Pipes network, the way a player does it at a request pipe or a request table: open it,
 * ask what an order would use and lack, and request. What is ordered travels the pipes to the pipe it was asked at.
 * <p>
 * The mod's server does not check that a request comes from a player standing at the pipe with its screen open, so
 * that is checked here: the bot opens the screen first, which is also where the mod asks its security station. A
 * plain request pipe opens only for a wrench in hand. Once made, an order cannot be taken back, and a plain request
 * pipe shows nothing of how far it has come.
 * <p>
 * Everything of the mod is touched only inside {@link Lp}, which is not loaded unless the mod is there.
 */
public final class LogisticsOrders {

    private LogisticsOrders() {}

    private static final OptionalMod MOD = new OptionalMod(
        "Logistics Pipes is installed but not in a form this mod knows; its request pipes are not used",
        Loader.isModLoaded("LogisticsPipes"),
        () -> Lp.check());

    /** The request pipe or table that this block is; null for anything else. */
    static OrderDesk at(TileEntity te) {
        if (!MOD.usable()) return null;
        try {
            return Lp.is(te) ? new Desk(te) : null;
        } catch (Throwable t) {
            return null;
        }
    }

    private static final class Desk implements OrderDesk {

        private final TileEntity te;

        Desk(TileEntity te) {
            this.te = te;
        }

        @Override
        public String kind() {
            return Lp.isTable(te) ? "logistics_request_table" : "logistics_request_pipe";
        }

        @Override
        public int side() {
            return -1;
        }

        @Override
        public List<Offer> offers() {
            try {
                return Lp.offers(te);
            } catch (Throwable t) {
                AiPlayerMod.LOG.warn("Cannot read what a Logistics Pipes network offers", t);
                return null;
            }
        }

        @Override
        public JsonObject orders() {
            return J.obj("tracked", false, "note", "a request pipe shows nothing of an order once it is made, and none can be taken back; look where it arrives");
        }

        @Override
        public JsonObject arrives() {
            int x = te.xCoord, y = te.yCoord, z = te.zCoord;
            if (Lp.isTable(te)) return J.obj("where", "table", "x", x, "y", y, "z", z, "note", "into the request table's own slots");
            JsonArray into = new JsonArray();
            for (ForgeDirection d : ForgeDirection.VALID_DIRECTIONS) {
                TileEntity next = te.getWorldObj().getTileEntity(x + d.offsetX, y + d.offsetY, z + d.offsetZ);
                if (next instanceof IInventory && !Lp.isPipe(next)) into.add(J.pos(next.xCoord, next.yCoord, next.zCoord));
            }
            if (into.size() == 0) return J.obj("where", "ground", "x", x, "y", y, "z", z, "note", "no inventory touches the request pipe: what arrives drops at it");
            return J.obj("where", "inventory", "into", into, "note", into.size() > 1 ? "into any of the inventories touching the request pipe" : "into the inventory touching the request pipe");
        }

        @Override
        public Session order(Bot bot, Ask ask) {
            return new Lp.Order(bot, te, ask);
        }

        @Override
        public Session cancel(Bot bot, JsonObject which) {
            return OrderDesk.refused("invalid", "a Logistics Pipes network lets no order be taken back once it is made; nothing was changed");
        }
    }

    /** Everything that names Logistics Pipes. Loaded only when the mod is. */
    private static final class Lp {

        static void check() throws Exception {
            logisticspipes.request.RequestTree.class.getMethod(
                "request",
                logisticspipes.utils.item.ItemIdentifierStack.class,
                logisticspipes.interfaces.routing.IRequestItems.class,
                logisticspipes.request.RequestLog.class,
                logisticspipes.interfaces.routing.IAdditionalTargetInformation.class);
            logisticspipes.request.RequestTree.class.getMethod(
                "simulate",
                logisticspipes.utils.item.ItemIdentifierStack.class,
                logisticspipes.interfaces.routing.IRequestItems.class,
                logisticspipes.request.RequestLog.class);
            logisticspipes.pipes.basic.CoreRoutedPipe.class.getMethod("useEnergy", int.class);
        }

        static boolean isPipe(TileEntity te) {
            return te instanceof logisticspipes.pipes.basic.LogisticsTileGenericPipe;
        }

        private static logisticspipes.pipes.PipeItemsRequestLogistics pipe(TileEntity te) {
            return te instanceof logisticspipes.pipes.basic.LogisticsTileGenericPipe tile
                && tile.pipe instanceof logisticspipes.pipes.PipeItemsRequestLogistics request ? request : null;
        }

        static boolean is(TileEntity te) {
            return pipe(te) != null;
        }

        static boolean isTable(TileEntity te) {
            return pipe(te) instanceof logisticspipes.pipes.PipeBlockRequestTable;
        }

        /** Whether the pipe opens for any right-click; a plain request pipe opens only for a wrench. */
        static boolean opensBareHanded(TileEntity te) {
            logisticspipes.pipes.PipeItemsRequestLogistics pipe = pipe(te);
            return pipe instanceof logisticspipes.pipes.PipeItemsRequestLogisticsMk2 || pipe instanceof logisticspipes.pipes.PipeBlockRequestTable;
        }

        static List<OrderDesk.Offer> offers(TileEntity te) {
            logisticspipes.pipes.PipeItemsRequestLogistics pipe = pipe(te);
            if (pipe == null || pipe.getRouter() == null) return null;
            List<logisticspipes.routing.ExitRoute> routes = pipe.getRouter().getIRoutersByCost();
            Map<logisticspipes.utils.item.ItemIdentifier, Integer> stock = logisticspipes.proxy.SimpleServiceLocator.logisticsManager.getAvailableItems(routes);
            Set<logisticspipes.utils.item.ItemIdentifier> craftable = new HashSet<>(logisticspipes.proxy.SimpleServiceLocator.logisticsManager.getCraftableItems(routes));
            List<OrderDesk.Offer> out = new ArrayList<>();
            for (Map.Entry<logisticspipes.utils.item.ItemIdentifier, Integer> e : stock.entrySet()) {
                out.add(new OrderDesk.Offer(e.getKey().makeNormalStack(1), null, null, e.getValue(), craftable.remove(e.getKey())));
            }
            for (logisticspipes.utils.item.ItemIdentifier id : craftable) out.add(new OrderDesk.Offer(id.makeNormalStack(1), null, null, 0, true));
            return out;
        }

        private static JsonArray things(List<logisticspipes.request.resources.IResource> resources) {
            JsonArray out = new JsonArray();
            for (logisticspipes.request.resources.IResource r : resources) {
                logisticspipes.utils.item.ItemIdentifier id = r.getAsItem();
                if (id != null) out.add(OrderDesk.describe(id.makeNormalStack(1), r.getRequestedAmount(), null));
            }
            return out;
        }

        /** What a request or a simulated one reported. */
        private static final class Log implements logisticspipes.request.RequestLog {

            final List<logisticspipes.request.resources.IResource> missing = new ArrayList<>();
            final List<logisticspipes.request.resources.IResource> used = new ArrayList<>();
            boolean made;
            private final logisticspipes.pipes.PipeItemsRequestLogistics pipe;

            Log(logisticspipes.pipes.PipeItemsRequestLogistics pipe) {
                this.pipe = pipe;
            }

            @Override
            public void handleMissingItems(List<logisticspipes.request.resources.IResource> resources) {
                missing.addAll(resources);
            }

            @Override
            public void handleSucessfullRequestOf(logisticspipes.request.resources.IResource item, logisticspipes.routing.order.LinkedLogisticsOrderList parts) {
                made = true;
                // A request table with the monitoring upgrade follows its orders from here, as for a player's request.
                if (pipe instanceof logisticspipes.interfaces.IRequestWatcher watcher) watcher.handleOrderList(item, parts);
            }

            @Override
            public void handleSucessfullRequestOfList(List<logisticspipes.request.resources.IResource> resources, logisticspipes.routing.order.LinkedLogisticsOrderList parts) {
                used.addAll(resources);
            }
        }

        /** One order at a request pipe or table. */
        static final class Order extends OrderDesk.Session {

            private static final int OPEN_WAIT = 6;
            private static final int STEP = 3;

            private final Bot bot;
            private final TileEntity te;
            private final int x, y, z;
            private final OrderDesk.Ask ask;
            private int phase;
            private int wait;

            Order(Bot bot, TileEntity te, OrderDesk.Ask ask) {
                this.bot = bot;
                this.te = te;
                this.x = te.xCoord;
                this.y = te.yCoord;
                this.z = te.zCoord;
                this.ask = ask;
            }

            private boolean next(int to) {
                phase = to;
                wait = 0;
                return true;
            }

            private boolean end(String code, String message) {
                abort();
                return fail(code, message);
            }

            @Override
            public void abort() {
                if (!bot.online()) return;
                if (bot.player().openContainer instanceof logisticspipes.utils.gui.DummyContainer) bot.conn().closeWindow();
            }

            @Override
            public boolean tick() {
                try {
                    return step(bot.player());
                } catch (Throwable t) {
                    AiPlayerMod.LOG.warn("Ordering at a Logistics Pipes request pipe failed", t);
                    return end("invalid", "the request pipe could not be used: " + t);
                }
            }

            private boolean step(EntityPlayerMP p) {
                switch (phase) {
                    case 0: {
                        if (ask.choices() != null && !ask.choices().entrySet().isEmpty()) return fail("invalid", "a request pipe gives no choices: it takes an item and a count");
                        if (ask.fluid() != null) return fail("invalid", "this request pipe orders items; a fluid is not ordered here");
                        if (ask.count() > Integer.MAX_VALUE) return fail("invalid", "a request pipe takes at most " + Integer.MAX_VALUE + " in one order");
                        if (te.isInvalid() || pipe(te) == null) return fail("invalid", "the request pipe is gone");
                        // A player clicks what the crosshair is on: a face of the pipe has to be seen.
                        double[] seen = Reach.canReach(p, x, y, z) ? Sight.lookPoint(p, x, y, z, -1, null, false) : null;
                        if (seen == null) return fail("out_of_reach", "the request pipe cannot be seen from here: it is out of reach, or something stands between the bot and it");
                        if (p.openContainer != p.inventoryContainer) bot.conn().closeWindow();
                        Motion.face(p, x + seen[1], y + seen[2], z + seen[3]);
                        int face = (int) seen[0];
                        float hx = (float) seen[1], hy = (float) seen[2], hz = (float) seen[3];
                        if (opensBareHanded(te)) {
                            ContainerSession.clickEmptyHanded(bot, x, y, z, face, hx, hy, hz);
                        } else {
                            int wrench = -1;
                            ItemStack[] inv = p.inventory.mainInventory;
                            for (int i = 0; i < inv.length && i < Inventories.CARRY_SLOTS && wrench < 0; i++) {
                                if (inv[i] != null && logisticspipes.proxy.SimpleServiceLocator.toolWrenchHandler.isWrench(inv[i].getItem())) wrench = i;
                            }
                            if (wrench < 0) return fail("no_tool", "a Request Logistics Pipe opens only for a wrench in hand, and the bot carries none; nothing was ordered");
                            Inventories.hold(bot, wrench);
                            bot.conn().useOnBlock(x, y, z, face, hx, hy, hz);
                        }
                        return next(1);
                    }
                    case 1:
                        if (bot.clickWasRefused(x, y, z)) return fail("denied", "the click on the request pipe was refused here");
                        if (p.openContainer instanceof logisticspipes.utils.gui.DummyContainer) return next(2);
                        if (++wait >= OPEN_WAIT) return end("denied", "the request pipe did not open: the network's security station does not let this player request, or the wrench may not be used here");
                        return true;
                    case 2: {
                        if (++wait < STEP) return true;
                        if (!(p.openContainer instanceof logisticspipes.utils.gui.DummyContainer)) return end("denied", "the request pipe closed while it was being used");
                        logisticspipes.pipes.PipeItemsRequestLogistics pipe = pipe(te);
                        if (te.isInvalid() || pipe == null) return end("invalid", "the request pipe is gone");
                        List<OrderDesk.Offer> offers = offers(te);
                        OrderDesk.Offer entry = null;
                        if (offers != null) for (OrderDesk.Offer o : offers) {
                            // Of several that match, the plain one before those that carry data of their own.
                            if (ask.item().matches(o.prototype()) && (entry == null || !o.prototype().hasTagCompound())) entry = o;
                        }
                        if (entry == null) return end("not_offered", "the network reached from this pipe neither has nor can make " + ask.label() + "; nothing was ordered");
                        result.add("item", OrderDesk.describe(entry.prototype(), ask.count(), entry.craftable()));
                        result.addProperty("inStock", entry.stock());
                        logisticspipes.utils.item.ItemIdentifierStack wanted = logisticspipes.utils.item.ItemIdentifier.get(entry.prototype()).makeStack((int) ask.count());
                        Log quote = new Log(null);
                        logisticspipes.request.RequestTree.simulate(wanted.clone(), pipe, quote);
                        result.add("quote", J.obj("uses", things(quote.used), "missing", things(quote.missing)));
                        result.addProperty("placed", false);
                        if (!quote.missing.isEmpty()) return end("missing_ingredients", "the network lacks what " + ask.count() + " of " + ask.label() + " needs (quote.missing); nothing was ordered. A pipe that is not joined to the network reads the same way");
                        if (ask.quoteOnly()) return next(3);
                        // As the mod does for a player's request: it costs power, and all of it is promised or none is.
                        if (!pipe.useEnergy(5)) return end("no_power", "the Logistics Pipes network has no power for a request; nothing was ordered");
                        Log made = new Log(pipe);
                        logisticspipes.request.RequestTree.request(wanted.clone(), pipe, made, null);
                        if (!made.made) {
                            result.getAsJsonObject("quote").add("missing", things(made.missing));
                            return end("missing_ingredients", "the network could not promise " + ask.count() + " of " + ask.label() + " (quote.missing); nothing was ordered");
                        }
                        result.addProperty("placed", true);
                        return next(3);
                    }
                    default:
                        abort();
                        return false;
                }
            }
        }
    }
}
