package alu.aiplayer.bot;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.TreeSet;

import net.minecraft.entity.player.EntityPlayer;
import net.minecraft.entity.player.EntityPlayerMP;
import net.minecraft.inventory.Container;
import net.minecraft.item.ItemStack;
import net.minecraft.util.IChatComponent;
import net.minecraft.util.StatCollector;
import net.minecraftforge.fluids.FluidTank;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;

import alu.aiplayer.AiPlayerMod;
import alu.aiplayer.act.Machines;
import alu.aiplayer.act.Screens;
import alu.aiplayer.bridge.RpcException;
import alu.aiplayer.util.Names;
import alu.aiplayer.util.Nbt;
import cpw.mods.fml.common.Loader;
import cpw.mods.fml.common.network.internal.FMLProxyPacket;
import cpw.mods.fml.common.network.simpleimpl.IMessage;
import cpw.mods.fml.common.network.simpleimpl.SimpleNetworkWrapper;
import cpw.mods.fml.relauncher.Side;

/**
 * The bot's stand-in for the parts of other mods that run in a player's game client ({@link ModClient}): the keys
 * those mods add, what their items do when used in the air, what they do every tick, what a player wears outside the
 * armor slots, and the buttons only their client draws on a screen. Which mods have such parts, and what each does,
 * is in that mod's {@link ModClient}; this holds what is the same for all of them.
 */
public final class ModClients {

    private ModClients() {}

    private static final List<ModClient> ALL = load();

    /** A mod's client parts: made when the mod is here, and what bots go without when they cannot be reached. */
    private interface Maker {

        ModClient make() throws ReflectiveOperationException;
    }

    private static void add(List<ModClient> out, String modId, Maker maker, String without) {
        if (!Loader.isModLoaded(modId)) return;
        try {
            out.add(maker.make());
        } catch (Throwable t) {
            AiPlayerMod.LOG.warn(without, t);
        }
    }

    private static List<ModClient> load() {
        List<ModClient> out = new ArrayList<>();
        add(
            out,
            "adventurebackpack",
            AdventureBackpackClient::new,
            "Adventure Backpack is here but its client parts cannot be reached; bots cannot press its keys");
        add(
            out,
            "betterquesting",
            BetterQuestingClient::new,
            "BetterQuesting is here but its client parts cannot be reached; bots cannot use the quest book");
        add(
            out,
            "cosmeticarmorreworked",
            CosmeticArmorClient::new,
            "Cosmetic Armor is here but its client parts cannot be reached; bots cannot hide their armor, and what players show in place of theirs is not told");
        add(out, "TConstruct", TinkersClient::new, "Tinkers Construct is here but its stencil controls cannot be reached");
        add(
            out,
            "ThaumicTinkerer",
            ThaumicTinkererClient::new,
            "Thaumic Tinkerer is here but its client parts cannot be reached; bots cannot switch its awakened armor off and on");
        add(
            out,
            "ae2fc",
            FluidCraftClient::new,
            "AE2 Fluid Crafting is here but its client parts cannot be reached; bots cannot press the keys of its wireless universal terminal");
        add(
            out,
            "ae2wct",
            WirelessCraftingTerminalClient::new,
            "Wireless Crafting Terminal is here but its client parts cannot be reached; bots cannot press its key");
        add(
            out,
            "StevesCarts",
            StevesCartsClient::new,
            "Steve's Carts is here but its cart assembler's button cannot be reached");
        return out;
    }

    /** The quest book's buttons; not_found when the server has no quest book. */
    public static BetterQuestingClient questBook() {
        for (ModClient m : ALL) if (m instanceof BetterQuestingClient) return (BetterQuestingClient) m;
        throw RpcException.notFound("this server has no quest book (BetterQuesting)");
    }

    /** Screens that only a mod's client draws and the body does not: see {@link ModClient#clientScreens}. */
    public static JsonArray clientScreens() {
        JsonArray out = new JsonArray();
        for (ModClient m : ALL) m.clientScreens(out);
        return out;
    }

    /** Such a screen that right-clicking this item opens in a client, or null. */
    public static JsonObject clientScreenOf(ItemStack held) {
        if (held == null) return null;
        String id = Names.itemId(held.getItem());
        for (com.google.gson.JsonElement e : clientScreens()) {
            JsonObject o = e.getAsJsonObject();
            if (o.has("item") && id.equals(
                o.getAsJsonObject("item")
                    .get("id")
                    .getAsString()))
                return o;
        }
        return null;
    }

    /** Such a screen that this key opens in a client, or null. */
    private static JsonObject clientScreenOfKey(String key) {
        for (com.google.gson.JsonElement e : clientScreens()) {
            JsonObject o = e.getAsJsonObject();
            if (o.has("key") && key.equals(
                o.get("key")
                    .getAsString()))
                return o;
        }
        return null;
    }

    /** "the quest book (...) is drawn only by a game client ...; its buttons are quest.submit, ..." */
    public static String clientOnlyText(JsonObject screen) {
        StringBuilder instead = new StringBuilder();
        for (com.google.gson.JsonElement m : screen.getAsJsonArray("instead")) {
            if (instead.length() > 0) instead.append(", ");
            instead.append(m.getAsString());
        }
        return screen.get("screen")
            .getAsString() + " is a screen drawn only by a game client; the server has no such screen to open. What its buttons do: "
            + instead;
    }

    /** One key of a mod as {key, name, category}: the game's name for the binding, and what a client shows for it. */
    static void key(JsonArray out, String key, String category) {
        JsonObject o = new JsonObject();
        o.addProperty("key", key);
        o.addProperty("name", StatCollector.translateToLocal(key));
        o.addProperty("category", StatCollector.translateToLocal(category));
        out.add(o);
    }

    /** Every key a bot can press: [{key, name, category}]. */
    public static JsonArray keys() {
        JsonArray out = new JsonArray();
        for (ModClient m : ALL) m.keys(out);
        return out;
    }

    /**
     * Presses a key once, as a player does, holding Shift for it when sneak. Only while no task runs: a key may open a
     * screen. Returns what could be seen to change: {key, screen?, changed?, said?}. A key that does nothing in the
     * bot's present state (no screen opened, nothing it wears changed, nothing said) returns only {key}.
     */
    public static JsonObject press(Bot bot, String key, boolean sneak) {
        if (!bot.tasks.idle()) throw new RpcException("busy", "a task is running; keys are pressed when the bot is idle");
        ModClient owner = null;
        for (ModClient m : ALL) {
            JsonArray mine = new JsonArray();
            m.keys(mine);
            for (int i = 0; i < mine.size(); i++) {
                if (key.equals(mine.get(i)
                    .getAsJsonObject()
                    .get("key")
                    .getAsString())) owner = m;
            }
        }
        if (owner == null) {
            JsonObject screen = clientScreenOfKey(key);
            if (screen != null) {
                throw RpcException.badRequest(
                    key + " (" + screen.get("keyName")
                        .getAsString() + ") does nothing on the server, it only opens a screen in a game client: " + clientOnlyText(screen));
            }
            throw RpcException.badRequest("no such key: " + key + "; the keys are " + keys());
        }
        EntityPlayerMP p = bot.player();
        Map<String, String> before = wornData(p);
        boolean screenBefore = p.openContainer != p.inventoryContainer;
        long mark = bot.heardMark();
        boolean was = p.isSneaking();
        if (sneak) p.setSneaking(true);
        try {
            owner.press(bot, key);
        } catch (RpcException e) {
            throw e;
        } catch (Throwable t) {
            AiPlayerMod.LOG.warn("Pressing {} for bot {} failed", key, bot.name, t);
            throw new RpcException("internal", "pressing that key failed: " + t);
        } finally {
            if (sneak && bot.online()) bot.player()
                .setSneaking(was);
        }
        JsonObject o = new JsonObject();
        o.addProperty("key", key);
        if (!bot.online()) return o;
        p = bot.player();
        boolean screenNow = p.openContainer != p.inventoryContainer;
        if (screenNow || screenBefore) o.add("screen", Screens.look(bot));
        JsonArray changed = changes(before, wornData(p));
        if (changed.size() > 0) o.add("changed", changed);
        JsonArray said = new JsonArray();
        for (String line : bot.heardSince(mark)) said.add(new com.google.gson.JsonPrimitive(line));
        if (said.size() > 0) o.add("said", said);
        return o;
    }

    /** After the bot used its held item in the air: the client half of that, for the mods that have one. */
    static void usedInAir(BotConnection conn, ItemStack held) {
        if (held == null) return;
        for (ModClient m : ALL) {
            try {
                m.usedInAir(conn, held);
            } catch (Throwable t) {
                AiPlayerMod.LOG.warn("The client side of using {} failed", Names.itemId(held.getItem()), t);
            }
        }
    }

    /** Called inside every tick of a bot, after the mods' own handlers for that tick. */
    public static void tick(Bot bot, EntityPlayerMP p) {
        for (ModClient m : ALL) {
            try {
                m.tick(bot, p);
            } catch (Throwable t) {
                AiPlayerMod.LOG.debug("A client stand-in failed this tick", t);
            }
        }
    }

    /** The tanks of everything worn outside the armor slots, by "slot#index". */
    public static Map<String, FluidTank> wornTanks(EntityPlayerMP p) {
        Map<String, FluidTank> out = new java.util.LinkedHashMap<>();
        for (ModClient.Worn w : wornThings(p)) {
            for (int i = 0; i < w.tanks.size(); i++) out.put(w.slot + "#" + i, w.tanks.get(i));
        }
        return out;
    }

    /** What the player wears outside the armor slots. */
    static List<ModClient.Worn> wornThings(EntityPlayerMP p) {
        List<ModClient.Worn> out = new ArrayList<>();
        for (ModClient m : ALL) {
            try {
                m.worn(p, out);
            } catch (Throwable t) {
                AiPlayerMod.LOG.debug("Cannot tell what a player wears", t);
            }
        }
        return out;
    }

    /**
     * [{slot, id, meta, count, name, tanks?, data?, dataCut?}] for what is worn outside the armor slots: the tanks are
     * the ones the player sees filling and emptying, data is the worn thing's own saved data, as it is.
     */
    public static JsonArray worn(EntityPlayerMP p) {
        JsonArray out = new JsonArray();
        for (ModClient.Worn w : wornThings(p)) {
            JsonObject o = Names.describe(w.stack);
            o.addProperty("slot", w.slot);
            JsonArray tanks = new JsonArray();
            for (FluidTank t : w.tanks) tanks.add(Machines.tank(t.getFluid(), t.getCapacity()));
            if (tanks.size() > 0) o.add("tanks", tanks);
            if (w.stack.hasTagCompound()) {
                Nbt.Limits l = new Nbt.Limits();
                l.depth = 5;
                l.list = 12;
                l.chars = 3000;
                o.add("data", Nbt.json(w.stack.getTagCompound(), l));
                if (l.cut) o.addProperty("dataCut", true);
            }
            out.add(o);
        }
        return out;
    }

    /** The open screen's buttons that only a mod's client draws. */
    public static JsonArray controls(Container c) {
        JsonArray out = new JsonArray();
        for (ModClient m : ALL) {
            try {
                m.controls(c, out);
            } catch (Throwable t) {
                AiPlayerMod.LOG.debug("Cannot list a screen's buttons", t);
            }
        }
        return out;
    }

    /** Presses one of those buttons; false when the open screen has none of that name. */
    public static boolean pressControl(Bot bot, Container c, String key) {
        for (ModClient m : ALL) {
            try {
                if (m.pressControl(bot, c, key)) return true;
            } catch (RpcException e) {
                throw e;
            } catch (Throwable t) {
                throw new RpcException("invalid", "the screen did not take that: " + t);
            }
        }
        return false;
    }

    /** Brings one of those buttons that has a state to a value; false when the open screen has none of that name. */
    public static boolean setControl(Bot bot, Container c, String key, com.google.gson.JsonElement value) {
        for (ModClient m : ALL) {
            try {
                if (m.setControl(bot, c, key, value)) return true;
            } catch (RpcException e) {
                throw e;
            } catch (Throwable t) {
                throw new RpcException("invalid", "the screen did not take that: " + t);
            }
        }
        return false;
    }

    /**
     * What a player's client draws on a player in place of the armor worn, by armor slot from the feet up: nothing
     * where hidden, else the piece in instead when there is one.
     */
    public static final class ArmorLook {

        public final boolean[] hidden = new boolean[4];
        public final ItemStack[] instead = new ItemStack[4];
    }

    /** How mods have a player's armor drawn; null when none of them draws it other than as worn. */
    public static ArmorLook armorLook(EntityPlayer p) {
        ArmorLook look = new ArmorLook();
        for (ModClient m : ALL) {
            try {
                m.armorLook(p, look);
            } catch (Throwable t) {
                AiPlayerMod.LOG.debug("Cannot tell how a player's armor is drawn", t);
            }
        }
        for (int i = 0; i < look.hidden.length; i++) if (look.hidden[i] || look.instead[i] != null) return look;
        return null;
    }

    /**
     * Sends a mod's message to its server side as this player's client would: encoded by the mod's own channel and
     * handed to the server's handlers of that channel, on this thread, the way a packet from a client reaches them.
     */
    static void send(BotConnection conn, Object network, Object message) {
        deliver(conn, (FMLProxyPacket) ((SimpleNetworkWrapper) network).getPacketFrom((IMessage) message));
    }

    /** Hands the server a packet of a mod's channel as one arriving from this player's client, on this thread. */
    static void deliver(BotConnection conn, FMLProxyPacket out) {
        FMLProxyPacket in = new FMLProxyPacket(
            out.payload()
                .copy(),
            out.channel());
        in.setTarget(Side.SERVER);
        in.processPacket(conn);
    }

    /** Shows the bot a line as its client would print it, so it is heard like anything the server says. */
    static void print(Bot bot, IChatComponent line) {
        bot.onMessage(line);
    }

    /** Every value of what is worn, under "slot:path", to tell what a key changed. */
    private static Map<String, String> wornData(EntityPlayerMP p) {
        Map<String, String> out = new java.util.LinkedHashMap<>();
        for (ModClient.Worn w : wornThings(p)) {
            out.put(w.slot + ":", Names.itemId(w.stack.getItem()) + "/" + w.stack.getItemDamage());
            if (!w.stack.hasTagCompound()) continue;
            for (Map.Entry<String, String> e : Nbt.flatten(w.stack.getTagCompound())
                .entrySet()) out.put(w.slot + ":" + e.getKey(), e.getValue());
        }
        return out;
    }

    /** [{slot, key, was?, now?}]: values that differ; key "" is the worn thing itself (id/meta). At most 30. */
    private static JsonArray changes(Map<String, String> before, Map<String, String> after) {
        JsonArray out = new JsonArray();
        TreeSet<String> keys = new TreeSet<>(before.keySet());
        keys.addAll(after.keySet());
        for (String k : keys) {
            String was = before.get(k), now = after.get(k);
            if (was == null ? now == null : was.equals(now)) continue;
            if (out.size() >= 30) break;
            int colon = k.indexOf(':');
            JsonObject c = new JsonObject();
            c.addProperty("slot", k.substring(0, colon));
            c.addProperty("key", k.substring(colon + 1));
            if (was != null) c.addProperty("was", was);
            if (now != null) c.addProperty("now", now);
            out.add(c);
        }
        return out;
    }
}
