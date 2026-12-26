package alu.aiplayer.nav;

/**
 * How much of each game tick the route searches of all bots may take together, and each search's part of it.
 * One search alone gets the whole of it and is done soon; several at once share it, so that a squad planning
 * together costs a tick no more than one bot planning does. The part is the whole divided by how many searches
 * asked in the tick before.
 */
final class SearchPace {

    /** While the server keeps up: a fifth of a tick. */
    static final long EASY_NANOS = 10_000_000L;
    /** While its ticks run long (a mean over 30 ms). */
    static final long BUSY_NANOS = 4_000_000L;
    /** While it is behind (a mean over 45 ms): searches all but wait. */
    static final long BEHIND_NANOS = 1_000_000L;

    private long tick = Long.MIN_VALUE;
    private int asked, askedBefore = 1;
    private long whole, left;

    static long whole(long meanTickNanos) {
        return meanTickNanos > 45_000_000L ? BEHIND_NANOS : meanTickNanos > 30_000_000L ? BUSY_NANOS : EASY_NANOS;
    }

    /** The time one search may work for in this tick. A search that gets none still goes on by one cell. */
    long take(long tickNow, long meanTickNanos) {
        if (tickNow != tick) {
            tick = tickNow;
            askedBefore = Math.max(1, asked);
            asked = 0;
            whole = whole(meanTickNanos);
            left = whole;
        }
        asked++;
        long part = Math.min(whole / askedBefore, left);
        left -= part;
        return part;
    }
}
