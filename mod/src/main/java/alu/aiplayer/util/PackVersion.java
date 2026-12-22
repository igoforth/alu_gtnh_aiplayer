package alu.aiplayer.util;

import java.lang.reflect.Field;
import java.lang.reflect.Modifier;

/**
 * Which version of the GTNH pack the server runs, as the pack's own core mod (NewHorizonsCoreMod) says it. That
 * mod is looked at only through reflection, so nothing here depends on it being present or being a certain
 * version: when the value cannot be found there is simply none.
 */
public final class PackVersion {

    /**
     * Where the core mod keeps it: the value from its own config file. (Checked against the classes of
     * GTNewHorizonsCoreMod 2.9.108. Its built-in constant, Refstrings.MODPACKPACK_VERSION, is only the placeholder
     * "2.9.x" and is the default of this field, so a pack that sets nothing yields no version.)
     */
    private static final String[][] SOURCES = { { "com.dreammaster.config.CoreModConfig$Modules", "ModPackVersion" } };

    private PackVersion() {}

    /** The value and where it came from. */
    public static final class Found {

        public final String version;
        public final String source;

        Found(String version, String source) {
            this.version = version;
            this.source = source;
        }
    }

    /** The pack's version, or null when the core mod is absent or keeps it somewhere else. */
    public static Found detect() {
        return detect(PackVersion.class.getClassLoader(), SOURCES);
    }

    static Found detect(ClassLoader loader, String[][] sources) {
        for (String[] source : sources) {
            try {
                Class<?> type = Class.forName(source[0], true, loader);
                Field field = type.getDeclaredField(source[1]);
                if (!Modifier.isStatic(field.getModifiers()) || field.getType() != String.class) continue;
                field.setAccessible(true);
                String value = clean((String) field.get(null));
                if (value != null) return new Found(value, source[0] + "." + source[1]);
            } catch (Throwable ignored) {
                // Not there, or not what it was when this was written: the next place, or none.
            }
        }
        return null;
    }

    /**
     * A version as it can be handed on: trimmed, and only when it is one (2.9.3, 2.8.0-beta-1). A placeholder like
     * 2.9.x names no version.
     */
    static String clean(String value) {
        if (value == null) return null;
        String v = value.trim();
        return v.matches("[0-9]+\\.[0-9]+\\.[0-9]+([.+_-][0-9A-Za-z.+_-]{0,23})?") ? v : null;
    }
}
