package alu.aiplayer.bot;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.util.Arrays;
import java.util.Collections;
import java.util.List;

import org.junit.jupiter.api.Test;

import alu.aiplayer.bot.Odds.Foe;
import alu.aiplayer.bot.Odds.Stance;

class OddsTest {

    private static final Foe ZOMBIE = new Foe(20, 2, 3, 20);

    @Test
    void anIronSwordBeatsOneZombieAndAFistDoesNot() {
        List<Foe> one = Collections.singletonList(ZOMBIE);
        // 7 a hit, 6.44 after its armor: four hits, 40 ticks. It needs 20 / (3 / 20) = 133 ticks.
        assertEquals(40, Odds.ticksToKill(one, 7), 1e-9);
        assertEquals(133.3, Odds.ticksToDie(one, 20), 0.1);
        assertTrue(Odds.margin(one, 20, 7) >= Odds.FIGHT);
        // A fist: 22 hits, 220 ticks.
        assertTrue(Odds.margin(one, 20, 1) < Odds.HOLD);
    }

    @Test
    void aPackIsWeighedTogether() {
        List<Foe> pack = Arrays.asList(ZOMBIE, ZOMBIE, ZOMBIE, ZOMBIE);
        // 160 ticks to kill four, 33 to die to four.
        assertTrue(Odds.margin(pack, 20, 7) < Odds.HOLD);
    }

    @Test
    void whatCannotHurtTheBotIsAlwaysAFightAndWhatItCannotHurtNever() {
        assertTrue(Double.isInfinite(Odds.margin(Collections.singletonList(new Foe(10, 0, 0, 20)), 20, 1)));
        assertEquals(0, Odds.margin(Collections.singletonList(new Foe(10, 25, 3, 20)), 20, 7), 1e-9);
        assertTrue(Double.isInfinite(Odds.margin(Collections.<Foe>emptyList(), 20, 1)));
    }

    @Test
    void aFightIsTakenAtOneMarginAndKeptDownToAnother() {
        assertEquals(Stance.EVADE, Odds.next(Stance.CALM, 0, 1.2, 20, false, true, false));
        assertEquals(Stance.FIGHT, Odds.next(Stance.CALM, 0, 1.5, 20, false, true, false));
        assertEquals(Stance.FIGHT, Odds.next(Stance.FIGHT, 100, 1.2, 20, false, true, false));
        assertEquals(Stance.EVADE, Odds.next(Stance.FIGHT, 100, 0.9, 20, false, true, false));
    }

    @Test
    void lowHealthTurnsTheBotAtOnceAndItComesBackOnlyRecovered() {
        assertEquals(Stance.EVADE, Odds.next(Stance.FIGHT, 1, 5, 8, false, true, false));
        assertTrue(Odds.low(8, false));
        assertTrue(Odds.low(12, true));
        assertFalse(Odds.low(14, true));
        assertEquals(Stance.EVADE, Odds.next(Stance.EVADE, 100, 5, 12, true, true, false));
        assertEquals(Stance.FIGHT, Odds.next(Stance.EVADE, 100, 5, 14, true, true, false));
    }

    @Test
    void aStanceIsKeptForAWhile() {
        assertEquals(Stance.FIGHT, Odds.next(Stance.FIGHT, 5, 0.9, 20, false, true, false));
        assertEquals(Stance.EVADE, Odds.next(Stance.EVADE, 5, 5, 20, false, true, false));
    }

    @Test
    void withNoWayOutTheBotFightsWhateverTheOdds() {
        assertEquals(Stance.CORNERED, Odds.next(Stance.EVADE, 100, 0.1, 4, true, true, true));
        assertEquals(Stance.CORNERED, Odds.next(Stance.CORNERED, 50, 0.1, 4, true, true, false));
        assertEquals(Stance.EVADE, Odds.next(Stance.CORNERED, Odds.CORNERED_TICKS, 0.1, 4, true, true, false));
    }

    @Test
    void whatCannotBeReachedIsNotFought() {
        assertEquals(Stance.EVADE, Odds.next(Stance.CALM, 0, 9, 20, false, false, false));
    }

    @Test
    void squadAlliesTurnALosingPackFightIntoAWinnableOneRespectingHurtImmunity() {
        Odds.Fighter solo = new Odds.Fighter(20, Odds.Armament.melee(7));
        List<Foe> fourZombies = Arrays.asList(ZOMBIE, ZOMBIE, ZOMBIE, ZOMBIE);

        // Solo loses 1v4 (margin < 1.0), matching classic margin()
        Odds.Weighing soloW = Odds.weigh(solo, Collections.<Odds.Fighter>emptyList(), fourZombies);
        assertEquals(160, soloW.killTicks, 1e-9);
        assertEquals(Odds.ticksToDie(fourZombies, 20), soloW.dieTicks, 1e-9);
        assertTrue(soloW.margin < Odds.HOLD);

        // With two healthy squad-mates (3v4), bots spread across separate zombies and outlast the pack > 1.5x
        List<Odds.Fighter> twoMates = Arrays.asList(
            new Odds.Fighter(20, Odds.Armament.melee(7)),
            new Odds.Fighter(20, Odds.Armament.melee(7)));
        Odds.Weighing squadW = Odds.weigh(solo, twoMates, fourZombies);
        assertEquals(80, squadW.killTicks, 1e-9);
        assertTrue(squadW.margin >= Odds.FIGHT);

        // Against ONE zombie, 4 melee bots cannot bypass MC 1.7.10's 10-tick single-entity hurt immunity
        List<Odds.Fighter> threeMates = Arrays.asList(
            new Odds.Fighter(20, Odds.Armament.melee(7)),
            new Odds.Fighter(20, Odds.Armament.melee(7)),
            new Odds.Fighter(20, Odds.Armament.melee(7)));
        Odds.Weighing dogpile = Odds.weigh(solo, threeMates, Collections.singletonList(ZOMBIE));
        assertEquals(40, dogpile.killTicks, 1e-9);

        // Two slower-cadence archers (every 22 ticks) DO stagger shots within the 10-tick i-frame cap on a single target
        Odds.Fighter archer = new Odds.Fighter(20, new Odds.Armament(1, 8, 22, 20, 64, 18));
        Foe tough = new Foe(40, 0, 3, 20, 12, false, true);
        Odds.Weighing oneArcher = Odds.weigh(archer, Collections.<Odds.Fighter>emptyList(), Collections.singletonList(tough));
        Odds.Weighing twoArchers = Odds.weigh(archer, Collections.singletonList(archer), Collections.singletonList(tough));
        assertTrue(twoArchers.killTicks < oneArcher.killTicks * 0.7);
    }

    @Test
    void rangedWeaponCountsPreContactWindowAndFallsBackToMeleeWhenAmmoRunsOut() {
        Foe distantWalker = new Foe(24, 0, 6, 20, 14.0, false, true);
        // Unarmed save for 1 bolt (14 dmg) + fist (1 dmg) vs unlimited bolts
        Odds.Fighter oneBoltAndSword = new Odds.Fighter(20, new Odds.Armament(6, 14, 24, 0, 1, 18));
        Odds.Fighter oneBoltAndFist = new Odds.Fighter(20, new Odds.Armament(1, 14, 24, 0, 1, 18));

        Odds.Weighing withSwordBackup = Odds.weigh(oneBoltAndSword, Collections.<Odds.Fighter>emptyList(), Collections.singletonList(distantWalker));
        Odds.Weighing withFistBackup = Odds.weigh(oneBoltAndFist, Collections.<Odds.Fighter>emptyList(), Collections.singletonList(distantWalker));
        assertTrue(withSwordBackup.killTicks < withFistBackup.killTicks);
        // Pre-contact walk time adds survival margin beyond immediate contact
        assertTrue(withSwordBackup.dieTicks > 20.0 / (6.0 / 20.0));
    }

    @Test
    void targetSelectionSpreadsSquadBotsAcrossUnengagedFoes() {
        double[] distSq = { 4.0, 5.0 };
        boolean[] inMelee = { true, true };
        boolean[] inShot = { false, false };
        // Foe 0 is slightly closer, but an ally is already hitting Foe 0: pick unengaged Foe 1
        assertEquals(1, Odds.pickTarget(distSq, inMelee, inShot, new int[] { 1, 0 }, false));
        // When nobody is on Foe 0, pick closer Foe 0
        assertEquals(0, Odds.pickTarget(distSq, inMelee, inShot, new int[] { 0, 0 }, false));
    }
}
