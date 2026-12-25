package alu.aiplayer.bot;

import java.lang.reflect.Constructor;
import java.lang.reflect.Field;
import java.lang.reflect.Method;

import net.minecraft.entity.player.EntityPlayer;
import net.minecraft.entity.player.EntityPlayerMP;
import net.minecraft.item.ItemStack;
import net.minecraft.util.ChatComponentTranslation;

import com.google.gson.JsonArray;

/**
 * Thaumic Tinkerer's key "Toggle Awakened Armor": GemArmorKeyHandler.keyUp and KamiArmorClientHandler.SetStatus.
 * The switch is one per player for all the awakened ichorcloth armor worn, kept by the server, and on until it is
 * switched off.
 */
final class ThaumicTinkererClient implements ModClient {

    static final String TOGGLE = "ttmisc.toggleArmor";
    private static final String P = "thaumic.tinkerer.common.";

    private final Class<?> awakened = Class.forName(P + "item.kami.armor.ItemIchorclothArmorAdv");
    private final Field net = Class.forName(P + "ThaumicTinkerer")
        .getField("netHandler");
    private final Method status = Class.forName(P + "core.handler.kami.KamiArmorHandler")
        .getMethod("getArmorStatus", EntityPlayer.class);
    private final Constructor<?> toggleArmor = Class.forName(P + "network.packet.kami.PacketToggleArmor")
        .getConstructor(boolean.class);

    ThaumicTinkererClient() throws ReflectiveOperationException {}

    @Override
    public void keys(JsonArray out) {
        ModClients.key(out, TOGGLE, "ttmisc.keyCategory");
    }

    @Override
    public boolean press(Bot bot, String key) {
        if (!TOGGLE.equals(key)) return false;
        EntityPlayerMP p = bot.player();
        // On a screen the game takes keys for the screen, and the key does nothing without a piece of the armor on.
        if (p.openContainer != p.inventoryContainer || !wearsAwakened(p)) return true;
        try {
            boolean on = !(Boolean) status.invoke(null, p);
            ModClients.send(bot.conn(), net.get(null), toggleArmor.newInstance(on));
            // The line the client shows above the hotbar.
            ModClients.print(bot, new ChatComponentTranslation(on ? "ttmisc.enableAllArmor" : "ttmisc.disableAllArmor"));
        } catch (ReflectiveOperationException e) {
            throw new IllegalStateException(e);
        }
        return true;
    }

    private boolean wearsAwakened(EntityPlayerMP p) {
        for (int i = 0; i < 4; i++) {
            ItemStack s = p.getCurrentArmor(i);
            if (s != null && awakened.isInstance(s.getItem())) return true;
        }
        return false;
    }
}
