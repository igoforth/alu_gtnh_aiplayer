package alu.aiplayer.act;

import java.util.UUID;

import net.minecraft.entity.Entity;
import net.minecraft.entity.player.EntityPlayerMP;
import net.minecraft.util.MathHelper;

import alu.aiplayer.bot.Bot;
import alu.aiplayer.bridge.RpcException;
import alu.aiplayer.nav.Goal;
import alu.aiplayer.nav.Navigator;
import alu.aiplayer.nav.Rules;
import alu.aiplayer.world.EntityView;

/**
 * An idle walk toward something a direct request wants to use (a block's screen, an entity's trades, a computer's
 * keyboard). It lives on {@link Bot} across the short slices a client polls in, and stops by itself if no slice
 * asks for it for {@link #LEASE_TICKS} ticks, or as soon as a task starts or is canceled.
 */
public final class Approach {

    /** How long a walk goes on without a client asking after it (2 s, matching block turns). */
    private static final int LEASE_TICKS = 40;
    private static final int LIMIT_TICKS = 20 * 90;
    private static final int ENTITY_LIMIT_TICKS = 20 * 60;

    public final String key;
    private final Navigator nav;
    private final Goal goal;
    private final UUID entityUuid;
    private final int entityDim;
    private final String failPrefix;
    private double gx, gy, gz;
    private long lastPolledTick;
    private int ticks;
    private boolean arrived;
    private RpcException failure;

    private Approach(Bot bot, String key, Goal goal, UUID entityUuid, int entityDim, String failPrefix) {
        this.key = key;
        this.goal = goal;
        this.entityUuid = entityUuid;
        this.entityDim = entityDim;
        this.failPrefix = failPrefix;
        this.nav = new Navigator(bot);
        this.nav.terrain(false, false);
        this.nav.interaction(false);
        this.lastPolledTick = bot.ticksOnline();
    }

    public static Approach toGoal(Bot bot, String key, Goal goal, int targetX, int targetZ, String failPrefix) {
        checkWithinTravel(bot, targetX, targetZ);
        return new Approach(bot, key, goal, null, 0, failPrefix);
    }

    public static Approach toEntity(Bot bot, String key, UUID uuid, int dim) {
        Entity e = checkEntity(bot, uuid, dim);
        checkWithinTravel(bot, MathHelper.floor_double(e.posX), MathHelper.floor_double(e.posZ));
        return new Approach(bot, key, null, uuid, dim, "cannot reach a visible point on the entity: ");
    }

    public static void checkWithinTravel(Bot bot, int x, int z) {
        int max = bot.manager()
            .config().maxTravel;
        double dx = x - bot.blockX(), dz = z - bot.blockZ();
        if (dx * dx + dz * dz > (double) max * max) {
            throw new RpcException(
                "unreachable",
                "cannot travel more than " + max
                    + " blocks horizontally in one go (the server's maxTravel); walk there in legs, or teleport closer first");
        }
    }

    static Entity checkEntity(Bot bot, UUID uuid, int dim) {
        EntityPlayerMP p = bot.player();
        if (p.dimension != dim) {
            throw new RpcException("wrong_dimension", "the entity was seen in dimension " + dim + "; the bot is in " + p.dimension);
        }
        Entity e = EntityView.find(bot.world(), uuid);
        if (e == null || !e.isEntityAlive()) {
            throw new RpcException("not_found", "no such entity is loaded and alive in the bot's dimension");
        }
        if (e == p || !e.canBeCollidedWith()) {
            throw RpcException.badRequest("a player's crosshair cannot target that entity");
        }
        return e;
    }

    /** Refreshes the lease and reports whether the walk has arrived, throwing if it failed. */
    public boolean poll(Bot bot) {
        lastPolledTick = bot.ticksOnline();
        if (failure != null) {
            RpcException e = failure;
            bot.stopApproach();
            throw e;
        }
        return arrived;
    }

    /** One tick of movement, called from {@link Bot} while no task runs. */
    public void tick(Bot bot) {
        if (bot.ticksOnline() - lastPolledTick > LEASE_TICKS) {
            bot.stopApproach();
            return;
        }
        if (arrived || failure != null) return;
        EntityPlayerMP p = bot.player();
        if (entityUuid != null) {
            tickEntity(bot, p);
        } else {
            tickGoal(bot, p);
        }
    }

    private void tickGoal(Bot bot, EntityPlayerMP p) {
        if (goal.reached(p)) {
            arrived = true;
            nav.stop();
            return;
        }
        if (++ticks > LIMIT_TICKS) {
            fail("stuck", "could not reach the target within 90 seconds");
            return;
        }
        if (!nav.active()) nav.go(goal, Rules.NO_BREAK, false);
        Navigator.Status st = nav.tick();
        if (st == Navigator.Status.FAILED) {
            fail(nav.failCode != null ? nav.failCode : "unreachable", failPrefix + nav.failMessage);
        } else if (st == Navigator.Status.ARRIVED) {
            if (goal.reached(p)) {
                arrived = true;
                nav.stop();
            } else {
                bot.motion.moveToward(p, bot.blockX() + 0.5, bot.blockZ() + 0.5);
            }
        }
    }

    private void tickEntity(Bot bot, EntityPlayerMP p) {
        Entity e;
        try {
            e = checkEntity(bot, entityUuid, entityDim);
        } catch (RpcException ex) {
            failure = ex;
            nav.stop();
            return;
        }
        if (EntityReach.point(p, e, false) != null) {
            arrived = true;
            nav.stop();
            return;
        }
        if (++ticks > ENTITY_LIMIT_TICKS) {
            fail("stuck", "could not catch up to a visible, reachable entity within 60 seconds");
            return;
        }
        try {
            checkWithinTravel(bot, MathHelper.floor_double(e.posX), MathHelper.floor_double(e.posZ));
        } catch (RpcException ex) {
            failure = ex;
            nav.stop();
            return;
        }
        double dx = e.posX - gx, dy = e.posY - gy, dz = e.posZ - gz;
        if (!nav.active() || (!nav.planning() && dx * dx + dy * dy + dz * dz > 1)) {
            gx = e.posX;
            gy = e.posY;
            gz = e.posZ;
            nav.go(EntityReach.goal(bot.world(), e, false), Rules.NO_BREAK, false);
        }
        Navigator.Status st = nav.tick();
        if (st == Navigator.Status.FAILED) {
            fail(nav.failCode != null ? nav.failCode : "unreachable", failPrefix + nav.failMessage);
        } else if (st == Navigator.Status.ARRIVED) {
            if (EntityReach.point(p, e, false) != null) {
                arrived = true;
                nav.stop();
            } else {
                bot.motion.moveToward(p, bot.blockX() + 0.5, bot.blockZ() + 0.5);
            }
        }
    }

    private void fail(String code, String message) {
        failure = new RpcException(code, message);
        nav.stop();
    }

    /** Pauses movement while combat reflex holds the body; replans automatically once reflex lets go. */
    public void suspend() {
        nav.stop();
    }

    public void stop() {
        nav.stop();
    }
}
