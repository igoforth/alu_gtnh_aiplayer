package alu.aiplayer.bot;

import java.lang.reflect.Constructor;
import java.lang.reflect.Field;
import java.util.TreeSet;

import net.minecraft.entity.player.EntityPlayerMP;
import net.minecraft.network.INetHandler;
import net.minecraft.network.NetHandlerPlayServer;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.google.gson.JsonPrimitive;

import alu.aiplayer.AiPlayerMod;
import alu.aiplayer.bridge.BridgeServer;
import alu.aiplayer.bridge.RpcException;
import alu.aiplayer.util.J;
import alu.aiplayer.world.PlayerView;

import cpw.mods.fml.common.Loader;
import cpw.mods.fml.common.network.FMLEmbeddedChannel;
import cpw.mods.fml.common.network.NetworkRegistry;
import cpw.mods.fml.common.network.simpleimpl.SimpleIndexedCodec;
import cpw.mods.fml.relauncher.Side;
import io.netty.channel.ChannelHandler;
import io.netty.channel.ChannelHandlerContext;
import io.netty.channel.ChannelInboundHandlerAdapter;

/**
 * The bot's stand-in for the client of Share Where I am ({@code com.muxiu1997.sharewhereiam}), the mod behind the
 * Share button of JourneyMap's waypoints and the keys that share or point out a place. Its client sends the server a
 * waypoint (WaypointUtil, MessageShareWaypoint, MessageMarkWaypoint) and the server passes it on to every client, which
 * prints it in chat with a button that saves it to the map.
 *
 * A bot shares a waypoint by sending that same message. The server passes waypoints on only to real clients, so what
 * the players share is read here on its way in and told to the brain as a {@code waypoint} event.
 *
 * The mod is reached by name only; without it, or with a version whose messages look different, sharing answers
 * not_found and nothing is heard.
 */
public final class WaypointShare {

    private WaypointShare() {}

    private static final String MODID = "sharewhereiam";
    private static final String PACKAGE = "com.muxiu1997.sharewhereiam.network.";
    private static final String LISTENER = "aiplayer:waypoints";
    /** JourneyMap keeps a Nether waypoint at eight times its place, so that one waypoint serves both dimensions. */
    private static final int NETHER = -1;

    public static final int NAME_MAX = 64;
    public static final int NOTE_MAX = 200;

    /** What of the mod is reached: its channel, its two messages and their fields. */
    private static final class Mod {

        final Object network = Class.forName(PACKAGE + "NetworkHandler")
            .getField("network")
            .get(null);
        final Class<?> share = Class.forName(PACKAGE + "MessageShareWaypoint");
        final Class<?> mark = Class.forName(PACKAGE + "MessageMarkWaypoint");
        final Constructor<?> newShare = share.getConstructor();
        final Field sharePlayer = field(share, "playerName");
        final Field shareJson = field(share, "waypointJson");
        final Field shareNote = field(share, "additionalInformation");
        final Field markJson = field(mark, "waypointJson");

        Mod() throws ReflectiveOperationException {}
    }

    /** Null without the mod. */
    private static final Mod MOD = reach();

    private static volatile BridgeServer bridge;
    private static volatile BotManager bots;

    private static Mod reach() {
        if (!Loader.isModLoaded(MODID)) return null;
        try {
            return new Mod();
        } catch (Throwable t) {
            AiPlayerMod.LOG
                .warn("Share Where I am is here but its messages cannot be reached; bots cannot share waypoints or hear shared ones", t);
            return null;
        }
    }

    private static Field field(Class<?> c, String name) throws NoSuchFieldException {
        Field f = c.getDeclaredField(name);
        f.setAccessible(true);
        return f;
    }

    public static boolean available() {
        return MOD != null;
    }

    /**
     * Shares a waypoint with every player as this bot, the way the Share button does: each client prints it in chat,
     * with the note as a line under it, and saves it to its map when the player clicks. Returns what was sent:
     * {name, x, y, z, dim, note?}.
     */
    public static JsonObject share(Bot bot, String name, int x, int y, int z, int dim, int color, String note) {
        if (!available()) {
            throw RpcException.notFound("this server has no Share Where I am mod, so a waypoint cannot be shared; say the coordinates in chat");
        }
        name = clean(name, NAME_MAX);
        note = clean(note, NOTE_MAX);
        if (name.isEmpty()) throw RpcException.badRequest("name is empty");
        if (y < 0 || y > 255) throw RpcException.badRequest("y must be 0 to 255");
        int scale = dim == NETHER ? 8 : 1;
        JsonArray dims = new JsonArray();
        dims.add(new JsonPrimitive(dim));
        JsonObject w = Json.of(
            "id", name + "_" + x + "," + y + "," + z,
            "name", name,
            "icon", "waypoint-normal.png",
            "x", x * scale,
            "y", y,
            "z", z * scale,
            "r", color >> 16 & 0xFF,
            "g", color >> 8 & 0xFF,
            "b", color & 0xFF,
            "enable", true,
            "type", "Normal",
            "origin", "JourneyMap",
            "dimensions", dims,
            "primaryDimension", dim);
        try {
            Object message = MOD.newShare.newInstance();
            MOD.sharePlayer.set(message, bot.name);
            MOD.shareJson.set(message, w.toString());
            MOD.shareNote.set(message, note);
            ModClients.send(bot.conn(), MOD.network, message);
        } catch (RpcException e) {
            throw e;
        } catch (Throwable t) {
            AiPlayerMod.LOG.warn("Sharing a waypoint for bot {} failed", bot.name, t);
            throw new RpcException("internal", "sharing the waypoint failed: " + t);
        }
        return Json.of("name", name, "x", x, "y", y, "z", z, "dim", dim, "note", note.isEmpty() ? null : note);
    }

    /** One line without control characters or formatting codes, at most max characters. */
    static String clean(String text, int max) {
        if (text == null) return "";
        String s = text.replaceAll("[\\u0000-\\u001f\\u007f\\u00a7]+", " ")
            .trim();
        return s.length() > max ? s.substring(0, max) : s;
    }

    /**
     * Starts telling the brain what players share. Call when the server starts, after every mod has registered its
     * messages; the listener is put on the mod's channel once and stays for later starts in the same game.
     */
    public static void listen(BridgeServer bridgeServer, BotManager botManager) {
        bridge = bridgeServer;
        bots = botManager;
        if (!available()) return;
        try {
            FMLEmbeddedChannel channel = NetworkRegistry.INSTANCE.getChannel(MODID, Side.SERVER);
            if (channel == null || channel.pipeline()
                .get(LISTENER) != null) return;
            // Right after the codec that turns bytes into the mod's messages, before the mod's own handlers.
            channel.pipeline()
                .addAfter(channel.findChannelHandlerNameForType(SimpleIndexedCodec.class), LISTENER, new Listener());
        } catch (Throwable t) {
            AiPlayerMod.LOG.warn("Cannot listen for shared waypoints; bots will not hear them", t);
        }
    }

    public static void stop() {
        bridge = null;
        bots = null;
    }

    @ChannelHandler.Sharable
    private static final class Listener extends ChannelInboundHandlerAdapter {

        @Override
        public void channelRead(ChannelHandlerContext ctx, Object msg) throws Exception {
            try {
                heard(ctx, msg);
            } catch (Throwable t) {
                // Whatever is wrong with a waypoint, the mod's own handler still gets its message.
                AiPlayerMod.LOG.debug("Cannot read a shared waypoint", t);
            }
            ctx.fireChannelRead(msg);
        }
    }

    private static void heard(ChannelHandlerContext ctx, Object msg) throws IllegalAccessException {
        BridgeServer to = bridge;
        BotManager all = bots;
        if (to == null || all == null || msg == null) return;
        boolean share = MOD.share.isInstance(msg);
        if (!share && !MOD.mark.isInstance(msg)) return;
        // Who it is from is the connection it came in on, not the name the client wrote into it.
        INetHandler handler = ctx.channel()
            .attr(NetworkRegistry.NET_HANDLER)
            .get();
        if (!(handler instanceof NetHandlerPlayServer)) return;
        EntityPlayerMP player = ((NetHandlerPlayServer) handler).playerEntity;
        if (player == null) return;
        JsonObject data = describe((String) (share ? MOD.shareJson : MOD.markJson).get(msg));
        if (data == null) return;
        boolean isBot = all.isBot(player);
        String note = share ? clean((String) MOD.shareNote.get(msg), NOTE_MAX) : "";
        Json.put(
            data,
            "kind", share ? "share" : "mark",
            "player", player.getCommandSenderName(),
            "uuid", player.getUniqueID().toString(),
            "isBot", isBot,
            "note", note.isEmpty() ? null : note);
        if (!isBot) {
            try {
                data.add("speaker", PlayerView.describe(player));
            } catch (RuntimeException | LinkageError e) {
                AiPlayerMod.LOG.debug("Cannot describe where {} stands and looks", player.getCommandSenderName(), e);
            }
        }
        // Messages reach the mods on the server thread; from any other the bridge queues the event for the next tick.
        to.emit("waypoint", data);
    }

    /**
     * {name, x, y, z, dim, dims?} of a waypoint as the clients send it (JourneyMap's own saved form), or null when it
     * is not one. dim is the dimension it was made in when the client says so, otherwise the lowest of the dimensions
     * it shows in; dims lists them all when there are several.
     */
    static JsonObject describe(String json) {
        if (json == null || json.length() > 4096) return null;
        JsonElement parsed = new JsonParser().parse(json);
        if (!parsed.isJsonObject()) return null;
        JsonObject w = parsed.getAsJsonObject();
        if (!isNumber(w, "x") || !isNumber(w, "y") || !isNumber(w, "z")) return null;
        TreeSet<Integer> dims = new TreeSet<>();
        JsonArray listed = J.array(w, "dimensions");
        if (listed != null) {
            for (JsonElement e : listed) {
                if (e.isJsonPrimitive() && e.getAsJsonPrimitive()
                    .isNumber() && dims.size() < 16) dims.add(e.getAsInt());
            }
        }
        if (dims.isEmpty()) return null;
        int dim = isNumber(w, "primaryDimension") ? w.get("primaryDimension")
            .getAsInt() : dims.first();
        int scale = dim == NETHER ? 8 : 1;
        JsonArray several = new JsonArray();
        if (dims.size() > 1) for (int d : dims) several.add(new JsonPrimitive(d));
        return Json.of(
            "name", clean(J.str(w, "name", ""), NAME_MAX),
            "x", w.get("x").getAsInt() / scale,
            "y", w.get("y").getAsInt(),
            "z", w.get("z").getAsInt() / scale,
            "dim", dim,
            "dims", Json.some(several));
    }

    private static boolean isNumber(JsonObject o, String key) {
        return o.has(key) && o.get(key)
            .isJsonPrimitive()
            && o.get(key)
                .getAsJsonPrimitive()
                .isNumber();
    }
}
