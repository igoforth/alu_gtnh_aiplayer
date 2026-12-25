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

    /**
     * For a mod that shows by its classes whether it is there: a class that is missing means it is not.
     *
     * @param complaint what to log when the mod is installed but the lookup fails; null to say nothing
     */
    public OptionalMod(String complaint, Lookup lookup) {
        this.complaint = complaint;
        this.installed = false;
        this.lookup = lookup;
    }

    /**
     * For a mod known to be there or not: nothing is looked up when it is not, and when it is, a class it lacks is
     * worth the complaint too.
     */
    public OptionalMod(String complaint, boolean installed, Lookup lookup) {
        this.complaint = complaint;
        this.installed = installed;
        this.lookup = installed ? lookup : null;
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
