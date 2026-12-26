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
}
