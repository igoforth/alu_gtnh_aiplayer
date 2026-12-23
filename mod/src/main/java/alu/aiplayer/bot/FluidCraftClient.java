package alu.aiplayer.bot;

import java.lang.reflect.Constructor;
import java.lang.reflect.Method;

import net.minecraft.entity.player.EntityPlayer;
import net.minecraft.entity.player.EntityPlayerMP;

import com.google.gson.JsonArray;

import cpw.mods.fml.common.network.internal.FMLProxyPacket;
import cpw.mods.fml.common.network.simpleimpl.IMessage;

/**
 * AE2 Fluid Crafting's keys for the Wireless Universal Terminal carried in the inventory or worn as a bauble:
 * KeybindLoader.handleKeybindings. Six open it, as it was last used or as one of its terminals, and one switches its
 * restocking of the hotbar.
 */
final class FluidCraftClient implements ModClient {

    private static final String K = "ae2fc.key.";
    static final String OPEN = K + "OpenTerminal";
    static final String RESTOCK = K + "Restock";
    /** The key that opens it as one terminal, and that terminal in UltraTerminalModes. */
    private static final String[][] OPEN_AS = { { K + "OpenCraftingTerminal", "CRAFTING" },
        { K + "OpenLevelTerminal", "LEVEL" }, { K + "OpenInterfaceTerminal", "INTERFACE" },
        { K + "OpenPatternTerminal", "PATTERN" }, { K + "OpenPatternExTerminal", "PATTERN_EX" } };
    private static final String P = "com.glodblock.github.";

    private final Object net;
    private final Method packetFrom;
    private final Method carried = Class.forName(P + "util.Util")
        .getMethod("getUltraWirelessTerm", EntityPlayer.class);
    private final Class<?> modes = Class.forName(P + "util.UltraTerminalModes");
    private final Constructor<?> switchGuis = Class.forName(P + "network.CPacketSwitchGuis")
        .getConstructor(modes, boolean.class);
    private final Constructor<?> valueConfig = Class.forName(P + "network.CPacketValueConfig")
        .getConstructor(long.class, int.class);

    FluidCraftClient() throws ReflectiveOperationException {
        Object proxy = Class.forName(P + "FluidCraft")
            .getField("proxy")
            .get(null);
        net = proxy.getClass()
            .getField("netHandler")
            .get(proxy);
        packetFrom = net.getClass()
            .getMethod("getPacketFrom", IMessage.class);
        for (String[] k : OPEN_AS) mode(k[1]);
    }

    @SuppressWarnings({ "unchecked", "rawtypes" })
    private Object mode(String name) {
        return Enum.valueOf((Class<Enum>) modes, name);
    }

    @Override
    public void keys(JsonArray out) {
        ModClients.key(out, OPEN, "itemGroup.ae2fc");
        for (String[] k : OPEN_AS) ModClients.key(out, k[0], "itemGroup.ae2fc");
        ModClients.key(out, RESTOCK, "itemGroup.ae2fc");
    }

    @Override
    public boolean press(Bot bot, String key) {
        Object message;
        try {
            if (OPEN.equals(key)) message = switchGuis.newInstance(null, true);
            else if (RESTOCK.equals(key)) message = valueConfig.newInstance(0L, 1);
            else {
                Object as = null;
                for (String[] k : OPEN_AS) if (k[0].equals(key)) as = mode(k[1]);
                if (as == null) return false;
                message = switchGuis.newInstance(as, true);
            }
            EntityPlayerMP p = bot.player();
            // On a screen the game takes keys for the screen, and the keys do nothing without the terminal.
            if (p.openContainer != p.inventoryContainer || carried.invoke(null, p) == null) return true;
            ModClients.deliver(bot.conn(), (FMLProxyPacket) packetFrom.invoke(net, message));
        } catch (ReflectiveOperationException e) {
            throw new IllegalStateException(e);
        }
        return true;
    }
}
