package alu.aiplayer.bot;

import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.WeakHashMap;

import net.minecraft.entity.player.EntityPlayer;
import net.minecraft.entity.player.EntityPlayerMP;
import net.minecraft.inventory.Container;
import net.minecraft.item.ItemStack;
import net.minecraft.nbt.NBTTagCompound;
import net.minecraft.tileentity.TileEntity;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;

import alu.aiplayer.act.Controls;
import alu.aiplayer.bridge.RpcException;
import alu.aiplayer.util.J;
import alu.aiplayer.util.Names;

/**
 * The Vending Machine's trade list and its buy click (MTEVendingMachineGui's trade panel, TradeItemDisplayWidget and
 * NetTradeRequestSync.sendTradeRequest). The machine's screen keeps its wallet amounts, its wallet mode and its eject
 * switches on the server, where they are ordinary controls; the list of trades is drawn by the client from the
 * player's own trade state, and a click on one sends the machine a request of the mod's own.
 * <p>
 * The machine's server takes such a request from anyone, for any machine. A player can only send one for the machine
 * whose screen it has open, so that is checked here. The machine works a request off on a later tick and answers the
 * same whether the trade went through or not: what came of it shows in the wallet, in the output slots and in the
 * count of trades made, which {@code lastBuy} reads.
 * <p>
 * Two more things only the client does. The machine serves one player at a time and is told that the player is done
 * by a message the client sends when its screen goes (TradeMainPanel.dispose, NetResetVMUser): without it the machine
 * answers everyone else "Someone is using the vending machine" until the server restarts. And what the machine gives
 * out, goods bought and coins ejected alike, lies in its output grid until the player takes it: while the bot has the
 * screen open each stack is taken as it lands, a shift-click on it, and {@code collect} does the same at once.
 */
final class VendingMachineClient implements ModClient {

    private static final String P = "com.cubefury.vendingmachine.";
    private static final int SHOWN = 40;

    private final Class<?> machine = Class.forName(P + "blocks.MTEVendingMachine");
    private final Method active = machine.getMethod("getActive");
    private final Method user = machine.getMethod("getCurrentUser");
    private final Class<?> tradeType = Class.forName(P + "trade.Trade");
    private final Class<?> walletMode = Class.forName(P + "blocks.gui.WalletMode");
    private final Method payable = machine.getMethod("checkTrade", tradeType, UUID.class, walletMode, boolean.class);
    private final Object trades = Class.forName(P + "trade.TradeManager").getField("INSTANCE").get(null);
    private final Class<?> groupType = Class.forName(P + "trade.TradeGroup");
    private final Method openGroups = trades.getClass().getMethod("getAvailableTradeGroups", UUID.class);
    private final Method openNow = trades.getClass().getMethod("canExecuteTrade", UUID.class, groupType);
    private final Method history = trades.getClass().getMethod("getTradeState", UUID.class, groupType);
    private final Field made = Class.forName(P + "trade.TradeHistory").getField("tradeCount");
    /** The numbers behind a trade's limit; a version of the mod that lacks one says nothing of that limit. */
    private final Field madeInWindow = optional(() -> Class.forName(P + "trade.TradeHistory").getField("cooldownTradeCount"));
    private final Field lastMade = optional(() -> Class.forName(P + "trade.TradeHistory").getField("lastTrade"));
    private final Field mostEver = optional(() -> groupType.getField("maxTrades"));
    private final Field window = optional(() -> groupType.getField("cooldown"));
    private final Method perWindow = optional(() -> trades.getClass().getMethod("getMaxTradesInCooldown", UUID.class));
    private final Method groupId = groupType.getMethod("getId");
    private final Method groupTrades = groupType.getMethod("getTrades");
    private final Field costs = tradeType.getField("fromCurrency");
    private final Field takes = tradeType.getField("fromItems");
    private final Field keeps = tradeType.getField("nonConsumedItems");
    private final Field gives = tradeType.getField("toItems");
    private final Class<?> coin = Class.forName(P + "trade.CurrencyItem");
    private final Field coinType = coin.getField("type");
    private final Field coinValue = coin.getField("value");
    private final Field coinId = Class.forName(P + "trade.CurrencyType").getField("id");
    private final Class<?> stack = Class.forName(P + "util.BigItemStack");
    private final Method stackItem = stack.getMethod("getBaseStack");
    private final Field stackCount = stack.getField("stackSize");
    private final Object names = Class.forName(P + "storage.NameCache").getField("INSTANCE").get(null);
    private final Method playerId = names.getClass().getMethod("getUUIDFromPlayer", EntityPlayer.class);
    private final Method request = Class.forName(P + "network.handlers.NetTradeRequestSync")
        .getMethod("onServer", NBTTagCompound.class, EntityPlayerMP.class);
    private final Object groupIdField = Enum.valueOf(idKinds(), "TRADEGROUP");
    private final Method writeId = groupIdField.getClass().getMethod("writeId", UUID.class, NBTTagCompound.class);
    private final Method done = Class.forName(P + "network.handlers.NetResetVMUser")
        .getMethod("onServer", NBTTagCompound.class, EntityPlayerMP.class);
    private final Method release = machine.getMethod("resetCurrentUser", EntityPlayer.class);
    private final Field outputs = machine.getField("outputItems");
    /** Per bot: the screen it had open at the last tick, and the vending machine that screen is of (null for any other). */
    private final Map<UUID, Object[]> open = new java.util.HashMap<>();

    VendingMachineClient() throws ReflectiveOperationException {}

    private interface Lookup<T> {

        T find() throws ReflectiveOperationException;
    }

    private static <T> T optional(Lookup<T> lookup) {
        try {
            return lookup.find();
        } catch (ReflectiveOperationException | RuntimeException e) {
            return null;
        }
    }

    @SuppressWarnings({ "unchecked", "rawtypes" })
    private static Class<? extends Enum> idKinds() throws ClassNotFoundException {
        return (Class<? extends Enum>) Class.forName(P + "util.NBTConverter$UuidValueType");
    }

    /** One trade a player can pick: a trade group and which of its trades. */
    private static final class Offer {

        Object group;
        Object trade;
        int order;
        /** Its number and what it gives for what: the same whatever the wallet holds. */
        String line;
        boolean open;
        /** How the trade's limits stand for the player's team now; empty when it has none or the mod does not say. */
        String limits = "";
    }

    /**
     * A trade group's limits as they stand for the player's team: how many of its trades may still be made in all,
     * and how many in each stretch of time. The second is one for each human member of the player's team who is online
     * (at least one while any member is online; TradeManager.getMaxTradesInCooldown capped by VendingQuota), counted
     * from the team's last trade, and the counts are the team's.
     */
    private String limits(UUID id, Object group) throws ReflectiveOperationException {
        if (mostEver == null || window == null || madeInWindow == null || lastMade == null || perWindow == null) return "";
        Object state = history.invoke(trades, id, group);
        List<String> out = new ArrayList<>();
        int most = mostEver.getInt(group);
        if (most != -1) out.add(Math.max(0, most - made.getInt(state)) + " of " + most + " left in all");
        int seconds = window.getInt(group);
        if (seconds != -1) {
            int each = (Integer) perWindow.invoke(trades, id);
            long last = lastMade.getLong(state);
            long since = last == -1 ? Long.MAX_VALUE : (System.currentTimeMillis() - last) / 1000;
            int used = since < seconds ? madeInWindow.getInt(state) : 0;
            out.add(
                Math.max(0, each - used) + " of " + each + " left for the next " + (since < seconds ? seconds - since : seconds)
                    + " s (" + each + " every " + seconds + " s: one for each human member of your team online)");
        }
        return out.isEmpty() ? "" : "; " + String.join("; ", out);
    }

    /** What the player has typed and picked on one open screen, and the last buy it sent. */
    private static final class Picked {

        String search = "";
        UUID group;
        int order;
        String boughtLine;
        Object boughtGroup;
        int madeBefore;
    }

    private final Map<Container, Picked> picked = new WeakHashMap<>();

    private Picked picked(Container c) {
        return picked.computeIfAbsent(c, k -> new Picked());
    }

    /** The vending machine whose screen this is; null for any other screen. */
    private Object machineOf(Container c) {
        try {
            Object data = c.getClass().getMethod("getGuiData").invoke(c);
            Object te = data.getClass().getMethod("getTileEntity").invoke(data);
            if (!(te instanceof TileEntity)) return null;
            Object mte = te.getClass().getMethod("getMetaTileEntity").invoke(te);
            return machine.isInstance(mte) ? mte : null;
        } catch (ReflectiveOperationException | RuntimeException e) {
            return null;
        }
    }

    /**
     * Tells the machine its player is done once the bot's screen of it is gone, however it went: what the client's
     * screen sends when it is disposed of.
     */
    @Override
    public void tick(Bot bot, EntityPlayerMP p) throws ReflectiveOperationException {
        Container c = p.openContainer;
        Object[] was = open.get(bot.uuid);
        if (was != null && was[0] == c) {
            // While its screen is open, what the machine gives out is taken as it lands, as a player standing at it
            // keeps shift-clicking the grid. What does not fit stays there.
            if (was[1] != null && bot.ticksOnline() % TAKE_EVERY == 0) take(p, c, was[1]);
            return;
        }
        Object now = c == null || c == p.inventoryContainer ? null : machineOf(c);
        // Opened again at once: the machine still has its player.
        if (was != null && was[1] != null && was[1] != now) leave(p, was[1]);
        if (now != null) ensureTeamWallet(c);
        if (c == null || c == p.inventoryContainer) open.remove(bot.uuid);
        else open.put(bot.uuid, new Object[] { c, now });
    }

    @Override
    public void prepareScreen(Bot bot, Container c) throws ReflectiveOperationException {
        if (machineOf(c) != null) ensureTeamWallet(c);
    }

    @Override
    public void adjustControls(Bot bot, Container c, JsonArray controls) throws ReflectiveOperationException {
        if (machineOf(c) == null) return;
        for (JsonElement e : controls) {
            JsonObject o = e.getAsJsonObject();
            if (isWalletModeKey(J.str(o, "key", ""))) {
                o.addProperty("readOnly", true);
                o.addProperty("label", "bots use only the team wallet (TEAM)");
            }
        }
    }

    private static boolean isWalletModeKey(String key) {
        return key.equals("walletMode") || key.startsWith("walletMode:");
    }

    /** Bots share only the team wallet and never hold or pay from a personal wallet. */
    private void ensureTeamWallet(Container c) {
        for (JsonElement e : Controls.list(c)) {
            JsonObject o = e.getAsJsonObject();
            String key = J.str(o, "key", "");
            if (!isWalletModeKey(key)) continue;
            if (!"TEAM".equalsIgnoreCase(J.str(o, "value", ""))) {
                try {
                    Controls.set(c, J.str(o, "panel", null), key, J.prim("TEAM"));
                    c.detectAndSendChanges();
                } catch (RuntimeException ignored) {}
            }
            return;
        }
    }

    private static final int TAKE_EVERY = 5;

    /** A shift-click on each stack in the output grid. Returns how many stacks were there. */
    private int take(EntityPlayerMP p, Container c, Object mte) throws ReflectiveOperationException {
        List<net.minecraft.inventory.Slot> stacks = waiting(c, mte);
        for (net.minecraft.inventory.Slot s : stacks) c.slotClick(s.slotNumber, 0, 1, p);
        if (!stacks.isEmpty()) c.detectAndSendChanges();
        return stacks.size();
    }

    private void leave(EntityPlayerMP p, Object mte) throws ReflectiveOperationException {
        Object te = machine.getMethod("getBaseMetaTileEntity").invoke(mte);
        if (!(te instanceof TileEntity) || ((TileEntity) te).getWorldObj() == null) {
            release.invoke(mte, p);
            return;
        }
        TileEntity tile = (TileEntity) te;
        NBTTagCompound tag = new NBTTagCompound();
        tag.setInteger("dim", tile.getWorldObj().provider.dimensionId);
        tag.setInteger("x", tile.xCoord);
        tag.setInteger("y", tile.yCoord);
        tag.setInteger("z", tile.zCoord);
        done.invoke(null, tag, p);
        // The message finds the machine by its place; one that is no longer there is told directly.
        release.invoke(mte, p);
    }

    /** The slots of the machine's output grid that hold something. */
    private List<net.minecraft.inventory.Slot> waiting(Container c, Object mte) throws ReflectiveOperationException {
        Object grid = outputs.get(mte);
        List<net.minecraft.inventory.Slot> out = new ArrayList<>();
        for (Object o : c.inventorySlots) {
            net.minecraft.inventory.Slot s = (net.minecraft.inventory.Slot) o;
            if (!s.getHasStack()) continue;
            try {
                if (s.getClass().getMethod("getItemHandler").invoke(s) == grid) out.add(s);
            } catch (NoSuchMethodException e) {
                // A slot of another kind: not one of the grid's.
            }
        }
        return out;
    }

    /** The wallet bots pay from: always TEAM. */
    private Object wallet(Container c) {
        ensureTeamWallet(c);
        Object[] modes = walletMode.getEnumConstants();
        for (Object m : modes) if ("TEAM".equalsIgnoreCase(m.toString())) return m;
        return modes[modes.length - 1];
    }

    private String things(List<?> stacks) throws ReflectiveOperationException {
        List<String> out = new ArrayList<>();
        for (Object s : stacks) {
            if (s == null) continue;
            ItemStack item = (ItemStack) stackItem.invoke(s);
            out.add(stackCount.getInt(s) + "× " + (item == null ? "?" : Names.displayName(item)));
        }
        return String.join(" + ", out);
    }

    /** Whether the wallet and the input slots hold what the trade costs: the machine's own check, changing nothing. */
    private boolean paid(EntityPlayerMP p, Object mte, Object mode, Offer o) throws ReflectiveOperationException {
        return (Boolean) payable.invoke(mte, o.trade, playerId.invoke(names, p), mode, true);
    }

    /** The trade's line with what stands in the way of buying it now, worked out for the lines that are shown. */
    private String shown(EntityPlayerMP p, Object mte, Object mode, Offer o) throws ReflectiveOperationException {
        return o.line + (!o.open ? " [not now" : paid(p, mte, mode, o) ? " [can buy" : " [cannot pay") + o.limits + "]";
    }

    /** Every trade open to the player at this machine, in the order the machine's own lists give them. */
    private List<Offer> offers(EntityPlayerMP p) throws ReflectiveOperationException {
        UUID id = (UUID) playerId.invoke(names, p);
        List<Offer> out = new ArrayList<>();
        for (Object group : (List<?>) openGroups.invoke(trades, id)) {
            if (group == null) continue;
            boolean open = (Boolean) openNow.invoke(trades, id, group);
            String limits = limits(id, group);
            List<?> list = (List<?>) groupTrades.invoke(group);
            for (int i = 0; i < list.size(); i++) {
                Object trade = list.get(i);
                Offer o = new Offer();
                o.group = group;
                o.trade = trade;
                o.order = i;
                o.open = open;
                o.limits = limits.isEmpty() && !open ? ": its limit is reached or it is cooling down" : limits;
                List<String> pay = new ArrayList<>();
                for (Object c : (List<?>) costs.get(trade)) pay.add(coinValue.getInt(c) + " " + coinId.get(coinType.get(c)) + " coin(s)");
                String items = things((List<?>) takes.get(trade));
                if (!items.isEmpty()) pay.add(items);
                String kept = things((List<?>) keeps.get(trade));
                o.line = (out.size() + 1) + ": " + things((List<?>) gives.get(trade)) + " for " + (pay.isEmpty() ? "nothing" : String.join(" + ", pay))
                    + (kept.isEmpty() ? "" : " (with " + kept + " in the input slots, kept)");
                out.add(o);
            }
        }
        return out;
    }

    private Offer chosen(List<Offer> offers, Picked t) throws ReflectiveOperationException {
        for (Offer o : offers) if (groupId.invoke(o.group).equals(t.group) && o.order == t.order) return o;
        return null;
    }

    @Override
    public void controls(Bot bot, Container c, JsonArray out) throws ReflectiveOperationException {
        Object mte = machineOf(c);
        if (mte == null) return;
        EntityPlayerMP p = bot.player();
        Picked t = picked(c);
        Object mode = wallet(c);
        List<Offer> offers = offers(p);
        String want = t.search.toLowerCase(Locale.ROOT);
        List<String> lines = new ArrayList<>();
        int matching = 0;
        for (Offer o : offers) {
            if (!want.isEmpty() && !o.line.toLowerCase(Locale.ROOT).contains(want)) continue;
            if (++matching <= SHOWN) lines.add(shown(p, mte, mode, o));
        }
        Offer now = chosen(offers, t);
        out.add(J.obj("key", "search", "kind", "text", "value", t.search, "label", "narrows the trades listed to those containing it"));
        JsonObject list = J.obj(
            "key", "trade", "kind", "choice", "value", now == null ? "none" : shown(p, mte, mode, now), "options", J.strings(lines),
            "label", offers.isEmpty() ? "no trade is open to you at this machine" : "by its number or its line; it pays from the team wallet (bots use only TEAM) and from the input slots");
        if (matching > SHOWN) list.addProperty("more", matching - SHOWN);
        out.add(list);
        out.add(J.obj("key", "buy", "kind", "button", "label", "ask the machine for the chosen trade once; lastBuy says what came of it"));
        int stacks = waiting(c, mte).size();
        out.add(J.obj(
            "key", "collect", "kind", "button",
            "label", "take what is in the machine's output grid into your inventory now (" + stacks
                + " stack(s) there). Goods bought and coins ejected land there a stack every half second and are taken by themselves while this screen is open; what stays did not fit"));
        if (t.boughtLine != null) {
            UUID id = (UUID) playerId.invoke(names, p);
            boolean through = made.getInt(history.invoke(trades, id, t.boughtGroup)) > t.madeBefore;
            out.add(J.obj(
                "key", "lastBuy", "kind", "text", "readOnly", true,
                "value", (through ? "went through: " : "not through (the machine works a request off a tick or two later; if it stays so, it was refused): ") + t.boughtLine
                    + (through ? "; the goods land in your inventory by themselves, a stack every half second, while this screen stays open" : "")));
        }
    }

    @Override
    public boolean setControl(Bot bot, Container c, String key, JsonElement value, String typed) {
        Object mte = machineOf(c);
        if (mte == null) return false;
        if (isWalletModeKey(key)) {
            String wanted = (typed != null ? typed : value == null || value.isJsonNull() ? "" : value.getAsString()).trim();
            if ("TEAM".equalsIgnoreCase(wanted)) {
                ensureTeamWallet(c);
                return true;
            }
            throw RpcException.badRequest("bots use only the team wallet (walletMode TEAM), never a personal wallet");
        }
        if (!(key.equals("search") || key.equals("trade"))) return false;
        Picked t = picked(c);
        String text = typed != null ? typed : value == null || value.isJsonNull() ? "" : value.getAsString();
        if (key.equals("search")) {
            t.search = text.trim();
            return true;
        }
        try {
            List<Offer> offers = offers(bot.player());
            // By its number, or by its line as listed (the note in brackets at its end left aside).
            String wanted = text.trim().replaceFirst("\\s*\\[[^\\]]*\\]$", "");
            for (Offer o : offers) {
                if (!o.line.equals(wanted) && !o.line.startsWith(wanted + ":")) continue;
                t.group = (UUID) groupId.invoke(o.group);
                t.order = o.order;
                return true;
            }
        } catch (ReflectiveOperationException e) {
            throw new IllegalStateException(e);
        }
        throw RpcException.badRequest("no trade open to you here has that number or line; the trade control lists them, and search narrows the list");
    }

    @Override
    public boolean pressControl(Bot bot, Container c, String key) {
        Object mte = machineOf(c);
        if (mte == null || !(key.equals("buy") || key.equals("collect"))) return false;
        EntityPlayerMP p = bot.player();
        Picked t = picked(c);
        try {
            if (key.equals("collect")) {
                take(p, c, mte);
                return true;
            }
            if (!(Boolean) active.invoke(mte)) throw new RpcException("invalid", "the vending machine is not running (its structure is incomplete or it is switched off); nothing was asked for");
            if (user.invoke(mte) != p) throw new RpcException("invalid", "another player is using this vending machine; nothing was asked for");
            Object mode = wallet(c);
            Offer o = chosen(offers(p), t);
            if (o == null) throw RpcException.badRequest("choose a trade first: set the trade control to one of its lines");
            if (!o.open) throw new RpcException("invalid", "that trade is not open now" + o.limits + "; nothing was asked for");
            if (!paid(p, mte, mode, o)) throw new RpcException("no_material", "the wallet and the input slots do not hold what that trade costs; nothing was asked for");
            UUID id = (UUID) playerId.invoke(names, p);
            UUID group = (UUID) groupId.invoke(o.group);
            TileEntity te = (TileEntity) machine.getMethod("getBaseMetaTileEntity").invoke(mte);
            // What a click on the trade sends, handed to what the server runs when it arrives.
            NBTTagCompound tag = new NBTTagCompound();
            writeId.invoke(groupIdField, group, tag);
            tag.setInteger("tradeGroupOrder", o.order);
            tag.setInteger("dim", p.dimension);
            tag.setInteger("x", te.xCoord);
            tag.setInteger("y", te.yCoord);
            tag.setInteger("z", te.zCoord);
            tag.setByte("wallet", (byte) ((Enum<?>) mode).ordinal());
            t.boughtLine = o.line;
            t.boughtGroup = o.group;
            t.madeBefore = made.getInt(history.invoke(trades, id, o.group));
            request.invoke(null, tag, p);
            return true;
        } catch (ReflectiveOperationException e) {
            throw new IllegalStateException(e);
        }
    }
}
