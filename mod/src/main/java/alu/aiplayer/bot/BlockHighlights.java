package alu.aiplayer.bot;

import java.lang.reflect.Constructor;
import java.lang.reflect.Field;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Collections;
import java.util.Iterator;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;
import java.util.UUID;

import net.minecraft.command.server.CommandMessage;
import net.minecraft.entity.player.EntityPlayerMP;
import net.minecraft.event.ClickEvent;
import net.minecraft.event.HoverEvent;
import net.minecraft.server.MinecraftServer;
import net.minecraft.util.ChatComponentText;
import net.minecraft.util.ChatComponentTranslation;
import net.minecraft.util.ChatStyle;
import net.minecraft.util.EnumChatFormatting;
import net.minecraft.util.IChatComponent;
import net.minecraft.world.ChunkPosition;
import net.minecraftforge.common.ForgeHooks;
import net.minecraftforge.event.CommandEvent;
import net.minecraftforge.event.ServerChatEvent;

import com.github.bsideup.jabel.Desugar;
import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import com.google.gson.JsonPrimitive;

import alu.aiplayer.AiPlayerMod;
import alu.aiplayer.util.OptionalMod;

import cpw.mods.fml.common.network.simpleimpl.IMessage;
import cpw.mods.fml.common.network.simpleimpl.SimpleNetworkWrapper;

/**
 * Highlights 3D block coordinates mentioned by bots in public chat and whispers using GTNH's built-in client mods:
 * <ul>
 *   <li><b>On speech (auto-glow)</b>: sends {@code ShareWhereIAm}'s {@code MessageMarkWaypoint} transient x-ray cube
 *       directly to human recipients in that dimension, refreshed smoothly over ~7.5 seconds without closing open
 *       screens or saving map waypoints.</li>
 *   <li><b>On click in chat</b>: wraps coordinate spans in clickable {@code /aihighlight} links that send
 *       {@code FindIt}'s {@code BlockFoundResponse} 8-second blinking red x-ray wireframe outline (falling back to
 *       {@code ShareWhereIAm}'s x-ray cube when {@code FindIt} is absent).</li>
 * </ul>
 */
public final class BlockHighlights {

    private BlockHighlights() {}

    /** Maximum distinct blocks highlighted at once on a click (FindIt wireframe). */
    public static final int MAX_CLICK_CELLS = 64;
    /** Maximum distinct blocks auto-glowed per spoken message (ShareWhereIAm transient cubes). */
    public static final int MAX_GLOW_CELLS = 16;

    /**
     * ShareWhereIAm's client expires transient beacons after 3000 ms (60 ticks at 20 TPS). Refreshing at +45 and +90
     * ticks keeps the glow continuous for ~7.5 seconds even through minor tick jitter.
     */
    private static final int[] REFRESH_OFFSETS_TICKS = { 45, 90 };
    private static final int WHITE_RGB = 0xFFFFFF;
    private static final int NETHER = -1;

    private static SimpleNetworkWrapper findItChannel;
    private static Constructor<?> newBlockFound;
    private static final OptionalMod FIND_IT = new OptionalMod(
        "FindIt is here but BlockFoundResponse cannot be reached; click-to-highlight will fall back to transient beacons",
        () -> {
            findItChannel = (SimpleNetworkWrapper) Class.forName("com.gtnh.findit.FindItNetwork")
                .getField("CHANNEL")
                .get(null);
            newBlockFound = Class.forName("com.gtnh.findit.service.blockfinder.BlockFoundResponse")
                .getConstructor(List.class);
        });

    private static SimpleNetworkWrapper markChannel;
    private static Constructor<?> newMark;
    private static Field markPlayerName;
    private static Field markWaypointJson;
    private static final OptionalMod MARK = new OptionalMod(
        "Share Where I am is here but MessageMarkWaypoint cannot be reached; spoken coordinates will not auto-glow",
        () -> {
            String pkg = "com.muxiu1997.sharewhereiam.network.";
            markChannel = (SimpleNetworkWrapper) Class.forName(pkg + "NetworkHandler")
                .getField("network")
                .get(null);
            Class<?> mark = Class.forName(pkg + "MessageMarkWaypoint");
            newMark = mark.getConstructor();
            markPlayerName = mark.getDeclaredField("playerName");
            markPlayerName.setAccessible(true);
            markWaypointJson = mark.getDeclaredField("waypointJson");
            markWaypointJson.setAccessible(true);
        });

    private static long serverTick;
    private static final List<ScheduledMark> pendingMarks = new ArrayList<>();

    @Desugar
    private record ScheduledMark(long dueTick, UUID recipientId, String key, ChatCoords.Cell cell, int dim) {}

    private static boolean sendFindIt(EntityPlayerMP player, List<ChatCoords.Cell> cells) {
        if (!FIND_IT.usable() || cells.isEmpty() || player.playerNetServerHandler == null) return false;
        List<ChunkPosition> positions = new ArrayList<>(cells.size());
        for (ChatCoords.Cell c : cells) positions.add(new ChunkPosition(c.x(), c.y(), c.z()));
        try {
            IMessage msg = (IMessage) newBlockFound.newInstance(positions);
            findItChannel.sendTo(msg, player);
            return true;
        } catch (Throwable t) {
            AiPlayerMod.LOG.debug("Sending FindIt block highlight to {} failed", player.getCommandSenderName(), t);
            return false;
        }
    }

    private static boolean sendMark(EntityPlayerMP player, String key, ChatCoords.Cell cell, int dim) {
        if (!MARK.usable() || player.playerNetServerHandler == null || player.dimension != dim) return false;
        int scale = dim == NETHER ? 8 : 1;
        JsonArray dims = new JsonArray();
        dims.add(new JsonPrimitive(dim));
        JsonObject wp = Json.of(
            "id", key + "_" + cell.x() + "," + cell.y() + "," + cell.z(),
            "name", key,
            "icon", "waypoint-normal.png",
            "x", cell.x() * scale,
            "y", cell.y(),
            "z", cell.z() * scale,
            "r", WHITE_RGB >> 16 & 0xFF,
            "g", WHITE_RGB >> 8 & 0xFF,
            "b", WHITE_RGB & 0xFF,
            "enable", true,
            "type", "Normal",
            "origin", "JourneyMap",
            "dimensions", dims,
            "primaryDimension", dim);
        try {
            Object msg = newMark.newInstance();
            markPlayerName.set(msg, key);
            markWaypointJson.set(msg, wp.toString());
            markChannel.sendTo((IMessage) msg, player);
            return true;
        } catch (Throwable t) {
            AiPlayerMod.LOG.debug("Sending transient block mark to {} failed", player.getCommandSenderName(), t);
            return false;
        }
    }

    /** Advances the refresh timer for active transient auto-glows. Call once per server tick. */
    public static void tick() {
        serverTick++;
        if (pendingMarks.isEmpty() || !MARK.usable()) return;
        MinecraftServer server = MinecraftServer.getServer();
        if (server == null || server.getConfigurationManager() == null) {
            pendingMarks.clear();
            return;
        }
        Iterator<ScheduledMark> it = pendingMarks.iterator();
        while (it.hasNext()) {
            ScheduledMark m = it.next();
            if (m.dueTick > serverTick) continue;
            it.remove();
            EntityPlayerMP player = findOnlineHuman(server, m.recipientId);
            if (player != null && player.dimension == m.dim) {
                sendMark(player, m.key, m.cell, m.dim);
            }
        }
    }

    /** Clears queued refresh pulses when the server stops. */
    public static void clear() {
        pendingMarks.clear();
        serverTick = 0;
    }

    /**
     * Postprocesses a bot's public chat line: makes coordinates clickable for FindIt outlines and auto-glows them for
     * online human players in the same dimension.
     */
    public static void onBotPublicChat(ServerChatEvent event, BotManager bots) {
        if (event.player == null || event.component == null || !bots.isBot(event.player)) return;
        int speakerDim = event.player.dimension;
        List<ChatCoords.Span> spans = ChatCoords.find(event.message, speakerDim);
        if (spans.isEmpty()) return;

        IChatComponent linked = linkComponent(event.component, speakerDim);
        if (linked instanceof ChatComponentTranslation tr) {
            event.component = tr;
        }

        List<EntityPlayerMP> humans = onlineHumans(bots);
        if (!humans.isEmpty()) {
            autoGlow(event.username, spans, humans);
        }
    }

    /**
     * Postprocesses a bot's {@code /tell} whisper to a human player: auto-glows any coordinates for that player and,
     * when vanilla {@link CommandMessage} is handling {@code /tell}, links the coordinates inline in the whisper.
     */
    public static void onBotWhisperCommand(CommandEvent event, BotManager bots) {
        if (!(event.sender instanceof EntityPlayerMP speaker) || !bots.isBot(speaker)) return;
        if (event.parameters == null || event.parameters.length < 2) return;
        String cmdName = event.command == null ? "" : event.command.getCommandName();
        if (!(event.command instanceof CommandMessage) && !"tell".equals(cmdName)
            && !"msg".equals(cmdName)
            && !"w".equals(cmdName)) {
            return;
        }
        MinecraftServer server = MinecraftServer.getServer();
        if (server == null || server.getConfigurationManager() == null) return;
        EntityPlayerMP target = server.getConfigurationManager()
            .func_152612_a(event.parameters[0]);
        if (target == null || target == speaker || bots.isBot(target)) return;

        String text = joinArgs(event.parameters, 1);
        List<ChatCoords.Span> spans = ChatCoords.find(text, speaker.dimension);
        if (spans.isEmpty()) return;

        autoGlow(speaker.getCommandSenderName(), spans, Collections.singletonList(target));

        // Only replace CommandMessage itself so custom command mods keep their own formatting if present.
        if (event.command.getClass() == CommandMessage.class) {
            IChatComponent plainBody = ForgeHooks.newChatWithLinks(text);
            IChatComponent linkedBody = linkComponent(plainBody.createCopy(), speaker.dimension);

            ChatComponentTranslation outgoing = new ChatComponentTranslation(
                "commands.message.display.outgoing",
                target.func_145748_c_(),
                plainBody);
            outgoing.getChatStyle()
                .setColor(EnumChatFormatting.GRAY)
                .setItalic(Boolean.TRUE);

            ChatComponentTranslation incoming = new ChatComponentTranslation(
                "commands.message.display.incoming",
                speaker.func_145748_c_(),
                linkedBody);
            incoming.getChatStyle()
                .setColor(EnumChatFormatting.GRAY)
                .setItalic(Boolean.TRUE);

            speaker.addChatMessage(outgoing);
            target.addChatMessage(incoming);
            event.setCanceled(true);
        }
    }

    /**
     * Triggered when a player clicks a coordinate link in chat ({@code /aihighlight}): prefers FindIt's 8-second
     * blinking red x-ray wireframe outline and falls back to ShareWhereIAm's x-ray cube pulse.
     */
    public static boolean highlightOnClick(EntityPlayerMP player, List<ChatCoords.Cell> cells, int dim) {
        if (cells.isEmpty() || player.dimension != dim) return false;
        if (sendFindIt(player, cells)) return true;
        if (MARK.usable()) {
            sendGlowCells("highlight", cells, dim, Collections.singletonList(player));
            return true;
        }
        return false;
    }

    private static void autoGlow(String speakerName, List<ChatCoords.Span> spans,
        Collection<EntityPlayerMP> recipients) {
        if (!MARK.usable() || recipients.isEmpty()) return;
        // Group distinct cells per dimension so multi-coord messages highlight every referenced block simultaneously.
        Set<Integer> dims = new LinkedHashSet<>();
        for (ChatCoords.Span s : spans) dims.add(s.dim());
        for (int dim : dims) {
            List<ChatCoords.Span> dimSpans = new ArrayList<>();
            for (ChatCoords.Span s : spans) {
                if (s.dim() == dim) dimSpans.add(s);
            }
            int[] quotas = allocateGlowQuotas(dimSpans, MAX_GLOW_CELLS);
            Set<ChatCoords.Cell> cells = new LinkedHashSet<>();
            for (int i = 0; i < dimSpans.size(); i++) {
                if (quotas[i] <= 0) continue;
                int room = MAX_GLOW_CELLS - cells.size();
                if (room <= 0) break;
                cells.addAll(dimSpans.get(i).cells(Math.min(room, quotas[i])));
            }
            if (!cells.isEmpty()) {
                sendGlowCells(speakerName, new ArrayList<>(cells), dim, recipients);
            }
        }
    }

    /** Divides {@code budget} fairly across spans so an early range cannot starve later coordinates on the same line. */
    static int[] allocateGlowQuotas(List<ChatCoords.Span> spans, int budget) {
        int n = spans.size();
        int[] quotas = new int[n];
        int[] demands = new int[n];
        for (int i = 0; i < n; i++) {
            demands[i] = (int) Math.min(budget, Math.max(1L, spans.get(i).volume()));
        }
        int remaining = budget;
        while (remaining > 0) {
            int unsatisfied = 0;
            for (int i = 0; i < n; i++) {
                if (quotas[i] < demands[i]) unsatisfied++;
            }
            if (unsatisfied == 0) break;
            int share = Math.max(1, remaining / unsatisfied);
            for (int i = 0; i < n && remaining > 0; i++) {
                if (quotas[i] >= demands[i]) continue;
                int add = Math.min(remaining, Math.min(share, demands[i] - quotas[i]));
                quotas[i] += add;
                remaining -= add;
            }
        }
        return quotas;
    }

    private static void sendGlowCells(String baseKey, List<ChatCoords.Cell> cells, int dim,
        Collection<EntityPlayerMP> recipients) {
        if (!MARK.usable()) return;
        int limit = Math.min(cells.size(), MAX_GLOW_CELLS);
        for (EntityPlayerMP recipient : recipients) {
            if (recipient.dimension != dim || recipient.playerNetServerHandler == null) continue;
            UUID id = recipient.getUniqueID();
            // Drop any earlier refresh pulses from the same speaker key prefix for this recipient.
            String prefix = baseKey + "#";
            pendingMarks.removeIf(m -> m.recipientId.equals(id) && (m.key.equals(baseKey) || m.key.startsWith(prefix)));
            for (int i = 0; i < limit; i++) {
                String key = limit == 1 ? baseKey : baseKey + "#" + (i + 1);
                ChatCoords.Cell cell = cells.get(i);
                if (sendMark(recipient, key, cell, dim)) {
                    for (int offset : REFRESH_OFFSETS_TICKS) {
                        pendingMarks.add(new ScheduledMark(serverTick + offset, id, key, cell, dim));
                    }
                }
            }
        }
    }

    /**
     * Returns a copy of {@code component} with coordinate spans turned into clickable {@code /aihighlight} links while
     * preserving existing click events (player names, URLs), styles, and {@code getUnformattedText()}.
     */
    public static IChatComponent linkComponent(IChatComponent component, int defaultDim) {
        if (component == null) return null;
        int resolvedDim = ChatCoords.messageDim(component.getUnformattedText(), defaultDim);
        return rewriteNode(component, resolvedDim);
    }

    private static IChatComponent rewriteNode(IChatComponent node, int defaultDim) {
        ChatStyle style = node.getChatStyle();
        if (style != null && style.getChatClickEvent() != null) {
            return node;
        }

        if (node instanceof ChatComponentText textNode) {
            String raw = textNode.getChatComponentText_TextValue();
            List<ChatCoords.Span> spans = ChatCoords.find(raw, defaultDim);
            @SuppressWarnings("unchecked")
            List<IChatComponent> siblings = textNode.getSiblings();

            if (spans.isEmpty()) {
                List<IChatComponent> rewrittenSiblings = rewriteSiblings(siblings, defaultDim);
                if (rewrittenSiblings == null) return node;
                ChatComponentText copy = new ChatComponentText(raw);
                copy.setChatStyle(style.createShallowCopy());
                for (IChatComponent s : rewrittenSiblings) copy.appendSibling(s);
                return copy;
            }

            ChatComponentText container = new ChatComponentText("");
            container.setChatStyle(style.createShallowCopy());
            int cursor = 0;
            for (ChatCoords.Span span : spans) {
                if (span.start() > cursor) {
                    container.appendSibling(new ChatComponentText(raw.substring(cursor, span.start())));
                }
                container.appendSibling(makeLink(raw.substring(span.start(), span.end()), span));
                cursor = span.end();
            }
            if (cursor < raw.length()) {
                container.appendSibling(new ChatComponentText(raw.substring(cursor)));
            }
            for (IChatComponent s : siblings) {
                container.appendSibling(rewriteNode(s, defaultDim));
            }
            return container;
        }

        if (node instanceof ChatComponentTranslation tr) {
            Object[] args = tr.getFormatArgs();
            Object[] newArgs = null;
            for (int i = 0; i < args.length; i++) {
                Object arg = args[i];
                Object replaced = arg;
                if (arg instanceof IChatComponent child) {
                    replaced = rewriteNode(child, defaultDim);
                } else if (arg instanceof String s && !ChatCoords.find(s, defaultDim)
                    .isEmpty()) {
                    replaced = rewriteNode(new ChatComponentText(s), defaultDim);
                }
                if (replaced != arg) {
                    if (newArgs == null) newArgs = args.clone();
                    newArgs[i] = replaced;
                }
            }
            @SuppressWarnings("unchecked")
            List<IChatComponent> siblings = tr.getSiblings();
            List<IChatComponent> rewrittenSiblings = rewriteSiblings(siblings, defaultDim);
            if (newArgs == null && rewrittenSiblings == null) return node;

            ChatComponentTranslation copy = new ChatComponentTranslation(
                tr.getKey(),
                newArgs != null ? newArgs : args.clone());
            copy.setChatStyle(style.createShallowCopy());
            for (IChatComponent s : rewrittenSiblings != null ? rewrittenSiblings : siblings) {
                copy.appendSibling(s);
            }
            return copy;
        }

        return node;
    }

    private static List<IChatComponent> rewriteSiblings(List<IChatComponent> siblings, int defaultDim) {
        if (siblings == null || siblings.isEmpty()) return null;
        List<IChatComponent> out = null;
        for (int i = 0; i < siblings.size(); i++) {
            IChatComponent orig = siblings.get(i);
            IChatComponent next = rewriteNode(orig, defaultDim);
            if (next != orig) {
                if (out == null) {
                    out = new ArrayList<>(siblings.size());
                    for (int j = 0; j < i; j++) out.add(siblings.get(j));
                }
            }
            if (out != null) out.add(next);
        }
        return out;
    }

    private static IChatComponent makeLink(String display, ChatCoords.Span span) {
        long count = span.volume();
        String hover = count == 1 ? "Click to highlight " + span.label()
            : "Click to highlight " + span.label() + " (" + count + " blocks)";
        ChatComponentText tip = new ChatComponentText(hover);
        tip.getChatStyle()
            .setColor(EnumChatFormatting.AQUA);

        ChatComponentText link = new ChatComponentText(display);
        link.getChatStyle()
            .setColor(EnumChatFormatting.AQUA)
            .setUnderlined(Boolean.TRUE)
            .setChatClickEvent(new ClickEvent(ClickEvent.Action.RUN_COMMAND, span.command()))
            .setChatHoverEvent(new HoverEvent(HoverEvent.Action.SHOW_TEXT, tip));
        return link;
    }

    private static List<EntityPlayerMP> onlineHumans(BotManager bots) {
        MinecraftServer server = MinecraftServer.getServer();
        if (server == null || server.getConfigurationManager() == null) return Collections.emptyList();
        List<EntityPlayerMP> out = new ArrayList<>();
        for (Object o : server.getConfigurationManager().playerEntityList) {
            if (o instanceof EntityPlayerMP p && !bots.isBot(p) && !(p.playerNetServerHandler instanceof BotConnection)) {
                out.add(p);
            }
        }
        return out;
    }

    private static EntityPlayerMP findOnlineHuman(MinecraftServer server, UUID id) {
        for (Object o : server.getConfigurationManager().playerEntityList) {
            if (o instanceof EntityPlayerMP p && id.equals(p.getUniqueID())
                && !(p.playerNetServerHandler instanceof BotConnection)) {
                return p;
            }
        }
        return null;
    }

    private static String joinArgs(String[] args, int from) {
        StringBuilder sb = new StringBuilder();
        for (int i = from; i < args.length; i++) {
            if (i > from) sb.append(' ');
            sb.append(args[i]);
        }
        return sb.toString();
    }
}
