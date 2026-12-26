package alu.aiplayer.bot;

import java.lang.reflect.Constructor;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.util.ArrayList;
import java.util.Collection;
import java.util.List;
import java.util.Locale;

import net.minecraft.inventory.Container;
import net.minecraft.tileentity.TileEntity;
import net.minecraftforge.common.util.ForgeDirection;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;

import alu.aiplayer.bridge.RpcException;
import alu.aiplayer.util.J;

/**
 * EnderIO's screen of one side of a conduit bundle (GuiExternalConnection and its settings tabs): for each conduit
 * of the bundle joined to the block on that side, how the join passes things (in and out, in, out, off), and for a
 * conduit that pulls things out, when it does so by redstone. A change is the conduit's own message (PacketConnectionMode,
 * PacketExtractMode), which the server takes only from a player with that screen open.
 * <p>
 * Filters are slots of the screen and are clicked as slots. Signal colours and channels are not listed.
 */
final class EnderIoClient implements ModClient {

    private static final String P = "crazypants.enderio.";
    private static final String[] MODES = { "in and out", "in", "out", "off" };
    private static final String[] REDSTONE = { "always", "with a signal", "without a signal", "never" };

    private final Class<?> screen = Class.forName(P + "conduit.gui.ExternalConnectionContainer");
    private final Method direction = screen.getMethod("getDirection");
    private final Method tile = screen.getMethod("getTileEntity");
    private final Class<?> bundle = Class.forName(P + "conduit.IConduitBundle");
    private final Method conduits = bundle.getMethod("getConduits");
    private final Class<?> conduit = Class.forName(P + "conduit.IConduit");
    private final Method baseType = conduit.getMethod("getBaseConduitType");
    private final Method joined = conduit.getMethod("containsExternalConnection", ForgeDirection.class);
    private final Method mode = conduit.getMethod("getConnectionMode", ForgeDirection.class);
    private final Class<?> extractor = Class.forName(P + "conduit.IExtractor");
    private final Method redstone = extractor.getMethod("getExtractionRedstoneMode", ForgeDirection.class);
    private final Object[] modes = Class.forName(P + "conduit.ConnectionMode").getEnumConstants();
    private final Object[] redstones = Class.forName(P + "machine.RedstoneControlMode").getEnumConstants();
    private final Constructor<?> modeMessage = Class.forName(P + "conduit.packet.PacketConnectionMode")
        .getConstructor(conduit, ForgeDirection.class);
    private final Field modeSent = field(modeMessage.getDeclaringClass(), "mode");
    private final Constructor<?> redstoneMessage = Class.forName(P + "conduit.packet.PacketExtractMode")
        .getConstructor(extractor, ForgeDirection.class);
    private final Field redstoneSent = field(redstoneMessage.getDeclaringClass(), "mode");
    private final Field network = Class.forName(P + "network.PacketHandler").getField("INSTANCE");

    EnderIoClient() throws ReflectiveOperationException {
        if (modes.length < MODES.length || redstones.length < REDSTONE.length) throw new NoSuchFieldException("EnderIO's modes are not the ones this knows");
    }

    private static Field field(Class<?> c, String name) throws NoSuchFieldException {
        Field f = c.getDeclaredField(name);
        f.setAccessible(true);
        return f;
    }

    /** The conduits of the open screen's bundle that are joined to the block on its side, each under its kind's name. */
    private List<Object[]> joinedHere(Container c) throws ReflectiveOperationException {
        List<Object[]> out = new ArrayList<>();
        ForgeDirection dir = (ForgeDirection) direction.invoke(c);
        TileEntity te = (TileEntity) tile.invoke(c);
        if (!bundle.isInstance(te)) return out;
        for (Object con : (Collection<?>) conduits.invoke(te)) {
            if (!(Boolean) joined.invoke(con, dir)) continue;
            // IPowerConduit, IItemConduit, ILiquidConduit, …: the kind, as its tab names it.
            String kind = ((Class<?>) baseType.invoke(con)).getSimpleName().replaceFirst("^I", "").replaceFirst("Conduit$", "").toLowerCase(Locale.ROOT);
            out.add(new Object[] { kind.equals("liquid") ? "fluid" : kind, con, dir });
        }
        return out;
    }

    @Override
    public void controls(Container c, JsonArray out) throws ReflectiveOperationException {
        if (!screen.isInstance(c)) return;
        for (Object[] j : joinedHere(c)) {
            int m = ((Enum<?>) mode.invoke(j[1], j[2])).ordinal();
            out.add(J.obj(
                "key", j[0] + ".mode", "kind", "choice", "value", m < MODES.length ? MODES[m] : "not set", "options", J.strings(java.util.Arrays.asList(MODES)),
                "label", "how the " + j[0] + " conduit's join on this side passes things"));
            if (!extractor.isInstance(j[1])) continue;
            int r = ((Enum<?>) redstone.invoke(j[1], j[2])).ordinal();
            out.add(J.obj(
                "key", j[0] + ".redstone", "kind", "choice", "value", r < REDSTONE.length ? REDSTONE[r] : "?", "options", J.strings(java.util.Arrays.asList(REDSTONE)),
                "label", "when the " + j[0] + " conduit pulls out of the block on this side, by redstone"));
        }
    }

    private static int chosen(String[] options, JsonElement value, String key) {
        String wanted = value == null || value.isJsonNull() ? "" : value.getAsString().trim();
        for (int i = 0; i < options.length; i++) if (options[i].equalsIgnoreCase(wanted)) return i;
        throw RpcException.badRequest(key + " is one of: " + String.join(", ", options));
    }

    @Override
    public boolean setControl(Bot bot, Container c, String key, JsonElement value) {
        if (!screen.isInstance(c)) return false;
        try {
            for (Object[] j : joinedHere(c)) {
                Object message;
                if (key.equals(j[0] + ".mode")) {
                    // The client changes its own copy of the conduit and sends what it now holds: here the message is
                    // built from the conduit and then given the value chosen.
                    message = modeMessage.newInstance(j[1], j[2]);
                    modeSent.set(message, modes[chosen(MODES, value, key)]);
                } else if (key.equals(j[0] + ".redstone") && extractor.isInstance(j[1])) {
                    message = redstoneMessage.newInstance(j[1], j[2]);
                    redstoneSent.set(message, redstones[chosen(REDSTONE, value, key)]);
                } else continue;
                ModClients.send(bot.conn(), network.get(null), message);
                return true;
            }
        } catch (ReflectiveOperationException e) {
            throw new IllegalStateException(e);
        }
        return false;
    }
}
