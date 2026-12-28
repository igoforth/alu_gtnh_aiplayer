package alu.aiplayer.bot;

import java.util.List;

import net.minecraft.entity.player.EntityPlayer;
import net.minecraft.entity.player.EntityPlayerMP;
import net.minecraft.inventory.Container;
import net.minecraft.item.ItemStack;
import net.minecraftforge.fluids.FluidTank;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;

/**
 * What one mod's code in a player's game client does for that player: what its keys do, what its items do when
 * used in the air, what it does every tick, which of its buttons exist only in its drawing of a screen. A bot has no
 * client, so its body does these the way that mod's client code does them, sending the mod's own messages to the
 * server ({@link ModClients#send}). Each implementation names the client code it stands in for, and has only the
 * parts its mod has.
 */
interface ModClient {

    /** A thing worn somewhere other than the armor slots, and the tanks it shows the player. */
    final class Worn {

        final String slot;
        final ItemStack stack;
        final List<FluidTank> tanks;

        Worn(String slot, ItemStack stack, List<FluidTank> tanks) {
            this.slot = slot;
            this.stack = stack;
            this.tanks = tanks;
        }
    }

    /** Its keys that reach the server, as {key, name, category}: key is the game's own name for the binding. */
    default void keys(JsonArray out) {}

    /**
     * Presses one of its keys, the bot's sneaking already set as the player holds Shift. False when the key is not
     * one of its own.
     */
    default boolean press(Bot bot, String key) {
        return false;
    }

    /** What its client does after the held item is used in the air (opens the item's screen, say). */
    default void usedInAir(BotConnection conn, ItemStack held) throws ReflectiveOperationException {}

    /**
     * Every tick of a bot, inside the player's own tick after the mods' handlers have run: what its client does each
     * tick (what holding jump does with a worn thing, for one).
     */
    default void tick(Bot bot, EntityPlayerMP p) throws ReflectiveOperationException {}

    /** What the player wears that it keeps outside the armor slots. */
    default void worn(EntityPlayerMP p, List<Worn> out) {}

    /** Runs before a container's controls are listed, for screens whose initial state needs adjusting for a bot. */
    default void prepareScreen(Bot bot, Container c) throws ReflectiveOperationException {}

    /** Adjusts the server-synced control descriptors of an open container before they are returned. */
    default void adjustControls(Bot bot, Container c, JsonArray controls) throws ReflectiveOperationException {}

    /**
     * Buttons of the open screen that only its client draws: {key, kind:"button", label}, or {key, kind:"switch",
     * value} for one that shows a state it flips.
     */
    default void controls(Container c, JsonArray out) throws ReflectiveOperationException {}

    /** The same for a client that needs the player to say what its controls show. */
    default void controls(Bot bot, Container c, JsonArray out) throws ReflectiveOperationException {
        controls(c, out);
    }

    /** Presses such a button, as a click on it does. False when the screen has no such button of its own. */
    default boolean pressControl(Bot bot, Container c, String key) {
        return false;
    }

    /**
     * Brings such a control that has a state ({kind:"switch", value}) to a value. False when the screen has no such
     * control of its own.
     */
    default boolean setControl(Bot bot, Container c, String key, JsonElement value) {
        return false;
    }

    /** The same for a client with fields to type in: {@code typed} is the value as it was written, when that is known. */
    default boolean setControl(Bot bot, Container c, String key, JsonElement value, String typed) {
        return setControl(bot, c, key, value);
    }

    /** What it draws on a player in place of the armor worn: see {@link ModClients.ArmorLook}. */
    default void armorLook(EntityPlayer p, ModClients.ArmorLook out) throws ReflectiveOperationException {}

    /**
     * Its screens that exist only in its client and that the body does not draw: the server has nothing to open, so
     * opening them from the bot opens nothing. Each is {screen, item?:{id}, key?, keyName?, instead:[methods]}: what
     * it is, the item whose right-click and the key whose press open it in a client, and the bridge methods that do
     * what its buttons do.
     */
    default void clientScreens(JsonArray out) {}
}
