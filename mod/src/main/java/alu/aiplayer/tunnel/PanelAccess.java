package alu.aiplayer.tunnel;

import java.util.Collection;
import java.util.Locale;
import java.util.Set;
import java.util.stream.Collectors;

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
        Set<String> rules = access.stream()
            .map(rule -> rule.trim().toLowerCase(Locale.ROOT))
            .collect(Collectors.toSet());
        boolean ops = rules.contains("ops"), listed = rules.contains("whitelist"), owners = rules.contains("owners");
        if (!ops && !listed && !owners) return Decision.OFF;
        if (ops && op) return Decision.ALLOWED;
        if (listed && whitelist.stream().anyMatch(name -> name.trim().equalsIgnoreCase(player))) return Decision.ALLOWED;
        return owners ? Decision.IF_OWNER : Decision.REFUSED;
    }
}
