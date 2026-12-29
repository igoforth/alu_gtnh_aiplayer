package alu.aiplayer.bot;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

/**
 * Whether a fight is one to take: how long the bot (and any squad-mates fighting beside it) would need to kill
 * everything in the fight, against how long those would need to kill the bot. Everything is counted from what can be
 * read off the bodies in the fight (health, armor, weapon cadence, ammo, distance, and MC 1.7.10 hurt immunity), so
 * creatures and weapons of any mod are weighed the same way.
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

    private static final int MAX_SIM_TICKS = 1200;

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
        /** Current distance in blocks from the bot weighing the fight; 0 when already in melee reach. */
        public final double distance;
        /** Whether this foe attacks from range rather than walking into melee reach first. */
        public final boolean shoots;
        /** Whether this foe is targeting this bot directly (rather than an ally or unassigned). */
        public final boolean onMe;

        public Foe(double health, double armor, double hit, int every) {
            this(health, armor, hit, every, 0.0, false, true);
        }

        public Foe(double health, double armor, double hit, int every, double distance, boolean shoots, boolean onMe) {
            this.health = health;
            this.armor = armor;
            this.hit = hit;
            this.every = Math.max(1, every);
            this.distance = Math.max(0.0, distance);
            this.shoots = shoots;
            this.onMe = onMe;
        }
    }

    /** A bot's melee and optional ranged offensive capability. */
    public static final class Armament {

        public final double meleeHit;
        public final double rangedHit;
        public final int rangedEvery;
        public final int rangedFirstTicks;
        public final int rangedAmmo;
        public final double rangedMaxRange;

        public Armament(double meleeHit, double rangedHit, int rangedEvery, int rangedFirstTicks, int rangedAmmo,
            double rangedMaxRange) {
            this.meleeHit = Math.max(0.0, meleeHit);
            this.rangedHit = Math.max(0.0, rangedHit);
            this.rangedEvery = Math.max(HIT_TICKS, rangedEvery);
            this.rangedFirstTicks = Math.max(0, rangedFirstTicks);
            this.rangedAmmo = Math.max(0, rangedAmmo);
            this.rangedMaxRange = Math.max(0.0, rangedMaxRange);
        }

        public static Armament melee(double meleeHit) {
            return new Armament(meleeHit, 0.0, HIT_TICKS, 0, 0, 0.0);
        }

        public boolean hasRanged() {
            return rangedAmmo > 0 && rangedHit > 0.0;
        }
    }

    /** One friendly bot participating in the fight. */
    public static final class Fighter {

        public final double health;
        public final Armament armament;

        public Fighter(double health, Armament armament) {
            this.health = Math.max(0.0, health);
            this.armament = armament;
        }
    }

    /** Combined squad + weapon evaluation of a fight. */
    public static final class Weighing {

        public final double killTicks;
        public final double dieTicks;
        public final double margin;
        public final boolean prefersRanged;

        Weighing(double killTicks, double dieTicks, double margin, boolean prefersRanged) {
            this.killTicks = killTicks;
            this.dieTicks = dieTicks;
            this.margin = margin;
            this.prefersRanged = prefersRanged;
        }
    }

    /** Ticks the bot needs to kill all of them, one after another, with hits of this size. */
    public static double ticksToKill(List<Foe> foes, double myHit) {
        double ticks = 0;
        for (Foe f : foes) {
            double lands = myHit * armorFactor(f.armor);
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

    /**
     * Weighs a fight for {@code self} alongside {@code allies} (other nearby online bots able to fight; never human
     * players), accounting for ranged weapons, finite ammunition falling back to melee, pre-contact ranged distance,
     * target spreading across multiple foes, and MC 1.7.10's 10-tick per-entity hurt-immunity cap.
     */
    public static Weighing weigh(Fighter self, List<Fighter> allies, List<Foe> foes) {
        List<Fighter> squad = allies == null ? Collections.<Fighter>emptyList() : allies;
        boolean prefersRanged = prefersRanged(self.armament, foes);
        if (foes.isEmpty()) return new Weighing(0.0, Double.POSITIVE_INFINITY, Double.POSITIVE_INFINITY, prefersRanged);
        return simulateEngagement(self, squad, foes, prefersRanged);
    }

    private static boolean prefersRanged(Armament a, List<Foe> foes) {
        if (!a.hasRanged()) return false;
        double rangedDps = a.rangedHit / a.rangedEvery;
        double meleeDps = a.meleeHit / HIT_TICKS;
        if (foes.isEmpty()) return rangedDps >= meleeDps;
        double nearest = Double.MAX_VALUE;
        for (Foe f : foes) nearest = Math.min(nearest, f.distance);
        if (nearest > Arsenal.CLOSE_MELEE_RANGE) return true;
        return rangedDps > meleeDps * 1.1;
    }

    private static Weighing simulateEngagement(Fighter self, List<Fighter> allies, List<Foe> foes,
        boolean prefersRanged) {
        List<Fighter> team = new ArrayList<>(1 + allies.size());
        team.add(self);
        team.addAll(allies);

        boolean anyRanged = false;
        double maxRangedReach = 0.0;
        double poolHealth = self.health;
        for (int i = 0; i < team.size(); i++) {
            Fighter f = team.get(i);
            if (i > 0) poolHealth += f.health;
            if (f.armament.hasRanged()) {
                anyRanged = true;
                maxRangedReach = Math.max(maxRangedReach, f.armament.rangedMaxRange);
            }
        }

        int n = foes.size();
        double[] hp = new double[n];
        double[] armorMul = new double[n];
        double[] dist = new double[n];
        double[] foeDps = new double[n];
        double[] contactAt = new double[n];
        int[] iframeUntil = new int[n];
        int alive = 0;
        double initialTotalDps = 0.0;
        double focusedOnMeDps = 0.0;

        for (int j = 0; j < n; j++) {
            Foe f = foes.get(j);
            hp[j] = f.health;
            armorMul[j] = armorFactor(f.armor);
            dist[j] = f.distance;
            foeDps[j] = f.hit > 0 ? f.hit / f.every : 0.0;
            initialTotalDps += foeDps[j];
            if (!f.shoots && anyRanged && f.distance > 2.5 && f.distance <= maxRangedReach + 6.0) {
                contactAt[j] = Math.min(60.0, Math.max(0.0, (f.distance - 2.0) * 4.0));
            }
            if (f.onMe && contactAt[j] == 0.0) focusedOnMeDps += foeDps[j];
            if (hp[j] > 0) {
                if (armorMul[j] <= 0) {
                    double die = initialTotalDps <= 0 ? Double.POSITIVE_INFINITY : poolHealth / initialTotalDps;
                    return new Weighing(Double.POSITIVE_INFINITY, die, 0.0, prefersRanged);
                }
                alive++;
            }
        }
        if (alive == 0) return new Weighing(0.0, Double.POSITIVE_INFINITY, Double.POSITIVE_INFINITY, prefersRanged);

        // Guard against immediate lethal burst on this bot (under COMMIT_TICKS) before squad-mates can share aggro.
        double personalBurst = focusedOnMeDps > 0 ? self.health / focusedOnMeDps : Double.POSITIVE_INFINITY;

        int k = team.size();
        int[] ammo = new int[k];
        int[] nextReady = new int[k];
        boolean anyDamage = false;

        double minDist = Double.MAX_VALUE;
        for (Foe f : foes) minDist = Math.min(minDist, f.distance);
        int meleeWalkTicks = minDist <= 2.5 ? 0 : (int) Math.min(80, Math.round((minDist - 2.0) * 3.5));

        for (int i = 0; i < k; i++) {
            Armament a = team.get(i).armament;
            ammo[i] = a.rangedAmmo;
            if (a.meleeHit > 0 || (a.hasRanged() && a.rangedHit > 0)) anyDamage = true;
            if (a.hasRanged() && (minDist > Arsenal.CLOSE_MELEE_RANGE || a.rangedHit / a.rangedEvery > a.meleeHit / HIT_TICKS)) {
                nextReady[i] = Math.max(HIT_TICKS, a.rangedFirstTicks);
            } else {
                nextReady[i] = meleeWalkTicks + HIT_TICKS;
            }
        }
        if (!anyDamage) {
            double die = initialTotalDps <= 0 ? Double.POSITIVE_INFINITY : poolHealth / initialTotalDps;
            return new Weighing(Double.POSITIVE_INFINITY, die, 0.0, prefersRanged);
        }

        double damageTaken = 0.0;
        Double diedAt = null;
        double killTicks = Double.NaN;

        for (int t = 1; t <= MAX_SIM_TICKS; t++) {
            // Foes alive during tick (t-1 .. t) deal their DPS once they have closed into attack range.
            double tickDps = 0.0;
            for (int j = 0; j < n; j++) {
                if (hp[j] > 0 && (t - 1) >= contactAt[j]) tickDps += foeDps[j];
            }
            if (diedAt == null && tickDps > 0) {
                if (damageTaken + tickDps >= poolHealth) {
                    diedAt = (t - 1) + (poolHealth - damageTaken) / tickDps;
                }
            }
            damageTaken += tickDps;

            for (int i = 0; i < k; i++) {
                if (t < nextReady[i]) continue;
                Armament a = team.get(i).armament;

                int target = -1;
                double bestHp = Double.MAX_VALUE;
                for (int j = 0; j < n; j++) {
                    if (hp[j] <= 0 || t < iframeUntil[j]) continue;
                    if (hp[j] < bestHp) {
                        bestHp = hp[j];
                        target = j;
                    }
                }
                if (target < 0) continue;

                double effDist = Math.max(0.0, dist[target] - t * 0.25);
                boolean useRanged = ammo[i] > 0 && a.rangedHit > 0
                    && (effDist > Arsenal.CLOSE_MELEE_RANGE || a.rangedHit / a.rangedEvery > a.meleeHit / HIT_TICKS);

                if (!useRanged && t < meleeWalkTicks + HIT_TICKS) {
                    nextReady[i] = meleeWalkTicks + HIT_TICKS;
                    continue;
                }

                double rawHit = useRanged ? a.rangedHit : a.meleeHit;
                if (rawHit <= 0) {
                    nextReady[i] = MAX_SIM_TICKS + 1;
                    continue;
                }
                if (useRanged && ammo[i] < Integer.MAX_VALUE) ammo[i]--;

                double lands = rawHit * armorMul[target];
                hp[target] -= lands;
                iframeUntil[target] = t + HIT_TICKS;
                nextReady[i] = t + (useRanged ? a.rangedEvery : HIT_TICKS);

                if (hp[target] <= 0) {
                    alive--;
                    if (alive == 0) {
                        killTicks = t;
                        break;
                    }
                }
            }
            if (!Double.isNaN(killTicks)) break;
        }

        if (Double.isNaN(killTicks)) {
            double remainingEffectiveHp = 0.0;
            double remainingDps = 0.0;
            for (int j = 0; j < n; j++) {
                if (hp[j] > 0) {
                    remainingEffectiveHp += hp[j] / armorMul[j];
                    remainingDps += foeDps[j];
                }
            }
            double teamRawDps = 0.0;
            double bestSingleHit = 0.0;
            for (int i = 0; i < k; i++) {
                Armament a = team.get(i).armament;
                boolean stillRanged = ammo[i] > 20 && a.rangedHit / a.rangedEvery > a.meleeHit / HIT_TICKS;
                double hit = stillRanged ? a.rangedHit : a.meleeHit;
                int every = stillRanged ? a.rangedEvery : HIT_TICKS;
                teamRawDps += hit / every;
                bestSingleHit = Math.max(bestSingleHit, hit);
            }
            double iFrameCapDps = (alive * bestSingleHit) / HIT_TICKS;
            double effDps = Math.min(teamRawDps, iFrameCapDps);
            if (effDps <= 0) {
                double die = diedAt != null ? diedAt : (remainingDps <= 0 ? Double.POSITIVE_INFINITY : MAX_SIM_TICKS + (poolHealth - damageTaken) / remainingDps);
                return new Weighing(Double.POSITIVE_INFINITY, die, 0.0, prefersRanged);
            }
            double extraTicks = Math.ceil(remainingEffectiveHp / effDps);
            if (diedAt == null && remainingDps > 0 && damageTaken + remainingDps * extraTicks >= poolHealth) {
                diedAt = MAX_SIM_TICKS + (poolHealth - damageTaken) / remainingDps;
            }
            damageTaken += remainingDps * extraTicks;
            killTicks = MAX_SIM_TICKS + extraTicks;
        }

        double dieTicks;
        if (personalBurst < COMMIT_TICKS) {
            dieTicks = personalBurst;
        } else if (diedAt != null) {
            dieTicks = diedAt;
        } else if (damageTaken <= 0.0) {
            dieTicks = Double.POSITIVE_INFINITY;
        } else {
            // Squad survived the whole fight: effective time-to-die scales by (poolHealth / damageTaken) * killTicks.
            dieTicks = killTicks * (poolHealth / damageTaken);
        }

        double m = Double.isInfinite(dieTicks) ? Double.POSITIVE_INFINITY
            : (Double.isInfinite(killTicks) || killTicks <= 0 ? 0.0 : dieTicks / killTicks);
        return new Weighing(killTicks, dieTicks, m, prefersRanged);
    }

    /**
     * Picks which foe index {@code (0..count-1)} this bot should engage next, spreading squad bots across distinct
     * foes so multiple bots do not waste hits into one entity's 10-tick hurt-immunity window.
     */
    public static int pickTarget(double[] distanceSq, boolean[] inMeleeReach, boolean[] inRangedShot,
        int[] alliesTargeting, boolean useRanged) {
        int best = -1;
        double least = Double.MAX_VALUE;
        for (int i = 0; i < distanceSq.length; i++) {
            double d2 = distanceSq[i];
            if (Double.isNaN(d2) || Double.isInfinite(d2)) continue;
            double reachPenalty;
            if (!useRanged && inMeleeReach[i]) {
                reachPenalty = 0.0;
            } else if (useRanged && inRangedShot != null && inRangedShot[i]) {
                reachPenalty = 12.0;
            } else if (inMeleeReach[i]) {
                reachPenalty = 0.0;
            } else {
                reachPenalty = 10000.0;
            }
            int crowd = alliesTargeting == null ? 0 : Math.max(0, alliesTargeting[i]);
            double score = d2 + reachPenalty + crowd * 64.0;
            if (score < least) {
                least = score;
                best = i;
            }
        }
        return best;
    }

    private static double armorFactor(double armor) {
        return (25.0 - Math.max(0.0, Math.min(25.0, armor))) / 25.0;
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
    public static Stance next(Stance now, int held, double margin, float health, boolean wasLow, boolean reachable,
        boolean noWayOut) {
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
