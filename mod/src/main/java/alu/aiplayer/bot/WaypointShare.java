package alu.aiplayer.bot;

import java.lang.reflect.Field;

import net.minecraft.entity.player.EntityPlayerMP;
import net.minecraft.network.INetHandler;
import net.minecraft.network.NetHandlerPlayServer;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;

import alu.aiplayer.AiPlayerMod;
import alu.aiplayer.bridge.BridgeServer;
import alu.aiplayer.bridge.RpcException;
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

    private static final Object NETWORK;
    private static final Class<?> SHARE;
    private static final Class<?> MARK;
    private static final Field SHARE_PLAYER, SHARE_JSON, SHARE_NOTE, MARK_JSON;

    private static volatile BridgeServer bridge;
    private static volatile BotManager bots;

    static {
        Object network = null;
        Class<?> share = null, mark = null;
        Field sharePlayer = null, shareJson = null, shareNote = null, markJson = null;
        if (Loader.isModLoaded(MODID)) {
            try {
                network = Class.forName(PACKAGE + "NetworkHandler")
                    .getField("network")
                    .get(null);
                share = Class.forName(PACKAGE + "MessageShareWaypoint");
                mark = Class.forName(PACKAGE + "MessageMarkWaypoint");
                sharePlayer = field(share, "playerName");
                shareJson = field(share, "waypointJson");
                shareNote = field(share, "additionalInformation");
                markJson = field(mark, "waypointJson");
                share.getConstructor();
            } catch (Throwable t) {
                AiPlayerMod.LOG
                    .warn("Share Where I am is here but its messages cannot be reached; bots cannot share waypoints or hear shared ones", t);
                network = null;
            }
        }
        NETWORK = network;
        SHARE = share;
        MARK = mark;
        SHARE_PLAYER = sharePlayer;
        SHARE_JSON = shareJson;
        SHARE_NOTE = shareNote;
        MARK_JSON = markJson;
    }

    private static Field field(Class<?> c, String name) throws NoSuchFieldException {
        Field f = c.getDeclaredField(name);
        f.setAccessible(true);
        return f;
    }

    public static boolean available() {
        return NETWORK != null;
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
        JsonObject w = new JsonObject();
        w.addProperty("id", name + "_" + x + "," + y + "," + z);
        w.addProperty("name", name);
        w.addProperty("icon", "waypoint-normal.png");
        w.addProperty("x", dim == NETHER ? x * 8 : x);
        w.addProperty("y", y);
        w.addProperty("z", dim == NETHER ? z * 8 : z);
        w.addProperty("r", color >> 16 & 0xFF);
        w.addProperty("g", color >> 8 & 0xFF);
        w.addProperty("b", color & 0xFF);
        w.addProperty("enable", true);
        w.addProperty("type", "Normal");
        w.addProperty("origin", "JourneyMap");
        JsonArray dims = new JsonArray();
        dims.add(new com.google.gson.JsonPrimitive(dim));
        w.add("dimensions", dims);
        w.addProperty("primaryDimension", dim);
        try {
            Object message = SHARE.getConstructor()
                .newInstance();
            SHARE_PLAYER.set(message, bot.name);
            SHARE_JSON.set(message, w.toString());
            SHARE_NOTE.set(message, note);
            ModClients.send(bot.conn(), NETWORK, message);
        } catch (RpcException e) {
            throw e;
        } catch (Throwable t) {
            AiPlayerMod.LOG.warn("Sharing a waypoint for bot {} failed", bot.name, t);
            throw new RpcException("internal", "sharing the waypoint failed: " + t);
        }
        JsonObject o = new JsonObject();
        o.addProperty("name", name);
        o.addProperty("x", x);
        o.addProperty("y", y);
        o.addProperty("z", z);
        o.addProperty("dim", dim);
        if (!note.isEmpty()) o.addProperty("note", note);
        return o;
    }

    /** One line without control characters or formatting codes, at most max characters. */
    private static String clean(String text, int max) {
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
        boolean share = SHARE.isInstance(msg);
        if (!share && !MARK.isInstance(msg)) return;
        // Who it is from is the connection it came in on, not the name the client wrote into it.
        INetHandler handler = ctx.channel()
            .attr(NetworkRegistry.NET_HANDLER)
            .get();
        if (!(handler instanceof NetHandlerPlayServer)) return;
        EntityPlayerMP player = ((NetHandlerPlayServer) handler).playerEntity;
        if (player == null) return;
        JsonObject data = describe((String) (share ? SHARE_JSON : MARK_JSON).get(msg));
        if (data == null) return;
        boolean isBot = all.isBot(player);
        data.addProperty("kind", share ? "share" : "mark");
        data.addProperty("player", player.getCommandSenderName());
        data.addProperty(
            "uuid",
            player.getUniqueID()
                .toString());
        data.addProperty("isBot", isBot);
        if (share) {
            String note = clean((String) SHARE_NOTE.get(msg), NOTE_MAX);
            if (!note.isEmpty()) data.addProperty("note", note);
        }
        if (!isBot) {
            try {
                data.add("speaker", alu.aiplayer.world.PlayerView.describe(player));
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
        java.util.TreeSet<Integer> dims = new java.util.TreeSet<>();
        if (w.has("dimensions") && w.get("dimensions")
            .isJsonArray()) {
            for (JsonElement e : w.getAsJsonArray("dimensions")) {
                if (e.isJsonPrimitive() && e.getAsJsonPrimitive()
                    .isNumber() && dims.size() < 16) dims.add(e.getAsInt());
            }
        }
        if (dims.isEmpty()) return null;
        int dim = isNumber(w, "primaryDimension") ? w.get("primaryDimension")
            .getAsInt() : dims.first();
        int x = w.get("x")
            .getAsInt();
        int z = w.get("z")
            .getAsInt();
        JsonObject o = new JsonObject();
        String name = w.has("name") && w.get("name")
            .isJsonPrimitive() ? clean(
                w.get("name")
                    .getAsString(),
                NAME_MAX) : "";
        o.addProperty("name", name);
        o.addProperty("x", dim == NETHER ? x / 8 : x);
        o.addProperty(
            "y",
            w.get("y")
                .getAsInt());
        o.addProperty("z", dim == NETHER ? z / 8 : z);
        o.addProperty("dim", dim);
        if (dims.size() > 1) {
            JsonArray list = new JsonArray();
            for (int d : dims) list.add(new com.google.gson.JsonPrimitive(d));
            o.add("dims", list);
        }
        return o;
    }

    private static boolean isNumber(JsonObject o, String key) {
        return o.has(key) && o.get(key)
            .isJsonPrimitive()
            && o.get(key)
                .getAsJsonPrimitive()
                .isNumber();
    }
}
