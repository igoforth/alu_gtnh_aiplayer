package alu.aiplayer.nav;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import org.junit.jupiter.api.Test;

class SearchPaceTest {

    private static final long EASY = 10_000_000L;

    @Test
    void oneSearchAloneGetsAllOfATicksSearchTime() {
        SearchPace pace = new SearchPace();
        for (int tick = 0; tick < 5; tick++) assertEquals(SearchPace.EASY_NANOS, pace.take(tick, EASY));
    }

    @Test
    void severalSearchesShareItAndTogetherTakeNoMoreThanOneWould() {
        SearchPace pace = new SearchPace();
        // The first tick they are counted; from the second each gets its part.
        for (int bot = 0; bot < 4; bot++) pace.take(0, EASY);
        long together = 0;
        for (int bot = 0; bot < 4; bot++) {
            long part = pace.take(1, EASY);
            assertEquals(SearchPace.EASY_NANOS / 4, part);
            together += part;
        }
        assertEquals(SearchPace.EASY_NANOS, together);
        // One more joins: the tick it joins nothing is left for it, the tick after all five share.
        long all = 0;
        for (int bot = 0; bot < 5; bot++) all += pace.take(2, EASY);
        assertEquals(SearchPace.EASY_NANOS, all);
        assertEquals(SearchPace.EASY_NANOS / 5, pace.take(3, EASY));
    }

    @Test
    void aServerWhoseTicksRunLongGivesSearchesLess() {
        assertEquals(SearchPace.EASY_NANOS, SearchPace.whole(11_000_000L));
        assertEquals(SearchPace.BUSY_NANOS, SearchPace.whole(35_000_000L));
        assertEquals(SearchPace.BEHIND_NANOS, SearchPace.whole(60_000_000L));
        assertTrue(new SearchPace().take(0, 60_000_000L) <= SearchPace.BEHIND_NANOS);
    }
}
