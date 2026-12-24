package alu.aiplayer.util;

import alu.aiplayer.AiPlayerMod;

/** What is used of a mod that may be absent, or of a version this mod does not know: looked up once, when first asked for. */
public final class OptionalMod {

    /** Finds everything that is used of the mod; throws when something is not there. */
    public interface Lookup {

        void find() throws Throwable;
    }

    private final String complaint;
    private final boolean installed;
    private Lookup lookup;
    private boolean usable;

    /** @param complaint what to log when the mod is installed but the lookup fails; null to say nothing */
    public OptionalMod(String complaint, Lookup lookup) {
        this(complaint, false, lookup);
    }

    /** @param installed whether the mod is known to be there, so that a class it lacks is worth the complaint too */
    public OptionalMod(String complaint, boolean installed, Lookup lookup) {
        this.complaint = complaint;
        this.installed = installed;
        this.lookup = lookup;
    }

    public synchronized boolean usable() {
        if (lookup == null) return usable;
        Lookup find = lookup;
        lookup = null;
        try {
            find.find();
            usable = true;
        } catch (Throwable t) {
            boolean absent = t instanceof ClassNotFoundException && !installed;
            if (!absent && complaint != null) AiPlayerMod.LOG.warn(complaint, t);
        }
        return usable;
    }
}
