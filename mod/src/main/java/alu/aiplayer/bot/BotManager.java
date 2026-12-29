package alu.aiplayer.bot;

import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.Collection;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.stream.Collectors;

import net.minecraft.entity.Entity;
import net.minecraft.entity.player.EntityPlayer;
import net.minecraft.entity.player.EntityPlayerMP;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.management.ServerConfigurationManager;
import net.minecraft.util.ChatComponentText;
import net.minecraft.world.Teleporter;
import net.minecraft.world.WorldServer;
import net.minecraftforge.common.DimensionManager;

import com.google.gson.GsonBuilder;
import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.mojang.authlib.GameProfile;
import com.mojang.authlib.properties.Property;

import alu.aiplayer.AiPlayerMod;
import alu.aiplayer.ModConfig;
import alu.aiplayer.act.Claims;
import alu.aiplayer.act.ItemFilter;
import alu.aiplayer.bridge.BridgeServer;
import alu.aiplayer.bridge.RpcException;
import alu.aiplayer.queue.BlockQueue;
import alu.aiplayer.task.CircuitNote;
import alu.aiplayer.task.Task;
import alu.aiplayer.task.TaskQueue;
import alu.aiplayer.util.AtomicFile;
import alu.aiplayer.util.J;
import alu.aiplayer.world.PlayerView;

/** All bots known to this world: who exists, who is online, and the save file that remembers both. */
public final class BotManager implements TaskQueue.Listener {

    /** The most bots that are ever online at once, whatever the settings say: a leader and the six it may call in. */
    public static final int MAX_BOTS = 7;

    private final ModConfig config;
    private final BridgeServer bridge;
    private final Map<String, Bot> bots = new LinkedHashMap<>();
    /**
     * Bots that were removed, by lower-case name, with the player each was. A new bot given one of these names becomes
     * that player again, with what it left in the world save. Null for an entry saved as a bare name: that bot is
     * the offline player of its name.
     */
    private final Map<String, UUID> retired = new TreeMap<>();
    private File saveFile;
    private boolean dirty;
    private int ticksSinceSave;
    /**
     * Writes bots.json off the server thread: forcing a file to disk can take a while when the world is being saved
     * at the same moment. One thread, so the writes land in the order they were made.
     */
    private final ExecutorService writer = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "aiplayer-save");
        t.setDaemon(true);
        return t;
    });
    /** Programmed circuits that process tasks set and left for a running batch, to be set back once their batch is done. */
    private final List<CircuitNote> circuitNotes = new ArrayList<>();

    public BotManager(ModConfig config, BridgeServer bridge) {
        this.config = config;
        this.bridge = bridge;
    }

    public ModConfig config() {
        return config;
    }

    public Collection<Bot> all() {
        return bots.values();
    }

    public Bot find(String name) {
        return name == null ? null : bots.get(name.toLowerCase());
    }

    /** The bot with that name, or a protocol error. */
    public Bot require(String name) {
        Bot b = find(name);
        if (b == null) throw RpcException.notFound("no such bot: " + name);
        return b;
    }

    public Bot requireOnline(String name) {
        Bot b = require(name);
        if (!b.online()) throw RpcException.offline("bot is offline: " + b.name);
        return b;
    }

    /** True when the entity is one of our bots rather than a person. */
    public boolean isBot(EntityPlayer player) {
        return player instanceof EntityPlayerMP
            && ((EntityPlayerMP) player).playerNetServerHandler instanceof BotConnection;
    }

    /** True when {@code uuid} belongs to a known or retired bot in this world rather than a human player. */
    public boolean isBotUuid(UUID uuid) {
        if (uuid == null) return false;
        for (Bot b : bots.values()) if (uuid.equals(b.uuid)) return true;
        return retired.containsValue(uuid);
    }

    public Bot botOf(EntityPlayer player) {
        if (!isBot(player)) return null;
        return find(player.getCommandSenderName());
    }

    // ---- lifecycle ------------------------------------------------------------------------------------------

    public void onServerStarted() {
        saveFile = new File(DimensionManager.getCurrentSaveRootDirectory(), "aiplayer/bots.json");
        load();
        // Other mods finish their own start-up in the same event, in no guaranteed order, and a login before
        // they are ready fails halfway. So bots come back a moment after the server has begun ticking.
        autoLoginIn = AUTO_LOGIN_DELAY;
    }

    private static final int AUTO_LOGIN_DELAY = 40;
    private int autoLoginIn = -1;

    private void autoLogin() {
        for (Bot b : new ArrayList<>(bots.values())) {
            if (!b.wantOnline || b.online()) continue;
            try {
                login(b, null, null);
            } catch (Throwable t) {
                AiPlayerMod.LOG.error("Cannot bring bot {} back online", b.name, t);
            }
        }
    }

    public void onServerStopping() {
        for (Bot b : bots.values()) {
            if (b.online()) logout(b, "server stopping", true);
        }
        save();
        finishWrites();
    }

    public void tick() {
        if (!later.isEmpty()) runDueCommands();
        ServerConfigurationManager scm = MinecraftServer.getServer()
            .getConfigurationManager();
        if (autoLoginIn >= 0 && autoLoginIn-- == 0) autoLogin();
        for (Bot b : new ArrayList<>(bots.values())) {
            if (!b.online()) continue;
            try {
                String kicked = b.conn.kickReason();
                if (kicked != null) {
                    // Kicked by a command or replaced by a real login with the same name: stay offline until asked.
                    b.wantOnline = false;
                    logout(b, kicked, false);
                    continue;
                }
                b.tick(scm);
            } catch (Throwable t) {
                AiPlayerMod.LOG.error("Bot {} failed while ticking; logging it out", b.name, t);
                b.wantOnline = false;
                try {
                    logout(b, "internal error", false);
                } catch (Throwable t2) {
                    AiPlayerMod.LOG.error("Logout of bot {} failed as well", b.name, t2);
                    b.conn = null;
                }
            }
        }
        Claims.tick(this);
        if (++ticksSinceSave >= 200 && dirty) save();
    }

    // ---- circuits to set back -------------------------------------------------------------------------------

    /** How many circuits one bot may be still to set back; the oldest is forgotten for a newer one. */
    private static final int NOTES_PER_BOT = 16;

    /**
     * Remembers a circuit a bot set and left set. One the same bot already left at that place with the same setting
     * takes the new batch's kinds instead: it is set back to what it was before both.
     */
    public void noteCircuit(CircuitNote w, List<ItemFilter> usedUp) {
        CircuitNote into = circuitNoteAt(w.bot, w.dim, w.at);
        if (into == null || into.set != w.set) {
            into = w;
            circuitNotes.add(w);
            int own = 0;
            for (CircuitNote n : circuitNotes) if (n.bot.equals(w.bot)) own++;
            for (java.util.Iterator<CircuitNote> i = circuitNotes.iterator(); own > NOTES_PER_BOT && i.hasNext();) {
                if (!i.next().bot.equals(w.bot)) continue;
                i.remove();
                own--;
            }
        }
        for (ItemFilter f : usedUp) into.addUsedUp(f);
        dirty = true;
    }

    /** The circuit this bot is still to set back at that place (a machine, or a multiblock's input bus), if any. */
    public CircuitNote circuitNoteAt(String bot, int dim, int[] at) {
        for (CircuitNote w : circuitNotes) if (w.at(bot, dim, at)) return w;
        return null;
    }

    /**
     * The bot is at a machine and has taken things out of it (the machine itself, or a bus or hatch of a multiblock):
     * a circuit it left set there goes back to what it was, when the batch that needed it is done. Says so to the
     * brain then (machine.circuit), or why it was left as it is. Nothing is set back with the bot away.
     */
    public void collectedAt(Bot b, int[] at) {
        if (circuitNotes.isEmpty() || !b.online()) return;
        net.minecraft.world.World w = b.player().worldObj;
        BlockQueue.Key here = Claims.key(w, at[0], at[1], at[2]);
        for (CircuitNote n : new ArrayList<>(circuitNotes)) {
            if (!n.bot.equals(b.name) || n.dim != here.dim || !Claims.key(w, n.machine[0], n.machine[1], n.machine[2]).equals(here)) continue;
            JsonObject ended;
            try {
                ended = n.settle();
            } catch (Throwable t) {
                AiPlayerMod.LOG.warn("Setting back the circuit of task {} failed", n.task, t);
                ended = Json.of("bot", n.bot, "task", n.task, "restored", false, "reason", "internal error: " + t);
            }
            if (ended == null) continue;
            circuitNotes.remove(n);
            dirty = true;
            bridge.emit("machine.circuit", ended);
        }
    }

    public Bot spawn(String name, Integer dim, double[] pos, JsonObject skin) {
        checkName(name);
        Bot b = find(name);
        if (b != null && b.online()) throw RpcException.badRequest("bot is already online: " + b.name);
        if (playerNamed(name) != null) throw RpcException.denied("a player named " + name + " is online");
        if (dim != null && !DimensionManager.isDimensionRegistered(dim)) {
            throw RpcException.badRequest("no such dimension: " + dim);
        }
        long online = bots.values()
            .stream()
            .filter(Bot::online)
            .count();
        if (online >= maxBots()) throw RpcException.denied("at most " + maxBots() + " bots may be online");
        JsonObject checkedSkin = skin == null ? null : validSkin(skin);
        boolean created = b == null;
        if (created) {
            // A new player of its own, which no login name leads to; or, under the name of a removed bot, that
            // bot's player again.
            String key = name.toLowerCase();
            UUID player = !retired.containsKey(key) ? UUID.randomUUID()
                : retired.get(key) != null ? retired.get(key) : offlineUuid(name);
            if (humanPlayedAs(name, player)) {
                throw RpcException.denied("a player named " + name + " has already played on this server");
            }
            b = new Bot(this, name, player);
            b.invulnerable = config.defaultInvulnerable;
            b.hunger = config.defaultHunger;
            b.defends = config.defaultDefends;
            bots.put(name.toLowerCase(), b);
        }
        if (checkedSkin != null) b.skin = checkedSkin;
        b.wantOnline = true;
        try {
            login(b, pos == null ? null : new Placement(dim, pos), null);
        } catch (RuntimeException e) {
            b.wantOnline = false;
            if (created) bots.remove(name.toLowerCase());
            throw e;
        }
        retired.remove(name.toLowerCase());
        // At once rather than on the next timed save: a crash in between would forget the bot.
        save();
        if (created) {
            // Not at once: other mods finish setting up a player a moment after the join.
            for (String c : config.newBotCommands) later.add(new Object[] { 60, c.replace("{name}", name) });
        }
        return b;
    }

    /** Console commands waiting for their moment, as {ticks left, command}. */
    private final List<Object[]> later = new ArrayList<>();

    private void runDueCommands() {
        for (java.util.Iterator<Object[]> it = later.iterator(); it.hasNext();) {
            Object[] e = it.next();
            int left = (Integer) e[0] - 1;
            e[0] = left;
            if (left > 0) continue;
            it.remove();
            String command = (String) e[1];
            try {
                MinecraftServer server = MinecraftServer.getServer();
                server.getCommandManager()
                    .executeCommand(server, command);
                AiPlayerMod.LOG.info("Ran for a new bot: {}", command);
            } catch (Throwable t) {
                AiPlayerMod.LOG.warn("Command for a new bot failed: {}", command, t);
            }
        }
    }

    /**
     * Changes a bot's player name, its skin or both, and keeps the player it is: the UUID stays, and with it the
     * inventory, position and homes. An online bot logs out and straight back in where it stood, so that others see
     * the change; its task is interrupted and its queue dropped. A null name keeps the name; a skin replaces the skin,
     * clearSkin removes it, and neither keeps it. Refuses a name another bot has, a player online has, or a person
     * has played here under. Returns the bot's status; when it could not log back in, with rejoinError saying why.
     */
    public JsonObject profile(Bot b, String name, JsonObject skin, boolean clearSkin) {
        if (name != null) checkName(name);
        JsonObject checkedSkin = skin == null ? null : validSkin(skin);
        boolean renamed = name != null && !name.equals(b.name);
        if (renamed) {
            Bot other = find(name);
            if (other != null && other != b) throw RpcException.denied("another bot is named " + other.name);
            EntityPlayerMP online = playerNamed(name);
            if (online != null && online != b.player()) throw RpcException.denied("a player named " + name + " is online");
            if (humanPlayedAs(name, b.uuid)) {
                throw RpcException.denied("a player named " + name + " has already played on this server");
            }
        }
        boolean reskinned = clearSkin ? b.skin != null : checkedSkin != null && !checkedSkin.equals(b.skin);
        if (!renamed && !reskinned) return b.status();
        String was = b.name;
        boolean rejoin = b.online();
        if (rejoin) logout(b, renamed ? "rejoining as " + name : "rejoining with another skin", false, true);
        if (renamed) rename(b, name);
        if (reskinned) b.skin = clearSkin ? null : checkedSkin;
        String failed = null;
        if (rejoin) {
            try {
                login(b, null, renamed ? was : null);
            } catch (RuntimeException e) {
                AiPlayerMod.LOG.error("Bot {} could not log back in after its profile changed", b.name, e);
                failed = e.getClass()
                    .getSimpleName() + ": " + e.getMessage();
                b.wantOnline = false;
                emitBot("bot.despawned", b, "reason", "could not log back in: " + failed);
            }
        }
        save();
        return Json.put(b.status(), "rejoinError", failed);
    }

    /** The bot is known by the new name from here on: in the map of bots, the circuits it watches, the whitelist. */
    private void rename(Bot b, String name) {
        String was = b.name;
        bots.remove(was.toLowerCase());
        b.name = name;
        bots.put(name.toLowerCase(), b);
        for (CircuitNote w : circuitNotes) if (w.bot.equals(was)) w.bot = name;
        Claims.renamed(was, name);
        // The whitelist keeps players by UUID; adding it again writes the new name into its entry.
        ServerConfigurationManager scm = MinecraftServer.getServer()
            .getConfigurationManager();
        GameProfile profile = new GameProfile(b.uuid, name);
        if (scm.func_152599_k()
            .func_152683_b(profile) != null) scm.func_152601_d(profile);
        dirty = true;
    }

    /**
     * Whether a bot that does not exist yet may be given that name: refuses a name that is no name, one another bot
     * has, one a player online has, and one a person has played here under.
     */
    public void checkNewName(String name) {
        checkName(name);
        Bot other = find(name);
        if (other != null) throw RpcException.denied("Another bot is already named " + other.name + ".");
        if (playerNamed(name) != null) {
            throw RpcException.denied("A player named " + name + " is online, so a bot cannot take that name.");
        }
        if (humanPlayedAs(name, null)) {
            throw RpcException.denied(
                "A player named " + name + " has already played on this server, so a bot cannot take that name.");
        }
    }

    /** How many bots may be online at once: the setting, and never more than {@link #MAX_BOTS}. */
    public int maxBots() {
        return Math.min(MAX_BOTS, config.maxBots);
    }

    /** The player online under that name, or null. */
    static EntityPlayerMP playerNamed(String name) {
        return MinecraftServer.getServer()
            .getConfigurationManager()
            .func_152612_a(name);
    }

    private static void checkName(String name) {
        if (name == null || !name.matches("[^\\s/\\\\§]{1,16}")) {
            throw RpcException.badRequest("bot name must be 1-16 characters without spaces");
        }
    }

    /**
     * Whether a person has played here under that name, so a bot that is the given player must not take it. On a
     * server without account checks the name alone decides which player logs in: the save kept for the offline player
     * of the name is a person's, unless it is one of the bots' (current or removed).
     */
    private boolean humanPlayedAs(String name, UUID player) {
        UUID offline = offlineUuid(name);
        if (offline.equals(player) || !hasPlayerData(offline)) return false;
        for (Bot b : bots.values()) if (b.uuid.equals(offline)) return false;
        return !retired.containsValue(offline);
    }

    private static boolean hasPlayerData(UUID uuid) {
        File dir = new File(DimensionManager.getCurrentSaveRootDirectory(), "playerdata");
        return new File(dir, uuid + ".dat").isFile();
    }

    /**
     * A skin is only usable with its signature: the packet that shows a player to others cannot be written without
     * one, and the failed write disconnects whoever was meant to receive it.
     */
    private static JsonObject validSkin(JsonObject skin) {
        String value = J.str(skin, "value", "");
        String signature = J.str(skin, "signature", "");
        if (value.isEmpty() || signature.isEmpty()) {
            throw RpcException.badRequest("skin needs both value and signature");
        }
        if (value.length() > 16000 || signature.length() > 2000) throw RpcException.tooLarge("skin data is too long");
        return Json.of("value", value, "signature", signature);
    }

    public void despawn(Bot b) {
        b.wantOnline = false;
        if (b.online()) logout(b, "despawned", false);
        save();
    }

    /** Forgets an offline bot. Its player data (inventory, position) stays in the world save. */
    public void remove(Bot b) {
        if (b.online()) throw RpcException.badRequest("despawn the bot first: " + b.name);
        bots.remove(b.name.toLowerCase());
        retired.put(b.name.toLowerCase(), b.uuid);
        save();
    }

    /** Brings the bot into the game. {@code was}: the name it had before bot.profile renamed it, else null. */
    private void login(Bot b, Placement where, String was) {
        MinecraftServer server = MinecraftServer.getServer();
        ServerConfigurationManager scm = server.getConfigurationManager();
        GameProfile profile = new GameProfile(b.uuid, b.name);
        if (b.skin != null && J.has(b.skin, "value") && J.has(b.skin, "signature")) {
            profile.getProperties()
                .put(
                    "textures",
                    new Property("textures", J.str(b.skin, "value", ""), J.str(b.skin, "signature", "")));
        }
        if (!scm.func_152607_e(profile)) {
            // With the whitelist on, other mods (ServerUtilities) refuse to set up players that are not on it.
            scm.func_152601_d(profile);
            AiPlayerMod.LOG.info("Added bot {} to the whitelist", b.name);
        }
        EntityPlayerMP player = scm.createPlayerForUser(profile);
        BotConnection conn = new BotConnection(server, new BotNetworkManager(), player, b);
        b.conn = conn;
        try {
            scm.initializeConnectionToPlayer(conn.netManager, player, conn);
        } catch (RuntimeException e) {
            b.conn = null;
            // Do not leave a half-logged-in player behind.
            if (scm.playerEntityList.contains(player)) scm.playerLoggedOut(player);
            throw e;
        }
        if (where != null) {
            if (where.dim != null && where.dim != player.dimension) {
                // The stock teleporter would search for a portal across hundreds of chunks and build one.
                scm.transferPlayerToDimension(player, where.dim, new DirectTeleporter(server.worldServerForDimension(where.dim)));
            }
            conn.setPlayerLocation(where.pos[0], where.pos[1], where.pos[2], player.rotationYaw, 0.0F);
        }
        AiPlayerMod.LOG.info("Bot {} is online at {}, {}, {}", b.name, player.posX, player.posY, player.posZ);
        emitBot("bot.spawned", b, "was", was);
    }

    private void logout(Bot b, String reason, boolean keepTasks) {
        logout(b, reason, keepTasks, false);
    }

    /** {@code rejoin}: it logs straight back in (bot.profile); the event says so, for whoever acts on a bot leaving. */
    private void logout(Bot b, String reason, boolean keepTasks, boolean rejoin) {
        if (keepTasks) b.tasks.suspend();
        else b.tasks.interrupt("the bot went offline: " + reason);
        BotConnection conn = b.conn;
        b.conn = null;
        b.motion.clear();
        Claims.gone(b.name);
        if (conn != null) conn.onDisconnect(new ChatComponentText(reason));
        emitBot("bot.despawned", b, "reason", reason, "rejoin", Json.flag(rejoin));
        dirty = true;
    }

    /** Changes dimension without looking for, or building, a portal. The caller sets the position afterwards. */
    private static final class DirectTeleporter extends Teleporter {

        DirectTeleporter(WorldServer world) {
            super(world);
        }

        @Override
        public void placeInPortal(Entity entity, double x, double y, double z, float yaw) {}

        @Override
        public boolean placeInExistingPortal(Entity entity, double x, double y, double z,
            float yaw) {
            return true;
        }

        @Override
        public boolean makePortal(Entity entity) {
            return true;
        }

        @Override
        public void removeStalePortalLocations(long worldTime) {}
    }

    static UUID offlineUuid(String name) {
        return UUID.nameUUIDFromBytes(("OfflinePlayer:" + name).getBytes(StandardCharsets.UTF_8));
    }

    private static final class Placement {

        final Integer dim;
        final double[] pos;

        Placement(Integer dim, double[] pos) {
            this.dim = dim;
            this.pos = pos;
        }
    }

    // ---- events ---------------------------------------------------------------------------------------------

    /** Tells the brain of something about a bot: {bot} and the pairs given. */
    void emitBot(String event, Bot b, Object... pairs) {
        bridge.emit(event, Json.put(Json.of("bot", b.name), pairs));
    }

    void emitWhisper(Bot b, String from, String message) {
        EntityPlayerMP speaker = playerNamed(from);
        b.attention.heard(from, b.ticksOnline());
        // Another bot whispering: the brain must not be woken by it, or two bots answer each other forever.
        boolean bot = speaker != null && isBot(speaker);
        JsonObject seen = speaker == null || bot ? null : PlayerView.describe(speaker);
        emitBot("whisper", b, "from", from, "message", message, "isBot", bot, "speaker", seen);
    }

    @Override
    public void onTaskUpdate(Bot bot, Task task) {
        emitBot("task.update", bot, "task", task.info());
    }

    @Override
    public void onQueueChanged(Bot bot) {
        dirty = true;
    }

    public void markDirty() {
        dirty = true;
    }

    /**
     * A line of public chat: the bot that said it has spoken. Whom it was said to only a brain knows, which then
     * asks for the look (bot.attend).
     */
    public void heardChat(EntityPlayer speaker) {
        Bot b = botOf(speaker);
        if (b != null && b.online()) b.attention.spoke(b.ticksOnline());
    }

    private String chatBroadcast;

    /** Remembers the text of the public chat line being sent out right now. */
    public void noteChatBroadcast(String text) {
        chatBroadcast = text;
    }

    boolean isChatBroadcast(String text) {
        return text != null && text.equals(chatBroadcast);
    }

    // ---- persistence ----------------------------------------------------------------------------------------

    private void load() {
        bots.clear();
        retired.clear();
        circuitNotes.clear();
        Claims.reset();
        if (saveFile == null) return;
        if (saveFile.isFile()) {
            if (loadFrom(saveFile)) return;
            // Keep the unreadable file: the next save would otherwise overwrite the only copy.
            File kept = new File(saveFile.getPath() + ".unreadable-" + System.currentTimeMillis());
            saveFile.renameTo(kept);
            AiPlayerMod.LOG.error("Kept the unreadable {} as {}", saveFile, kept);
        }
        // Missing (a crash between the two renames of a save) or unreadable: the save before is in the backup.
        File backup = AtomicFile.backupOf(saveFile);
        if (backup.isFile()) {
            if (loadFrom(backup)) AiPlayerMod.LOG.warn("Saved bots restored from {}", backup);
            else AiPlayerMod.LOG.error("{} is unreadable as well; starting without saved bots", backup);
        }
    }

    /** Reads saved bots from a file; false when the file as a whole cannot be read, and then nothing is kept. */
    private boolean loadFrom(File file) {
        JsonObject root;
        try {
            root = J.parseObject(new String(Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8));
        } catch (Exception e) {
            AiPlayerMod.LOG.error("Cannot read {}", file, e);
            return false;
        }
        JsonArray gone = J.array(root, "retired");
        if (gone != null) for (JsonElement e : gone) {
            try {
                if (e.isJsonPrimitive()) retired.put(e.getAsString().toLowerCase(), null);
                else {
                    JsonObject r = e.getAsJsonObject();
                    retired.put(J.reqStr(r, "name").toLowerCase(), UUID.fromString(J.reqStr(r, "uuid")));
                }
            } catch (RuntimeException bad) {
                AiPlayerMod.LOG.warn("Dropping an unreadable removed bot: {}", e, bad);
            }
        }
        int dropped = 0;
        JsonArray list = J.array(root, "bots");
        if (list != null) for (JsonElement e : list) {
            // One entry that no longer reads must not take the other bots with it.
            try {
                JsonObject o = e.getAsJsonObject();
                String name = J.reqStr(o, "name");
                // A bot saved without a UUID is the offline player of its name.
                String uuid = J.str(o, "uuid", null);
                Bot b = new Bot(this, name, uuid == null ? offlineUuid(name) : UUID.fromString(uuid));
                b.wantOnline = J.bool(o, "online", false);
                b.invulnerable = J.bool(o, "invulnerable", config.defaultInvulnerable);
                b.hunger = J.bool(o, "hunger", config.defaultHunger);
                b.defends = J.bool(o, "defends", config.defaultDefends);
                b.skin = J.object(o, "skin");
                b.tasks.load(J.array(o, "tasks"));
                bots.put(name.toLowerCase(), b);
            } catch (RuntimeException bad) {
                dropped++;
                AiPlayerMod.LOG.error("Dropping a saved bot that does not read: {}", e, bad);
            }
        }
        if (dropped > 0) {
            // The next save leaves the dropped entries out; keep a copy of them.
            File kept = new File(file.getPath() + ".unreadable-" + System.currentTimeMillis());
            try {
                Files.copy(file.toPath(), kept.toPath());
                AiPlayerMod.LOG.error("{} saved bot(s) dropped; the file as it was is kept as {}", dropped, kept);
            } catch (Exception copyFailed) {
                AiPlayerMod.LOG.error("Cannot keep a copy of {}", file, copyFailed);
            }
        }
        JsonArray watches = J.array(root, "circuitWatches");
        if (watches != null) for (JsonElement e : watches) {
            try {
                circuitNotes.add(CircuitNote.load(e.getAsJsonObject()));
            } catch (RuntimeException bad) {
                AiPlayerMod.LOG.warn("Dropping an unreadable circuit watch: {}", e, bad);
            }
        }
        return true;
    }

    /**
     * Saves the bots. The contents are taken here, on the server thread where they change; the writing happens on the
     * writer thread, so a slow disk never holds up a tick.
     */
    public void save() {
        ticksSinceSave = 0;
        dirty = false;
        if (saveFile == null) return;
        JsonArray list = new JsonArray();
        for (Bot b : bots.values()) {
            list.add(
                Json.of(
                    "name", b.name,
                    "uuid", b.uuid.toString(),
                    "online", b.wantOnline,
                    "invulnerable", b.invulnerable,
                    "hunger", b.hunger,
                    "defends", b.defends,
                    "skin", b.skin,
                    "tasks", b.tasks.save()));
        }
        JsonArray gone = new JsonArray();
        for (Map.Entry<String, UUID> e : retired.entrySet()) {
            // An entry without a UUID is written back as the bare name, the form every version reads.
            gone.add(e.getValue() == null ? J.prim(e.getKey()) : Json.of("name", e.getKey(), "uuid", e.getValue().toString()));
        }
        JsonArray watches = new JsonArray();
        for (CircuitNote w : circuitNotes) watches.add(w.save());
        JsonObject root = Json.of("bots", list, "retired", gone, "circuitWatches", Json.some(watches));
        File file = saveFile;
        byte[] bytes = new GsonBuilder().setPrettyPrinting()
            .create()
            .toJson(root)
            .getBytes(StandardCharsets.UTF_8);
        Runnable write = () -> {
            try {
                AtomicFile.write(file, bytes, true);
            } catch (Throwable e) {
                AiPlayerMod.LOG.error("Cannot save {}", file, e);
            }
        };
        try {
            writer.execute(write);
        } catch (RejectedExecutionException e) {
            // The writer has finished because the server is stopping; a late save is written here instead.
            write.run();
        }
    }

    /**
     * Lets the writer finish the saves it has and end its thread, so that stopping the server never cuts the last save
     * short, and a world opened again in single player does not leave an idle thread behind.
     */
    private void finishWrites() {
        writer.shutdown();
        try {
            if (!writer.awaitTermination(30, TimeUnit.SECONDS)) {
                AiPlayerMod.LOG.error("The last save of {} did not finish", saveFile);
            }
        } catch (InterruptedException e) {
            Thread.currentThread()
                .interrupt();
            AiPlayerMod.LOG.error("The last save of {} did not finish", saveFile, e);
        }
    }

    public List<JsonObject> briefs() {
        return bots.values()
            .stream()
            .map(Bot::brief)
            .collect(Collectors.toList());
    }
}
