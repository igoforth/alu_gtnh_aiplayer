package alu.aiplayer.act;

import java.util.ArrayList;
import java.util.List;

import net.minecraft.entity.player.EntityPlayerMP;
import net.minecraft.inventory.Container;
import net.minecraft.item.ItemStack;
import net.minecraft.tileentity.TileEntity;
import net.minecraftforge.common.util.ForgeDirection;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;

import alu.aiplayer.AiPlayerMod;
import alu.aiplayer.bot.Bot;
import alu.aiplayer.bot.Motion;
import alu.aiplayer.util.J;
import alu.aiplayer.util.Reflect;

/**
 * Ordering from an Applied Energistics 2 network, the way a player does it at a terminal: pick an entry the network
 * can make, give the amount, read the plan the network works out, choose a crafting CPU or leave that to the network,
 * and start. What is made goes into the network's storage.
 * <p>
 * The steps are the messages a client sends, handed to what the server runs when they arrive, so the network's own
 * rules (security, power, which CPU may take the job) all apply. The plan lives only while its screen is open, so a
 * quote and the start that follows it are one visit to the terminal.
 * <p>
 * Everything of the mod is touched only inside {@link Ae2}, which is not loaded unless the mod is there.
 */
public final class MeOrders {

    private MeOrders() {}

    /** The terminal on that face of the block (-1 for whichever there is); null when the block carries none. */
    static OrderDesk at(TileEntity te, int side) {
        if (!MeNetworks.usable()) return null;
        int[] sides = MeNetworks.terminalSides(te);
        if (sides.length == 0) return null;
        int use = -1;
        if (side < 0) use = MeNetworks.terminalSide(te, null);
        else for (int s : sides) if (s == side) use = s;
        return use < 0 ? null : new Desk(te, use);
    }

    private static final class Desk implements OrderDesk {

        private final TileEntity te;
        private final int side;

        Desk(TileEntity te, int side) {
            this.te = te;
            this.side = side;
        }

        @Override
        public String kind() {
            return "me_terminal";
        }

        @Override
        public int side() {
            return side;
        }

        @Override
        public List<Offer> offers() {
            try {
                return Ae2.offers(te, side);
            } catch (Throwable t) {
                AiPlayerMod.LOG.warn("Cannot read what an ME network offers", t);
                return null;
            }
        }

        @Override
        public JsonObject orders() {
            try {
                return Ae2.orders(te, side);
            } catch (Throwable t) {
                AiPlayerMod.LOG.warn("Cannot read an ME network's crafting CPUs", t);
                return J.obj("tracked", false, "note", "the network's crafting CPUs could not be read");
            }
        }

        @Override
        public JsonObject arrives() {
            return J.obj("where", "network", "note", "what is made goes into the ME network's storage; take it at a terminal");
        }

        @Override
        public Session order(Bot bot, Ask ask) {
            return new Ae2.Order(bot, te.xCoord, te.yCoord, te.zCoord, side, ask);
        }

        @Override
        public Session cancel(Bot bot, JsonObject which) {
            return new Ae2.Cancel(bot, te.xCoord, te.yCoord, te.zCoord, side, which);
        }
    }

    /** Everything that names Applied Energistics 2. Loaded only when the mod is. */
    private static final class Ae2 {

        private static appeng.api.networking.IGrid grid(TileEntity te, int side) {
            if (!(te instanceof appeng.api.parts.IPartHost host)) return null;
            appeng.api.parts.IPart part = host.getPart(ForgeDirection.getOrientation(side));
            appeng.api.networking.IGridNode node = part == null ? null : part.getGridNode();
            return node == null || !node.isActive() ? null : node.getGrid();
        }

        static List<OrderDesk.Offer> offers(TileEntity te, int side) {
            appeng.api.networking.IGrid grid = grid(te, side);
            if (grid == null) return null;
            appeng.api.networking.storage.IStorageGrid storage = grid.getCache(appeng.api.networking.storage.IStorageGrid.class);
            List<OrderDesk.Offer> out = offers(storage.getItemInventory());
            for (appeng.api.storage.data.IAEFluidStack f : storage.getFluidInventory().getStorageList()) {
                if (f == null || f.getFluid() == null || (f.getStackSize() <= 0 && !f.isCraftable())) continue;
                out.add(new OrderDesk.Offer(null, f.getFluid().getName(), f.getDisplayName(), Math.max(0, f.getStackSize()), f.isCraftable()));
            }
            return out;
        }

        private static List<OrderDesk.Offer> offers(appeng.api.storage.IMEMonitor<appeng.api.storage.data.IAEItemStack> monitor) {
            List<OrderDesk.Offer> out = new ArrayList<>();
            if (monitor == null) return out;
            for (appeng.api.storage.data.IAEItemStack s : monitor.getStorageList()) {
                if (s == null || (s.getStackSize() <= 0 && !s.isCraftable())) continue;
                ItemStack one = s.getItemStack();
                if (one == null || one.getItem() == null) continue;
                one.stackSize = 1;
                out.add(new OrderDesk.Offer(one, null, null, Math.max(0, s.getStackSize()), s.isCraftable()));
            }
            return out;
        }

        /** One thing of a plan or a job, with its count: an item as items are described, anything else by its name. */
        private static JsonObject thing(appeng.api.storage.data.IAEStack<?> s, long count) {
            if (s instanceof appeng.api.storage.data.IAEItemStack item) {
                ItemStack one = item.getItemStack();
                if (one != null && one.getItem() != null) return OrderDesk.describe(one, count, null);
            }
            if (s instanceof appeng.api.storage.data.IAEFluidStack fluid && fluid.getFluid() != null) {
                return OrderDesk.fluid(fluid.getFluid().getName(), s.getDisplayName(), count, null);
            }
            return J.obj("name", s.getDisplayName(), "count", count, "notAnItem", true);
        }

        static JsonObject orders(TileEntity te, int side) {
            appeng.api.networking.IGrid grid = grid(te, side);
            if (grid == null) return J.obj("tracked", false, "note", "the terminal is dark: its network has no power or no channel for it");
            appeng.api.networking.crafting.ICraftingGrid crafting = grid.getCache(appeng.api.networking.crafting.ICraftingGrid.class);
            JsonArray cpus = new JsonArray();
            for (appeng.api.networking.crafting.ICraftingCPU cpu : crafting.getCpus()) {
                JsonObject o = J.obj("name", cpu.getName(), "busy", cpu.isBusy(), "storage", cpu.getAvailableStorage(), "coProcessors", cpu.getCoProcessors());
                if (cpu.isBusy()) {
                    appeng.api.storage.data.IAEStack<?> making = cpu.getFinalMultiOutput();
                    if (making != null) o.add("making", thing(making, making.getStackSize()));
                    J.put(o, "remaining", cpu.getRemainingItemCount(), "of", cpu.getStartItemCount());
                    if (cpu.isSuspended()) o.addProperty("suspended", true);
                    String by = cpu.getSourcePlayer();
                    if (by != null && !by.isEmpty()) o.addProperty("by", by);
                }
                cpus.add(o);
            }
            return J.obj("tracked", true, "cpus", cpus);
        }

        /** One visit to a terminal: opens it, then does what the visit is for on the screens that follow. */
        abstract static class Visit extends OrderDesk.Session {

            private static final int OPEN_WAIT = 6;
            static final int STEP = 3;

            final Bot bot;
            final int x, y, z, side;
            /** 0 and 1 are the opening; what follows is the visit's own. */
            int phase;
            int wait;

            Visit(Bot bot, int x, int y, int z, int side) {
                this.bot = bot;
                this.x = x;
                this.y = y;
                this.z = z;
                this.side = side;
            }

            /** Why the visit cannot be made as asked, before anything is clicked; null when it can. */
            abstract String refusal();

            /** One tick at the open terminal, from phase 2 on. */
            abstract boolean at(EntityPlayerMP p, Container c) throws Exception;

            final boolean next(int to) {
                phase = to;
                wait = 0;
                return true;
            }

            /** Fails after closing whatever of the terminal is open. */
            final boolean end(String code, String message) {
                abort();
                return fail(code, message);
            }

            @Override
            public void abort() {
                if (!bot.online()) return;
                EntityPlayerMP p = bot.player();
                if (p.openContainer instanceof appeng.container.AEBaseContainer) bot.conn().closeWindow();
            }

            @Override
            public boolean tick() {
                try {
                    EntityPlayerMP p = bot.player();
                    Container c = p.openContainer;
                    if (phase == 0) {
                        String refusal = refusal();
                        if (refusal != null) return fail("invalid", refusal);
                        // A player clicks what the crosshair is on: the terminal's face has to be seen.
                        double[] seen = Reach.canReach(p, x, y, z) ? Sight.lookPoint(p, x, y, z, side, null, false) : null;
                        if (seen == null) return fail("out_of_reach", "the terminal's face cannot be seen from here: it is out of reach, or something stands between the bot and it");
                        if (c != p.inventoryContainer) bot.conn().closeWindow();
                        Motion.face(p, x + seen[1], y + seen[2], z + seen[3]);
                        ContainerSession.clickEmptyHanded(bot, x, y, z, side, (float) seen[1], (float) seen[2], (float) seen[3]);
                        return next(1);
                    }
                    if (phase == 1) {
                        if (bot.clickWasRefused(x, y, z)) return fail("denied", "the click on the terminal was refused here");
                        if (c instanceof appeng.container.implementations.ContainerMEMonitorable m) {
                            if (!MeNetworks.screenOnline(m)) return end("denied", "the ME terminal is dark: its network has no power or no channel for it; nothing was done");
                            return next(2);
                        }
                        if (++wait >= OPEN_WAIT) return end("denied", "the ME terminal did not open: its network's security does not let this player use it");
                        return true;
                    }
                    return at(p, c);
                } catch (Throwable t) {
                    AiPlayerMod.LOG.warn("A visit to an ME terminal failed", t);
                    return end("invalid", "the ME terminal could not be used: " + t);
                }
            }
        }

        /** Takes back the job one crafting CPU is working on, at the terminal's crafting status screen. */
        static final class Cancel extends Visit {

            private final String cpu;

            Cancel(Bot bot, int x, int y, int z, int side, JsonObject which) {
                super(bot, x, y, z, side);
                cpu = which == null ? null : J.str(which, "cpu", null);
            }

            @Override
            String refusal() {
                return cpu == null || cpu.trim().isEmpty() ? "an ME network's order is named by the crafting CPU working on it: give cpu" : null;
            }

            @Override
            boolean at(EntityPlayerMP p, Container c) throws Exception {
                switch (phase) {
                    case 2: {
                        if (++wait < STEP) return true;
                        if (!(c instanceof appeng.container.implementations.ContainerMEMonitorable)) return end("denied", "the ME terminal closed while it was being used");
                        new appeng.core.sync.packets.PacketSwitchGuis(appeng.core.sync.GuiBridge.GUI_CRAFTING_STATUS).serverPacketData(null, null, p);
                        if (!(p.openContainer instanceof appeng.container.implementations.ContainerCraftingStatus)) {
                            return end("denied", "the crafting status screen did not open: the network's security does not let this player craft");
                        }
                        return next(3);
                    }
                    case 3: {
                        if (!(c instanceof appeng.container.implementations.ContainerCraftingStatus status)) return end("denied", "the crafting status screen closed while it was being used");
                        // The list of CPUs is filled in as the screen is kept up to date.
                        status.detectAndSendChanges();
                        if (++wait < STEP) return true;
                        appeng.container.implementations.CraftingCPUStatus chosen = null;
                        List<String> names = new ArrayList<>();
                        for (appeng.container.implementations.CraftingCPUStatus s : status.getCPUs()) {
                            names.add(s.getName());
                            if (cpu.trim().equalsIgnoreCase(s.getName())) chosen = s;
                        }
                        if (chosen == null) return end("invalid", "the network has no crafting CPU named " + cpu.trim() + "; it has: " + String.join(", ", names));
                        result.addProperty("cpu", chosen.getName());
                        result.addProperty("cancelled", false);
                        if (!chosen.isBusy()) return end("invalid", "the crafting CPU " + chosen.getName() + " is working on nothing; nothing was changed");
                        appeng.api.storage.data.IAEStack<?> making = chosen.getCrafting();
                        if (making != null) result.add("was", thing(making, making.getStackSize()));
                        result.addProperty("remaining", chosen.getRemainingItems());
                        new appeng.core.sync.packets.PacketValueConfig("CPUTable.Cpu.Set", Integer.toString(chosen.getSerial())).serverPacketData(null, null, p);
                        return next(4);
                    }
                    case 4: {
                        if (!(c instanceof appeng.container.implementations.ContainerCraftingStatus status)) return end("denied", "the crafting status screen closed while it was being used");
                        status.detectAndSendChanges();
                        if (++wait < STEP) return true;
                        new appeng.core.sync.packets.PacketValueConfig("TileCrafting.Cancel", "Cancel").serverPacketData(null, null, p);
                        return next(5);
                    }
                    case 5: {
                        if (c instanceof appeng.container.implementations.ContainerCraftingStatus status) {
                            status.detectAndSendChanges();
                            if (++wait < STEP) return true;
                            for (appeng.container.implementations.CraftingCPUStatus s : status.getCPUs()) {
                                if (result.get("cpu").getAsString().equals(s.getName()) && s.isBusy()) {
                                    return end("denied", "the crafting CPU " + s.getName() + " is still working: the network did not take the job back");
                                }
                            }
                        }
                        result.addProperty("cancelled", true);
                        abort();
                        return false;
                    }
                    default:
                        abort();
                        return false;
                }
            }
        }

        /** One order at a terminal. */
        static final class Order extends Visit {

            /** How long the network may take to work a plan out: big ones take many ticks. */
            private static final int QUOTE_WAIT = 20 * 60;

            private final OrderDesk.Ask ask;
            private String cpuName;

            Order(Bot bot, int x, int y, int z, int side, OrderDesk.Ask ask) {
                super(bot, x, y, z, side);
                this.ask = ask;
            }

            @Override
            String refusal() {
                if (ask.choices() != null) {
                    for (java.util.Map.Entry<String, com.google.gson.JsonElement> e : ask.choices().entrySet()) {
                        if (!"cpu".equals(e.getKey())) return "an ME terminal has no choice named " + e.getKey() + "; its one choice is cpu, the name of a crafting CPU";
                    }
                }
                return null;
            }

            @Override
            boolean at(EntityPlayerMP p, Container c) throws Exception {
                switch (phase) {
                    case 2: {
                        if (++wait < STEP) return true;
                        if (!(c instanceof appeng.container.implementations.ContainerMEMonitorable m)) return end("denied", "the ME terminal closed while it was being used");
                        if (!MeNetworks.screenOnline(m)) return end("denied", "the ME terminal is dark: its network has no power or no channel for it; nothing was ordered");
                        Object target = m.getTarget();
                        if (!(target instanceof appeng.api.storage.ITerminalHost host)) return end("invalid", "that terminal shows no list to order from");
                        appeng.api.storage.data.IAEStack<?> entry = null;
                        long stock = 0;
                        boolean listed = false;
                        if (ask.fluid() != null) {
                            for (appeng.api.storage.data.IAEFluidStack f : host.getFluidInventory().getStorageList()) {
                                if (f == null || f.getFluid() == null || !ask.fluid().equalsIgnoreCase(f.getFluid().getName())) continue;
                                listed = true;
                                stock += Math.max(0, f.getStackSize());
                                if (f.isCraftable()) entry = f;
                            }
                        } else {
                            for (appeng.api.storage.data.IAEItemStack i : host.getItemInventory().getStorageList()) {
                                if (i == null || !ask.item().matches(i.getItemStack())) continue;
                                listed = true;
                                stock += Math.max(0, i.getStackSize());
                                // Of several that match, the plain one before those that carry data of their own.
                                if (i.isCraftable() && (entry == null || !i.getItemStack().hasTagCompound())) entry = i;
                            }
                        }
                        if (entry == null) {
                            return end("not_craftable", listed
                                ? "the network has " + stock + " of " + ask.label() + " and no pattern to make more; nothing was ordered"
                                : "the network neither has nor can make " + ask.label() + "; nothing was ordered");
                        }
                        result.add("item", thing(entry, ask.count()));
                        result.addProperty("inStock", stock);
                        // A client names the entry under its cursor, then says how it clicked.
                        m.setTargetStack(entry.copy());
                        new appeng.core.sync.packets.PacketMonitorableAction(appeng.helpers.MonitorableAction.AUTO_CRAFT, 0).serverPacketData(null, null, p);
                        if (!(p.openContainer instanceof appeng.container.implementations.ContainerCraftAmount)) {
                            return end("denied", "the terminal did not let this player order: the network's security does not let it craft");
                        }
                        return next(3);
                    }
                    case 3: {
                        if (++wait < STEP) return true;
                        if (!(c instanceof appeng.container.implementations.ContainerCraftAmount)) return end("denied", "the terminal closed while the amount was being given");
                        new appeng.core.sync.packets.PacketCraftRequest(ask.count(), false, false, appeng.api.config.CraftingMode.STANDARD, false).serverPacketData(null, null, p);
                        if (!(p.openContainer instanceof appeng.container.implementations.ContainerCraftConfirm)) {
                            return end("denied", "the network did not take the request: it worked no plan out");
                        }
                        return next(4);
                    }
                    case 4: {
                        if (!(c instanceof appeng.container.implementations.ContainerCraftConfirm confirm)) return end("denied", "the terminal closed while the network worked the plan out");
                        confirm.detectAndSendChanges();
                        if (!confirm.isValidContainer()) return end("invalid", "the network could not work a plan out for " + ask.label());
                        appeng.api.networking.crafting.ICraftingJob<?> job = Reflect.field(confirm, "result");
                        if (job == null) {
                            if (++wait > QUOTE_WAIT) return end("timeout", "the network was still working the plan out after " + QUOTE_WAIT / 20 + " seconds; nothing was ordered");
                            return true;
                        }
                        return next(5);
                    }
                    case 5: {
                        if (!(c instanceof appeng.container.implementations.ContainerCraftConfirm confirm)) return end("denied", "the terminal closed before the order was started");
                        // The list of CPUs that could take the job is filled in on the pass after the plan is known.
                        confirm.detectAndSendChanges();
                        if (++wait < STEP) return true;
                        appeng.api.networking.crafting.ICraftingJob<?> job = Reflect.field(confirm, "result");
                        if (job == null) return end("invalid", "the network dropped the plan before it could be started");
                        return decide(p, confirm, job);
                    }
                    default:
                        abort();
                        return false;
                }
            }

            @SuppressWarnings({ "unchecked", "rawtypes" })
            private JsonObject quote(appeng.container.implementations.ContainerCraftConfirm confirm, appeng.api.networking.crafting.ICraftingJob job) {
                JsonArray uses = new JsonArray(), crafts = new JsonArray(), missing = new JsonArray();
                appeng.api.storage.data.IItemList<appeng.api.storage.data.IAEStack<?>> plan = appeng.api.AEApi.instance()
                    .storage()
                    .createAEStackList();
                job.populatePlan(plan);
                appeng.crafting.MECraftingInventory before = job.getStorageAtBeginning();
                for (appeng.api.storage.data.IAEStack<?> planned : plan) {
                    long use = planned.getStackSize(), lacking = 0;
                    if (job.isSimulation() && use > 0) {
                        // What the plan takes from stock and the stock does not have is what is missing.
                        appeng.api.storage.data.IAEStack asked = planned.copy();
                        asked.reset();
                        asked.setStackSize(use);
                        appeng.api.storage.data.IAEStack there = before.extractItems(asked, appeng.api.config.Actionable.SIMULATE, confirm.getActionSource());
                        long have = there == null ? 0 : there.getStackSize();
                        lacking = use - have;
                        use = have;
                    }
                    if (use > 0) uses.add(thing(planned, use));
                    if (planned.getCountRequestable() > 0) crafts.add(thing(planned, planned.getCountRequestable()));
                    if (lacking > 0) missing.add(thing(planned, lacking));
                }
                JsonObject q = J.obj("uses", uses, "crafts", crafts, "missing", missing, "bytes", job.getByteTotal());
                String error = job.getErrorMessage();
                if (error != null && !error.isEmpty()) q.addProperty("error", error);
                JsonArray cpus = new JsonArray();
                for (appeng.container.implementations.CraftingCPUStatus s : confirm.cpuTable.getCPUs()) {
                    cpus.add(J.obj("name", s.getName(), "busy", s.isBusy(), "storage", s.getStorage(), "coProcessors", s.getCoprocessors(), "canTake", confirm.cpuMatches(s)));
                }
                q.add("cpus", cpus);
                return q;
            }

            private boolean decide(EntityPlayerMP p, appeng.container.implementations.ContainerCraftConfirm confirm, appeng.api.networking.crafting.ICraftingJob<?> job) throws Exception {
                result.add("quote", quote(confirm, job));
                result.addProperty("placed", false);
                if (job.isSimulation()) return end("missing_ingredients", "the network lacks ingredients for " + ask.count() + " of " + ask.label() + " (quote.missing); nothing was ordered");
                if (ask.quoteOnly()) return next(6);
                List<appeng.container.implementations.CraftingCPUStatus> cpus = confirm.cpuTable.getCPUs();
                String wanted = ask.choices() == null ? null : J.str(ask.choices(), "cpu", null);
                if (wanted != null) {
                    appeng.container.implementations.CraftingCPUStatus chosen = null;
                    for (appeng.container.implementations.CraftingCPUStatus s : cpus) if (wanted.equalsIgnoreCase(s.getName())) chosen = s;
                    if (chosen == null) return end("invalid", "the network has no crafting CPU named " + wanted + " (quote.cpus names them); nothing was ordered");
                    if (!confirm.cpuMatches(chosen)) return end("no_cpu", "the crafting CPU " + wanted + " is busy, too small for this job or closed to players; nothing was ordered");
                    new appeng.core.sync.packets.PacketValueConfig("CPUTable.Cpu.Set", Integer.toString(chosen.getSerial())).serverPacketData(null, null, p);
                    cpuName = chosen.getName();
                } else {
                    boolean any = false;
                    for (appeng.container.implementations.CraftingCPUStatus s : cpus) any |= confirm.cpuMatches(s);
                    if (!any) return end("no_cpu", "no crafting CPU can take this job now: each is busy, too small (the job needs " + job.getByteTotal() + " bytes) or closed to players; nothing was ordered");
                    appeng.container.implementations.CraftingCPUStatus selected = confirm.cpuTable.getSelectedCPU();
                    cpuName = selected == null ? null : selected.getName();
                }
                new appeng.core.sync.packets.PacketValueConfig("Terminal.Start", "Start").serverPacketData(null, null, p);
                // A started job sends the player back to the terminal's list; a refused one leaves this screen open.
                if (p.openContainer instanceof appeng.container.implementations.ContainerCraftConfirm) {
                    return end("not_started", "the network did not start the job: its stock or its CPUs changed since the plan was worked out; nothing was ordered");
                }
                result.addProperty("placed", true);
                if (cpuName != null && !cpuName.isEmpty()) result.addProperty("cpu", cpuName);
                return next(6);
            }
        }
    }
}
