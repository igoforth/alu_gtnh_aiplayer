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
import net.minecraft.entity.monster.EntityBlaze;
import net.minecraft.entity.monster.EntityEnderman;
import net.minecraft.pathfinding.PathEntity;
import net.minecraft.pathfinding.PathPoint;
import net.minecraft.entity.SharedMonsterAttributes;
import net.minecraft.entity.ai.attributes.AttributeModifier;
import net.minecraft.entity.ai.attributes.IAttributeInstance;
import net.minecraft.entity.monster.EntityCreeper;
import net.minecraft.entity.monster.IMob;
import net.minecraft.entity.player.EntityPlayer;
import net.minecraft.entity.player.EntityPlayerMP;
import net.minecraft.item.ItemBow;
import net.minecraft.item.ItemStack;
import net.minecraft.nbt.NBTTagCompound;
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
import alu.aiplayer.util.Names;

/**
 * What a bot does about creatures that are after it, by itself and before anything it was told to do: it fights
 * the ones it can beat and gets away from the ones it cannot (see {@link Odds}), and with nowhere to go it fights.
 * While it does, it has the body, and the bot's tasks wait. It also carries out the fights the bot was told to pick
 * ({@link #designate}), by the same rules.
 * <p>
 * A creature is after the bot when the game says the bot is its target and it can get at the bot (see
 * {@link #canGetAt}), when it hurt the bot a moment ago, or when it is a creeper about to go off beside it. Being
 * near is not being after it, and players never count.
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
    private int bumped;
    /** The task that was running when the reflex took the body. */
    String interrupted;

    private double margin = Double.POSITIVE_INFINITY;
    private double killTicks, dieTicks, myHit = 1;
    private int weaponSlot = -1;
    private String weapon;
    private boolean guessed;

    Reflex(Bot bot) {
        this.bot = bot;
        this.nav = new Navigator(bot);
        nav.terrain(false, false);
    }

    // ---- what tasks and events tell it ------------------------------------------------------------------------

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
            "theirHitsGuessed", Json.flag(guessed));
    }

    private static Double finite(double v) {
        return Double.isInfinite(v) || Double.isNaN(v) ? null : J.round(v);
    }

    void reset() {
        nav.stop();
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
        fallen.clear();
    }

    // ---- once a tick ------------------------------------------------------------------------------------------

    /**
     * @param ready whether the body can be taken now: a bot in the middle of a jump lands first
     * @return whether the reflex has the body this tick
     */
    boolean tick(EntityPlayerMP p, boolean ready) {
        long now = bot.ticksOnline();
        learn(p);
        if (now >= nextScan) {
            nextScan = now + SCAN_EVERY;
            scan(p, now);
            if (stance != Stance.CALM || ready) decide(p, now);
        } else {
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

    /** Whether the reflex has had the body for ten seconds without landing a hit or moving it two blocks. */
    private boolean idle(EntityPlayerMP p, long now) {
        double dx = p.posX - ix, dy = p.posY - iy, dz = p.posZ - iz;
        if (idleSince < 0 || lastHit >= idleSince || dx * dx + dy * dy + dz * dz >= 4.0) {
            idleSince = now;
            ix = p.posX;
            iy = p.posY;
            iz = p.posZ;
            return false;
        }
        return now - idleSince >= IDLE_TICKS;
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
            if (e.worldObj != p.worldObj) it.remove();
            else if (!e.isEntityAlive()) {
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
        prune(p, aggro);
        prune(p, targets);
        for (Iterator<Long> it = unreachable.values()
            .iterator(); it.hasNext();) if (it.next() <= now) it.remove();
        boolean automatic = bot.defends;
        if (ways.size() > 256) ways.clear();
        if (seen.size() > 256) seen.clear();
        for (Iterator<Long> it = leftAlone.values()
            .iterator(); it.hasNext();) if (it.next() <= now) it.remove();
        Set<EntityLivingBase> after = new LinkedHashSet<>();
        if (automatic) {
            for (Object o : p.worldObj.getEntitiesWithinAABB(EntityLivingBase.class, p.boundingBox.expand(RANGE, RANGE / 2, RANGE))) {
                EntityLivingBase e = (EntityLivingBase) o;
                if (e == p || e instanceof EntityPlayer || !e.isEntityAlive() || spared.contains(e.getUniqueID())) continue;
                if (after(e, p, now)) after.add(e);
            }
        }
        aggro.clear();
        aggro.addAll(after);
        targets.clear();
        if (wanted.isEmpty()) return;
        for (Object o : p.worldObj.loadedEntityList) {
            if (!(o instanceof EntityLivingBase)) continue;
            EntityLivingBase e = (EntityLivingBase) o;
            if (e.isEntityAlive() && wanted.contains(e.getUniqueID()) && !after.contains(e) && !spared.contains(e.getUniqueID())) targets.add(e);
        }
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
        boolean target = e instanceof EntityLiving && ((EntityLiving) e).getAttackTarget() == p
            || e instanceof EntityCreature && ((EntityCreature) e).getEntityToAttack() == p;
        if (!target) return false;
        if (shoots(e)) return d2 <= SHOT * SHOT && e.canEntityBeSeen(p);
        boolean coming = coming(e, p, now);
        return (d2 <= NEAR * NEAR || coming) && canGetAt(e, p, now);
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
        if (aggro.isEmpty() && targets.isEmpty()) return;
        arm(p);
        List<EntityLivingBase> all = all();
        List<Odds.Foe> foes = new ArrayList<>();
        guessed = false;
        for (EntityLivingBase e : all) foes.add(foe(e, p));
        killTicks = Odds.ticksToKill(foes, myHit);
        dieTicks = Odds.ticksToDie(foes, p.getHealth());
        margin = Odds.margin(foes, p.getHealth(), myHit);
        reachable = false;
        for (EntityLivingBase e : all) reachable |= !unreachable.containsKey(e.getUniqueID());
        Stance next;
        if (aggro.isEmpty()) {
            // Only a fight the bot was told to pick: it is taken or it is not, and nothing has to be got away from.
            next = reachable && margin >= (stance == Stance.FIGHT ? Odds.HOLD : Odds.FIGHT) ? Stance.FIGHT : Stance.CALM;
        } else {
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
        stance = next;
        held = 0;
        nav.stop();
        approaching = null;
        // A fight the bot was told to pick and does not take: whoever asked reads why off the weighing.
        if (next == Stance.CALM) return;
        if (next == Stance.EVADE) {
            checkAt = now + 60;
            checkNear = nearest(p);
        }
        // A fight the bot was told to pick is reported by the task that asked for it.
        if (!aggro.isEmpty()) report(p, now, next.name().toLowerCase());
    }

    private List<EntityLivingBase> all() {
        List<EntityLivingBase> all = new ArrayList<>(aggro);
        all.addAll(targets);
        return all;
    }

    /** Finds the best thing to hit with among what the bot carries. */
    private void arm(EntityPlayerMP p) {
        int current = p.inventory.currentItem;
        double best = hit(p.inventory.mainInventory[current]);
        int slot = current;
        for (int i = 0; i < Inventories.CARRY_SLOTS; i++) {
            double d = hit(p.inventory.mainInventory[i]);
            if (d > best) {
                best = d;
                slot = i;
            }
        }
        myHit = best;
        weaponSlot = slot;
        ItemStack s = p.inventory.mainInventory[slot];
        weapon = s == null ? null : Names.displayName(s);
    }

    /** What a hit with this in hand takes off an ordinary creature without armor. */
    static double hit(ItemStack s) {
        double base = 1.0;
        if (s == null) return base;
        try {
            NBTTagCompound tag = s.getTagCompound();
            if (tag != null && tag.hasKey("InfiTool", 10)) {
                // Tinkers' tools keep what they add to a hit in their own data, and add nothing once broken.
                NBTTagCompound tool = tag.getCompoundTag("InfiTool");
                return tool.getBoolean("Broken") ? base : base + tool.getInteger("Attack");
            }
            double bonus = 0;
            String key = SharedMonsterAttributes.attackDamage.getAttributeUnlocalizedName();
            for (Object m : s.getAttributeModifiers()
                .get(key)) {
                AttributeModifier mod = (AttributeModifier) m;
                if (mod.getOperation() == 0) bonus += mod.getAmount();
            }
            return base + bonus + net.minecraft.enchantment.EnchantmentHelper.func_152377_a(s, net.minecraft.entity.EnumCreatureAttribute.UNDEFINED);
        } catch (Throwable t) {
            return base;
        }
    }

    private Odds.Foe foe(EntityLivingBase e, EntityPlayerMP p) {
        double mine = p.capabilities.disableDamage ? 0 : (25.0 - Math.min(25, p.getTotalArmorValue())) / 25.0;
        boolean hostile = aggro.contains(e) || e instanceof IMob;
        Double seen = taken.get(e.getUniqueID());
        double hit;
        int every = MELEE_EVERY;
        ItemStack inHand = e.getHeldItem();
        boolean archer = inHand != null && inHand.getItem() instanceof ItemBow;
        if (archer) every = ARROW_EVERY;
        if (mine == 0 || !hostile) {
            hit = 0;
        } else if (e instanceof EntityCreeper) {
            // It dies before it goes off, or it goes off once.
            double blast = ((EntityCreeper) e).getPowered() ? CREEPER_BLAST * 2 : CREEPER_BLAST;
            boolean first = Math.ceil(e.getHealth() / Math.max(0.01, myHit)) * Odds.HIT_TICKS <= CREEPER_FUSE;
            hit = first ? 0 : scaled(p, blast) * mine;
            every = CREEPER_FUSE;
        } else if (seen != null) {
            hit = seen;
        } else {
            IAttributeInstance a = e.getEntityAttribute(SharedMonsterAttributes.attackDamage);
            double raw = archer ? ARROW_HIT : a == null ? UNKNOWN_HIT : a.getAttributeValue();
            if (archer || a == null) guessed = true;
            hit = scaled(p, raw) * mine;
        }
        return new Odds.Foe(e.getHealth(), e.getTotalArmorValue(), hit, every);
    }

    /** What the game makes of a creature's hit on a player at the world's difficulty. */
    private static double scaled(EntityPlayerMP p, double raw) {
        EnumDifficulty d = p.worldObj.difficultySetting;
        if (d == EnumDifficulty.PEACEFUL) return 0;
        if (d == EnumDifficulty.EASY) return raw / 2 + 1;
        return d == EnumDifficulty.HARD ? raw * 1.5 : raw;
    }

    // ---- fighting ---------------------------------------------------------------------------------------------

    private void fight(EntityPlayerMP p, long now) {
        EntityLivingBase t = null;
        Vec3 point = null;
        double least = Double.MAX_VALUE;
        for (EntityLivingBase e : all()) {
            if (unreachable.containsKey(e.getUniqueID())) continue;
            Vec3 at = EntityReach.point(p, e, true);
            // One the bot can hit now comes before one it has to walk to.
            double d = p.getDistanceSqToEntity(e) + (at == null ? 10000 : 0);
            if (d < least) {
                least = d;
                t = e;
                point = at;
            }
        }
        if (t == null) {
            // Nothing the bot can get at, and (cornered) nothing it can get away from: standing here helps nothing.
            // They are left alone for a while, and the bot goes back to its work.
            for (EntityLivingBase e : aggro) leftAlone.put(e.getUniqueID(), now + LEFT_ALONE_TICKS);
            nextScan = 0;
            return;
        }
        if (weaponSlot >= 0 && p.inventory.currentItem != weaponSlot) Inventories.hold(bot, weaponSlot);
        if (point != null) {
            nav.stop();
            approaching = null;
            Motion.face(p, point.xCoord, point.yCoord, point.zCoord);
            // The game takes one full hit off a body every half of this time; a click before that is wasted.
            if (t.hurtResistantTime > t.maxHurtResistantTime / 2) return;
            JsonObject receipt = bot.conn()
                .useOnEntity(t, true);
            bot.conn()
                .swingArm();
            UUID id = t.getUniqueID();
            if (J.bool(receipt, "denied", false) || !J.bool(receipt, "event", false)) {
                int n = refusals.merge(id, 1, Integer::sum);
                if (n >= REFUSALS) {
                    spared.add(id);
                    nextScan = 0;
                }
            } else {
                refusals.remove(id);
                lastHit = now;
            }
            return;
        }
        double dx = t.posX - p.posX, dz = t.posZ - p.posZ, flat = Math.sqrt(dx * dx + dz * dz);
        boolean open = flat < 5.0 && flat > 0.01
            && Math.abs(t.posY - p.posY) < 0.6
            && p.onGround
            && p.canEntityBeSeen(t)
            && !bot.motion.leavesFloor(p, dx / flat, dz / flat, Math.min(1.0, flat));
        if (p.isCollidedHorizontally) bumped = 20;
        else if (bumped > 0) bumped--;
        if (open && bumped == 0) {
            // A few steps of open floor: walk straight at it, as a player does.
            nav.stop();
            approaching = null;
            bot.motion.moveToward(p, t.posX, t.posZ);
            bot.motion.lookAt(p, t.posX, t.posY + t.getEyeHeight(), t.posZ);
            bot.motion.sprint = flat > 3.0;
            return;
        }
        UUID id = t.getUniqueID();
        double mx = t.posX - gx, my = t.posY - gy, mz = t.posZ - gz;
        boolean moved = mx * mx + my * my + mz * mz > 2.25;
        if (!id.equals(approaching) || !nav.active() || moved && !nav.planning()) {
            approaching = id;
            gx = t.posX;
            gy = t.posY;
            gz = t.posZ;
            nav.avoid(null);
            nav.go(EntityReach.goal(p.worldObj, t, true), Rules.NO_BREAK, false);
        }
        if (nav.tick() == Navigator.Status.FAILED) {
            unreachable.put(id, now + UNREACHABLE_TICKS);
            approaching = null;
            nextScan = 0;
        }
    }

    // ---- getting away -----------------------------------------------------------------------------------------

    private double nearest(EntityPlayerMP p) {
        double least = Double.MAX_VALUE;
        for (EntityLivingBase e : aggro) least = Math.min(least, Math.sqrt(p.getDistanceSqToEntity(e)));
        return least;
    }

    private void evade(EntityPlayerMP p, long now) {
        if (aggro.isEmpty()) return;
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
        nav.stop();
        boolean reportIt = told;
        told = false;
        struck.clear();
        taken.clear();
        refusals.clear();
        ways.clear();
        idleSince = -1;
        stance = Stance.CALM;
        held = 0;
        wasLow = false;
        approaching = null;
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
