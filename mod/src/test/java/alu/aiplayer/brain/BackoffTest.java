package alu.aiplayer.brain;

import static org.junit.jupiter.api.Assertions.assertEquals;

import org.junit.jupiter.api.Test;

class BackoffTest {

    private long now = 1_000_000L;

    /** A run of the given length that then fails; returns the wait before the next start. */
    private long run(Backoff b, long uptimeMs) {
        b.started();
        now += uptimeMs;
        long delay = b.failed();
        now += delay;
        return delay;
    }

    @Test
    void doublesFromTwoSecondsUpToFiveMinutes() {
        Backoff b = new Backoff(() -> now);
        long[] expected = { 2_000, 4_000, 8_000, 16_000, 32_000, 64_000, 128_000, 256_000, 300_000, 300_000 };
        for (int i = 0; i < expected.length; i++) {
            assertEquals(expected[i], run(b, 500), "failure " + (i + 1));
            assertEquals(i + 1, b.fastFailures());
        }
        for (int i = 0; i < 100; i++) assertEquals(300_000, run(b, 500));
    }

    @Test
    void aMinuteOfUptimeStartsTheSeriesOver() {
        Backoff b = new Backoff(() -> now);
        assertEquals(2_000, run(b, 10));
        assertEquals(4_000, run(b, 59_999));
        assertEquals(2, b.fastFailures());
        assertEquals(2_000, run(b, 60_000));
        assertEquals(0, b.fastFailures());
        assertEquals(4_000, run(b, 10));
        assertEquals(1, b.fastFailures());
    }

    @Test
    void resetForgetsTheFailures() {
        Backoff b = new Backoff(() -> now);
        run(b, 1);
        run(b, 1);
        run(b, 1);
        b.reset();
        assertEquals(0, b.fastFailures());
        assertEquals(2_000, run(b, 1));
    }
}
