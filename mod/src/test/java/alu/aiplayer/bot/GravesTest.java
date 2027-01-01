package alu.aiplayer.bot;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import org.junit.jupiter.api.Test;

class GravesTest {

    @Test
    void deathWindowMatchesCurrentDeathAndRejectsOlderGraves() {
        long diedAt = 1_700_000_000_000L;
        assertTrue(Graves.matchesDeathWindow(diedAt, diedAt));
        assertTrue(Graves.matchesDeathWindow(diedAt + 40L, diedAt));
        assertTrue(Graves.matchesDeathWindow(diedAt - 500L, diedAt));
        // An unlooted grave from five minutes ago must not be mistaken for a new empty-handed death.
        assertFalse(Graves.matchesDeathWindow(diedAt - 300_000L, diedAt));
        // Hand-placed or legacy graves without a timestamp (-1 or 0) do not match the timestamp window.
        assertFalse(Graves.matchesDeathWindow(-1L, diedAt));
        assertFalse(Graves.matchesDeathWindow(0L, diedAt));
    }

    @Test
    void searchBoxClampsVoidAndCeilingDeathsLikeOpenBlocks() {
        assertEquals(6, Graves.clampY(-64, 6, 249));
        assertEquals(249, Graves.clampY(300, 6, 249));
        // Void death at y = -64 clamps to y = 6 and searches +-5 blocks (range 10), never below minY = 6.
        assertTrue(Graves.withinSearchBox(100, 6, 200, 100, -64, 200, 10, 6, 249));
        assertTrue(Graves.withinSearchBox(105, 11, 195, 100, -64, 200, 10, 6, 249));
        assertFalse(Graves.withinSearchBox(100, 5, 200, 100, -64, 200, 10, 6, 249));
        assertFalse(Graves.withinSearchBox(106, 6, 200, 100, -64, 200, 10, 6, 249));
    }
}
