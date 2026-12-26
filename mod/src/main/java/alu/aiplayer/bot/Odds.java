package alu.aiplayer.bot;

import java.util.List;

/**
 * Whether a fight is one to take: how long the bot would need to kill everything that is after it, against how long
 * those would need to kill the bot. Everything is counted from what can be read off the bodies in the fight (health,
 * armor, what a hit takes), so a creature of any mod is weighed the same way.
 */
public final class Odds {

    private Odds() {}

    /** A stance is taken up at this margin or better, and kept down to {@link #HOLD}. */
    public static final double FIGHT = 1.5;
    public static final double HOLD = 1.0;
    /** At this health or less the bot gets away, whatever the margin, and it comes back at {@link #RECOVERED}. */
    public static final float LOW = 8.0F;
    public static final float RECOVERED = 14.0F;
    /** The game counts one full hit on a body every this many ticks, however fast the clicks come. */
    public static final int HIT_TICKS = 10;
    /** A stance is kept at least this long, so that a margin near a threshold does not turn the bot back and forth. */
    public static final int COMMIT_TICKS = 20;
    /** With nowhere to go the bot fights for this long before it looks for a way out again. */
    public static final int CORNERED_TICKS = 100;

    /** One body on the other side. */
    public static final class Foe {

        /** Health left. */
        public final double health;
        /** Armor points, each taking 4% off a hit, as the game counts for a creature. */
        public final double armor;
        /** What one of its hits takes off the bot, after the bot's armor. */
        public final double hit;
        /** Ticks between two of its hits. */
        public final int every;

        public Foe(double health, double armor, double hit, int every) {
            this.health = health;
            this.armor = armor;
            this.hit = hit;
            this.every = Math.max(1, every);
        }
    }

    /** Ticks the bot needs to kill all of them, one after another, with hits of this size. */
    public static double ticksToKill(List<Foe> foes, double myHit) {
        double ticks = 0;
        for (Foe f : foes) {
            double lands = myHit * (25.0 - Math.max(0, Math.min(25, f.armor))) / 25.0;
            if (lands <= 0) return Double.POSITIVE_INFINITY;
            ticks += Math.ceil(f.health / lands) * HIT_TICKS;
        }
        return ticks;
    }

    /** Ticks all of them together need to kill the bot. */
    public static double ticksToDie(List<Foe> foes, double myHealth) {
        double perTick = 0;
        for (Foe f : foes) perTick += f.hit / f.every;
        return perTick <= 0 ? Double.POSITIVE_INFINITY : myHealth / perTick;
    }

    /**
     * How many times over the bot outlasts them: above 1 it kills them before they kill it. Infinite when nothing
     * of theirs hurts it, 0 when nothing of its own hurts them.
     */
    public static double margin(List<Foe> foes, double myHealth, double myHit) {
        if (foes.isEmpty()) return Double.POSITIVE_INFINITY;
        double kill = ticksToKill(foes, myHit), die = ticksToDie(foes, myHealth);
        if (Double.isInfinite(die)) return Double.POSITIVE_INFINITY;
        if (Double.isInfinite(kill)) return 0;
        return die / kill;
    }

    public enum Stance {
        CALM,
        FIGHT,
        EVADE,
        CORNERED
    }

    /**
     * The stance to be in next.
     *
     * @param now       the stance now
     * @param held      ticks it has been held
     * @param margin    {@link #margin}
     * @param health    the bot's health
     * @param wasLow    whether the bot got away for its health and has not recovered since
     * @param reachable whether the bot can get at what is hurting it
     * @param noWayOut  whether getting away has just been found impossible
     */
    public static Stance next(Stance now, int held, double margin, float health, boolean wasLow, boolean reachable, boolean noWayOut) {
        if (now == Stance.CORNERED && held < CORNERED_TICKS) return Stance.CORNERED;
        boolean low = health <= LOW || wasLow && health < RECOVERED;
        boolean fight = !low && reachable && margin >= (now == Stance.FIGHT ? HOLD : FIGHT);
        if (fight) return now == Stance.EVADE && held < COMMIT_TICKS ? Stance.EVADE : Stance.FIGHT;
        if (noWayOut) return Stance.CORNERED;
        // Low health turns the bot at once; a margin that slipped waits out the time a stance is kept.
        if (now == Stance.FIGHT && !low && held < COMMIT_TICKS) return Stance.FIGHT;
        return Stance.EVADE;
    }

    /** Whether health counts as low for {@link #next}: it stays so, once low, until recovered. */
    public static boolean low(float health, boolean wasLow) {
        return health <= LOW || wasLow && health < RECOVERED;
    }
}
