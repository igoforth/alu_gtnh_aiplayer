package alu.aiplayer.bridge;

import java.io.IOException;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HashSet;
import java.util.List;
import java.util.Set;

import net.minecraft.block.Block;
import net.minecraft.entity.Entity;
import net.minecraft.entity.player.EntityPlayerMP;
import net.minecraft.entity.player.InventoryPlayer;
import net.minecraft.inventory.IInventory;
import net.minecraft.server.MinecraftServer;
import net.minecraft.tileentity.TileEntity;
import net.minecraft.world.WorldServer;
import net.minecraftforge.common.DimensionManager;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;

import alu.aiplayer.AiPlayerMod;
import alu.aiplayer.act.Computers;
import alu.aiplayer.act.Inventories;
import alu.aiplayer.act.ItemFilter;
import alu.aiplayer.act.MachineOverclock;
import alu.aiplayer.act.Machines;
import alu.aiplayer.act.OrderDesk;
import alu.aiplayer.act.Protection;
import alu.aiplayer.act.Reach;
import alu.aiplayer.act.Screens;
import alu.aiplayer.act.Tools;
import alu.aiplayer.bot.Bot;
import alu.aiplayer.bot.BotManager;
import alu.aiplayer.bot.ModClients;
import alu.aiplayer.bot.Motion;
import alu.aiplayer.bot.PlanShare;
import alu.aiplayer.bot.WaypointShare;
import alu.aiplayer.craft.RecipeBook;
import alu.aiplayer.task.Task;
import alu.aiplayer.task.TaskFactory;
import alu.aiplayer.util.Cells;
import alu.aiplayer.util.J;
import alu.aiplayer.util.Names;
import alu.aiplayer.util.Nbt;
import alu.aiplayer.world.BlueprintPlan;
import alu.aiplayer.world.EntityView;
import alu.aiplayer.world.FirstPersonSnapshot;
import alu.aiplayer.world.PlayerView;
import alu.aiplayer.world.Quests;
import alu.aiplayer.world.Stacks;
import alu.aiplayer.world.VendingRecipes;
import alu.aiplayer.world.WorldQueries;
import alu.aiplayer.world.wiring.Wiring;

/** The bridge methods of docs/PROTOCOL.md. Each runs on the server thread. */
public final class BridgeApi {

    /** The longest one screen.open request waits for the bot's turn at a block; a client that waits longer asks again. */
    private static final int SCREEN_WAIT_MAX_MS = 8000;

    private final BridgeServer bridge;
    private final BotManager bots;

    public BridgeApi(BridgeServer bridge, BotManager bots) {
        this.bridge = bridge;
        this.bots = bots;
    }

    /** A method about one bot that is in the game. */
    private interface BotHandler {

        JsonElement handle(Bot bot, JsonObject params) throws Exception;
    }

    /** A method about the block at x, y, z. */
    private interface BlockHandler {

        JsonElement handle(WorldServer world, int x, int y, int z, JsonObject params) throws Exception;
    }

    /** A method about what is around a point ({@link #centre}). */
    private interface AreaHandler {

        JsonElement handle(WorldServer world, int[] centre, JsonObject params) throws Exception;
    }

    /** What takes orders at that block, from the face a request names; not_found when nothing there does. */
    private static OrderDesk orderDesk(net.minecraft.world.World w, int x, int y, int z, JsonObject p) {
        int side = -1;
        if (J.has(p, "side")) {
            String name = J.str(p, "side", "");
            for (int i = 0; i < Machines.SIDES.length; i++) if (Machines.SIDES[i].equalsIgnoreCase(name)) side = i;
            if (side < 0) throw RpcException.badRequest("side is one of down, up, north, south, west, east");
        }
        OrderDesk desk = w.blockExists(x, y, z) ? OrderDesk.at(w.getTileEntity(x, y, z), side) : null;
        if (desk == null) throw RpcException.notFound("nothing at that position takes orders: it is neither an ME terminal nor a Logistics Pipes request pipe or table");
        return desk;
    }

    private void forBot(String method, BotHandler handler) {
        bridge.register(method, p -> handler.handle(online(p), p));
    }

    /**
     * A method that does what a player's hands do away from any screen. The screen the bot has open is closed first,
     * as close_screen closes it, and the answer says so in {@code closedScreen}; so does a refusal.
     */
    private void acting(String method, BotHandler handler) {
        bridge.register(method, p -> {
            Bot b = online(p);
            JsonObject closed = Screens.putAway(b);
            if (closed == null) return handler.handle(b, p);
            try {
                JsonElement answer = handler.handle(b, p);
                if (answer == null || answer.isJsonNull()) return J.obj("closedScreen", closed);
                if (answer.isJsonObject()) answer.getAsJsonObject().add("closedScreen", closed);
                return answer;
            } catch (RpcException e) {
                throw Screens.afterClosing(e, closed);
            }
        });
    }

    /** A method about one bot whose answer may come on a later tick. */
    private interface BotLaterHandler {

        BridgeServer.Later handle(Bot bot, JsonObject params) throws Exception;
    }

    /**
     * Like {@link #acting}, for a method whose answer may take ticks (walking up to a computer's keyboard first).
     */
    private void actingLater(String method, BotLaterHandler handler) {
        bridge.registerLater(method, (caller, p) -> {
            Bot b = online(p);
            if (!b.tasks.idle()) throw new RpcException("busy", "a task is running; a computer is used while the bot is idle");
            JsonObject closed = Screens.putAway(b);
            BridgeServer.Later later;
            try {
                later = handler.handle(b, p);
            } catch (RpcException e) {
                throw Screens.afterClosing(e, closed);
            }
            return new BridgeServer.Later() {

                @Override
                public JsonElement poll() throws Exception {
                    try {
                        JsonElement answer = later.poll();
                        if (answer == null) return null;
                        if (closed == null) return answer;
                        if (answer.isJsonNull()) return J.obj("closedScreen", closed);
                        if (answer.isJsonObject()) answer.getAsJsonObject().add("closedScreen", closed);
                        return answer;
                    } catch (RpcException e) {
                        throw Screens.afterClosing(e, closed);
                    }
                }

                @Override
                public void cancel() {
                    later.cancel();
                }
            };
        });
    }

    /** The quest book's buttons, on a server that has the book. */
    private static alu.aiplayer.bot.BetterQuestingClient questBook() {
        if (!Quests.present()) throw RpcException.notFound("this server has no quest book (BetterQuesting)");
        return ModClients.questBook();
    }

    private void atBlock(String method, BlockHandler handler) {
        bridge.register(method, p -> handler.handle(world(p), J.reqCoord(p, "x"), J.reqHeight(p, "y"), J.reqCoord(p, "z"), p));
    }

    private void around(String method, AreaHandler handler) {
        bridge.register(method, p -> {
            int[] c = centre(p);
            return handler.handle(world(p), c, p);
        });
    }

    private void quest(String method, BridgeServer.Handler handler) {
        bridge.register(method, p -> {
            if (!Quests.present()) throw RpcException.notFound("this server has no quest book (BetterQuesting)");
            return handler.handle(p);
        });
    }

    /** The bot a request names, which must be in the game. */
    private Bot online(JsonObject p) {
        return bots.requireOnline(J.reqStr(p, "bot"));
    }

    /** The bot a request names, in the game or not. */
    private Bot known(JsonObject p) {
        return bots.require(J.reqStr(p, "bot"));
    }

    /** The body of the bot a request may name; null when it names none. */
    private EntityPlayerMP optionalPlayer(JsonObject p) {
        return J.has(p, "bot") ? online(p).player() : null;
    }

    /** An optional whole number, held between two bounds. */
    private static int clamped(JsonObject p, String key, int def, int min, int max) {
        return Math.max(min, Math.min(max, J.i(p, key, def)));
    }

    private static EntityPlayerMP player(JsonObject p, String key) {
        String name = J.reqStr(p, key);
        EntityPlayerMP who = MinecraftServer.getServer().getConfigurationManager().func_152612_a(name);
        if (who == null) throw RpcException.notFound("no player named " + name + " is online");
        return who;
    }

    public void registerAll() {
        bridge.register("server.info", p -> serverInfo());
        registerWorld();
        registerQuestsAndRecipes();
        registerBlueprints();
        registerBots();
        registerScreensAndComputers();
        registerTasks();
    }

    private void registerWorld() {
        atBlock("world.block", (w, x, y, z, p) -> J.bool(p, "detail", false) || J.has(p, "path")
            ? WorldQueries.blockDetail(w, x, y, z, J.str(p, "path", null))
            : WorldQueries.block(w, x, y, z));
        atBlock("world.wiring", (w, x, y, z, p) -> Wiring
            .trace(w, x, y, z, J.str(p, "kind", null), clamped(p, "limit", Wiring.DEFAULT_PIECES, 1, Wiring.MAX_PIECES)));
        bridge.register("world.stacks", p -> stacks(p));
        atBlock("order.offers", (w, x, y, z, p) -> {
            OrderDesk desk = orderDesk(w, x, y, z, p);
            List<OrderDesk.Offer> offers = desk.offers();
            if (offers == null) throw RpcException.notFound("it cannot be read now: dark, without power, or not joined to a network");
            return OrderDesk.page(desk, offers, J.str(p, "match", null), Math.max(0, J.i(p, "offset", 0)), clamped(p, "limit", 40, 1, 100));
        });
        atBlock("order.status", (w, x, y, z, p) -> {
            OrderDesk desk = orderDesk(w, x, y, z, p);
            return J.put(desk.orders(), "kind", desk.kind(), "arrives", desk.arrives());
        });
        bridge.register("world.scan", p -> WorldQueries
            .scan(world(p), J.reqCoord(p, "x1"), J.reqCoord(p, "z1"), J.reqCoord(p, "x2"), J.reqCoord(p, "z2")));
        bridge.register("world.find", p -> {
            Set<Block> wanted = new HashSet<>();
            JsonArray ids = J.array(p, "blocks");
            if (ids == null || ids.size() == 0) throw RpcException.badRequest("blocks must list block ids");
            for (JsonElement e : ids) {
                Block b = Names.block(e.getAsString());
                if (b == null) throw RpcException.badRequest("unknown block id: " + e.getAsString());
                wanted.add(b);
            }
            int[] c = centre(p);
            return WorldQueries
                .find(world(p), c[0], c[1], c[2], Math.max(1, J.i(p, "radius", 16)), wanted, clamped(p, "limit", 16, 1, 64));
        });
        around("world.machines", (w, c, p) -> WorldQueries.machines(
            w, c[0], c[1], c[2], Math.max(1, J.i(p, "radius", 32)), J.str(p, "name", null), clamped(p, "limit", 30, 1, 60)));
        bridge.register("world.stock", p -> {
            JsonArray wanted = J.array(p, "items");
            if (wanted == null || wanted.size() == 0 || wanted.size() > 24) {
                throw RpcException.badRequest("items must list 1 to 24 items");
            }
            int[] c = centre(p);
            return WorldQueries.stock(world(p), c[0], c[1], c[2], Math.max(0, J.i(p, "radius", 32)), wanted, areas(p));
        });
        around("world.containers", (w, c, p) -> WorldQueries.containers(
            w, c[0], c[1], c[2], Math.max(0, J.i(p, "radius", 12)), Math.max(0, J.i(p, "offset", 0)),
            clamped(p, "limit", 40, 1, 100), new WorldQueries.Kinds(clamped(p, "kinds", 60, 1, 2000), Math.max(0, J.i(p, "kindsOffset", 0)), J.str(p, "match", null)), areas(p)));
        atBlock("world.drawers", (w, x, y, z, p) -> WorldQueries.drawers(
            w, x, y, z, Math.max(0, J.i(p, "below", 0)), Math.max(0, J.i(p, "offset", 0)), clamped(p, "limit", 200, 1, 500)));
        bridge.register("world.blocks", p -> WorldQueries.blocks(
            world(p), J.reqCoord(p, "x1"), J.reqHeight(p, "y1"), J.reqCoord(p, "z1"),
            J.reqCoord(p, "x2"), J.reqHeight(p, "y2"), J.reqCoord(p, "z2")));
        bridge.register("world.player", p -> {
            EntityPlayerMP who = player(p, "name");
            return J.put(PlayerView.describe(who), "name", who.getCommandSenderName(), "isBot", bots.isBot(who));
        });
        around("world.entities", (w, c, p) -> WorldQueries.entities(
            w, c[0] + 0.5, c[1], c[2] + 0.5, Math.max(1, J.i(p, "radius", 16)), J.i(p, "offset", 0), J.i(p, "limit", 80)));
        bridge.register("world.entity", p -> {
            WorldServer w = world(p);
            Entity e = EntityView.find(w, EntityView.uuid(J.reqStr(p, "uuid")));
            if (e == null) throw RpcException.notFound("entity is not loaded/alive in dimension " + w.provider.dimensionId + ": " + J.reqStr(p, "uuid"));
            return EntityView.detail(e, J.bool(p, "detail", false), J.str(p, "path", null));
        });
    }

    private JsonObject stacks(JsonObject p) {
        List<Integer> slots = Stacks.slots(J.array(p, "slots"));
        String path = J.str(p, "path", null);
        if (J.has(p, "player")) {
            // What a player holds is in plain sight; the rest of what they carry is their own.
            EntityPlayerMP who = player(p, "player");
            JsonArray held = new JsonArray();
            Nbt.Limits limits = new Nbt.Limits();
            limits.depth = 12;
            limits.list = 200;
            limits.chars = 60_000;
            held.add(Stacks.one(who.inventory.getCurrentItem(), who.inventory.currentItem, path, limits));
            JsonObject o = J.obj("where", "held", "stacks", held);
            if (limits.cut) o.addProperty("dataCut", true);
            return o;
        }
        if (J.has(p, "x")) {
            WorldServer w = world(p);
            int x = J.reqCoord(p, "x"), y = J.reqHeight(p, "y"), z = J.reqCoord(p, "z");
            TileEntity te = Cells.tile(w, x, y, z);
            if (!(te instanceof IInventory inv)) throw RpcException.notFound("no inventory at " + x + "," + y + "," + z);
            return J.put(Stacks.read(inv, inv.getSizeInventory(), slots, path), "where", "container");
        }
        // The slots bot.state numbers: what it carries, without what it wears.
        InventoryPlayer carried = online(p).player().inventory;
        return J.put(Stacks.read(carried, carried.mainInventory.length, slots, path), "where", "inventory");
    }

    private void registerQuestsAndRecipes() {
        quest("quest.lines", p -> Quests.lines(Quests.player(J.str(p, "player", null))));
        quest("quest.search", p -> {
            String state = J.str(p, "state", null);
            if (state != null && !state.equals("available") && !state.equals("complete") && !state.equals("locked")) {
                throw RpcException.badRequest("state must be available, complete or locked");
            }
            return Quests.search(
                J.str(p, "query", null), J.str(p, "line", null), state, Quests.player(J.str(p, "player", null)),
                clamped(p, "limit", 20, 1, 60));
        });
        quest("quest.progress", p -> Quests.progress(J.reqStr(p, "player")));
        quest("quest.get", p -> Quests.get(J.reqStr(p, "id"), Quests.player(J.str(p, "player", null))));
        // The quest book's buttons, pressed by the bot for itself (its client's half done by the body).
        // A player opens the quest book for these, which no player does with another screen open.
        acting("quest.submit", (b, p) -> questBook().submit(b, J.reqStr(p, "id")));
        acting("quest.check", (b, p) -> questBook().check(b, J.reqStr(p, "id"), J.reqInt(p, "task")));
        acting("quest.choose", (b, p) -> questBook().choose(b, J.reqStr(p, "id"), J.reqInt(p, "reward"), J.reqInt(p, "choice")));
        acting("quest.claim", (b, p) -> questBook().claim(b, J.reqStr(p, "id")));
        bridge.register("item.search", p -> {
            String query = J.reqStr(p, "query");
            if (query.trim().length() < 2) throw RpcException.badRequest("query needs at least two characters");
            return RecipeBook.get().searchJson(query, clamped(p, "limit", 12, 1, 40));
        });
        bridge.register("recipe.find", p -> {
            RecipeBook book = RecipeBook.get();
            RecipeBook.Entry e = book.entry(J.reqStr(p, "id"), Math.max(0, J.i(p, "meta", 0)));
            if (e == null) {
                throw RpcException
                    .notFound("no such item is known: " + J.reqStr(p, "id") + "/" + J.i(p, "meta", 0) + "; item.search finds ids");
            }
            return book.recipesJson(
                e, optionalPlayer(p), clamped(p, "crafting", 4, 0, 12), clamped(p, "machines", 8, 0, 24), J.str(p, "machine", null));
        });
        bridge.register("recipe.overclock", p -> MachineOverclock.calculate(world(p), p));
        bridge.register("recipe.tradeRules", p -> VendingRecipes.rules(J.reqStr(p, "id"), J.i(p, "meta", -1)));
    }

    private void registerBlueprints() {
        bridge.register("blueprint.list", p -> AiPlayerMod.blueprints().list());
        bridge.register("blueprint.check", p -> {
            BlueprintPlan plan = BlueprintPlan.fromParams(p);
            EntityPlayerMP bot = optionalPlayer(p);
            return plan.survey(world(p), bot, J.bool(p, "layers", true));
        });
        bridge.register("blueprint.read", p -> AiPlayerMod.blueprints()
            .read(J.reqStr(p, "name"), corner(p, "from", 0), corner(p, "to", Integer.MAX_VALUE), J.bool(p, "cells", true)));
        bridge.register("blueprint.put", p -> {
            byte[] bytes;
            try {
                bytes = Base64.getDecoder().decode(J.reqStr(p, "data"));
            } catch (IllegalArgumentException e) {
                throw RpcException.badRequest("data must be the file in base64");
            }
            try {
                return AiPlayerMod.blueprints().put(J.reqStr(p, "name"), bytes);
            } catch (IOException e) {
                throw new IllegalStateException("cannot store the blueprint: " + e.getMessage());
            }
        });
        bridge.register("blueprint.remove", p -> AiPlayerMod.blueprints().remove(J.reqStr(p, "name")));
    }

    /** An optional corner of a blueprint; what it leaves out is {@code def}. */
    private static int[] corner(JsonObject p, String key, int def) {
        JsonObject c = J.object(p, key);
        return c == null ? null : new int[] { J.i(c, "x", def), J.i(c, "y", def), J.i(c, "z", def) };
    }

    private void registerBots() {
        bridge.register("bot.list", p -> {
            JsonArray a = new JsonArray();
            for (JsonObject b : bots.briefs()) a.add(b);
            return J.obj("bots", a);
        });
        bridge.register("bot.spawn", p -> {
            double[] pos = null;
            if (hasPoint(p)) {
                int y = J.reqHeight(p, "y");
                if (y < 0 || y > 255) throw RpcException.badRequest("y must be between 0 and 255");
                pos = new double[] { J.reqCoord(p, "x") + 0.5, y, J.reqCoord(p, "z") + 0.5 };
            }
            Integer dim = J.has(p, "dim") ? J.i(p, "dim", 0) : null;
            return bots.spawn(J.reqStr(p, "name"), dim, pos, J.object(p, "skin")).status();
        });
        bridge.register("bot.profile", p -> {
            Bot b = known(p);
            // Left out: kept. null: removed. An object: the new one.
            JsonElement skin = p.get("skin");
            if (skin != null && !skin.isJsonNull() && !skin.isJsonObject()) {
                throw RpcException.badRequest("skin must be {value, signature}, or null to remove it");
            }
            if (!J.has(p, "name") && skin == null) throw RpcException.badRequest("give name, skin or both");
            return bots.profile(
                b, J.has(p, "name") ? J.reqStr(p, "name") : null, J.object(p, "skin"), skin != null && skin.isJsonNull());
        });
        bridge.register("bot.despawn", p -> {
            bots.despawn(known(p));
            return null;
        });
        bridge.register("bot.remove", p -> {
            bots.remove(known(p));
            return null;
        });
        bridge.register("bot.status", p -> known(p).status());
        bridge.register("bot.configure", p -> {
            Bot b = known(p);
            JsonObject s = J.object(p, "settings");
            if (s != null) {
                b.invulnerable = J.bool(s, "invulnerable", b.invulnerable);
                b.hunger = J.bool(s, "hunger", b.hunger);
                b.defends = J.bool(s, "defends", b.defends);
                bots.markDirty();
            }
            return J.obj("settings", b.status().get("settings"));
        });
        forBot("bot.snapshot", (b, p) -> {
            b.ownView();
            return FirstPersonSnapshot.capture(b.player(), J.i(p, "radius", 12));
        });
        forBot("bot.chat", (b, p) -> {
            int[] sent = b.say(J.reqStr(p, "message"));
            JsonObject o = J.obj("lines", sent[0]);
            if (sent[1] > 0) o.addProperty("droppedLines", sent[1]);
            if (sent[2] > 0) o.addProperty("cutChars", sent[2]);
            return o;
        });
        forBot("waypoint.share", (b, p) -> WaypointShare.share(
            b, J.reqStr(p, "name"), J.reqInt(p, "x"), J.reqInt(p, "y"), J.reqInt(p, "z"), J.i(p, "dim", b.player().dimension),
            J.i(p, "color", 0xFFFFFF) & 0xFFFFFF, J.str(p, "note", "")));
        forBot("plan.share", (b, p) -> PlanShare.share(b, J.reqStr(p, "name"), J.reqStr(p, "data")));
        forBot("bot.command", (b, p) -> {
            String command = J.reqStr(p, "command").trim();
            if (command.startsWith("/")) command = command.substring(1);
            return J.obj("output", J.strings(b.runCommand(command)));
        });
        forBot("bot.tell", (b, p) -> {
            Bot to = bots.find(J.reqStr(p, "to"));
            if (to == null || to == b) throw RpcException.notFound("no other bot is named " + J.reqStr(p, "to"));
            if (!to.online()) throw RpcException.offline(to.name + " is not in the game");
            return J.obj("output", J.strings(b.tell(to, J.reqStr(p, "message"))));
        });
        forBot("bot.attend", (b, p) -> {
            b.attention.heard(J.reqStr(p, "player"), b.ticksOnline());
            return null;
        });
        acting("bot.look", (b, p) -> {
            b.ownView();
            Motion.face(b.player(), J.reqCoord(p, "x") + 0.5, J.reqHeight(p, "y") + 0.5, J.reqCoord(p, "z") + 0.5);
            return null;
        });
        forBot("bot.probe", (b, p) -> probe(b, J.reqCoord(p, "x"), J.reqHeight(p, "y"), J.reqCoord(p, "z")));
        bridge.register("bot.keys", p -> {
            JsonObject o = J.obj("keys", ModClients.keys());
            // Keys a client has that open a screen only it draws: not pressable here, said so with what does their work.
            JsonArray clientOnly = new JsonArray();
            for (JsonElement e : ModClients.clientScreens()) if (e.getAsJsonObject().has("key")) clientOnly.add(e);
            if (clientOnly.size() > 0) o.add("clientOnly", clientOnly);
            return o;
        });
        forBot("bot.key", (b, p) -> ModClients.press(b, J.reqStr(p, "key"), J.bool(p, "sneak", false)));
        forBot("bot.teams", (b, p) -> "status".equals(J.str(p, "action", "join"))
            ? alu.aiplayer.bot.Teams.status(b.uuid)
            : alu.aiplayer.bot.Teams.join(b, J.str(p, "team", null)));
        acting("bot.drop", (b, p) -> J.obj(
            "dropped", Inventories.drop(b, J.bool(p, "all", false) ? null : Inventories.filters(J.array(p, "items")))));
    }

    private static JsonObject probe(Bot b, int x, int y, int z) {
        WorldServer w = b.world();
        EntityPlayerMP body = b.player();
        JsonObject o = WorldQueries.block(w, x, y, z);
        if (!Cells.loaded(w, x, y, z)) return o;
        Tools.Choice best = Tools.best(body, w, x, y, z);
        o.addProperty("canDig", best != null && best.worthwhile());
        if (best != null) J.put(o, "digTicks", best.ticks() == Integer.MAX_VALUE ? -1 : best.ticks(), "toolSlot", best.slot());
        J.put(o,
            "inReach", Reach.canReach(body, x, y, z),
            // What the block asks of a tool (kind and level), next to what each carried tool is.
            "needs", Tools.needs(w.getBlock(x, y, z), w.getBlockMetadata(x, y, z)),
            "candidates", Tools.explain(body, w, x, y, z));
        JsonObject shearing = Tools.shearing(w, x, y, z);
        if (shearing != null) o.add("shearing", shearing);
        // Whatever the tools say, the server's own protection refuses the bot's hand on this block.
        JsonObject by = Protection.of(body, x, y, z);
        if (by != null) o.add("protection", by);
        return o;
    }

    private void registerScreensAndComputers() {
        bridge.registerLater("screen.open", (caller, p) -> {
            Bot b = online(p);
            JsonObject item = J.object(p, "item");
            int side = -1;
            if (J.has(p, "side")) {
                String name = J.str(p, "side", "");
                for (int i = 0; i < Machines.SIDES.length; i++) if (Machines.SIDES[i].equalsIgnoreCase(name)) side = i;
                if (side < 0) throw RpcException.badRequest("side is one of down, up, north, south, west, east");
            }
            JsonObject h = J.object(p, "hit");
            float[] hit = h == null ? null
                : new float[] { (float) J.d(h, "x", 0.5), (float) J.d(h, "y", 0.5), (float) J.d(h, "z", 0.5) };
            int walkMs = clamped(p, "walkMs", 0, 0, SCREEN_WAIT_MAX_MS);
            int waitMs = clamped(p, "waitMs", 0, 0, SCREEN_WAIT_MAX_MS);
            ItemFilter filter = item == null ? null : new ItemFilter(J.reqStr(item, "id"), J.has(item, "meta") ? J.i(item, "meta", 0) : -1, 1);
            boolean sneak = J.bool(p, "sneak", false);
            JsonObject entity = J.object(p, "entity");
            if (entity != null) {
                if (J.has(p, "x") || side >= 0 || hit != null) throw RpcException.badRequest("entity is opened by a click on it: x/y/z, side and hit belong to a block");
                java.util.UUID uuid;
                try {
                    uuid = java.util.UUID.fromString(J.reqStr(entity, "uuid"));
                } catch (IllegalArgumentException e) {
                    throw RpcException.badRequest("entity.uuid is not a UUID");
                }
                int dim = J.has(entity, "dim") ? J.i(entity, "dim", 0) : b.player().dimension;
                return Screens.openingEntity(b, uuid, dim, filter, sneak, walkMs);
            }
            return Screens.opening(
                b,
                item != null && !J.has(p, "x") ? null : new int[] { J.reqCoord(p, "x"), J.reqHeight(p, "y"), J.reqCoord(p, "z") },
                filter, side, hit, sneak, waitMs, J.bool(p, "failIfBusy", false) || waitMs <= 0, walkMs);
        });
        forBot("screen.look", (b, p) -> Screens.look(b));
        forBot("screen.click", (b, p) -> Screens.click(b, J.reqInt(p, "slot"), J.i(p, "button", 0), J.bool(p, "shift", false)));
        forBot("screen.press", (b, p) -> Screens
            .press(b, J.str(p, "panel", null), J.reqStr(p, "key"), J.i(p, "button", 0), J.bool(p, "shift", false)));
        forBot("screen.set", (b, p) -> Screens.set(b, J.str(p, "panel", null), J.reqStr(p, "key"), p.get("value"), J.str(p, "typed", null)));
        forBot("screen.close", (b, p) -> Screens.close(b));
        // An OpenComputers computer, named by the position of its case, screen or keyboard (alu.aiplayer.act.Computers).
        atBlock("computer.state", (w, x, y, z, p) -> Computers.state(w, x, y, z));
        atBlock("computer.screen", (w, x, y, z, p) -> Computers.screen(w, x, y, z));
        atBlock("computer.read", (w, x, y, z, p) -> Computers.read(
            w, x, y, z, J.reqStr(p, "path"), J.str(p, "fs", null), J.l(p, "offset", 0), J.i(p, "limit", Computers.READ_DEFAULT)));
        atBlock("computer.list", (w, x, y, z, p) -> Computers.list(
            w, x, y, z, J.reqStr(p, "path"), J.str(p, "fs", null), J.i(p, "offset", 0), J.i(p, "limit", Computers.LIST_DEFAULT)));
        bridge.registerLater("computer.wait", (caller, p) -> Computers.await(
            world(p), J.reqCoord(p, "x"), J.reqHeight(p, "y"), J.reqCoord(p, "z"), J.reqStr(p, "path"), J.str(p, "fs", null),
            J.l(p, "size", -1), J.i(p, "timeoutMs", 0)));
        actingLater("computer.input", (b, p) -> {
            List<String> keys = new ArrayList<>();
            JsonArray named = J.array(p, "keys");
            if (named != null) {
                if (named.size() > 64) throw RpcException.badRequest("keys lists at most 64 keys");
                for (JsonElement e : named) {
                    if (!e.isJsonPrimitive()) throw RpcException.badRequest("each key is a name such as enter or ctrl+c");
                    keys.add(e.getAsString());
                }
            }
            return Computers.inputLater(
                b, J.reqCoord(p, "x"), J.reqHeight(p, "y"), J.reqCoord(p, "z"), J.str(p, "text", null), J.str(p, "paste", null), keys,
                clamped(p, "walkMs", 0, 0, SCREEN_WAIT_MAX_MS));
        });
        actingLater("computer.drop", (b, p) -> Computers.dropLater(
            b, J.reqCoord(p, "x"), J.reqHeight(p, "y"), J.reqCoord(p, "z"), J.reqStr(p, "name"), J.str(p, "content", ""),
            clamped(p, "walkMs", 0, 0, SCREEN_WAIT_MAX_MS)));
    }

    private void registerTasks() {
        forBot("task.start", (b, p) -> {
            JsonObject spec = J.object(p, "task");
            if (spec == null) throw RpcException.badRequest("task is required");
            Task t = TaskFactory.create(J.reqStr(spec, "type"), spec);
            List<String> replaced = b.tasks.add(t, "append".equals(J.str(p, "mode", "replace")));
            return J.obj("task", t.info(), "replaced", J.strings(replaced));
        });
        bridge.register("task.cancel", p -> {
            List<String> ids = known(p).tasks.cancel(J.str(p, "id", null));
            return J.obj("canceled", ids.size(), "ids", J.strings(ids));
        });
        bridge.register("task.list", p -> known(p).tasks.list());
    }

    private static boolean hasPoint(JsonObject p) {
        return J.has(p, "x") && J.has(p, "y") && J.has(p, "z");
    }

    /** The point a search is centred on: x, y, z if given, else where the named bot stands. */
    private int[] centre(JsonObject p) {
        if (hasPoint(p)) {
            return new int[] { J.reqCoord(p, "x"), J.reqHeight(p, "y"), J.reqCoord(p, "z") };
        }
        if (!J.has(p, "bot")) throw RpcException.badRequest("give x, y, z or a bot to centre on");
        Bot b = online(p);
        return new int[] { b.blockX(), b.blockY(), b.blockZ() };
    }

    /**
     * The "areas" of a stock or containers query: the boxes (x1,y1,z1 to x2,y2,z2) that the answers put together
     * with this one cover. A store an ME network's bus reaches inside one of them but outside this query's range is
     * left to the answer whose range holds it. Null when none are given: then it is the query's own range.
     */
    private static List<int[]> areas(JsonObject p) {
        JsonArray a = J.array(p, "areas");
        if (a == null) return null;
        if (a.size() > 256) throw RpcException.badRequest("areas lists at most 256 boxes");
        List<int[]> out = new ArrayList<>();
        for (JsonElement e : a) {
            if (!e.isJsonObject()) throw RpcException.badRequest("each area is a box: x1, y1, z1, x2, y2, z2");
            JsonObject b = e.getAsJsonObject();
            int x1 = J.reqInt(b, "x1"), y1 = J.reqInt(b, "y1"), z1 = J.reqInt(b, "z1");
            int x2 = J.reqInt(b, "x2"), y2 = J.reqInt(b, "y2"), z2 = J.reqInt(b, "z2");
            out.add(new int[] { Math.min(x1, x2), Math.min(y1, y2), Math.min(z1, z2), Math.max(x1, x2), Math.max(y1, y2),
                Math.max(z1, z2) });
        }
        return out;
    }

    /** The world a request is about: its dim, else the world of the bot it names, else the overworld. */
    private WorldServer world(JsonObject p) {
        int dim = 0;
        if (J.has(p, "dim")) {
            dim = J.i(p, "dim", 0);
        } else if (J.has(p, "bot")) {
            Bot b = bots.find(J.str(p, "bot", null));
            if (b != null && b.online()) dim = b.player().dimension;
        }
        WorldServer w = DimensionManager.getWorld(dim);
        if (w == null) throw RpcException.notFound("dimension is not loaded: " + dim);
        return w;
    }

    private JsonObject serverInfo() {
        MinecraftServer server = MinecraftServer.getServer();
        WorldServer overworld = server.worldServerForDimension(0);
        JsonObject o = J.obj("tick", server.getTickCounter());
        long sum = 0;
        for (long t : server.tickTimeArray) sum += t;
        double meanMs = sum / (double) server.tickTimeArray.length / 1.0e6;
        J.put(o, "tps", J.round(Math.min(20.0, 1000.0 / Math.max(meanMs, 0.001))), "tickMs", J.round(meanMs));
        long worldTime = overworld.getWorldTime();
        J.put(o,
            "worldTime", worldTime, "dayTime", worldTime % 24000L, "isDay", worldTime % 24000L < 12500L,
            "raining", overworld.isRaining(), "difficulty", overworld.difficultySetting.getDifficultyId());
        if (bridge.worldId() != null) {
            o.addProperty("worldId", bridge.worldId());
            if (bridge.worldName() != null) o.addProperty("worldName", bridge.worldName());
        }
        JsonArray players = new JsonArray();
        for (Object e : server.getConfigurationManager().playerEntityList) {
            EntityPlayerMP pl = (EntityPlayerMP) e;
            players.add(J.obj(
                "name", pl.getCommandSenderName(), "uuid", pl.getUniqueID().toString(), "dim", pl.dimension,
                "pos", J.pos(pl.posX, pl.posY, pl.posZ), "isBot", bots.isBot(pl)));
        }
        o.add("players", players);
        JsonArray names = new JsonArray();
        for (Bot b : bots.all()) names.add(J.prim(b.name));
        o.add("bots", names);
        return o;
    }
}
