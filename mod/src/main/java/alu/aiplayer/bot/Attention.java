package alu.aiplayer.bot;

/**
 * Whom a bot turns to while they talk, and how far. With nothing else to do the bot turns its whole view to them and
 * turns back afterwards; while a task has its eyes, only the head turns, part of the way. Free of the game's classes:
 * angles are the game's degrees, time is the bot's own ticks.
 */
public final class Attention {

    /** How long a bot keeps looking at someone who spoke. */
    public static final int HEARD_TICKS = 240;
    /** How long it keeps looking at whom it spoke to. */
    public static final int SPOKE_TICKS = 100;
    /** How long after someone spoke the bot's own public chat still counts as said to them. */
    public static final int PARTNER_TICKS = 1200;
    /** How long the view stays where a tool put it before a speaker may have all of it again. */
    public static final int OWN_VIEW_TICKS = 100;
    /** The farthest speaker a bot turns to, in blocks. */
    public static final double RANGE = 32.0;
    /** How far the head turns from the body's facing while a task has the eyes. */
    public static final float GLANCE_MAX = 60.0F;
    public static final float HEAD_TURN_PER_TICK = 15.0F;

    private String who;
    private long until;
    private String partner;
    private long partnerUntil;
    private long ownViewUntil;

    private float head;

    private boolean turned;
    private float homeYaw;
    private float homePitch;
    private float leftYaw;
    private float leftPitch;

    /** Someone spoke where this bot hears it, or whispered to it. */
    public void heard(String from, long now) {
        who = from;
        until = now + HEARD_TICKS;
        partner = from;
        partnerUntil = now + PARTNER_TICKS;
    }

    /** The bot whispered to someone. */
    public void spokeTo(String to, long now) {
        until = Math.max(to.equals(who) ? until : 0, now + SPOKE_TICKS);
        who = to;
        partner = to;
        partnerUntil = now + PARTNER_TICKS;
    }

    /** The bot said something in public chat: said to whoever it last talked with, when that was not long ago. */
    public void spoke(long now) {
        if (partner == null || now >= partnerUntil) return;
        if (!partner.equals(who)) until = 0;
        who = partner;
        until = Math.max(until, now + SPOKE_TICKS);
    }

    /** The name of whom the bot would look at now, or null. */
    public String target(long now) {
        return who != null && now < until ? who : null;
    }

    /** A tool has just pointed the view somewhere, or is about to read it: speakers get the head only for a while. */
    public void ownView(long now) {
        ownViewUntil = now + OWN_VIEW_TICKS;
    }

    public boolean ownsView(long now) {
        return now < ownViewUntil;
    }

    // ---- the whole view, when nothing else needs it --------------------------------------------------------------

    /**
     * The bot is about to turn its view to a speaker. The view it had before is remembered once; a view somebody
     * else set since this class last saw it replaces what was remembered.
     */
    public void turning(float yaw, float pitch) {
        if (!turned || yaw != leftYaw || pitch != leftPitch) {
            homeYaw = yaw;
            homePitch = pitch;
        }
        turned = true;
    }

    /** What the view is at the end of a tick in which this class may have turned it. */
    public void left(float yaw, float pitch) {
        leftYaw = yaw;
        leftPitch = pitch;
    }

    /**
     * The view to turn back to, {yaw, pitch}, or null when there is none: the bot never turned, is back already, or
     * its view was set by somebody else in the meantime.
     */
    public float[] home(float yaw, float pitch) {
        if (!turned) return null;
        if (yaw != leftYaw || pitch != leftPitch || (near(yaw, homeYaw) && near(pitch, homePitch))) {
            turned = false;
            return null;
        }
        return new float[] { homeYaw, homePitch };
    }

    /** The view belongs to a task now; there is nothing to turn back to. */
    public void forgetHome() {
        turned = false;
    }

    // ---- the head alone -----------------------------------------------------------------------------------------

    /**
     * One tick of the head's turn, and where it is then, in degrees from the body's facing. toward is the direction
     * of the speaker the head may turn to, or null to bring it back to the front.
     */
    public float glance(float bodyYaw, Float toward) {
        float want = 0.0F;
        if (toward != null) want = clamp(wrap(toward - bodyYaw), GLANCE_MAX);
        head += clamp(want - head, HEAD_TURN_PER_TICK);
        return head;
    }

    public float head() {
        return head;
    }

    private static boolean near(float a, float b) {
        return Math.abs(wrap(a - b)) < 1.0F;
    }

    static float wrap(float degrees) {
        float d = degrees % 360.0F;
        if (d >= 180.0F) d -= 360.0F;
        if (d < -180.0F) d += 360.0F;
        return d;
    }

    private static float clamp(float v, float max) {
        return v > max ? max : (v < -max ? -max : v);
    }
}
