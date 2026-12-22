package alu.aiplayer.brain;

/**
 * How long to wait before starting a brain again after it ended by itself: 2, 4, 8 … seconds, at most 300. A run
 * that lasted a minute starts the series over, so a brain that crashes once a day restarts at once while one that
 * cannot start at all is tried less and less often.
 */
public final class Backoff {

    public interface Clock {

        long millis();
    }

    public static final long FIRST_DELAY_MS = 2_000L;
    public static final long MAX_DELAY_MS = 300_000L;
    public static final long STABLE_UPTIME_MS = 60_000L;

    private final Clock clock;
    private long startedAt;
    private int step;
    private int fastFailures;

    public Backoff() {
        this(System::currentTimeMillis);
    }

    public Backoff(Clock clock) {
        this.clock = clock;
        this.startedAt = clock.millis();
    }

    /** The process has just been started. */
    public synchronized void started() {
        startedAt = clock.millis();
    }

    /**
     * The process has just ended without being asked to. Returns the milliseconds to wait before the next start.
     */
    public synchronized long failed() {
        if (clock.millis() - startedAt >= STABLE_UPTIME_MS) {
            step = 0;
            fastFailures = 0;
        } else {
            fastFailures++;
        }
        long delay = step >= 8 ? MAX_DELAY_MS : Math.min(MAX_DELAY_MS, FIRST_DELAY_MS << step);
        step++;
        return delay;
    }

    /** How many times in a row the process ended before it had run for a minute. */
    public synchronized int fastFailures() {
        return fastFailures;
    }

    /** Forget the past failures, as when someone starts the brain by hand. */
    public synchronized void reset() {
        step = 0;
        fastFailures = 0;
        startedAt = clock.millis();
    }
}
