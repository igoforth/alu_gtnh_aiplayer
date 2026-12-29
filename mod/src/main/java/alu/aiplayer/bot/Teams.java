package alu.aiplayer.bot;

import java.lang.reflect.Method;
import java.util.ArrayList;
import java.util.Collection;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.UUID;

import net.minecraft.entity.player.EntityPlayer;
import net.minecraft.entity.player.EntityPlayerMP;
import net.minecraft.server.MinecraftServer;
import net.minecraft.util.IChatComponent;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;

import cpw.mods.fml.common.Loader;

import alu.aiplayer.AiPlayerMod;
import alu.aiplayer.util.J;
import alu.aiplayer.util.OptionalMod;
import alu.aiplayer.util.Reflect;

/**
 * Unifies GTNH's three separate team/party systems behind one survival-compliant interface:
 * <ul>
 * <li><b>ServerUtilities</b> ({@code /team}) — chunk claims and container access inside claims;</li>
 * <li><b>GTNH Teams</b> ({@code /gtnhteam}) — shared Vending Machine team wallet, trade quotas, and ore veins;</li>
 * <li><b>BetterQuesting Party</b> (Quest Book) — shared quest completion and Vending Machine trade unlocks.</li>
 * </ul>
 * Every invite and acceptance goes through the owning mod's own commands, packet handlers and permission checks.
 */
public final class Teams {

    private Teams() {}

    // ---- ServerUtilities (/team) --------------------------------------------------------------------------------

    private static Class<?> suUniverse, suPlayer, suTeam;
    private static Method suGetPlayer, suIsMember, suIsModerator, suIsOwner, suAddMember;

    private static final OptionalMod SERVER_UTILS = new OptionalMod(
        "ServerUtilities is installed but its team classes could not be read", () -> {
            suUniverse = Reflect.type("serverutils.lib.data.Universe", "get()", "getTeams()");
            suGetPlayer = Reflect.method(suUniverse, "getPlayer", UUID.class);
            suPlayer = Reflect.type("serverutils.lib.data.ForgePlayer", "hasTeam()", "getName()", "team");
            suTeam = Reflect.type("serverutils.lib.data.ForgeTeam", "getId()", "getTitle()", "isValid()", "owner");
            suIsMember = Reflect.method(suTeam, "isMember", suPlayer);
            suIsModerator = Reflect.method(suTeam, "isModerator", suPlayer);
            suIsOwner = Reflect.method(suTeam, "isOwner", suPlayer);
            suAddMember = Reflect.method(suTeam, "addMember", suPlayer, boolean.class);
        });

    private static boolean hasServerUtils() {
        return Loader.isModLoaded("serverutilities") && SERVER_UTILS.usable();
    }

    // ---- GTNH Teams (/gtnhteam) ---------------------------------------------------------------------------------

    private static Class<?> gtTeamManager, gtTeam, gtTeamActions, gtTeamCmdUtils;
    private static Method gtGetTeamByPlayer, gtGetPendingInvites, gtIsMember, gtIsOfficer, gtIsOwner, gtOnInvite;

    private static final OptionalMod GTNH_TEAMS = new OptionalMod(
        "GTNHLib is installed but its GTNH Teams classes are not present in this version", () -> {
            gtTeamManager = Reflect.type("com.gtnewhorizon.gtnhlib.teams.TeamManager");
            gtGetTeamByPlayer = Reflect.method(gtTeamManager, "getTeamByPlayer", UUID.class);
            gtGetPendingInvites = Reflect.method(gtTeamManager, "getPendingInvites", UUID.class);
            gtTeam = Reflect.type("com.gtnewhorizon.gtnhlib.teams.Team", "getTeamName()", "getTeamId()", "getMembers()");
            gtIsMember = Reflect.method(gtTeam, "isMember", UUID.class);
            gtIsOfficer = Reflect.method(gtTeam, "isOfficer", UUID.class);
            gtIsOwner = Reflect.method(gtTeam, "isOwner", UUID.class);
            gtTeamActions = Reflect.type("com.gtnewhorizon.gtnhlib.teams.TeamActions");
            gtOnInvite = Reflect.method(gtTeamActions, "onInvite", gtTeam, EntityPlayer.class, EntityPlayer.class);
            gtTeamCmdUtils = Reflect.type("com.gtnewhorizon.gtnhlib.teams.TeamCommandsUtils", "getCommandRoot()");
        });

    private static boolean hasGtnhTeams() {
        return Loader.isModLoaded("gtnhlib") && GTNH_TEAMS.usable();
    }

    /** Member UUIDs of {@code playerId}'s GTNH Team, or null when GTNH Teams is absent or the player has no team. */
    @SuppressWarnings("unchecked")
    public static Collection<UUID> gtnhTeamMembers(UUID playerId) {
        if (playerId == null || !hasGtnhTeams()) return null;
        try {
            Object team = gtGetTeamByPlayer.invoke(null, playerId);
            return team == null ? null : (Collection<UUID>) Reflect.call(gtTeam, team, "getMembers");
        } catch (Throwable t) {
            return null;
        }
    }

    private static BetterQuestingClient bq() {
        if (!Loader.isModLoaded("betterquesting")) return null;
        try {
            return ModClients.questBook();
        } catch (RuntimeException e) {
            return null;
        }
    }

    // ---- status -------------------------------------------------------------------------------------------------

    /** Membership and pending invites across all three systems for {@code uuid}. */
    public static JsonObject status(UUID uuid) {
        return J.obj(
            "claims", claimsStatus(uuid),
            "gtnhTeam", gtnhTeamStatus(uuid),
            "questParty", questPartyStatus(uuid));
    }

    private static JsonObject claimsStatus(UUID uuid) {
        if (!hasServerUtils()) return J.obj("present", false);
        try {
            Object u = Reflect.call(suUniverse, null, "get");
            Object fp = u == null ? null : suGetPlayer.invoke(u, uuid);
            JsonObject out = J.obj("present", true);
            JsonArray invites = new JsonArray();
            if (fp != null) {
                boolean inTeam = Reflect.call(suPlayer, fp, "hasTeam");
                Object cur = Reflect.field(fp, "team");
                if (inTeam && cur != null && (Boolean) Reflect.call(suTeam, cur, "isValid")) {
                    out.add("team", describeSuTeam(cur, fp));
                }
                Collection<?> all = Reflect.call(suUniverse, u, "getTeams");
                for (Object team : all) {
                    if (!(Boolean) Reflect.call(suTeam, team, "isValid")) continue;
                    if ((Boolean) suIsMember.invoke(team, fp)) continue;
                    if ((Boolean) suAddMember.invoke(team, fp, true)) {
                        invites.add(describeSuTeam(team, null));
                    }
                }
            }
            out.add("invites", invites);
            return out;
        } catch (Throwable t) {
            return J.obj("present", true, "unreadable", true);
        }
    }

    private static JsonObject describeSuTeam(Object team, Object viewerFp) throws ReflectiveOperationException {
        String id = Reflect.call(suTeam, team, "getId");
        IChatComponent titleComp = Reflect.call(suTeam, team, "getTitle");
        String title = titleComp == null ? id : titleComp.getUnformattedText().replaceAll("\u00a7.", "").trim();
        Object owner = Reflect.field(team, "owner");
        String ownerName = owner == null ? null : Reflect.call(suPlayer, owner, "getName");
        JsonObject o = J.obj("id", id, "title", title);
        if (ownerName != null) o.addProperty("owner", ownerName);
        if (viewerFp != null) {
            boolean isOwner = (Boolean) suIsOwner.invoke(team, viewerFp);
            boolean isMod = (Boolean) suIsModerator.invoke(team, viewerFp);
            o.addProperty("role", isOwner ? "owner" : isMod ? "moderator" : "member");
        }
        return o;
    }

    private static JsonObject gtnhTeamStatus(UUID uuid) {
        if (!hasGtnhTeams()) return J.obj("present", false);
        try {
            JsonObject out = J.obj("present", true);
            Object team = gtGetTeamByPlayer.invoke(null, uuid);
            if (team != null) out.add("team", describeGtTeam(team, uuid));
            JsonArray invites = new JsonArray();
            Set<?> pending = (Set<?>) gtGetPendingInvites.invoke(null, uuid);
            if (pending != null) {
                for (Object inv : pending) invites.add(describeGtTeam(inv, null));
            }
            out.add("invites", invites);
            return out;
        } catch (Throwable t) {
            return J.obj("present", true, "unreadable", true);
        }
    }

    private static JsonObject describeGtTeam(Object team, UUID viewer) throws ReflectiveOperationException {
        String name = Reflect.call(gtTeam, team, "getTeamName");
        UUID id = Reflect.call(gtTeam, team, "getTeamId");
        Collection<?> members = Reflect.call(gtTeam, team, "getMembers");
        int count = members == null ? 0 : members.size();
        JsonObject o = J.obj("name", name, "uuid", id.toString(), "memberCount", count, "solo", count <= 1);
        if (viewer != null) {
            boolean isOwner = (Boolean) gtIsOwner.invoke(team, viewer);
            boolean isOfficer = (Boolean) gtIsOfficer.invoke(team, viewer);
            o.addProperty("role", isOwner ? "owner" : isOfficer ? "officer" : "member");
        }
        return o;
    }

    private static JsonObject questPartyStatus(UUID uuid) {
        BetterQuestingClient client = bq();
        return client == null ? J.obj("present", false) : client.partyStatus(uuid);
    }

    // ---- accepting invites as a bot -----------------------------------------------------------------------------

    /**
     * Accepts pending invites for {@code bot} across ServerUtilities, GTNH Teams, and BetterQuesting Party (optionally
     * filtered by {@code wanted}). Returns {@code {joined:[...], notes:[...], claims, gtnhTeam, questParty}}.
     */
    public static JsonObject join(Bot bot, String wanted) {
        List<String> joined = new ArrayList<>();
        List<String> notes = new ArrayList<>();
        String filter = wanted == null ? "" : wanted.trim();

        String su = joinClaims(bot, filter);
        if (su != null) (su.startsWith("joined ") ? joined : notes).add("claims: " + su);

        String gt = joinGtnhTeam(bot, filter);
        if (gt != null) (gt.startsWith("joined ") ? joined : notes).add("GTNH Team: " + gt);

        BetterQuestingClient client = bq();
        if (client != null) {
            String qp = client.acceptPartyInvite(bot, filter);
            if (qp != null) (qp.startsWith("joined ") ? joined : notes).add("BetterQuesting: " + qp);
        }

        JsonObject out = status(bot.uuid);
        out.add("joined", J.strings(joined));
        out.add("notes", J.strings(notes));
        return out;
    }

    private static String joinClaims(Bot bot, String filter) {
        if (!hasServerUtils()) return null;
        try {
            Object u = Reflect.call(suUniverse, null, "get");
            Object fp = u == null ? null : suGetPlayer.invoke(u, bot.uuid);
            if (fp == null) return null;
            Object current = (Boolean) Reflect.call(suPlayer, fp, "hasTeam") ? Reflect.field(fp, "team") : null;
            String targetId = null;
            String want = filter.toLowerCase(Locale.ROOT);
            for (Object team : (Collection<?>) Reflect.call(suUniverse, u, "getTeams")) {
                if (!(Boolean) Reflect.call(suTeam, team, "isValid")) continue;
                String id = Reflect.call(suTeam, team, "getId");
                IChatComponent titleComp = Reflect.call(suTeam, team, "getTitle");
                String title = titleComp == null ? "" : titleComp.getUnformattedText().replaceAll("\u00a7.", "").trim();
                Object owner = Reflect.field(team, "owner");
                String ownerName = owner == null ? "" : Reflect.call(suPlayer, owner, "getName");
                boolean matches = want.isEmpty()
                    || id.toLowerCase(Locale.ROOT).contains(want)
                    || title.toLowerCase(Locale.ROOT).contains(want)
                    || ownerName.toLowerCase(Locale.ROOT).contains(want);
                if (!matches) continue;
                if (current != null && team.equals(current)) return "already in \"" + id + "\"";
                if ((Boolean) suAddMember.invoke(team, fp, true)) {
                    targetId = id;
                    break;
                }
            }
            if (targetId == null && !want.isEmpty() && !want.contains(" ")) {
                // Allow explicit `/team join <slug>` attempt so the caller gets ServerUtilities' own reply when uninvited.
                targetId = filter;
            }
            if (targetId == null) return null;
            String cmd = "team join " + targetId;
            if (!bot.manager().config().commandAllowed(cmd)) return "team join is not in allowedCommands";
            runAsPlayer(bot, cmd);
            Object after = (Boolean) Reflect.call(suPlayer, fp, "hasTeam") ? Reflect.field(fp, "team") : null;
            if (after != null && targetId.equalsIgnoreCase(Reflect.call(suTeam, after, "getId"))) {
                return "joined \"" + targetId + "\"";
            }
            return "could not join \"" + targetId + "\" (not invited or must leave current team)";
        } catch (Throwable t) {
            return "error: " + t.getMessage();
        }
    }

    private static String joinGtnhTeam(Bot bot, String filter) {
        if (!hasGtnhTeams()) return null;
        try {
            Set<?> pending = (Set<?>) gtGetPendingInvites.invoke(null, bot.uuid);
            if (pending == null || pending.isEmpty()) return null;
            String want = filter.toLowerCase(Locale.ROOT);
            String chosen = null;
            for (Object team : pending) {
                String name = Reflect.call(gtTeam, team, "getTeamName");
                if (want.isEmpty() || name.toLowerCase(Locale.ROOT).contains(want)) {
                    chosen = name;
                    break;
                }
            }
            if (chosen == null) return null;
            String root = Reflect.or("gtnhteam", () -> Reflect.call(gtTeamCmdUtils, null, "getCommandRoot"));
            String escaped = chosen.replace("\\", "\\\\").replace("\"", "\\\"");
            String cmd = pending.size() == 1 ? root + " accept" : root + " accept \"" + escaped + "\"";
            if (!bot.manager().config().commandAllowed(cmd) && !bot.manager().config().commandAllowed("gtnhteam accept")) {
                return root + " accept is not in allowedCommands";
            }
            runAsPlayer(bot, cmd);
            Object after = gtGetTeamByPlayer.invoke(null, bot.uuid);
            String afterName = after == null ? null : Reflect.call(gtTeam, after, "getTeamName");
            return chosen.equals(afterName) ? "joined \"" + chosen + "\"" : "could not accept invite to \"" + chosen + "\"";
        } catch (Throwable t) {
            return "error: " + t.getMessage();
        }
    }

    private static void runAsPlayer(Bot bot, String command) {
        MinecraftServer server = MinecraftServer.getServer();
        if (server != null && bot.online()) {
            server.getCommandManager().executeCommand(bot.player(), "/" + command);
        }
    }

    // ---- inviting bots from a player (or officer squadmate) -----------------------------------------------------

    /**
     * Invites {@code target} to {@code inviter}'s teams/party across all installed systems using {@code inviter}'s own
     * survival permissions, and if {@code target} is online immediately has {@code target} accept those invites.
     */
    public static String inviteAndJoin(EntityPlayerMP inviter, Bot target) {
        List<String> parts = new ArrayList<>();
        UUID inviterId = inviter.getUniqueID();

        if (hasServerUtils()) parts.add("claims: " + inviteClaims(inviter, inviterId, target));
        if (hasGtnhTeams()) parts.add("GTNH Team: " + inviteGtnhTeam(inviter, inviterId, target));
        BetterQuestingClient client = bq();
        if (client != null) parts.add("quest party: " + client.inviteToParty(inviter, target.uuid, target.name));

        if (target.online()) {
            JsonObject res = join(target, null);
            JsonArray joined = J.array(res, "joined");
            if (joined != null && joined.size() > 0) {
                List<String> accepted = new ArrayList<>();
                for (int i = 0; i < joined.size(); i++) accepted.add(joined.get(i).getAsString());
                return target.name + ": accepted -> " + String.join("; ", accepted) + " (" + String.join("; ", parts) + ")";
            }
        }
        return target.name + (target.online() ? ": " : " (offline; will accept on spawn): ") + String.join("; ", parts);
    }

    private static String inviteClaims(EntityPlayerMP inviter, UUID inviterId, Bot target) {
        try {
            Object u = Reflect.call(suUniverse, null, "get");
            Object invFp = u == null ? null : suGetPlayer.invoke(u, inviterId);
            if (invFp == null || !(Boolean) Reflect.call(suPlayer, invFp, "hasTeam")) return "you have no claims team";
            Object team = Reflect.field(invFp, "team");
            String id = Reflect.call(suTeam, team, "getId");
            Object botFp = suGetPlayer.invoke(u, target.uuid);
            if (botFp != null && (Boolean) suIsMember.invoke(team, botFp)) {
                return "already in \"" + id + "\"";
            }
            if (!(Boolean) suIsModerator.invoke(team, invFp)) {
                return "not moderator of \"" + id + "\"";
            }
            MinecraftServer.getServer().getCommandManager()
                .executeCommand(inviter, "/team status " + target.name + " invited");
            return "invited to \"" + id + "\"";
        } catch (Throwable t) {
            return "error (" + t.getMessage() + ")";
        }
    }

    private static String inviteGtnhTeam(EntityPlayerMP inviter, UUID inviterId, Bot target) {
        try {
            Object team = gtGetTeamByPlayer.invoke(null, inviterId);
            if (team == null) return "you have no GTNH Team";
            String name = Reflect.call(gtTeam, team, "getTeamName");
            if ((Boolean) gtIsMember.invoke(team, target.uuid)) {
                return "already in \"" + name + "\"";
            }
            if (!(Boolean) gtIsOfficer.invoke(team, inviterId)) {
                return "not officer of \"" + name + "\"";
            }
            if (!target.online()) return "bot offline (GTNH Teams requires target online; officer bots will invite on spawn)";
            gtOnInvite.invoke(null, team, inviter, target.player());
            return "invited to \"" + name + "\"";
        } catch (Throwable t) {
            return "error (" + t.getMessage() + ")";
        }
    }

    // ---- automatic acceptance & squad officer propagation after spawn -------------------------------------------

    /**
     * Runs once shortly after a bot logs in (after other mods' login handlers have created initial player/team
     * records): accepts any pending invites, and lets any online officer/owner squadmate invite this bot into its
     * multi-member teams/party.
     */
    public static void onBotPostSpawn(Bot spawned, BotManager bots) {
        if (!spawned.online()) return;
        try {
            for (Bot mate : bots.all()) {
                if (mate == spawned || !mate.online()) continue;
                propagateFromMate(mate.player(), spawned);
            }
            JsonObject res = join(spawned, null);
            JsonArray joined = J.array(res, "joined");
            if (joined != null && joined.size() > 0) {
                AiPlayerMod.LOG.info("Bot {} auto-joined teams on spawn: {}", spawned.name, joined);
            }
        } catch (Throwable t) {
            AiPlayerMod.LOG.debug("Post-spawn team check failed for {}", spawned.name, t);
        }
    }

    private static void propagateFromMate(EntityPlayerMP mate, Bot target) {
        UUID mateId = mate.getUniqueID();
        if (hasServerUtils()) {
            try {
                Object u = Reflect.call(suUniverse, null, "get");
                Object mateFp = u == null ? null : suGetPlayer.invoke(u, mateId);
                if (mateFp != null && (Boolean) Reflect.call(suPlayer, mateFp, "hasTeam")) {
                    Object team = Reflect.field(mateFp, "team");
                    if ((Boolean) suIsModerator.invoke(team, mateFp)) {
                        inviteClaims(mate, mateId, target);
                    }
                }
            } catch (Throwable ignored) {}
        }
        if (hasGtnhTeams()) {
            try {
                Object team = gtGetTeamByPlayer.invoke(null, mateId);
                Collection<?> members = team == null ? null : Reflect.call(gtTeam, team, "getMembers");
                if (team != null && members != null && members.size() > 1
                    && (Boolean) gtIsOfficer.invoke(team, mateId)
                    && !(Boolean) gtIsMember.invoke(team, target.uuid)) {
                    inviteGtnhTeam(mate, mateId, target);
                }
            } catch (Throwable ignored) {}
        }
        BetterQuestingClient client = bq();
        if (client != null && client.canInviteToParty(mateId)) {
            client.inviteToParty(mate, target.uuid, target.name);
        }
    }

    /** Short one-line summary of a bot's membership across all three systems, for {@code /aiteam status}. */
    public static String summaryLine(Bot bot) {
        JsonObject st = status(bot.uuid);
        List<String> cols = new ArrayList<>();
        JsonObject claims = J.object(st, "claims");
        if (claims != null && J.bool(claims, "present", false)) {
            JsonObject t = J.object(claims, "team");
            cols.add("claims=" + (t != null ? J.str(t, "id", "none") : "none"));
        }
        JsonObject gt = J.object(st, "gtnhTeam");
        if (gt != null && J.bool(gt, "present", false)) {
            JsonObject t = J.object(gt, "team");
            cols.add("gtnhTeam=" + (t != null ? "\"" + J.str(t, "name", "none") + "\"" + (J.bool(t, "solo", false) ? " (solo)" : "") : "none"));
        }
        JsonObject qp = J.object(st, "questParty");
        if (qp != null && J.bool(qp, "present", false)) {
            JsonObject t = J.object(qp, "team");
            cols.add("questParty=" + (t != null ? "\"" + J.str(t, "name", "none") + "\"" : "none"));
        }
        return bot.name + " (" + (bot.online() ? "online" : "offline") + "): " + String.join(" | ", cols);
    }
}
