package alu.aiplayer.bot;

import net.minecraft.block.material.Material;
import net.minecraft.entity.player.EntityPlayerMP;
import net.minecraft.potion.Potion;
import net.minecraft.util.AxisAlignedBB;
import net.minecraft.util.MathHelper;

/**
 * What the bot's "keyboard and mouse" are doing this tick. Tasks set these every tick they want movement; the bot
 * applies them to the entity before the physics step and then clears them, so a task that stops asking stops moving.
 */
public final class Motion {

    private static final float MAX_TURN_PER_TICK = 50.0F;
    private static final float SPRINT_FORWARD = 0.8F;
    private static final int SPRINT_MIN_FOOD = 6;
    /** What a client adds to or takes from the upward speed each tick that jump or sneak is held in flight. */
    private static final double FLY_LIFT = 0.15;

    private boolean moving;
    private double dirX;
    private double dirZ;
    public boolean jump;
    /** Stay under: without this the bot keeps itself up in a liquid, as a player does who holds jump there. */
    public boolean sink;
    public boolean sneak;
    /** Run instead of walk this tick. Only whoever knows the way ahead is clear and straight should ask. */
    public boolean sprint;
    private boolean looking;
    private float lookYaw;
    private float lookPitch;

    /** Walk horizontally toward a point this tick. */
    public void moveToward(EntityPlayerMP p, double x, double z) {
        double dx = x - p.posX;
        double dz = z - p.posZ;
        double len = Math.sqrt(dx * dx + dz * dz);
        if (len < 1.0e-4) {
            moving = false;
            return;
        }
        moving = true;
        dirX = dx / len;
        dirZ = dz / len;
    }

    /** Turn the head toward a point; without this the bot faces where it walks. */
    public void lookAt(EntityPlayerMP p, double x, double y, double z) {
        float[] yp = angles(p, x, y, z);
        looking = true;
        lookYaw = yp[0];
        lookPitch = yp[1];
    }

    /** Turn the head to a direction. */
    public void lookTo(float yaw, float pitch) {
        looking = true;
        lookYaw = yaw;
        lookPitch = pitch;
    }

    /** The direction from the body to a point, as the game counts a player's facing. */
    public static float yawTo(EntityPlayerMP p, double x, double z) {
        return (float) (Math.atan2(-(x - p.posX), z - p.posZ) * 180.0 / Math.PI);
    }

    public void clear() {
        moving = false;
        jump = false;
        sink = false;
        sneak = false;
        sprint = false;
        looking = false;
    }

    /** Writes the inputs into the entity the way a client's movement input would. */
    void apply(EntityPlayerMP p) {
        float targetYaw = p.rotationYaw;
        float targetPitch = p.rotationPitch;
        if (looking) {
            targetYaw = lookYaw;
            targetPitch = lookPitch;
        } else if (moving) {
            targetYaw = (float) (Math.atan2(-dirX, dirZ) * 180.0 / Math.PI);
            targetPitch = 0.0F;
        }
        p.rotationYaw = approach(p.rotationYaw, targetYaw, MAX_TURN_PER_TICK);
        p.rotationPitch = MathHelper
            .clamp_float(p.rotationPitch + clampDelta(targetPitch - p.rotationPitch, MAX_TURN_PER_TICK), -90.0F, 90.0F);
        p.rotationYawHead = p.rotationYaw;

        float forward = 0.0F;
        float strafe = 0.0F;
        if (moving) {
            // Decompose the wanted world direction onto the body axes, so the bot can walk one way while it is
            // still turning or looking another.
            double rad = p.rotationYaw * Math.PI / 180.0;
            double sin = Math.sin(rad);
            double cos = Math.cos(rad);
            forward = (float) (dirX * -sin + dirZ * cos);
            strafe = (float) (dirX * cos + dirZ * sin);
            if (sneak) {
                forward *= 0.3F;
                strafe *= 0.3F;
            }
        }
        p.moveForward = forward;
        p.moveStrafing = strafe;
        p.setJumping(jump || !sink && sinking(p));
        // The flight a player may start by itself (creative mode, and whatever grants it in survival) is steered by
        // the client: the game then moves the body by this speed and lets it hover.
        if (p.capabilities.isFlying) {
            if (sneak) p.motionY -= FLY_LIFT;
            if (jump) p.motionY += FLY_LIFT;
        }
        if (p.isSneaking() != sneak) p.setSneaking(sneak);
        // The conditions a client holds its own player to: moving forward, not against a wall, fed, able to see, not
        // using an item, not in water. The flag is what makes the server move the body faster and what other players'
        // clients show as running.
        boolean run = sprint && !sneak
            && forward >= SPRINT_FORWARD
            && !p.isCollidedHorizontally
            && !p.isInWater()
            && !p.isUsingItem()
            && !p.capabilities.isFlying
            && canSprint(p);
        if (p.isSprinting() != run) p.setSprinting(run);
    }

    /**
     * In a liquid with nothing to stand on, or standing with the head under: where a body left alone goes down or
     * runs out of air.
     */
    private static boolean sinking(EntityPlayerMP p) {
        if (p.capabilities.isFlying || !(p.isInWater() || p.handleLavaMovement())) return false;
        return !p.onGround || p.isInsideOfMaterial(Material.water) || p.isInsideOfMaterial(Material.lava);
    }

    /** Snaps the view to a point immediately, for actions whose result depends on where the player looks. */
    public static void face(EntityPlayerMP p, double x, double y, double z) {
        float[] yp = angles(p, x, y, z);
        p.rotationYaw = yp[0];
        p.rotationPitch = yp[1];
        p.rotationYawHead = yp[0];
    }

    private static float[] angles(EntityPlayerMP p, double x, double y, double z) {
        double dx = x - p.posX;
        double dy = y - (p.posY + p.getEyeHeight());
        double dz = z - p.posZ;
        double horiz = Math.sqrt(dx * dx + dz * dz);
        float yaw = horiz < 1.0e-4 ? p.rotationYaw : (float) (Math.atan2(-dx, dz) * 180.0 / Math.PI);
        float pitch = (float) (-Math.atan2(dy, horiz) * 180.0 / Math.PI);
        return new float[] { yaw, pitch };
    }

    private static float approach(float current, float target, float maxStep) {
        float delta = MathHelper.wrapAngleTo180_float(target - current);
        return current + clampDelta(delta, maxStep);
    }

    private static float clampDelta(float delta, float maxStep) {
        return delta > maxStep ? maxStep : (delta < -maxStep ? -maxStep : delta);
    }

    /** Whether the body could run if it went forward on land: fed enough and able to see. */
    public boolean canSprint(EntityPlayerMP p) {
        return !p.isPotionActive(Potion.blindness) && p.getFoodStats()
            .getFoodLevel() > SPRINT_MIN_FOOD;
    }

    /**
     * Whether a step this long along a direction would take the body off everything it stands on: nothing would be
     * under its feet where the step ends.
     */
    public boolean leavesFloor(EntityPlayerMP p, double ux, double uz, double step) {
        return leavesFloor(p, ux, uz, step, 0.06);
    }

    /** The same, counting as floor whatever the body would come to stand on within this far down. */
    public boolean leavesFloor(EntityPlayerMP p, double ux, double uz, double step, double down) {
        return p.worldObj.getCollidingBoundingBoxes(p, p.boundingBox.getOffsetBoundingBox(ux * step, -down, uz * step))
            .isEmpty();
    }

    /**
     * Whether a step this long along a direction would leave nothing right under the feet: only what the soles would
     * rest on counts, not what the body would touch beside it or above.
     */
    public boolean leavesFooting(EntityPlayerMP p, double ux, double uz, double step) {
        AxisAlignedBB b = p.boundingBox;
        double dx = ux * step, dz = uz * step;
        AxisAlignedBB soles = AxisAlignedBB
            .getBoundingBox(b.minX + dx, b.minY - 0.06, b.minZ + dz, b.maxX + dx, b.minY, b.maxZ + dz);
        return p.worldObj.getCollidingBoundingBoxes(p, soles)
            .isEmpty();
    }

    /** How fast the body walks against a player with nothing acting on them; a run is on top of this. */
    public double pace(EntityPlayerMP p) {
        return p.getEntityAttribute(net.minecraft.entity.SharedMonsterAttributes.movementSpeed)
            .getAttributeValue() / (p.isSprinting() ? 0.13 : 0.1);
    }
}
