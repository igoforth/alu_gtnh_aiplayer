package alu.aiplayer.tunnel;

import java.util.Collection;
import java.util.Locale;

/**
 * Who may have the panel through the game, by {@code panelAccess} in aiplayer.json: any of {@code ops} (the
 * server's operators), {@code whitelist} (the names in {@code panelWhitelist}) and {@code owners} (the AI player's
 * owner list, which only its brain knows). A player who fits one of them is let in; with none listed nobody is.
 */
public final class PanelAccess {

    private PanelAccess() {}

    public enum Decision {
        /** Let in by a rule this server can check itself. */
        ALLOWED,
        /** Let in only if the brain says the player is an owner. */
        IF_OWNER,
        REFUSED,
        /** No rule is listed: the panel is not given out through the game here. */
        OFF
    }

    public static Decision decide(Collection<String> access, Collection<String> whitelist, String player, boolean op) {
        boolean ops = false, listed = false, owners = false;
        for (String rule : access) {
            String r = rule.trim()
                .toLowerCase(Locale.ROOT);
            ops |= r.equals("ops");
            listed |= r.equals("whitelist");
            owners |= r.equals("owners");
        }
        if (!ops && !listed && !owners) return Decision.OFF;
        if (ops && op) return Decision.ALLOWED;
        if (listed) for (String name : whitelist) if (name.trim()
            .equalsIgnoreCase(player)) return Decision.ALLOWED;
        return owners ? Decision.IF_OWNER : Decision.REFUSED;
    }
}
