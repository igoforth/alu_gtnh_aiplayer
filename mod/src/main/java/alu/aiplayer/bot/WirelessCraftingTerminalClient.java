package alu.aiplayer.bot;

import java.lang.reflect.Constructor;
import java.lang.reflect.Method;

import net.minecraft.entity.player.EntityPlayerMP;
import net.minecraft.entity.player.InventoryPlayer;
import net.minecraft.item.ItemStack;

import com.google.gson.JsonArray;

import cpw.mods.fml.common.network.internal.FMLProxyPacket;

/**
 * Wireless Crafting Terminal's key that opens the terminal carried in the inventory or worn as a bauble:
 * KeybindHandler.handleInput.
 */
final class WirelessCraftingTerminalClient implements ModClient {

    static final String OPEN = "ae2wct.OpenTerminal";
    private static final String P = "net.p455w0rd.wirelesscraftingterminal.";
    /** Reference.GUI_WCT. */
    private static final int TERMINAL_SCREEN = 0;

    private final Method carried = Class.forName(P + "common.utils.RandomUtils")
        .getMethod("getWirelessTerm", InventoryPlayer.class);
    private final Method enabled = Class.forName(P + "api.IWirelessCraftingTerminalItem")
        .getMethod("isWirelessCraftingEnabled", ItemStack.class);
    private final Constructor<?> openGui = Class.forName(P + "core.sync.packets.PacketOpenGui")
        .getConstructor(int.class);
    private final Method proxy = Class.forName(P + "core.sync.WCTPacket")
        .getMethod("getProxy");

    WirelessCraftingTerminalClient() throws ReflectiveOperationException {}

    @Override
    public void keys(JsonArray out) {
        ModClients.key(out, OPEN, "key.categories.ae2wct");
    }

    @Override
    public boolean press(Bot bot, String key) {
        if (!OPEN.equals(key)) return false;
        EntityPlayerMP p = bot.player();
        try {
            // The server opens it only from no screen, and the key does nothing without a terminal that is switched on.
            if (p.openContainer != p.inventoryContainer) return true;
            ItemStack terminal = (ItemStack) carried.invoke(null, p.inventory);
            if (terminal == null || !(Boolean) enabled.invoke(terminal.getItem(), terminal)) return true;
            ModClients.deliver(bot.conn(), (FMLProxyPacket) proxy.invoke(openGui.newInstance(TERMINAL_SCREEN)));
        } catch (ReflectiveOperationException e) {
            throw new IllegalStateException(e);
        }
        return true;
    }
}
