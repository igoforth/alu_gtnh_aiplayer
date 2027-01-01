package alu.aiplayer.bot;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.Iterator;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.function.Supplier;

import net.minecraft.block.Block;
import net.minecraft.entity.player.EntityPlayerMP;
import net.minecraft.item.ItemStack;
import net.minecraft.nbt.NBTTagCompound;
import net.minecraft.potion.PotionEffect;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.management.ServerConfigurationManager;
import net.minecraft.util.AxisAlignedBB;
import net.minecraft.util.ChatComponentTranslation;
import net.minecraft.util.ChunkCoordinates;
import net.minecraft.util.FoodStats;
import net.minecraft.util.IChatComponent;
import net.minecraft.util.MathHelper;
import net.minecraft.util.StatCollector;
import net.minecraft.world.World;
import net.minecraft.world.WorldServer;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonNull;
import com.google.gson.JsonObject;

import alu.aiplayer.act.Approach;
import alu.aiplayer.act.ContainerSession;
import alu.aiplayer.act.Doors;
import alu.aiplayer.act.Inventories;
import alu.aiplayer.act.Protection;
import alu.aiplayer.act.Reach;
import alu.aiplayer.act.Screens;
import alu.aiplayer.bridge.RpcException;
import alu.aiplayer.nav.NavWorld;
import alu.aiplayer.nav.TerrainLog;
import alu.aiplayer.task.TaskQueue;
import alu.aiplayer.util.J;
import alu.aiplayer.util.Names;

/**
 * One AI player: its identity and settings, which persist, and, while it is online, the connection that owns its
 * player entity. The entity is an ordinary EntityPlayerMP, so the server and other mods treat it as a player.
 */
public final class Bot implements BotConnection.Listener {

    /** Ticks between chat lines, keeping well under the server's spam kick threshold. */
    private static final int CHAT_INTERVAL = 22;
    private static final int RESPAWN_DELAY = 30;
    private static final int HEARD_BUFFER = 60;
    private static final int MAX_SAY_CHARS = 1000;
    private static final int MAX_QUEUED_LINES = 20;
    // The server adds 20 to a counter per chat line or command, takes 1 off per tick, and kicks above 200.
    private static final int SPAM_PER_LINE = 20;
    private static final int SPAM_ROOM_FOR_CHAT = 120;
    private static final int SPAM_ROOM_FOR_COMMAND = 160;

    /** The player name. bot.profile can change it; the player stays the same because the UUID does not. */
    public String name;
    /** Which player this bot is: its save in the world (inventory, position, homes) is kept under this UUID. */
    public final UUID uuid;
    public boolean wantOnline;
    public boolean invulnerable;
    public boolean hunger;
    /** Whether it deals by itself with creatures that come after it (see {@link Reflex}). */
    public boolean defends = true;
    public JsonObject skin;

    public final Motion motion = new Motion();
    public final Attention attention = new Attention();
    public final Reflex reflex = new Reflex(this);
    private boolean reflexHolds;
    public final TaskQueue tasks;
    private Approach approach;
    /**
     * The turn the bot waits for at a block someone else holds, as {@link alu.aiplayer.act.Turn} describes it; null
     * when it waits for none.
     */
    public JsonObject turn;

    private final BotManager manager;
    BotConnection conn;
    private final ArrayDeque<String> chatOut = new ArrayDeque<>();
    private int chatCooldown;
    private final ArrayDeque<Heard> heard = new ArrayDeque<>();
    private long heardSeq;
    private int spam;
    private int deadTicks;
    private int deathDim;
    private int deathX, deathY, deathZ;
    private long diedAtMs;
    private boolean hadDrops;
    private long ticksOnline;
    private String sightOf;
    private long sightChecked;
    private boolean sightClear;

    Bot(BotManager manager, String name, UUID uuid) {
        this.manager = manager;
        this.name = name;
        this.uuid = uuid;
        this.tasks = new TaskQueue(this, manager);
    }

    public boolean online() {
        return conn != null;
    }

    /** The current player entity. It changes on respawn, so never keep it across ticks. */
    public EntityPlayerMP player() {
        return conn == null ? null : conn.playerEntity;
    }

    public BotConnection conn() {
        return conn;
    }

    public WorldServer world() {
        return (WorldServer) player().worldObj;
    }

    public BotManager manager() {
        return manager;
    }

    public long ticksOnline() {
        return ticksOnline;
    }

    /** Gets or starts an idle walk for this target key, replacing any earlier walk for another target. */
    public Approach approach(String key, Supplier<Approach> start) {
        if (approach == null || !approach.key.equals(key)) {
            stopApproach();
            approach = start.get();
        }
        return approach;
    }

    /** Ends any idle walk in progress. */
    public boolean stopApproach() {
        if (approach == null) return false;
        approach.stop();
        approach = null;
        motion.clear();
        return true;
    }

    // ---- per-tick driver ------------------------------------------------------------------------------------

    void tick(ServerConfigurationManager scm) {
        EntityPlayerMP p = player();
        ticksOnline++;
        tellHurt(p);
        if (p.getHealth() <= 0.0F || p.isDead) {
            if (deadTicks == 0) {
                stopApproach();
                tasks.interrupt("the bot died");
                reflex.reset();
                reflexHolds = false;
            }
            // Movement is no longer applied, so nothing else turns the run off; a dead body is not running.
            if (p.isSprinting()) p.setSprinting(false);
            if (++deadTicks >= RESPAWN_DELAY) {
                deadTicks = 0;
                JsonObject respawn = respawn(scm);
                applySettings();
                manager.emitBot("bot.spawned", this, "respawn", respawn);
            }
            return;
        }
        deadTicks = 0;
        applySettings();
        if (ticksOnline == 20) Teams.onBotPostSpawn(this, manager);
        closeDoorsBehind(p);
        conn.deliverPending();
        conn.markActive();
        conn.onNetworkTick();
        flushChat();
        defend(p);
        if (!online()) return; // a task or command may have logged the bot out
        p = player();
        if (p.getHealth() <= 0.0F || p.isDead) return;
        Float glance = attend(p);
        motion.apply(p);
        step(scm, p);
        if (p == player() && !p.isDead) {
            // The game's own step has put the head back to the front; a head that is turned is turned from there.
            float head = attention.glance(p.rotationYaw, glance);
            if (head != 0.0F) p.rotationYawHead = p.rotationYaw + head;
            attention.left(p.rotationYaw, p.rotationPitch);
        }
        // A client ends its flight when it touches the ground.
        if (p == player() && p.onGround && p.capabilities.isFlying) fly(false);
        motion.clear();
    }

    public void noteDeath(int dim, double x, double y, double z) {
        deathDim = dim;
        deathX = MathHelper.floor_double(x);
        deathY = MathHelper.floor_double(y);
        deathZ = MathHelper.floor_double(z);
        diedAtMs = System.currentTimeMillis();
        hadDrops = false;
    }

    public void noteDrops() {
        hadDrops = true;
    }

    public void noteDropsCanceled() {
        hadDrops = false;
    }

    private JsonObject respawn(ServerConfigurationManager scm) {
        EntityPlayerMP dead = player();
        MinecraftServer server = scm.getServerInstance();
        WorldServer deadWorld = server.worldServerForDimension(diedAtMs > 0 ? deathDim : dead.dimension);
        if (deadWorld == null && dead.worldObj instanceof WorldServer ws) deadWorld = ws;
        String drops = null;
        JsonObject gravePos = null;
        if (deadWorld != null) {
            if (deadWorld.getGameRules()
                .getGameRuleBooleanValue("keepInventory")) {
                drops = "kept";
            } else {
                int gx = diedAtMs > 0 ? deathX : MathHelper.floor_double(dead.posX);
                int gy = diedAtMs > 0 ? deathY : MathHelper.floor_double(dead.posY);
                int gz = diedAtMs > 0 ? deathZ : MathHelper.floor_double(dead.posZ);
                long when = diedAtMs > 0 ? diedAtMs : System.currentTimeMillis();
                int[] grave = Graves.find(deadWorld, uuid, name, gx, gy, gz, when, hadDrops);
                if (grave != null) {
                    drops = "grave";
                    gravePos = J.pos(grave[0], grave[1], grave[2]);
                } else if (diedAtMs > 0 && !hadDrops) {
                    drops = "none";
                } else {
                    drops = Graves.enabled(deadWorld) ? "grave_failed" : "dropped";
                }
            }
        }
        diedAtMs = 0L;
        hadDrops = false;
        World currentWorld = server.worldServerForDimension(dead.dimension);
        int targetDim = currentWorld == null ? 0
            : !currentWorld.provider.canRespawnHere() ? currentWorld.provider.getRespawnDimension(dead)
                : dead.dimension;
        ChunkCoordinates bed = dead.getBedLocation(targetDim);
        boolean bedMissing = conn.respawn();
        EntityPlayerMP alive = player();
        if (bed == null && alive.dimension != targetDim) bed = dead.getBedLocation(alive.dimension);
        String bedState = bed == null ? "none" : bedMissing ? "missing" : "used";
        return Json.of(
            "dim", alive.dimension,
            "pos", J.pos(alive.posX, alive.posY, alive.posZ),
            "bed", bedState,
            "bedPos", bed == null ? null : J.pos(bed.posX, bed.posY, bed.posZ),
            "drops", drops,
            "grave", gravePos);
    }

    private String hurtBy;
    private float hurtAmount;
    private float healthBefore = -1;
    private long hurtTold;
    /** Ticks between two bot.hurt events of one bot. */
    private static final int HURT_EVERY = 40;

    /** Something is hurting the bot, by this much before its armor. Told to the brain once the hit has landed. */
    public void hurt(String source, float amount) {
        if (hurtBy == null) healthBefore = player().getHealth();
        hurtBy = source;
        hurtAmount = amount;
    }

    private void tellHurt(EntityPlayerMP p) {
        if (hurtBy == null) return;
        String source = hurtBy;
        hurtBy = null;
        if (hurtTold > 0 && ticksOnline - hurtTold < HURT_EVERY) return;
        hurtTold = ticksOnline;
        float health = Math.max(0.0F, p.getHealth());
        manager.emitBot(
            "bot.hurt",
            this,
            "source", source,
            "amount", alu.aiplayer.util.J.round(hurtAmount),
            "health", alu.aiplayer.util.J.round(health),
            "taken", alu.aiplayer.util.J.round(Math.max(0.0F, healthBefore - health)));
    }

    /**
     * Lets the reflex have the body when creatures are after the bot, and the tasks otherwise. A task set aside for
     * it starts again from its params afterwards, as one does after the bot was offline.
     */
    private void defend(EntityPlayerMP p) {
        boolean landed = p.onGround || p.isInWater() || p.isOnLadder() || p.capabilities.isFlying;
        boolean holds = reflex.tick(p, reflexHolds || landed || (tasks.active() == null && approach == null));
        if (!holds || tasks.next() instanceof Reflex.Order) {
            reflexHolds = false;
            tasks.tick();
            if (tasks.idle() && approach != null) approach.tick(this);
            return;
        }
        if (reflexHolds) return;
        reflexHolds = true;
        closeScreen();
        tasks.suspend();
        if (approach != null) approach.suspend();
        motion.clear();
        // What the reflex asked of the body this tick was asked before the task let go of it; it asks again next tick.
    }

    // ---- looking at whoever is talking ------------------------------------------------------------------------

    /** Ticks between two checks of whether the speaker can be seen. */
    private static final int SIGHT_EVERY = 5;

    /**
     * Turns the bot to whoever it is talking with, when it sees them. With no task and no tool holding its view it
     * turns all of it, and back when the talk is over. Otherwise the view stays where the work needs it, and the
     * direction the head alone may turn to is returned.
     */
    private Float attend(EntityPlayerMP p) {
        EntityPlayerMP other = p.isPlayerSleeping() ? null : seenSpeaker(p);
        if (!tasks.idle() || approach != null || reflexHolds || attention.ownsView(ticksOnline)) {
            attention.forgetHome();
            return other == null ? null : Motion.yawTo(p, other.posX, other.posZ);
        }
        if (other != null) {
            attention.turning(p.rotationYaw, p.rotationPitch);
            motion.lookAt(p, other.posX, other.posY + other.getEyeHeight(), other.posZ);
            return null;
        }
        float[] home = attention.home(p.rotationYaw, p.rotationPitch);
        if (home != null) motion.lookTo(home[0], home[1]);
        return null;
    }

    private EntityPlayerMP seenSpeaker(EntityPlayerMP p) {
        String name = attention.target(ticksOnline);
        if (name == null) return null;
        EntityPlayerMP other = BotManager.playerNamed(name);
        if (other == null || other == p
            || other.isDead
            || other.isInvisible()
            || other.dimension != p.dimension
            || p.getDistanceSqToEntity(other) > Attention.RANGE * Attention.RANGE) return null;
        if (!name.equals(sightOf) || ticksOnline >= sightChecked + SIGHT_EVERY) {
            sightOf = name;
            sightChecked = ticksOnline;
            sightClear = alu.aiplayer.act.Sight.sees(p, other);
        }
        return sightClear ? other : null;
    }

    /**
     * A tool is about to read where the bot looks, or to point it somewhere: the view is the one the bot had before
     * it turned to a speaker, and speakers get the head alone for a while.
     */
    public void ownView() {
        EntityPlayerMP p = player();
        float[] home = attention.home(p.rotationYaw, p.rotationPitch);
        if (home != null) {
            p.rotationYaw = home[0];
            p.rotationPitch = home[1];
            p.rotationYawHead = home[0];
        }
        attention.forgetHome();
        attention.ownView(ticksOnline);
    }

    /**
     * Starts or ends the flight the game lets a player start by itself, as the second of two quick taps of jump does
     * in a client: the client only tells the server, which allows flying to whoever may fly (creative mode, or
     * something worn or carried that grants it). Returns whether the bot flies now.
     */
    public boolean fly(boolean flying) {
        EntityPlayerMP p = player();
        p.capabilities.isFlying = flying && p.capabilities.allowFlying;
        return p.capabilities.isFlying;
    }

    /**
     * Tells the game the body's fall, as a client's movement does, and for a landing, in the order a client's own
     * simulation has it: what it lands on hears of the fall while the body still has the speed it came down with,
     * and then of the body being in it, in the same tick. A block that throws a body back up (slime) works by those
     * two calls together; the server's own move makes neither for a player.
     */
    private static void land(EntityPlayerMP p, double fromY, double falling) {
        boolean landed = p.onGround && p.fallDistance > 0.0F && falling < 0;
        if (!landed) {
            p.handleFalling(p.posY - fromY, p.onGround);
            return;
        }
        double rest = p.motionY;
        p.motionY = falling;
        p.handleFalling(p.posY - fromY, true);
        p.motionY = rest;
        net.minecraft.util.AxisAlignedBB box = p.boundingBox;
        int y = MathHelper.floor_double(box.minY + 0.001);
        for (int x = MathHelper.floor_double(box.minX + 0.001); x <= MathHelper.floor_double(box.maxX - 0.001); x++) {
            for (int z = MathHelper.floor_double(box.minZ + 0.001); z <= MathHelper.floor_double(box.maxZ - 0.001); z++) {
                if (p.worldObj.blockExists(x, y, z)) p.worldObj.getBlock(x, y, z).onEntityCollidedWithBlock(p.worldObj, x, y, z, p);
            }
        }
        // Thrown back up: the tick's pull of gravity comes after that, as it does in a client.
        if (p.motionY > rest) p.motionY = (p.motionY - 0.08) * 0.98;
    }

    /** Margin by which a body resting flush on a block is shrunk so touching faces do not count as inside it. */
    private static final double CLIP_MARGIN = 0.001;

    /** Block collision boxes for {@code p} that intersect {@code box}. */
    public static List<AxisAlignedBB> collidingBlocks(EntityPlayerMP p, AxisAlignedBB box) {
        World w = p.worldObj;
        List<AxisAlignedBB> out = new ArrayList<>();
        int x0 = MathHelper.floor_double(box.minX), x1 = MathHelper.floor_double(box.maxX + 1.0);
        int y0 = MathHelper.floor_double(box.minY), y1 = MathHelper.floor_double(box.maxY + 1.0);
        int z0 = MathHelper.floor_double(box.minZ), z1 = MathHelper.floor_double(box.maxZ + 1.0);
        for (int x = x0; x < x1; x++) {
            for (int z = z0; z < z1; z++) {
                if (!w.blockExists(x, 64, z)) continue;
                for (int y = Math.max(0, y0 - 1); y < Math.min(256, y1); y++) {
                    try {
                        w.getBlock(x, y, z)
                            .addCollisionBoxesToList(w, x, y, z, box, out, p);
                    } catch (Throwable ignored) {}
                }
            }
        }
        return out;
    }

    /** Highest top among {@code hit} that lies above {@code minY} and no higher than {@code maxTop}, or null. */
    static Double unembedTop(List<AxisAlignedBB> hit, double minY, double maxTop) {
        double top = Double.NEGATIVE_INFINITY;
        for (AxisAlignedBB bb : hit) {
            if (bb.maxY > minY && bb.maxY <= maxTop) top = Math.max(top, bb.maxY);
        }
        return top > Double.NEGATIVE_INFINITY ? top : null;
    }

    private static net.minecraft.util.AxisAlignedBB bodyAt(EntityPlayerMP p, double x, double y, double z) {
        double half = p.width / 2.0;
        double lowY = y - p.yOffset + p.ySize;
        return net.minecraft.util.AxisAlignedBB.getBoundingBox(x - half, lowY, z - half, x + half, lowY + p.height, z + half);
    }

    private static boolean embeddedInBlocks(EntityPlayerMP p, net.minecraft.util.AxisAlignedBB box) {
        if (box.maxX - box.minX <= CLIP_MARGIN * 2 || box.maxY - box.minY <= CLIP_MARGIN * 2
            || box.maxZ - box.minZ <= CLIP_MARGIN * 2) return false;
        return !collidingBlocks(p, box.contract(CLIP_MARGIN, CLIP_MARGIN, CLIP_MARGIN)).isEmpty();
    }

    /**
     * Keeps a physics step from leaving a clear body embedded in a block. In 1.7.10 {@code Entity.moveEntity}'s
     * step-up pass under a two-high ceiling clips its rise at the ceiling and still drops by the full
     * {@code -stepHeight} against a box list that omitted the floor, sinking {@code minY} below the floor top; real
     * clients are caught by {@code NetHandlerPlayServer.processPlayer}.
     */
    private static void keepOutOfBlocks(EntityPlayerMP p, double ox, double oy, double oz) {
        net.minecraft.util.AxisAlignedBB box = p.boundingBox;
        if (box.maxX - box.minX <= CLIP_MARGIN * 2 || box.maxY - box.minY <= CLIP_MARGIN * 2
            || box.maxZ - box.minZ <= CLIP_MARGIN * 2) return;
        List<net.minecraft.util.AxisAlignedBB> hit = collidingBlocks(
            p,
            box.contract(CLIP_MARGIN, CLIP_MARGIN, CLIP_MARGIN));
        if (hit.isEmpty()) return;
        Double top = unembedTop(hit, box.minY, oy + Math.max(0.5, p.stepHeight) + CLIP_MARGIN);
        if (top != null) {
            p.ySize = 0.0F;
            if (!embeddedInBlocks(p, bodyAt(p, p.posX, top, p.posZ))) {
                p.setPosition(p.posX, top, p.posZ);
                p.onGround = true;
                if (p.motionY < 0.0) p.motionY = 0.0;
                return;
            }
        }
        p.ySize = 0.0F;
        if (!embeddedInBlocks(p, bodyAt(p, ox, oy, oz))) {
            p.setPosition(ox, oy, oz);
            p.motionX = 0.0;
            p.motionY = 0.0;
            p.motionZ = 0.0;
        }
    }

    /** One tick of player physics, standing in for the movement packets a client would send. */
    private void step(ServerConfigurationManager scm, EntityPlayerMP p) {
        if (!conn.confirmTeleport()) {
            double ox = p.posX, oy = p.posY, oz = p.posZ, falling = p.motionY;
            boolean clearBefore = !p.noClip && !p.isPlayerSleeping() && !embeddedInBlocks(p, p.boundingBox);
            p.onUpdateEntity();
            if (p != player() || p.isDead) return;
            if (clearBefore && !p.noClip && !p.isPlayerSleeping() && !conn.teleportPending()) {
                keepOutOfBlocks(p, ox, oy, oz);
            }
            if (hunger) p.addMovementStat(p.posX - ox, p.posY - oy, p.posZ - oz);
            land(p, oy, falling);
        }
        scm.updatePlayerPertinentChunks(p);
        // Chunks queued here would be serialized for a client that does not exist.
        p.loadedChunks.clear();
    }

    private void applySettings() {
        EntityPlayerMP p = player();
        p.stepHeight = 0.5F;
        // The setting adds immunity; a bot in creative mode keeps the immunity of that mode with the setting off.
        p.capabilities.disableDamage = invulnerable || p.theItemInWorldManager.isCreative();
        FoodStats food = p.getFoodStats();
        if (!hunger && (food.getFoodLevel() < 20 || food.getSaturationLevel() < 2.0F)) {
            NBTTagCompound tag = new NBTTagCompound();
            food.writeNBT(tag);
            tag.setInteger("foodLevel", 20);
            tag.setFloat("foodSaturationLevel", 5.0F);
            tag.setFloat("foodExhaustionLevel", 0.0F);
            food.readNBT(tag);
        }
    }

    // ---- chat -----------------------------------------------------------------------------------------------

    private static final int CHAT_LINE = 100;
    private static final String BREAK_AFTER = "\u3002\uff01\uff1f\uff1b\uff0c\u3001\uff1a\uff09,.!?;:) ";

    /**
     * Queues text for public chat, split into lines a client could send. A long text is broken after punctuation
     * or a space where there is one in the last part of a line, so that no line stops in the middle of a word.
     * Returns {lines queued, lines dropped because the queue was full, characters cut off the end}.
     */
    public int[] say(String message) {
        int cut = Math.max(0, message.length() - MAX_SAY_CHARS);
        if (cut > 0) message = message.substring(0, MAX_SAY_CHARS);
        int queued = 0, dropped = 0;
        for (String part : message.split("\\r?\\n")) {
            String rest = part.trim();
            while (!rest.isEmpty()) {
                int end = rest.length();
                if (end > CHAT_LINE) {
                    end = CHAT_LINE;
                    for (int i = CHAT_LINE; i > CHAT_LINE * 6 / 10; i--) {
                        if (BREAK_AFTER.indexOf(rest.charAt(i - 1)) >= 0) {
                            end = i;
                            break;
                        }
                    }
                    if (Character.isHighSurrogate(rest.charAt(end - 1))) end--;
                }
                String line = rest.substring(0, end)
                    .trim();
                rest = rest.substring(end)
                    .trim();
                if (line.isEmpty()) continue;
                if (chatOut.size() < MAX_QUEUED_LINES) {
                    chatOut.add(line);
                    queued++;
                } else {
                    dropped++;
                }
            }
        }
        return new int[] { queued, dropped, cut };
    }

    private void flushChat() {
        if (spam > 0) spam--;
        if (chatCooldown > 0) chatCooldown--;
        if (chatCooldown == 0 && !chatOut.isEmpty() && spam <= SPAM_ROOM_FOR_CHAT) {
            spam += SPAM_PER_LINE;
            conn.sendChat(chatOut.poll());
            chatCooldown = CHAT_INTERVAL;
        }
    }

    /**
     * Runs a command as this player and returns what the server told it while doing so. Replies that arrive later
     * (after a warm-up, say) reach the brain as bot.message events.
     */
    public List<String> runCommand(String command) {
        if (!manager.config()
            .commandAllowed(command)) {
            throw RpcException.denied("command is not on the bot allow list: " + command.trim());
        }
        // The server kicks players who send too much too fast; refuse before it comes to that.
        if (spam > SPAM_ROOM_FOR_COMMAND) {
            throw RpcException.denied("too many chat lines and commands in a short time; try again in a few seconds");
        }
        long mark = heardMark();
        if (!conn.sendCommand(command)) throw RpcException.badRequest("the command is too long for a chat line");
        String[] words = command.trim()
            .split("\\s+", 3);
        if (words.length == 3 && ("tell".equals(words[0]) || "msg".equals(words[0]) || "w".equals(words[0]))) {
            attention.spokeTo(words[1], ticksOnline);
        }
        spam += SPAM_PER_LINE;
        return heardSince(mark);
    }

    /** The most one bot can whisper to another at a time. */
    public static final int TELL_MAX_CHARS = 4000;

    /**
     * Whispers to another bot with the server's own /tell, handed straight to the command system: no chat packet,
     * so neither its 100 characters nor the pace of chat lines apply, and line breaks are kept. Only between bots:
     * no client has to show it. Returns what the server told this bot while doing so.
     */
    public List<String> tell(Bot to, String message) {
        String command = "tell " + to.name + " ";
        if (!manager.config()
            .commandAllowed(command.trim())) {
            throw RpcException.denied("command is not on the bot allow list: tell");
        }
        // Control characters go, line breaks and tabs aside, and so does the sign of a formatting code.
        String clean = message.replaceAll("[\\x00-\\x08\\x0b-\\x1f\\x7f\\xa7]", "")
            .trim();
        if (clean.isEmpty()) throw RpcException.badRequest("message is empty");
        if (clean.length() > TELL_MAX_CHARS) {
            throw RpcException.tooLarge("at most " + TELL_MAX_CHARS + " characters in one whisper between bots");
        }
        long mark = heardMark();
        MinecraftServer.getServer()
            .getCommandManager()
            .executeCommand(player(), command + clean);
        attention.spokeTo(to.name, ticksOnline);
        return heardSince(mark);
    }

    /** A mark in what this bot has been told, for {@link #heardSince}. */
    public long heardMark() {
        return heardSeq;
    }

    /** The lines the server and mods told this bot since the mark: what doing something made the game say. */
    public List<String> heardSince(long mark) {
        List<String> out = new ArrayList<>();
        for (Heard h : heard) if (h.seq > mark) out.add(h.text);
        return out;
    }

    @Override
    public void onMessage(IChatComponent component) {
        String text;
        try {
            text = component.getUnformattedText();
        } catch (Throwable t) {
            return;
        }
        if (component instanceof ChatComponentTranslation tr) {
            String key = tr.getKey();
            // Public chat reaches the brain as a chat event already.
            if ("chat.type.text".equals(key) || "chat.type.announcement".equals(key)) return;
            // Comings and goings are player.join / player.leave events.
            if (key.startsWith("multiplayer.player.")) return;
            if ("commands.message.display.incoming".equals(key)) {
                Object[] args = tr.getFormatArgs();
                if (args.length >= 2) {
                    manager.emitWhisper(this, text(args[0]), text(args[1]));
                    return;
                }
            }
        }
        if (text == null || text.trim()
            .isEmpty() || manager.isChatBroadcast(text)) return;
        heard.addLast(new Heard(++heardSeq, text));
        while (heard.size() > HEARD_BUFFER) heard.removeFirst();
        manager.emitBot("bot.message", this, "text", text);
    }

    private static String text(Object o) {
        return o instanceof IChatComponent ? ((IChatComponent) o).getUnformattedText() : String.valueOf(o);
    }

    // ---- climbing blocks ----------------------------------------------------------------------------------------

    private static final int SCAFFOLD_MEMORY = 512;
    private final LinkedHashSet<Long> scaffold = new LinkedHashSet<>();
    private final Set<Long> scaffoldView = Collections.unmodifiableSet(scaffold);
    private long scaffoldCount;

    private TerrainLog terrain = new TerrainLog();

    /** What the running task's walking has done to the world: climbing blocks put down and taken down, blocks dug. */
    public TerrainLog terrain() {
        return terrain;
    }

    /** A new task starts with nothing changed yet. */
    public void beginTerrainLog() {
        terrain = new TerrainLog();
    }

    /** Remembers a block this bot put down only to stand on. */
    public void noteScaffold(int x, int y, int z) {
        scaffold.add(NavWorld.key(x, y, z));
        scaffoldCount++;
        if (scaffold.size() > SCAFFOLD_MEMORY) {
            Iterator<Long> it = scaffold.iterator();
            it.next();
            it.remove();
        }
    }

    // ---- doors ---------------------------------------------------------------------------------------------

    private final Map<Long, Long> shutDoors = new HashMap<>();
    private final Set<Long> shutDoorView = Collections.unmodifiableSet(shutDoors.keySet());
    private final List<int[]> openedDoors = new ArrayList<>();

    /** Doors that would not open for this bot. Forgotten after a few minutes, in case someone unlocks them. */
    public Set<Long> shutDoors() {
        return shutDoorView;
    }

    public void noteShutDoor(int x, int y, int z) {
        if (shutDoors.size() > 256) shutDoors.clear();
        shutDoors.put(NavWorld.key(x, y, z), ticksOnline);
    }

    public void noteOpenedDoor(int x, int y, int z) {
        for (int[] d : openedDoors) if (d[0] == x && d[1] == y && d[2] == z) return;
        if (openedDoors.size() < 16) openedDoors.add(new int[] { x, y, z });
    }

    /** Shuts the doors this bot opened once it has walked on, as a person would pull one to behind them. */
    private void closeDoorsBehind(EntityPlayerMP p) {
        if (shutDoors.size() > 0 && ticksOnline % 200 == 0) {
            shutDoors.values()
                .removeIf(tick -> ticksOnline - tick > 20 * 300);
        }
        if (openedDoors.isEmpty() || ticksOnline % 5 != 0) return;
        for (Iterator<int[]> it = openedDoors.iterator(); it.hasNext();) {
            int[] d = it.next();
            double dx = p.posX - (d[0] + 0.5), dz = p.posZ - (d[2] + 0.5);
            double flat = dx * dx + dz * dz;
            if (flat < 2.6 * 2.6) continue; // still in or right by the doorway
            it.remove();
            World w = p.worldObj;
            if (!w.blockExists(d[0], d[1], d[2])) continue;
            Block b = w.getBlock(d[0], d[1], d[2]);
            if (Doors.state(w, d[0], d[1], d[2], b) != Doors.OPEN) continue;
            if (!Reach.canReach(p, d[0], d[1], d[2])) continue;
            ContainerSession.clickEmptyHanded(this, d[0], d[1], d[2]);
            // One click moves the whole door; its other cells need no click of their own.
            openedDoors.removeIf(o -> Math.abs(o[0] - d[0]) + Math.abs(o[1] - d[1]) + Math.abs(o[2] - d[2]) <= 4);
            return;
        }
    }

    /** Cells where this bot has placed climbing blocks that may still be standing. */
    public Set<Long> scaffoldCells() {
        return scaffoldView;
    }

    public void forgetScaffold(int x, int y, int z) {
        scaffold.remove(NavWorld.key(x, y, z));
    }

    // ---- interaction results ----------------------------------------------------------------------------------

    /** The bot's most recent click of one kind, and whether something refused it. */
    private final class Click {

        private long cell;
        private boolean refused;
        private long tick = -1;

        void note(int x, int y, int z, boolean refused) {
            cell = NavWorld.key(x, y, z);
            this.refused = refused;
            tick = ticksOnline;
            refusedBy = null;
        }

        /** Whether it was on that block, within the last few ticks, and refused. */
        boolean wasRefused(int x, int y, int z) {
            return refused && cell == NavWorld.key(x, y, z) && ticksOnline - tick <= 10;
        }
    }

    private final Click rightClick = new Click(), leftClick = new Click();

    /** Called for each right-click on a block this bot makes, with whether something refused it. */
    public void noteInteraction(int x, int y, int z, boolean refused) {
        rightClick.note(x, y, z, refused);
    }

    /** What refused the bot's last click or dig when it was the server's own protection; with when and where. */
    private JsonObject refusedBy;
    private int[] refusedAt;
    private long refusedTick = -1;

    @Override
    public void onRefused(int x, int y, int z, boolean dig, JsonObject why) {
        if (dig) notePunch(x, y, z, true);
        else noteInteraction(x, y, z, true);
        refusedBy = why;
        refusedAt = new int[] { x, y, z };
        refusedTick = ticksOnline;
    }

    /**
     * The server's own protection that refused a click or dig of this bot in the last few ticks: the block's
     * position and what protects it ({@link Protection#of}). Null when none did.
     */
    public JsonObject serverRefusal() {
        if (refusedBy == null || ticksOnline - refusedTick > 10) return null;
        return Json.copy(refusedBy, Json.pos(refusedAt));
    }

    /** The same, only when it was the block at x, y, z that the server refused. */
    public JsonObject serverRefusal(int x, int y, int z) {
        return refusedAt != null && refusedAt[0] == x && refusedAt[1] == y && refusedAt[2] == z ? serverRefusal() : null;
    }

    /**
     * A refused task's detail: the block it was about, and when the server's own protection refused the bot's hand
     * (on that block, or on the one clicked to place against), {@code protection}: that block and what protects it.
     */
    public JsonObject refusalDetail(int x, int y, int z) {
        return Json.put(J.pos(x, y, z), "protection", serverRefusal());
    }

    /**
     * How a refused click or dig is told: "{what} was refused: " and what refused it. The server's own protection
     * says what it is and how far it reaches; anything else refused it by cancelling the click's event, which carries
     * no reason.
     */
    public String refused(String what) {
        if (refusedBy != null && ticksOnline - refusedTick <= 10) {
            return what + " was refused: " + Protection.words(refusedBy, refusedAt[0], refusedAt[1], refusedAt[2]);
        }
        return what + " was refused: a mod on the server cancelled it (land claims do this), without giving a reason";
    }

    /** Whether this bot's most recent click on that block, within the last few ticks, was refused. */
    public boolean clickWasRefused(int x, int y, int z) {
        return rightClick.wasRefused(x, y, z);
    }

    /** Called for each left-click on a block this bot makes, with whether something refused it. */
    public void notePunch(int x, int y, int z, boolean refused) {
        leftClick.note(x, y, z, refused);
    }

    /** Whether this bot's most recent left-click on that block, within the last few ticks, was refused. */
    public boolean punchWasRefused(int x, int y, int z) {
        return leftClick.wasRefused(x, y, z);
    }

    private long placeRefusedTick = -1;

    public void notePlacementRefused() {
        placeRefusedTick = ticksOnline;
    }

    /** Whether, this tick, a block this bot tried to place or a click it made to place one was refused. */
    public boolean placementWasRefused() {
        return placeRefusedTick == ticksOnline || (rightClick.refused && rightClick.tick == ticksOnline);
    }

    // ---- description ----------------------------------------------------------------------------------------

    public JsonObject brief() {
        JsonObject o = Json.of("name", name, "online", online());
        return online() ? Json.put(o, "dim", player().dimension, "block", block(), "task", tasks.activeInfo()) : o;
    }

    public JsonObject status() {
        // Online: what others are shown, the signed skin in its player's profile. Offline: the one it logs in with.
        boolean skinned = online() ? player().getGameProfile()
            .getProperties()
            .containsKey("textures") : skin != null;
        JsonObject o = Json.of(
            "name", name,
            "uuid", uuid.toString(),
            "online", online(),
            "settings", Json.of("invulnerable", invulnerable, "hunger", hunger, "defends", defends),
            "task", tasks.activeInfo(),
            "queue", tasks.queueInfo(),
            "skin", Json.flag(skinned));
        if (!online()) return o;
        EntityPlayerMP p = player();
        Json.put(o, "threat", reflex.status(p));
        JsonArray inv = new JsonArray();
        int free = 0;
        for (int i = 0; i < p.inventory.mainInventory.length; i++) {
            ItemStack s = p.inventory.mainInventory[i];
            if (s != null) inv.add(Json.put(Names.describe(s), "slot", i));
            else if (i < Inventories.CARRY_SLOTS) free++;
        }
        JsonArray armor = new JsonArray();
        for (ItemStack s : p.inventory.armorInventory) armor.add(described(s));
        JsonArray effects = new JsonArray();
        for (Object e : p.getActivePotionEffects()) {
            PotionEffect effect = (PotionEffect) e;
            effects.add(
                Json.of(
                    "name", StatCollector.translateToLocal(effect.getEffectName()),
                    "level", effect.getAmplifier() + 1,
                    "seconds", effect.getDuration() / 20));
        }
        double above = aboveGround(p);
        return Json.put(
            o,
            "dim", p.dimension,
            "pos", J.pos(p.posX, p.posY, p.posZ),
            "block", block(),
            "yaw", J.round(MathHelper.wrapAngleTo180_float(p.rotationYaw)),
            "pitch", J.round(p.rotationPitch),
            "onGround", p.onGround,
            "canFly", Json.flag(p.capabilities.allowFlying),
            "flying", Json.flag(p.capabilities.isFlying),
            "sprinting", p.isSprinting(),
            "inWater", p.isInWater(),
            "health", J.round(p.getHealth()),
            "maxHealth", J.round(p.getMaxHealth()),
            "food", p.getFoodStats().getFoodLevel(),
            "xpLevel", p.experienceLevel,
            "effects", Json.some(effects),
            // How fast it walks against a player with nothing acting on them: effects, what it wears and what mods add
            // all end up in this one number. A run is on top of it.
            "walkSpeed", J.round(motion.pace(p)),
            "heldSlot", p.inventory.currentItem,
            "held", described(p.inventory.getCurrentItem()),
            "inventory", inv,
            "freeSlots", free,
            "armor", armor,
            // Worn somewhere other mods keep, outside the armor slots (a pack on the back), with the tanks it shows.
            "worn", Json.some(ModClients.worn(p)),
            "aboveGround", above < 0 ? null : J.round(above),
            "motion", moved(p));
    }

    private static JsonElement described(ItemStack s) {
        return s == null ? JsonNull.INSTANCE : Names.describe(s);
    }

    /**
     * How far the player moved in its last tick, in blocks: what a player sees of its own speed. (The game's motion
     * vector is not that: it holds this tick's gravity even while something keeps the player hovering in place.)
     */
    public static JsonObject moved(EntityPlayerMP p) {
        return J.pos(p.posX - p.prevPosX, p.posY - p.prevPosY, p.posZ - p.prevPosZ);
    }

    /**
     * How far the feet are above what is under them: the first block below that stops a fall, or a liquid's surface,
     * in the column the player stands in. 0 standing on the ground; -1 when nothing is there within 256 blocks or that
     * part of the world is not loaded.
     */
    public static double aboveGround(EntityPlayerMP p) {
        if (p.onGround) return 0;
        return NavWorld.heightAboveSupport(p.worldObj, p.posX, p.posY, p.posZ, 256);
    }

    public int blockX() {
        return MathHelper.floor_double(player().posX);
    }

    /** The cell the feet are in, by the rule the planner goes by. */
    public int blockY() {
        return NavWorld.feetCell(player().posY);
    }

    public int blockZ() {
        return MathHelper.floor_double(player().posZ);
    }

    /** The screen a client would be drawing by itself for this bot now; null when none is open. */
    private DrawnScreen drawn;

    @Override
    public void onDrawnScreen(DrawnScreen screen) {
        closeDrawn(new JsonObject());
        drawn = screen;
    }

    public DrawnScreen drawnScreen() {
        if (drawn != null && drawn.closed()) drawn = null;
        return drawn;
    }

    /** Closes the screen only a client draws, as the player closing it does; false when none was open. */
    public boolean closeDrawn(JsonObject out) {
        DrawnScreen was = drawnScreen();
        if (was == null) return false;
        drawn = null;
        was.close(this, out);
        return true;
    }

    /** Whether a screen other than the player's own inventory is open. */
    public boolean screenOpen() {
        return drawnScreen() != null || player().openContainer != player().inventoryContainer;
    }

    /**
     * Closes the open screen, if there is one, and says whether there was. What is on the cursor goes back into the
     * inventory, as when a player closes a screen ({@link Screens#putAway}).
     */
    public boolean closeScreen() {
        JsonObject closed = Screens.putAway(this);
        return closed != null && closed.has("screen");
    }

    /** The cell the feet are in by the rule the planner goes by, {x, y, z}. */
    public static int[] feet(EntityPlayerMP p) {
        return new int[] { MathHelper.floor_double(p.posX), NavWorld.feetCell(p.posY), MathHelper.floor_double(p.posZ) };
    }

    /** The cell the feet are in, as JSON. */
    public JsonObject block() {
        return Json.pos(feet(player()));
    }

    private static final class Heard {

        final long seq;
        final String text;

        Heard(long seq, String text) {
            this.seq = seq;
            this.text = text;
        }
    }
}
