package alu.aiplayer.bot;

import java.lang.reflect.Constructor;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.util.List;
import java.util.UUID;

import net.minecraft.entity.player.EntityPlayer;
import net.minecraft.entity.player.EntityPlayerMP;
import net.minecraft.inventory.Container;
import net.minecraft.inventory.IInventory;
import net.minecraft.item.ItemStack;
import net.minecraft.util.StatCollector;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonPrimitive;

import alu.aiplayer.bridge.RpcException;
import io.netty.buffer.ByteBuf;
import io.netty.buffer.Unpooled;

/**
 * Cosmetic Armor Reworked's client parts. The mod gives every player four cosmetic armor slots, whose pieces are
 * drawn in place of the armor worn, and a switch for each armor slot that draws nothing there, so that the skin
 * shows. A player reaches them on its Cosmetic Armor screen: opened with its key (KeyHandler) or the button it puts
 * on the inventory screen (GuiEvents), which both send PacketOpenCosArmorInventory; the screen's four toggle buttons
 * (GuiCosArmorInventory.actionPerformed) each send PacketSetSkinArmor with the slot and its new state. The server
 * keeps both in the player's InventoryCosArmor and tells every client on the player's next tick.
 *
 * The mod has a channel of its own in place of a SimpleNetworkWrapper, and what that channel's server handler does
 * with a packet from a client (NetworkPacketHandler.channelRead0) is done here: the packet reads its fields from the
 * bytes the client wrote, and its handlePacketServer is called with the sender.
 */
final class CosmeticArmorClient implements ModClient {

    static final String OPEN = "cos.key.openCosArmorInventory";
    static final String HIDE = "hideArmor:";
    /** The mod numbers its slots as the game numbers a player's armor: from the feet up. */
    private static final String[] PLACES = { "feet", "legs", "chest", "head" };
    private static final String P = "lain.mods.cos.";

    private final Class<?> container = Class.forName(P + "inventory.ContainerCosArmor");
    private final Field owner = container.getField("player");
    private final Field manager = Class.forName(P + "CosmeticArmorReworked")
        .getField("invMan");
    private final Method inventoryOf = Class.forName(P + "InventoryManager")
        .getMethod("getCosArmorInventory", UUID.class);
    private final Method hidden = Class.forName(P + "inventory.InventoryCosArmor")
        .getMethod("isSkinArmor", int.class);

    private final Constructor<?> setSkinArmor = Class.forName(P + "network.packet.PacketSetSkinArmor")
        .getConstructor();
    private final Constructor<?> openCosArmorInventory = Class.forName(P + "network.packet.PacketOpenCosArmorInventory")
        .getConstructor();
    private final Class<?> packet = Class.forName(P + "network.NetworkPacket");
    private final Method read = packet.getMethod("readFromBuffer", ByteBuf.class);
    private final Method handle = packet.getMethod("handlePacketServer", EntityPlayerMP.class);

    CosmeticArmorClient() throws ReflectiveOperationException {}

    /** A packet of the mod's arriving from this bot's client: read from its bytes, then handled for the sender. */
    private void send(Bot bot, Constructor<?> message, ByteBuf fields) throws ReflectiveOperationException {
        Object m = message.newInstance();
        read.invoke(m, fields);
        handle.invoke(m, bot.player());
    }

    /** The server's own record of the player's cosmetic slots and switches. */
    private Object inventory(EntityPlayer p) throws ReflectiveOperationException {
        return inventoryOf.invoke(manager.get(null), p.getUniqueID());
    }

    private boolean hidden(EntityPlayer p, int slot) throws ReflectiveOperationException {
        return (Boolean) hidden.invoke(inventory(p), slot);
    }

    // ---- the key --------------------------------------------------------------------------------------------

    @Override
    public void keys(JsonArray out) {
        JsonObject o = new JsonObject();
        o.addProperty("key", OPEN);
        o.addProperty("name", StatCollector.translateToLocal(OPEN));
        o.addProperty("category", StatCollector.translateToLocal("key.categories.inventory"));
        out.add(o);
    }

    /** KeyHandler.handleEvent, and GuiCosArmorInventory.keyTyped for the same key on the mod's own screen. */
    @Override
    public boolean press(Bot bot, String key) {
        if (!OPEN.equals(key)) return false;
        EntityPlayerMP p = bot.player();
        if (p.openContainer != p.inventoryContainer) {
            // On a screen the game takes keys for the screen; on the mod's own screen its key closes it.
            if (container.isInstance(p.openContainer)) bot.conn()
                .closeWindow();
            return true;
        }
        try {
            send(bot, openCosArmorInventory, Unpooled.buffer());
        } catch (ReflectiveOperationException e) {
            throw new IllegalStateException(e);
        }
        return true;
    }

    // ---- the screen's toggle buttons ------------------------------------------------------------------------

    /** The four toggle buttons beside the cosmetic slots, from the head down as the screen has them. */
    @Override
    public void controls(Container c, JsonArray out) {
        if (!container.isInstance(c)) return;
        try {
            EntityPlayer p = (EntityPlayer) owner.get(c);
            for (int i = PLACES.length - 1; i >= 0; i--) {
                JsonObject o = new JsonObject();
                o.addProperty("key", HIDE + PLACES[i]);
                o.addProperty("kind", "switch");
                o.addProperty("value", hidden(p, i));
                out.add(o);
            }
        } catch (ReflectiveOperationException e) {
            throw new IllegalStateException(e);
        }
    }

    /** The mod's slot a toggle of this screen is for, or -1. */
    private int slot(Container c, String key) {
        if (!container.isInstance(c) || !key.startsWith(HIDE)) return -1;
        for (int i = 0; i < PLACES.length; i++) if (key.equals(HIDE + PLACES[i])) return i;
        return -1;
    }

    /** A click on a toggle button: the slot's switch flips. */
    @Override
    public boolean pressControl(Bot bot, Container c, String key) {
        int slot = slot(c, key);
        if (slot < 0) return false;
        try {
            set(bot, slot, !hidden(bot.player(), slot));
        } catch (ReflectiveOperationException e) {
            throw new RpcException("invalid", "the Cosmetic Armor screen did not take that press: " + e);
        }
        return true;
    }

    /** The switch brought to a state: one click when it is in the other, none when it is there already. */
    @Override
    public boolean setControl(Bot bot, Container c, String key, JsonElement value) {
        int slot = slot(c, key);
        if (slot < 0) return false;
        if (value == null || !value.isJsonPrimitive()) throw RpcException.badRequest("\"" + key + "\" is true or false");
        JsonPrimitive v = value.getAsJsonPrimitive();
        boolean want = v.isBoolean() ? v.getAsBoolean() : v.isNumber() ? v.getAsInt() != 0 : Boolean.parseBoolean(v.getAsString());
        try {
            if (hidden(bot.player(), slot) != want) set(bot, slot, want);
        } catch (ReflectiveOperationException e) {
            throw new RpcException("invalid", "the Cosmetic Armor screen did not take that: " + e);
        }
        return true;
    }

    /**
     * PacketSetSkinArmor as the button's click sends it: the slot and the state the client has just flipped it to.
     * The mod's handler stores that in the sender's own record; whether it did is read back from there.
     */
    private void set(Bot bot, int slot, boolean hide) throws ReflectiveOperationException {
        send(
            bot,
            setSkinArmor,
            Unpooled.buffer()
                .writeByte(slot)
                .writeBoolean(hide));
        if (hidden(bot.player(), slot) != hide) {
            throw new RpcException("invalid", "Cosmetic Armor did not take the change: the " + PLACES[slot] + " armor is still " + (hide ? "shown" : "hidden"));
        }
    }

    // ---- what others see ------------------------------------------------------------------------------------

    /** PlayerRenderHandler.swapForCosmeticArmor: a hidden slot draws nothing, else a cosmetic piece is drawn. */
    @Override
    public void armorLook(EntityPlayer p, ModClients.ArmorLook out) {
        try {
            Object inv = inventory(p);
            for (int i = 0; i < PLACES.length; i++) {
                if ((Boolean) hidden.invoke(inv, i)) out.hidden[i] = true;
                ItemStack cosmetic = ((IInventory) inv).getStackInSlot(i);
                if (cosmetic != null && cosmetic.stackSize > 0) out.instead[i] = cosmetic;
            }
        } catch (ReflectiveOperationException e) {
            throw new IllegalStateException(e);
        }
    }

    @Override public void usedInAir(BotConnection conn, ItemStack held) {}
    @Override public void tick(Bot bot, EntityPlayerMP p) {}
    @Override public void worn(EntityPlayerMP p, List<Worn> out) {}
}
