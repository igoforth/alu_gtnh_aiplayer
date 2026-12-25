package alu.aiplayer.util;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;

import org.junit.jupiter.api.Test;

class PackVersionTest {

    /** Shaped like the places the core mod keeps its version in. */
    public static final class Config {

        public static String ModPackVersion = " 2.9.3 ";

        public static final class Modules {

            public static String ModPackVersion = "2.9.3-custom";
        }
    }

    public static final class Odd {

        public static String ModPackVersion = "not a version";
        public static int Number = 3;
        public String instance = "2.0.0";
    }

    private static PackVersion.Found detect(String[]... sources) {
        return PackVersion.detect(PackVersionTest.class.getClassLoader(), sources);
    }

    @Test
    void theFirstPlaceThatHasAVersionGivesIt() {
        String config = Config.class.getName();
        PackVersion.Found found = detect(
            new String[] { "no.such.Class", "X" },
            new String[] { config, "Missing" },
            new String[] { config + "$Modules", "ModPackVersion" },
            new String[] { config, "ModPackVersion" });
        assertEquals("2.9.3-custom", found.version());
        assertEquals(config + "$Modules.ModPackVersion", found.source());
        assertEquals("2.9.3", detect(new String[] { config, "ModPackVersion" }).version());
    }

    @Test
    void whatIsNotAVersionIsNone() {
        String odd = Odd.class.getName();
        assertNull(detect(new String[] { odd, "ModPackVersion" }, new String[] { odd, "Number" }, new String[] { odd, "instance" }));
        assertNull(detect());
        // On a machine without the pack, as here.
        assertNull(PackVersion.detect());
        assertNull(PackVersion.clean(""));
        assertNull(PackVersion.clean("2.9.x"), "the core mod's placeholder");
        assertNull(PackVersion.clean("2.9.3\nAIPLAYER_X=1"));
        assertEquals("2.8.0-beta-1", PackVersion.clean("2.8.0-beta-1"));
    }
}
