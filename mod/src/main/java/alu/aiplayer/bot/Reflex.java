package alu.aiplayer.bot;

import java.util.ArrayList;
import java.util.Collection;
import java.util.HashMap;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;

import net.minecraft.entity.Entity;
import net.minecraft.entity.EntityCreature;
import net.minecraft.entity.EntityList;
import net.minecraft.entity.EntityLiving;
import net.minecraft.entity.EntityLivingBase;
import net.minecraft.entity.IRangedAttackMob;
import net.minecraft.entity.SharedMonsterAttributes;
import net.minecraft.entity.ai.attributes.IAttributeInstance;
import net.minecraft.entity.monster.EntityBlaze;
import net.minecraft.entity.monster.EntityCreeper;
import net.minecraft.entity.monster.EntityEnderman;
import net.minecraft.entity.monster.IMob;
import net.minecraft.entity.player.EntityPlayer;
import net.minecraft.entity.player.EntityPlayerMP;
import net.minecraft.item.ItemBow;
import net.minecraft.item.ItemStack;
import net.minecraft.nbt.NBTTagCompound;
import net.minecraft.pathfinding.PathEntity;
import net.minecraft.pathfinding.PathPoint;
import net.minecraft.util.Vec3;
import net.minecraft.world.EnumDifficulty;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;

import alu.aiplayer.act.EntityReach;
import alu.aiplayer.act.Inventories;
import alu.aiplayer.bot.Odds.Stance;
import alu.aiplayer.nav.Goal;
import alu.aiplayer.nav.Navigator;
import alu.aiplayer.nav.Rules;
import alu.aiplayer.util.J;

/**
 * What a bot does about creatures that are after it (or its nearby squad-mates), by itself and before anything it was
 * told to do: it fights the ones it and its nearby squad-mates can beat — shooting from afar when armed for it,
 * spreading across targets in melee — and gets away from the ones they cannot (see {@link Odds}), and with nowhere to
 * go it fights. While it does, it has the body, and the bot's tasks wait. It also carries out the fights the bot was
 * told to pick ({@link #designate}), by the same rules.
 * <p>
 * A creature is after the bot when the game says the bot is its target and it can get at the bot (see
 * {@link #canGetAt}), when it hurt the bot a moment ago, or when it is a creeper about to go off beside it. Nearby
 * squad bots (never human players) share odds, assist on winnable pack fights, and spread targets.
 */
public final class Reflex {

    /**
     * A task that goes on running while the reflex has the body: one the reflex itself carries out (an attack), or
     * one that takes the bot out of the fight without walking (a teleport home).
     */
    public interface Order {}

    private static final int SCAN_EVERY = 5;
    private static final double RANGE = 24.0;
    /** How long a creature that hurt the bot counts as after it without the game saying so. */
    private static final int GRUDGE_TICKS = 200;
    /** How long the bot stands ready after the last of them is gone. */
    private static final int QUIET_TICKS = 20;
    /** How far the bot gets away. */
    private static final double FLEE = 24.0;
    /** While getting away goes on, the brain hears of it again this often. */
    private static final int REPORT_EVERY = 400;
    /** A creature the bot found no way to is left alone for this long. */
    private static final int UNREACHABLE_TICKS = 100;
    /** Hits in a row that something on the server refused before a creature is left alone. */
    private static final int REFUSALS = 3;
    /** What a hit is taken to be worth when a creature says nothing about it and has not landed one yet. */
    private static final double UNKNOWN_HIT = 4.0;
    private static final double ARROW_HIT = 4.0;
    private static final int ARROW_EVERY = 40;
    private static final int MELEE_EVERY = 20;
    private static final int CREEPER_FUSE = 30;
    /** A creeper's blast two blocks off, before difficulty and armor. */
    private static final double CREEPER_BLAST = 14.0;

    private final Bot bot;
    private final Navigator nav;
    private final Map<UUID, Long> struck = new HashMap<>();
    private final Map<UUID, Double> taken = new HashMap<>();
    private final Map<UUID, Long> unreachable = new HashMap<>();
    private final Map<UUID, Integer> refusals = new HashMap<>();
    private final Set<UUID> spared = new LinkedHashSet<>();
    private final Set<UUID> wanted = new LinkedHashSet<>();
    private final Map<UUID, String> killed = new LinkedHashMap<>();
    private final Set<UUID> directIds = new LinkedHashSet<>();
    private final List<EntityLivingBase> directAggro = new ArrayList<>();
    private final List<EntityLivingBase> packAggro = new ArrayList<>();
    private final List<EntityLivingBase> aggro = new ArrayList<>();
    private final List<EntityLivingBase> targets = new ArrayList<>();
    private final List<String> fallen = new ArrayList<>();

    private Stance stance = Stance.CALM;
    private int held;
    private boolean wasLow;
    private boolean noWayOut;
    private boolean reachable = true;
    private long nextScan;
    private int quiet;
    /** When creatures first came after the bot in the stir going on; -1 when none has. */
    private long began = -1;
    private long reported;
    /** Whether the brain was told of the stir going on, and so is told when it is over. */
    private boolean told;
    private long checkAt;
    private double checkNear;
    private float lastHealth = -1;
    private UUID struckNow;
    private double gx, gy, gz;
    private UUID approaching;
    private boolean seekingVantage;
    private UUID engaging;
    private int bumped;
    private long drawBegan = -1;
    private int drawSlot = -1;
    /** The task that was running when the reflex took the body. */
    String interrupted;

    private double margin = Double.POSITIVE_INFINITY;
    private double killTicks, dieTicks, myHit = 1;
    private Arsenal.Weapon meleeWeapon = Arsenal.Weapon.melee(-1, null, 1.0);
    private Arsenal.Weapon rangedWeapon;
    private String weapon;
    private int allyCount;
    private boolean guessed;

    Reflex(Bot bot) {
        this.bot = bot;
        this.nav = new Navigator(bot);
        nav.terrain(false, false);
    }

    // ---- what tasks, squad-mates and events tell it -----------------------------------------------------------

    /** Something hurt the bot. */
    public void struckBy(Entity by) {
        if (!(by instanceof EntityLivingBase) || by instanceof EntityPlayer) return;
        struck.put(by.getUniqueID(), bot.ticksOnline());
        struckNow = by.getUniqueID();
        nextScan = 0;
    }

    /** Creatures the bot is to kill, whether or not they are after it. Replaces what was asked before. */
    public void designate(Collection<UUID> them) {
        wanted.clear();
        wanted.addAll(them);
        nextScan = 0;
    }

    public void undesignate() {
        wanted.clear();
        targets.clear();
        nextScan = 0;
    }

    /** The name of a creature the bot killed lately, or null. */
    public String killed(UUID id) {
        return killed.get(id);
    }

    /** Whether the bot found no way to this creature a moment ago. */
    public boolean unreachable(UUID id) {
        return unreachable.containsKey(id);
    }

    /** Whether something on the server keeps refusing the bot's hits on this creature. */
    public boolean spared(UUID id) {
        return spared.contains(id);
    }

    public Stance stance() {
        return stance;
    }

    /** Creature UUID this bot is currently attacking or approaching in a fight, for squad target spreading. */
    UUID engaging() {
        return (stance == Stance.FIGHT || stance == Stance.CORNERED) ? engaging : null;
    }

    /**
     * True when {@code e} is directly after this bot or is a hostile creature designated on this bot's own attack
     * order. Non-transitive so pack-assist never daisy-chains across the map or pulls squad-mates onto passive livestock.
     */
    boolean directlyEngagedWith(EntityLivingBase e) {
        if (e == null || !e.isEntityAlive()) return false;
        UUID id = e.getUniqueID();
        return directIds.contains(id) || (e instanceof IMob && wanted.contains(id));
    }

    /** Whether the fight in front of the bot is one it does not take: it was weighed and found lost. */
    public boolean outmatched() {
        return stance != Stance.FIGHT && stance != Stance.CORNERED && margin < Odds.FIGHT;
    }

    /** The weighing behind the stance: what the bot hits with and for how much, and the two times it compares. */
    public JsonObject weighing(EntityPlayerMP p) {
        return Json.of(
            "margin", finite(margin),
            "secondsToKillThem", finite(killTicks / 20.0),
            "secondsToBeKilled", finite(dieTicks / 20.0),
            "health", J.round(p.getHealth()),
            "hit", J.round(myHit),
            "weapon", weapon == null ? "an empty hand" : weapon,
            "allies", Json.some(allyCount),
            "theirHitsGuessed", Json.flag(guessed));
    }

    private static Double finite(double v) {
        return Double.isInfinite(v) || Double.isNaN(v) ? null : J.round(v);
    }

    void reset() {
        if (bot.online()) cancelDraw(bot.player());
        nav.stop();
        directIds.clear();
        directAggro.clear();
        packAggro.clear();
        aggro.clear();
        targets.clear();
        struck.clear();
        stance = Stance.CALM;
        held = 0;
        wasLow = false;
        lastHealth = -1;
        interrupted = null;
        began = -1;
        told = false;
        engaging = null;
        approaching = null;
        seekingVantage = false;
        allyCount = 0;
        fallen.clear();
    }

    // ---- once a tick ------------------------------------------------------------------------------------------

    /** True when {@code task} has asked automatic self-defense to stand aside while it runs. */
    static boolean ignoresAutomaticThreats(alu.aiplayer.task.Task task) {
        return task != null && !(task instanceof Order) && task.ignoresThreats();
    }

    /**
     * @param ready whether the body can be taken now: a bot in the middle of a jump lands first
     * @return whether the reflex has the body this tick
     */
    boolean tick(EntityPlayerMP p, boolean ready) {
        long now = bot.ticksOnline();
        learn(p);
        if (ignoresAutomaticThreats(bot.tasks.next())) {
            if (stance != Stance.CALM || !aggro.isEmpty()) calm(p, now);
            nextScan = 0;
            return false;
        }
        if (now >= nextScan) {
            nextScan = now + SCAN_EVERY;
            scan(p, now);
            if (stance != Stance.CALM || ready) decide(p, now);
        } else {
            prune(p, directAggro);
            prune(p, packAggro);
            prune(p, aggro);
            prune(p, targets);
        }
        if (aggro.isEmpty() && targets.isEmpty()) {
            if (stance == Stance.CALM) return false;
            // Stand ready a moment: one that only stepped out of sight is back before the work is picked up again.
            if (began >= 0 && wanted.isEmpty() && ++quiet < QUIET_TICKS) return true;
            calm(p, now);
            return false;
        }
        quiet = 0;
        if (stance != Stance.CALM && !aggro.isEmpty() && idle(p, now)) {
            // Ten seconds with the body and nothing to show for it, neither a hit nor ground covered: whatever
            // holds the bot here, its work is the better use of it.
            cancelDraw(p);
            for (EntityLivingBase e : aggro) leftAlone.put(e.getUniqueID(), now + LEFT_ALONE_TICKS);
            nextScan = 0;
            return true;
        }
        if (stance == Stance.FIGHT || stance == Stance.CORNERED) fight(p, now);
        else if (stance == Stance.EVADE) evade(p, now);
        return stance != Stance.CALM;
    }

    private static final int IDLE_TICKS = 200;
    private long idleSince = -1;
    private double ix, iy, iz;
    private long lastHit;

    /** Whether the reflex has had the body for ten seconds without landing/firing a hit or moving it two blocks. */
    private boolean idle(EntityPlayerMP p, long now) {
        double dx = p.posX - ix, dy = p.posY - iy, dz = p.posZ - iz;
        if (idleSince < 0 || lastHit >= idleSince || dx * dx + mySq(dy, dz) >= 4.0) {
            idleSince = now;
            ix = p.posX;
            iy = p.posY;
            iz = p.posZ;
            return false;
        }
        return now - idleSince >= IDLE_TICKS;
    }

    private static double mySq(double dy, double dz) {
        return dy * dy + dz * dz;
    }

    private void learn(EntityPlayerMP p) {
        float h = p.getHealth();
        if (struckNow != null) {
            if (lastHealth > 0 && h < lastHealth) taken.put(struckNow, (double) (lastHealth - h));
            struckNow = null;
        }
        lastHealth = h;
    }

    private void prune(EntityPlayerMP p, List<EntityLivingBase> list) {
        for (Iterator<EntityLivingBase> it = list.iterator(); it.hasNext();) {
            EntityLivingBase e = it.next();
            if (e.worldObj != p.worldObj) {
                directIds.remove(e.getUniqueID());
                it.remove();
            } else if (!e.isEntityAlive()) {
                directIds.remove(e.getUniqueID());
                if (e.getHealth() <= 0.0F) fell(e);
                it.remove();
            }
        }
    }

    private void fell(EntityLivingBase e) {
        if (killed.put(e.getUniqueID(), name(e)) == null) fallen.add(name(e));
        while (killed.size() > 64) killed.remove(
            killed.keySet()
                .iterator()
                .next());
    }

    private void scan(EntityPlayerMP p, long now) {
        prune(p, directAggro);
        prune(p, packAggro);
        prune(p, aggro);
        prune(p, targets);
        for (Iterator<Long> it = unreachable.values()
            .iterator(); it.hasNext();) if (it.next() <= now) it.remove();
        boolean automatic = bot.defends && !ignoresAutomaticThreats(bot.tasks.next());
        if (ways.size() > 256) ways.clear();
        if (seen.size() > 256) seen.clear();
        for (Iterator<Long> it = leftAlone.values()
            .iterator(); it.hasNext();) if (it.next() <= now) it.remove();

        directIds.clear();
        directAggro.clear();
        packAggro.clear();

        if (automatic) {
            List<Bot> squadNear = onlineSquadNear(p);
            Arsenal.Weapon carriedRanged = Arsenal.bestRanged(p);
            for (Object o : p.worldObj.getEntitiesWithinAABB(EntityLivingBase.class, p.boundingBox.expand(RANGE, RANGE / 2, RANGE))) {
                EntityLivingBase e = (EntityLivingBase) o;
                if (e == p || e instanceof EntityPlayer || !e.isEntityAlive() || spared.contains(e.getUniqueID())) continue;
                if (after(e, p, now)) {
                    directIds.add(e.getUniqueID());
                    directAggro.add(e);
                    continue;
                }
                if (squadNear.isEmpty()) continue;
                Long alone = leftAlone.get(e.getUniqueID());
                if (alone != null && now < alone && e.getDistanceSqToEntity(p) > BESIDE_SQ) continue;
                for (Bot mate : squadNear) {
                    if (mate.reflex.directlyEngagedWith(e)) {
                        if (carriedRanged != null || shoots(e) || canGetAt(e, p, now)) {
                            packAggro.add(e);
                        }
                        break;
                    }
                }
            }
        }

        aggro.clear();
        aggro.addAll(directAggro);

        targets.clear();
        if (wanted.isEmpty()) return;
        for (Object o : p.worldObj.loadedEntityList) {
            if (!(o instanceof EntityLivingBase)) continue;
            EntityLivingBase e = (EntityLivingBase) o;
            UUID id = e.getUniqueID();
            if (e.isEntityAlive() && wanted.contains(id) && !directIds.contains(id) && !spared.contains(id)) {
                targets.add(e);
                packAggro.remove(e);
            }
        }
    }

    /** Other online bots of our squad within {@code RANGE} in the same dimension (never human players). */
    private List<Bot> onlineSquadNear(EntityPlayerMP p) {
        BotManager mgr = bot.manager();
        if (mgr == null) return java.util.Collections.emptyList();
        List<Bot> out = new ArrayList<>();
        for (Bot other : mgr.all()) {
            if (other == bot || !other.online()) continue;
            EntityPlayerMP op = other.player();
            if (op == null || op.dimension != p.dimension || !op.isEntityAlive()) continue;
            if (p.getDistanceSqToEntity(op) <= RANGE * RANGE) out.add(other);
        }
        return out;
    }

    /** A creature this near is looked at whether or not it is coming. */
    private static final double NEAR = 8.0;
    /** How far off a creature that shoots or throws counts, when it sees the bot. */
    private static final double SHOT = 16.0;
    /** A creature counts as coming for this long after it last moved toward the bot. */
    private static final int COMING_TICKS = 60;
    private static final int COMING_EVERY = 20;
    /** A creature the bot can neither get at nor get away from is left alone for this long, unless it comes beside it. */
    private static final int LEFT_ALONE_TICKS = 200;
    private static final double BESIDE_SQ = 6.25;
    /** Per creature: when it was last sampled, where it was then, and when it last moved toward the bot. */
    private final Map<UUID, double[]> seen = new HashMap<>();
    private final Map<UUID, Long> leftAlone = new HashMap<>();

    /**
     * Whether a creature is after the bot in a way that calls for doing something. Having the bot as its target is
     * not enough: a creature that stands far off and does not come is no reason to stop working, whatever it has in
     * mind.
     */
    private boolean after(EntityLivingBase e, EntityPlayerMP p, long now) {
        UUID id = e.getUniqueID();
        double d2 = e.getDistanceSqToEntity(p);
        if (d2 > RANGE * RANGE) return false;
        Long alone = leftAlone.get(id);
        if (alone != null && now < alone && d2 > BESIDE_SQ) return false;
        // One that hurt the bot a moment ago can, from where it is; so can a creeper going off beside it.
        Long at = struck.get(id);
        if (at != null && now - at < GRUDGE_TICKS) return true;
        if (e instanceof EntityCreeper && ((EntityCreeper) e).getCreeperState() > 0 && d2 < 49.0) return true;
        boolean target = targetOf(e) == p;
        if (!target) return false;
        if (shoots(e)) return d2 <= SHOT * SHOT && e.canEntityBeSeen(p);
        boolean coming = coming(e, p, now);
        return (d2 <= NEAR * NEAR || coming) && canGetAt(e, p, now);
    }

    private static Entity targetOf(EntityLivingBase e) {
        if (e instanceof EntityLiving) {
            Entity t = ((EntityLiving) e).getAttackTarget();
            if (t != null) return t;
        }
        if (e instanceof EntityCreature) return ((EntityCreature) e).getEntityToAttack();
        return null;
    }

    /** Whether a creature moved toward the bot a moment ago. */
    private boolean coming(EntityLivingBase e, EntityPlayerMP p, long now) {
        UUID id = e.getUniqueID();
        double[] was = seen.get(id);
        if (was == null) {
            seen.put(id, new double[] { now, e.posX, e.posY, e.posZ, -COMING_TICKS });
            return false;
        }
        if (now - was[0] >= COMING_EVERY) {
            double mx = e.posX - was[1], my = e.posY - was[2], mz = e.posZ - was[3];
            double toward = mx * (p.posX - was[1]) + my * (p.posY - was[2]) + mz * (p.posZ - was[3]);
            if (mx * mx + my * my + mz * mz >= 0.25 && toward > 0) was[4] = now;
            was[0] = now;
            was[1] = e.posX;
            was[2] = e.posY;
            was[3] = e.posZ;
        }
        return now - was[4] < COMING_TICKS;
    }

    /** Whether a creature hurts from where it stands: it shoots or throws. */
    private static boolean shoots(EntityLivingBase e) {
        ItemStack inHand = e.getHeldItem();
        return e instanceof IRangedAttackMob || e instanceof EntityBlaze || inHand != null && inHand.getItem() instanceof ItemBow;
    }

    /** How often a creature's way to the bot is looked for again. */
    private static final int WAY_EVERY = 20;
    /** How far from the bot's feet the end of a creature's way may be and still be at the bot. */
    private static final double WAY_ENDS_WITHIN = 1.75;
    private final Map<UUID, long[]> ways = new HashMap<>();

    /**
     * Whether a creature that has the bot as its target can do anything about it from where it is. One that only
     * walks up and hits can when the game's own search, the one the creature walks by, finds it a way that ends at
     * the bot: a zombie in a pit, or behind a wall with no way round, is no threat. Everything else counts as able
     * to: what teleports or does not walk as a creature does, and whatever is already beside the bot.
     */
    private boolean canGetAt(EntityLivingBase e, EntityPlayerMP p, long now) {
        if (!walksUp(e) || e.getDistanceSqToEntity(p) <= BESIDE_SQ) return true;
        UUID id = e.getUniqueID();
        long[] known = ways.get(id);
        if (known != null && now - known[0] < WAY_EVERY) return known[1] != 0;
        boolean way;
        try {
            double range = Math.max(16.0, Math.sqrt(e.getDistanceSqToEntity(p)) + 8.0);
            PathEntity path = e.worldObj.getPathEntityToEntity(e, p, (float) range, true, false, false, true);
            PathPoint end = path == null ? null : path.getFinalPathPoint();
            double dx = end == null ? 0 : end.xCoord + 0.5 - p.posX, dy = end == null ? 0 : end.yCoord - p.boundingBox.minY, dz = end == null ? 0 : end.zCoord + 0.5 - p.posZ;
            way = end != null && dx * dx + dy * dy + dz * dz <= WAY_ENDS_WITHIN * WAY_ENDS_WITHIN;
        } catch (Throwable t) {
            // A creature of another mod the game's search cannot answer for: then it counts as able to.
            way = true;
        }
        ways.put(id, new long[] { now, way ? 1 : 0 });
        return way;
    }

    /** Whether a creature gets at its target only by walking up to it on the ground. */
    private static boolean walksUp(EntityLivingBase e) {
        // A spider walks by the same search as the rest and climbs only what it runs into; an enderman does not walk.
        return e instanceof EntityCreature && !(e instanceof EntityEnderman) && e.ridingEntity == null;
    }

    // ---- weighing ---------------------------------------------------------------------------------------------

    private void decide(EntityPlayerMP p, long now) {
        if (directAggro.isEmpty() && packAggro.isEmpty() && targets.isEmpty()) {
            allyCount = 0;
            return;
        }
        arm(p);

        List<EntityLivingBase> considered = new ArrayList<>(directAggro);
        for (EntityLivingBase e : packAggro) if (!considered.contains(e)) considered.add(e);
        for (EntityLivingBase e : targets) if (!considered.contains(e)) considered.add(e);

        List<Odds.Fighter> allies = fightingAllies(p, considered, now);
        allyCount = allies.size();

        Odds.Fighter self = fighterOf(p, meleeWeapon, rangedWeapon);
        List<Odds.Foe> foes = new ArrayList<>(considered.size());
        guessed = false;
        for (EntityLivingBase e : considered) foes.add(foe(e, p, allies.size()));

        Odds.Weighing w = Odds.weigh(self, allies, foes);
        killTicks = w.killTicks;
        dieTicks = w.dieTicks;
        margin = w.margin;
        selectReportedWeapon(w.prefersRanged);

        reachable = false;
        for (EntityLivingBase e : considered) reachable |= !unreachable.containsKey(e.getUniqueID());

        boolean assistOnly = directAggro.isEmpty() && targets.isEmpty();
        Stance next;
        if (assistOnly) {
            // Nothing is after this bot itself: step in to help a squad-mate when the squad wins, otherwise keep
            // working rather than fleeing from a mob chasing someone else.
            boolean win = !Odds.low(p.getHealth(), wasLow)
                && reachable
                && margin >= (stance == Stance.FIGHT ? Odds.HOLD : Odds.FIGHT);
            if (win) {
                aggro.clear();
                aggro.addAll(packAggro);
                next = Stance.FIGHT;
            } else {
                aggro.clear();
                next = Stance.CALM;
            }
        } else if (directAggro.isEmpty()) {
            // Only a fight the bot was told to pick: it is taken or it is not, and nothing has to be got away from.
            aggro.clear();
            next = !Odds.low(p.getHealth(), wasLow)
                && reachable
                && margin >= (stance == Stance.FIGHT ? Odds.HOLD : Odds.FIGHT) ? Stance.FIGHT : Stance.CALM;
        } else {
            aggro.clear();
            aggro.addAll(directAggro);
            for (EntityLivingBase e : packAggro) if (!aggro.contains(e)) aggro.add(e);
            next = Odds.next(stance, held, margin, p.getHealth(), wasLow, reachable, noWayOut);
            wasLow = Odds.low(p.getHealth(), wasLow);
        }

        noWayOut = false;
        if (!aggro.isEmpty() && began < 0) began = now;
        if (next == stance) {
            held += SCAN_EVERY;
            if (stance == Stance.EVADE && now - reported >= REPORT_EVERY) report(p, now, "evade");
            return;
        }
        if (stance == Stance.CALM && interrupted == null) {
            alu.aiplayer.task.Task running = bot.tasks.active();
            if (running != null && !(running instanceof Order)) interrupted = running.id;
        }
        if (next != Stance.FIGHT && next != Stance.CORNERED) {
            cancelDraw(p);
            engaging = null;
        }
        stance = next;
        held = 0;
        nav.stop();
        approaching = null;
        seekingVantage = false;
        // A fight the bot was told to pick (or a squad-mate's unwinnable fight) and does not take.
        if (next == Stance.CALM) return;
        if (next == Stance.EVADE) {
            checkAt = now + 60;
            checkNear = nearest(p);
        }
        // A fight the bot was told to pick is reported by the task that asked for it.
        if (!aggro.isEmpty()) report(p, now, next.name().toLowerCase());
    }

    private List<Odds.Fighter> fightingAllies(EntityPlayerMP p, List<EntityLivingBase> foes, long now) {
        List<Bot> near = onlineSquadNear(p);
        if (near.isEmpty()) return java.util.Collections.emptyList();
        List<Odds.Fighter> out = new ArrayList<>();
        for (Bot mate : near) {
            EntityPlayerMP op = mate.player();
            if (op == null) continue;
            if (!((mate.defends && !ignoresAutomaticThreats(mate.tasks.next())) || !mate.reflex.wanted.isEmpty())) continue;
            if (Odds.low(op.getHealth(), mate.reflex.wasLow)) continue;
            Arsenal.Weapon mMelee = Arsenal.bestMelee(op);
            Arsenal.Weapon mRanged = Arsenal.bestRanged(op);
            boolean canParticipate = false;
            for (EntityLivingBase f : foes) {
                UUID id = f.getUniqueID();
                if (mate.reflex.unreachable.containsKey(id)) continue;
                Long alone = mate.reflex.leftAlone.get(id);
                if (alone != null && now < alone && f.getDistanceSqToEntity(op) > BESIDE_SQ) continue;
                if (op.getDistanceSqToEntity(f) <= RANGE * RANGE) {
                    canParticipate = true;
                    break;
                }
            }
            if (canParticipate) out.add(fighterOf(op, mMelee, mRanged));
        }
        return out;
    }

    private static Odds.Fighter fighterOf(EntityPlayerMP p, Arsenal.Weapon melee, Arsenal.Weapon ranged) {
        Odds.Armament arm = ranged == null
            ? Odds.Armament.melee(melee.hit)
            : new Odds.Armament(melee.hit, ranged.hit, ranged.every, ranged.firstShotTicks(), ranged.ammo, ranged.maxRange);
        return new Odds.Fighter(p.getHealth(), arm);
    }

    private List<EntityLivingBase> all() {
        List<EntityLivingBase> all = new ArrayList<>(aggro);
        for (EntityLivingBase e : targets) if (!all.contains(e)) all.add(e);
        return all;
    }

    /** Refreshes the best melee and ranged weapons carried. */
    private void arm(EntityPlayerMP p) {
        meleeWeapon = Arsenal.bestMelee(p);
        rangedWeapon = Arsenal.bestRanged(p);
        selectReportedWeapon(rangedWeapon != null && rangedWeapon.dps() >= meleeWeapon.dps());
    }

    private void selectReportedWeapon(boolean useRanged) {
        Arsenal.Weapon chosen = useRanged && rangedWeapon != null ? rangedWeapon : meleeWeapon;
        myHit = chosen.hit;
        weapon = chosen.name;
    }

    static double hit(ItemStack s) {
        return Arsenal.meleeHit(s);
    }

    private Odds.Foe foe(EntityLivingBase e, EntityPlayerMP p, int allies) {
        double mine = p.capabilities.disableDamage ? 0 : (25.0 - Math.min(25, p.getTotalArmorValue())) / 25.0;
        boolean hostile = aggro.contains(e) || directIds.contains(e.getUniqueID()) || packAggro.contains(e) || e instanceof IMob;
        Double seenHit = taken.get(e.getUniqueID());
        double dist = Math.sqrt(p.getDistanceSqToEntity(e));
        boolean archer = shoots(e);
        Entity foeTarget = targetOf(e);
        boolean onMe = foeTarget == p || directIds.contains(e.getUniqueID());

        double hit;
        int every = archer ? ARROW_EVERY : MELEE_EVERY;
        if (mine == 0 || !hostile) {
            hit = 0;
        } else if (e instanceof EntityCreeper) {
            EntityCreeper creeper = (EntityCreeper) e;
            double blast = creeper.getPowered() ? CREEPER_BLAST * 2 : CREEPER_BLAST;
            boolean swelling = creeper.getCreeperState() > 0;
            // A creeper outside 3 blocks must close into ignition range before its 30-tick fuse begins.
            int deadline = CREEPER_FUSE + (!swelling && rangedWeapon != null ? (int) Math.max(0, (dist - 3.0) * 4.0) : 0);
            double bestDps = meleeWeapon.dps();
            int firstTicks = Odds.HIT_TICKS;
            if (rangedWeapon != null && (dist > Arsenal.CLOSE_MELEE_RANGE || rangedWeapon.dps() > bestDps)) {
                bestDps = rangedWeapon.dps();
                firstTicks = rangedWeapon.firstShotTicks();
            }
            double teamFactor = 1.0 + Math.min(2, allies) * 0.6;
            double estKillTicks = firstTicks + (e.getHealth() / Math.max(0.01, bestDps * teamFactor));
            boolean killedBeforeBlast = estKillTicks <= deadline;
            hit = killedBeforeBlast ? 0 : scaled(p, blast) * mine;
            every = Math.max(CREEPER_FUSE, deadline);
        } else if (seenHit != null) {
            hit = seenHit;
        } else {
            ItemStack inHand = e.getHeldItem();
            boolean bow = inHand != null && inHand.getItem() instanceof ItemBow;
            IAttributeInstance a = e.getEntityAttribute(SharedMonsterAttributes.attackDamage);
            double raw = (archer || bow) ? ARROW_HIT : a == null ? UNKNOWN_HIT : a.getAttributeValue();
            if (archer || bow || a == null) guessed = true;
            hit = scaled(p, raw) * mine;
        }
        return new Odds.Foe(e.getHealth(), e.getTotalArmorValue(), hit, every, dist, archer, onMe);
    }

    /** What the game makes of a creature's hit on a player at the world's difficulty. */
    private static double scaled(EntityPlayerMP p, double raw) {
        EnumDifficulty d = p.worldObj.difficultySetting;
        if (d == EnumDifficulty.PEACEFUL) return 0;
        if (d == EnumDifficulty.EASY) return raw / 2 + 1;
        return d == EnumDifficulty.HARD ? raw * 1.5 : raw;
    }

    // ---- fighting (ranged, melee & target spreading) ----------------------------------------------------------

    private void fight(EntityPlayerMP p, long now) {
        meleeWeapon = Arsenal.bestMelee(p);
        rangedWeapon = Arsenal.bestRanged(p);

        List<EntityLivingBase> candidates = new ArrayList<>();
        double nearestHostileSq = Double.MAX_VALUE;
        for (EntityLivingBase e : all()) {
            if (unreachable.containsKey(e.getUniqueID())) continue;
            candidates.add(e);
            if (aggro.contains(e) || e instanceof IMob) {
                nearestHostileSq = Math.min(nearestHostileSq, p.getDistanceSqToEntity(e));
            }
        }
        if (candidates.isEmpty()) {
            cancelDraw(p);
            engaging = null;
            for (EntityLivingBase e : aggro) leftAlone.put(e.getUniqueID(), now + LEFT_ALONE_TICKS);
            nextScan = 0;
            return;
        }

        boolean canRange = rangedWeapon != null
            && (nearestHostileSq > Arsenal.CLOSE_MELEE_RANGE * Arsenal.CLOSE_MELEE_RANGE
                || (meleeWeapon.hit <= 2.0 && rangedWeapon.hit > 4.0));
        selectReportedWeapon(canRange);

        List<Bot> squadNear = onlineSquadNear(p);
        int n = candidates.size();
        double[] distSq = new double[n];
        Vec3[] meleePoints = new Vec3[n];
        boolean[] inMelee = new boolean[n];
        Arsenal.Aim[] shots = new Arsenal.Aim[n];
        boolean[] inShot = new boolean[n];
        int[] crowd = new int[n];

        for (int i = 0; i < n; i++) {
            EntityLivingBase e = candidates.get(i);
            UUID id = e.getUniqueID();
            distSq[i] = p.getDistanceSqToEntity(e);
            meleePoints[i] = EntityReach.point(p, e, true);
            inMelee[i] = meleePoints[i] != null;
            if (canRange) {
                shots[i] = Arsenal.findShot(p, e, rangedWeapon);
                inShot[i] = shots[i] != null;
            }
            for (Bot mate : squadNear) {
                if (id.equals(mate.reflex.engaging())) crowd[i]++;
            }
        }

        int pick = Odds.pickTarget(distSq, inMelee, inShot, crowd, canRange);
        if (pick < 0) {
            cancelDraw(p);
            engaging = null;
            return;
        }

        EntityLivingBase t = candidates.get(pick);
        engaging = t.getUniqueID();
        Vec3 meleeAt = meleePoints[pick];
        Arsenal.Aim shot = shots[pick];

        // 1. Close-quarters melee strike
        if (meleeAt != null && (!canRange || shot == null || distSq[pick] <= Arsenal.CLOSE_MELEE_RANGE * Arsenal.CLOSE_MELEE_RANGE)) {
            cancelDraw(p);
            if (meleeWeapon.slot >= 0 && p.inventory.currentItem != meleeWeapon.slot) {
                Inventories.hold(bot, meleeWeapon.slot);
            }
            nav.stop();
            approaching = null;
            seekingVantage = false;
            Motion.face(p, meleeAt.xCoord, meleeAt.yCoord, meleeAt.zCoord);
            bot.motion.lookAt(p, meleeAt.xCoord, meleeAt.yCoord, meleeAt.zCoord);
            if (t.hurtResistantTime > t.maxHurtResistantTime / 2) return;
            JsonObject receipt = bot.conn()
                .useOnEntity(t, true);
            bot.conn()
                .swingArm();
            UUID id = t.getUniqueID();
            if (J.bool(receipt, "denied", false) || !J.bool(receipt, "event", false)) {
                int c = refusals.merge(id, 1, Integer::sum);
                if (c >= REFUSALS) {
                    spared.add(id);
                    nextScan = 0;
                }
            } else {
                refusals.remove(id);
                lastHit = now;
            }
            return;
        }

        // 2. Ranged engagement when we have a ballistic shot
        if (canRange && shot != null) {
            shootOrReposition(p, t, rangedWeapon, shot, distSq[pick], now);
            return;
        }

        // 3. Move into reach or ranged line of sight
        cancelDraw(p);
        if (!canRange && meleeWeapon.slot >= 0 && p.inventory.currentItem != meleeWeapon.slot) {
            Inventories.hold(bot, meleeWeapon.slot);
        } else if (canRange && rangedWeapon.slot >= 0 && p.inventory.currentItem != rangedWeapon.slot) {
            Inventories.hold(bot, rangedWeapon.slot);
        }

        double dx = t.posX - p.posX, dz = t.posZ - p.posZ, flat = Math.sqrt(dx * dx + dz * dz);
        boolean open = !canRange
            && flat < 5.0 && flat > 0.01
            && Math.abs(t.posY - p.posY) < 0.6
            && p.onGround
            && p.canEntityBeSeen(t)
            && !bot.motion.leavesFloor(p, dx / flat, dz / flat, Math.min(1.0, flat));
        if (p.isCollidedHorizontally) bumped = 20;
        else if (bumped > 0) bumped--;
        if (open && bumped == 0) {
            nav.stop();
            approaching = null;
            seekingVantage = false;
            bot.motion.moveToward(p, t.posX, t.posZ);
            bot.motion.lookAt(p, t.posX, t.posY + t.getEyeHeight(), t.posZ);
            bot.motion.sprint = flat > 3.0;
            return;
        }

        UUID id = t.getUniqueID();
        double mx = t.posX - gx, my = t.posY - gy, mz = t.posZ - gz;
        boolean moved = mx * mx + my * my + mz * mz > 2.25;
        if (!id.equals(approaching) || !nav.active() || (moved && !nav.planning())) {
            if (!id.equals(approaching)) seekingVantage = false;
            approaching = id;
            gx = t.posX;
            gy = t.posY;
            gz = t.posZ;
            nav.avoid(null);
            Goal goal = seekingVantage && canRange
                ? Arsenal.vantageGoal(p.worldObj, t, rangedWeapon)
                : EntityReach.goal(p.worldObj, t, true);
            nav.go(goal, Rules.NO_BREAK, false);
        }
        if (nav.tick() == Navigator.Status.FAILED) {
            if (canRange && !seekingVantage) {
                // No melee footpath (pillar, pit, lava gap): step to a ranged firing vantage instead.
                seekingVantage = true;
                nav.avoid(null);
                nav.go(Arsenal.vantageGoal(p.worldObj, t, rangedWeapon), Rules.NO_BREAK, false);
                return;
            }
            unreachable.put(id, now + UNREACHABLE_TICKS);
            approaching = null;
            seekingVantage = false;
            nextScan = 0;
        }
    }

    private void shootOrReposition(EntityPlayerMP p, EntityLivingBase t, Arsenal.Weapon w, Arsenal.Aim aim,
        double distSq, long now) {
        nav.stop();
        approaching = null;
        seekingVantage = false;

        if (w.slot >= 0 && p.inventory.currentItem != w.slot) {
            cancelDraw(p);
            Inventories.hold(bot, w.slot);
        }

        boolean clearOfFriends = Arsenal.lineClearOfFriendlies(p, t, w, aim);
        if (!clearOfFriends) {
            // Hold fire when a squad-mate, player or tamed pet stands in the shot corridor; sidestep for a clean lane.
            ItemStack held = p.inventory.getCurrentItem();
            if (w.mode == Arsenal.Mode.AUTO_WINDUP && throwingTicksLeft(held) <= 3) {
                cancelDraw(p);
            }
            strafeAroundFriendly(p, t, aim);
            return;
        }

        // Gentle backpedal while reloading or drawing if a melee walker is closing within 6 blocks on safe open floor.
        if (distSq < 36.0 && distSq > Arsenal.CLOSE_MELEE_RANGE * Arsenal.CLOSE_MELEE_RANGE && p.onGround && !shoots(t)) {
            double dx = t.posX - p.posX, dz = t.posZ - p.posZ, flat = Math.sqrt(dx * dx + dz * dz);
            if (flat > 0.1 && !bot.motion.leavesFloor(p, -dx / flat, -dz / flat, 0.85)) {
                bot.motion.moveToward(p, p.posX - dx / flat, p.posZ - dz / flat);
            }
        }

        snapLook(p, aim.yaw, aim.pitch);
        bot.motion.lookTo(aim.yaw, aim.pitch);
        boolean readyToHit = t.hurtResistantTime <= t.maxHurtResistantTime / 2;

        switch (w.mode) {
            case DRAW_RELEASE: {
                if (!p.isUsingItem() || drawSlot != p.inventory.currentItem) {
                    bot.conn()
                        .useItem();
                    drawBegan = now;
                    drawSlot = p.inventory.currentItem;
                    return;
                }
                if (now - drawBegan >= w.drawTicks && readyToHit) {
                    snapLook(p, aim.yaw, aim.pitch);
                    bot.conn()
                        .releaseUseItem();
                    drawBegan = -1;
                    drawSlot = -1;
                    lastHit = now;
                }
                break;
            }
            case CROSSBOW: {
                if (p.isSneaking()) p.setSneaking(false);
                ItemStack held = p.inventory.getCurrentItem();
                NBTTagCompound tool = infiTool(held);
                if (tool == null) return;
                if (tool.getBoolean("Loaded")) {
                    if (readyToHit) {
                        snapLook(p, aim.yaw, aim.pitch);
                        bot.conn()
                            .useItem();
                        lastHit = now;
                    }
                } else if (!tool.hasKey("Reloading")) {
                    bot.conn()
                        .useItem();
                }
                break;
            }
            case AUTO_WINDUP: {
                ItemStack held = p.inventory.getCurrentItem();
                NBTTagCompound tool = infiTool(held);
                if (tool == null) return;
                if (!tool.hasKey("Throwing")) {
                    if (readyToHit) {
                        bot.conn()
                            .useItem();
                    }
                } else if (tool.getInteger("Throwing") <= 2) {
                    lastHit = now;
                }
                break;
            }
            case INSTANT_THROW: {
                if (!p.isUsingItem() && readyToHit) {
                    snapLook(p, aim.yaw, aim.pitch);
                    bot.conn()
                        .useItem();
                    lastHit = now;
                }
                break;
            }
            default:
                break;
        }
    }

    private void strafeAroundFriendly(EntityPlayerMP p, EntityLivingBase t, Arsenal.Aim aim) {
        bot.motion.lookTo(aim.yaw, aim.pitch);
        if (!p.onGround) return;
        double dx = t.posX - p.posX, dz = t.posZ - p.posZ, flat = Math.sqrt(dx * dx + dz * dz);
        if (flat < 0.05) return;
        double lx = -dz / flat, lz = dx / flat;
        // Prefer deterministic side per bot UUID so two archers behind a melee bot split left and right.
        boolean preferRight = (bot.uuid != null && (bot.uuid.getLeastSignificantBits() & 1L) != 0L);
        double ax = preferRight ? -lx : lx, az = preferRight ? -lz : lz;
        if (!bot.motion.leavesFloor(p, ax, az, 0.9)) {
            bot.motion.moveToward(p, p.posX + ax, p.posZ + az);
        } else if (!bot.motion.leavesFloor(p, -ax, -az, 0.9)) {
            bot.motion.moveToward(p, p.posX - ax, p.posZ - az);
        }
    }

    /**
     * Cancels an active bow/knife draw or javelin throw countdown without loosing a projectile, by scrolling hotbar
     * selection via a normal client held-item packet. Leaves crossbows untouched so {@code Reloading} continues.
     */
    private void cancelDraw(EntityPlayerMP p) {
        drawBegan = -1;
        drawSlot = -1;
        if (p == null) return;
        ItemStack held = p.inventory.getCurrentItem();
        boolean windingJavelin = throwingTicksLeft(held) > 0;
        if (p.isUsingItem() || windingJavelin) {
            int other = (p.inventory.currentItem + 1) % 9;
            bot.conn()
                .selectHotbar(other);
        }
    }

    private static NBTTagCompound infiTool(ItemStack s) {
        if (s == null || !s.hasTagCompound()) return null;
        NBTTagCompound tag = s.getTagCompound();
        return tag.hasKey("InfiTool", 10) ? tag.getCompoundTag("InfiTool") : null;
    }

    private static int throwingTicksLeft(ItemStack s) {
        NBTTagCompound tool = infiTool(s);
        return tool != null && tool.hasKey("Throwing") ? tool.getInteger("Throwing") : 0;
    }

    private static void snapLook(EntityPlayerMP p, float yaw, float pitch) {
        p.rotationYaw = yaw;
        p.rotationPitch = pitch;
        p.rotationYawHead = yaw;
    }

    // ---- getting away -----------------------------------------------------------------------------------------

    private double nearest(EntityPlayerMP p) {
        double least = Double.MAX_VALUE;
        for (EntityLivingBase e : aggro) least = Math.min(least, Math.sqrt(p.getDistanceSqToEntity(e)));
        return least;
    }

    private void evade(EntityPlayerMP p, long now) {
        if (aggro.isEmpty()) return;
        cancelDraw(p);
        double near = nearest(p);
        if (now >= checkAt) {
            // Still beside them after three seconds of trying, and no farther than before: there is no getting away.
            if (near < 6.0 && near <= checkNear + 1.0) cornered();
            checkNear = near;
            checkAt = now + 60;
        }
        if (near >= FLEE) {
            nav.stop();
            return;
        }
        if (!nav.active()) {
            double[][] from = new double[aggro.size()][];
            for (int i = 0; i < from.length; i++) {
                EntityLivingBase e = aggro.get(i);
                from[i] = new double[] { e.posX, e.posY, e.posZ };
            }
            nav.avoid(from);
            // No digging and no stacking of blocks: either takes longer than what is after the bot does.
            nav.go(Goal.away(from, FLEE), Rules.NO_BREAK, false);
        }
        if (nav.tick() == Navigator.Status.FAILED) cornered();
    }

    private void cornered() {
        noWayOut = true;
        nextScan = 0;
    }

    // ---- telling the brain ------------------------------------------------------------------------------------

    private void calm(EntityPlayerMP p, long now) {
        cancelDraw(p);
        nav.stop();
        boolean reportIt = told;
        told = false;
        struck.clear();
        taken.clear();
        refusals.clear();
        ways.clear();
        directIds.clear();
        directAggro.clear();
        packAggro.clear();
        idleSince = -1;
        stance = Stance.CALM;
        held = 0;
        wasLow = false;
        approaching = null;
        seekingVantage = false;
        engaging = null;
        allyCount = 0;
        if (reportIt) report(p, now, "clear");
        interrupted = null;
        began = -1;
        fallen.clear();
        margin = Double.POSITIVE_INFINITY;
    }

    private static String name(EntityLivingBase e) {
        String kind = EntityList.getEntityString(e);
        return kind == null ? e.getCommandSenderName() : kind;
    }

    /** Up to eight of what is after the bot, nearest as the game lists them. */
    private JsonArray threats(EntityPlayerMP p) {
        JsonArray them = new JsonArray();
        for (EntityLivingBase e : aggro) {
            if (them.size() >= 8) break;
            them.add(
                Json.of(
                    "uuid", e.getUniqueID().toString(),
                    "kind", name(e),
                    "health", J.round(e.getHealth()),
                    "maxHealth", J.round(e.getMaxHealth()),
                    "distance", J.round(Math.sqrt(p.getDistanceSqToEntity(e)))));
        }
        return them;
    }

    /**
     * What the reflex is doing now, for bot.status: null when nothing is after the bot and it fights nothing.
     * {@code state} is fight, evade or cornered, or wary when something is after the bot and the body has not been
     * taken yet.
     */
    public JsonObject status(EntityPlayerMP p) {
        if (stance == Stance.CALM && aggro.isEmpty()) return null;
        JsonArray them = threats(p);
        return Json.of(
            "state", stance == Stance.CALM ? "wary" : stance.name().toLowerCase(),
            "threats", them,
            "more", Json.some(Math.max(0, aggro.size() - them.size())),
            "weighing", weighing(p),
            "seconds", began < 0 ? null : (Object) ((bot.ticksOnline() - began) / 20),
            "task", interrupted);
    }

    private void report(EntityPlayerMP p, long now, String state) {
        reported = now;
        told = true;
        JsonArray them = threats(p);
        JsonArray dead = new JsonArray();
        for (String name : fallen) dead.add(new com.google.gson.JsonPrimitive(name));
        boolean clear = "clear".equals(state);
        bot.manager()
            .emitBot(
                "bot.threat",
                bot,
                "state", state,
                "threats", clear ? null : them,
                "more", Json.some(Math.max(0, aggro.size() - them.size())),
                "weighing", clear ? null : weighing(p),
                "health", J.round(p.getHealth()),
                "seconds", began < 0 ? null : (Object) ((now - began) / 20),
                "killed", dead.size() == 0 ? null : dead,
                "task", interrupted);
    }
}
