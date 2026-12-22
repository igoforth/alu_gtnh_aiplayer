package alu.aiplayer.bot;

import java.lang.reflect.Method;
import java.util.List;

import net.minecraft.entity.player.EntityPlayer;
import net.minecraft.entity.player.EntityPlayerMP;
import net.minecraft.inventory.Container;
import net.minecraft.item.ItemStack;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;

import alu.aiplayer.bridge.RpcException;

/** GuiCartAssembler's assemble button, through the Cart Assembler's own handler of that click's packet. */
final class StevesCartsClient implements ModClient {

    private final Class<?> container = Class.forName("vswe.stevescarts.Containers.ContainerCartAssembler");
    private final Class<?> assembler = Class.forName("vswe.stevescarts.TileEntities.TileEntityCartAssembler");
    private final Method tile = container.getMethod("getTileEntity");
    private final Method errors = assembler.getMethod("getErrors");
    private final Method assembling = assembler.getMethod("getIsAssembling");
    private final Method disassembling = assembler.getMethod("getIsDisassembling");
    private final Method receive = assembler.getMethod("receivePacket", int.class, byte[].class, EntityPlayer.class);

    StevesCartsClient() throws ReflectiveOperationException {}

    /** The assembler behind this screen, or null when the screen is not a Cart Assembler's. */
    private Object assembler(Container c) throws ReflectiveOperationException {
        if (!container.isInstance(c)) return null;
        Object t = tile.invoke(c);
        return assembler.isInstance(t) ? t : null;
    }

    @Override
    public void controls(Container c, JsonArray out) {
        try {
            Object t = assembler(c);
            if (t == null) return;
            JsonObject o = new JsonObject();
            o.addProperty("key", "assemble");
            o.addProperty("kind", "button");
            // The GUI writes "Modify cart" on the same button while a cart taken apart for changes is in it.
            o.addProperty("label", (Boolean) disassembling.invoke(t) ? "Modify cart" : "Assemble cart");
            out.add(o);
        } catch (ReflectiveOperationException e) {
            throw new IllegalStateException(e);
        }
    }

    @Override
    public boolean pressControl(Bot bot, Container c, String key) {
        if (!container.isInstance(c) || !"assemble".equals(key)) return false;
        try {
            Object t = assembler(c);
            if (t == null) return false;
            if (!c.canInteractWith(bot.player())) throw RpcException.denied("the cart assembler is no longer within reach");
            if ((Boolean) assembling.invoke(t)) {
                throw new RpcException("invalid", "the cart assembler is already assembling a cart");
            }
            // The assembler ignores the click while it has any of these, and the GUI is where a player reads
            // them; they are the mod's own sentences, already in the server's language.
            List<?> blocking = (List<?>) errors.invoke(t);
            if (!blocking.isEmpty()) {
                StringBuilder why = new StringBuilder();
                for (Object line : blocking) {
                    if (why.length() > 0) why.append("; ");
                    why.append(line);
                }
                throw new RpcException("invalid", "the cart assembler cannot start: " + why);
            }
            // The GUI's click sends packet 0 with no data, and the mod's server handler passes it to the tile
            // entity of the player's open container. Starting takes the modules but checks no fuel: without
            // fuel the assembly begins and stands still.
            receive.invoke(t, 0, new byte[0], bot.player());
            if (!(Boolean) assembling.invoke(t)) {
                throw new RpcException("invalid", "the cart assembler did not start assembling");
            }
            c.detectAndSendChanges();
            return true;
        } catch (ReflectiveOperationException e) {
            throw new RpcException("invalid", "the cart assembler did not take that press: " + e);
        }
    }

    @Override public void keys(JsonArray out) {}
    @Override public boolean press(Bot bot, String key) { return false; }
    @Override public void usedInAir(BotConnection conn, ItemStack held) {}
    @Override public void tick(Bot bot, EntityPlayerMP p) {}
    @Override public void worn(EntityPlayerMP p, List<Worn> out) {}
}
