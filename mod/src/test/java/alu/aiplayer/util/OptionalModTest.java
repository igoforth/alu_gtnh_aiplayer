package alu.aiplayer.util;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.util.concurrent.atomic.AtomicInteger;

import org.junit.jupiter.api.Test;

class OptionalModTest {

    /** Code compiled against an absent mod fails to link, which must not be taken for an unknown version of it. */
    @Test
    void nothingIsLookedUpOfAModThatIsNotInstalled() {
        AtomicInteger lookups = new AtomicInteger();
        assertFalse(new OptionalMod("complaint", false, lookups::incrementAndGet).usable());
        assertEquals(0, lookups.get());
    }

    @Test
    void anInstalledModIsLookedUpOnce() {
        AtomicInteger lookups = new AtomicInteger();
        OptionalMod mod = new OptionalMod("complaint", true, lookups::incrementAndGet);
        assertTrue(mod.usable());
        assertTrue(mod.usable());
        assertEquals(1, lookups.get());
    }

    @Test
    void aModWhoseClassesAreMissingIsNotUsable() {
        assertFalse(new OptionalMod("complaint", () -> Class.forName("no.such.Class")).usable());
    }
}
