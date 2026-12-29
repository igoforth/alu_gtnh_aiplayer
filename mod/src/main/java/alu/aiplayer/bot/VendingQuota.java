package alu.aiplayer.bot;

import java.util.Collection;
import java.util.UUID;

import net.minecraft.entity.player.EntityPlayerMP;
import net.minecraft.server.MinecraftServer;

import alu.aiplayer.AiPlayerMod;

/**
 * Caps Vending Machine cooldown trade quotas ({@code TradeManager.getMaxTradesInCooldown}) so online bots in a player's
 * GTNH Team do not inflate per-cooldown stock beyond online human teammates.
 */
public final class VendingQuota {

    private VendingQuota() {}

    /**
     * Hook invoked from {@code TradeManager.getMaxTradesInCooldown(UUID)} right before returning {@code rawMax}.
     */
    public static int capMaxTradesInCooldown(int rawMax, UUID playerId) {
        if (rawMax <= 1 || playerId == null) return rawMax;
        BotManager bots = AiPlayerMod.bots();
        if (bots == null) return rawMax;
        MinecraftServer server = MinecraftServer.getServer();
        if (server == null || server.getConfigurationManager() == null) return rawMax;
        Collection<UUID> members = Teams.gtnhTeamMembers(playerId);
        if (members == null || members.isEmpty()) return rawMax;
        int onlineTotal = 0;
        int onlineHumans = 0;
        for (Object obj : server.getConfigurationManager().playerEntityList) {
            if (!(obj instanceof EntityPlayerMP p)) continue;
            UUID id = p.getUniqueID();
            if (!members.contains(id)) continue;
            onlineTotal++;
            if (!bots.isBot(p) && !bots.isBotUuid(id)) onlineHumans++;
        }
        return cap(rawMax, onlineTotal, onlineHumans);
    }

    /**
     * Given VendingMachine's {@code rawMax} (already bounded by {@code VMConfig.team.maxTradeLimit}), total online team
     * members, and online human team members: counts only online humans while keeping 1 share when only bots of the
     * team are online so a bot can still use the team's solo quota while its owner is offline.
     */
    public static int cap(int rawMax, int onlineTotal, int onlineHumans) {
        if (rawMax <= 1 || onlineTotal <= 0) return rawMax;
        return Math.min(rawMax, Math.max(1, onlineHumans));
    }
}
