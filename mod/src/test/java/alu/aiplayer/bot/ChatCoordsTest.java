package alu.aiplayer.bot;

import static org.junit.jupiter.api.Assertions.assertArrayEquals;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertSame;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.util.ArrayList;
import java.util.List;

import net.minecraft.event.ClickEvent;
import net.minecraft.util.ChatComponentText;
import net.minecraft.util.ChatComponentTranslation;
import net.minecraft.util.EnumChatFormatting;
import net.minecraft.util.IChatComponent;

import org.junit.jupiter.api.Test;

class ChatCoordsTest {

    @Test
    void detectsDominantAndVariantBotFormats() {
        // 1. Dominant (x,y,z) and (x, y, z)
        List<ChatCoords.Span> s1 = ChatCoords.find("Boss, door's in at (176,58,-603), tunnel open.", 0);
        assertEquals(1, s1.size());
        assertEquals("(176,58,-603)", "Boss, door's in at (176,58,-603), tunnel open.".substring(s1.get(0).start(), s1.get(0).end()));
        assertEquals("/aihighlight 0 176 58 -603", s1.get(0).command());

        List<ChatCoords.Span> s2 = ChatCoords.find("Advanced Centrifuge at (294, 4, 920) blew up.", 0);
        assertEquals(1, s2.size());
        assertEquals("/aihighlight 0 294 4 920", s2.get(0).command());

        // 2. Bare x,y,z in public chat and multi-chest lists inside prose parens
        List<ChatCoords.Span> s3 = ChatCoords.find("Grave found, ian. Delta spotted it at 155,60,-598.", 0);
        assertEquals(1, s3.size());
        assertEquals("/aihighlight 0 155 60 -598", s3.get(0).command());

        String chests = "Delta says the ore chests are nearly full (169,59,-613 and 172,58,-613 full; 169,58,-613 has 8 slots)";
        List<ChatCoords.Span> s4 = ChatCoords.find(chests, 0);
        assertEquals(3, s4.size());
        assertEquals("/aihighlight 0 169 59 -613", s4.get(0).command());
        assertEquals("/aihighlight 0 172 58 -613", s4.get(1).command());
        assertEquals("/aihighlight 0 169 58 -613", s4.get(2).command());

        // 3. Ranges (.., en-dash, descending negative range) and labeled x/y/z in any order
        String pipes = "did you pull the tin pipes at x186 z-606 y52..59 or by (186..187,52,-608)?";
        List<ChatCoords.Span> s5 = ChatCoords.find(pipes, 0);
        assertEquals(2, s5.size());
        assertEquals("/aihighlight 0 186 52 -606 186 59 -606", s5.get(0).command());
        assertEquals(8, s5.get(0).cells(64).size());
        assertEquals("/aihighlight 0 186 52 -608 187 52 -608", s5.get(1).command());
        assertEquals(2, s5.get(1).cells(64).size());

        List<ChatCoords.Span> s6 = ChatCoords.find("tin spur (184,65,-583..-589) and ladder (169,57\u201364,-606)", 0);
        assertEquals(2, s6.size());
        assertEquals("/aihighlight 0 184 65 -589 184 65 -583", s6.get(0).command());
        assertEquals(7, s6.get(0).cells(64).size());
        assertEquals("/aihighlight 0 169 57 -606 169 64 -606", s6.get(1).command());

        // 4. Labeled x:.., y:.., z:.. and space-separated after preposition
        List<ChatCoords.Span> s7 = ChatCoords.find("Computer at x:176, y:59, z:-607 and portal at -510 70 84", 0);
        assertEquals(2, s7.size());
        assertEquals("/aihighlight 0 176 59 -607", s7.get(0).command());
        assertEquals("/aihighlight 0 -510 70 84", s7.get(1).command());
    }

    @Test
    void rejectsNonCoordinateNumbersAnd2dPairs() {
        assertTrue(ChatCoords.find("Tank holds 1,000,000 mB and 2,700 mB LF.", 0).isEmpty());
        assertTrue(ChatCoords.find("Slots 1,3,9 and tiers 1, 2, 3 are ready.", 0).isEmpty());
        assertTrue(ChatCoords.find("Every second block (x 160, 162, 164 and on) at z 934.", 0).isEmpty());
        assertTrue(ChatCoords.find("Release claim (5,-38) and goto (170,-606) at 15:51:45 on 2026-12-27.", 0).isEmpty());
        assertTrue(ChatCoords.find("Running v0.7.0 on MC 1.7.10.", 0).isEmpty());
        assertTrue(ChatCoords.find("Out of world height (176, 260, -603).", 0).isEmpty());
        assertTrue(ChatCoords.find("Decimal 176,58,-603.5 is not a block coordinate.", 0).isEmpty());
    }

    @Test
    void resolvesDimensionsWithoutTrippingOnItemNamesOrIdioms() {
        // Item names and English idioms must NOT flip the speaker's dimension
        List<ChatCoords.Span> quartz = ChatCoords.find("Put the Nether Quartz and End Stone in (162,56,-611).", 0);
        assertEquals(1, quartz.size());
        assertEquals(0, quartz.get(0).dim());

        List<ChatCoords.Span> idiom = ChatCoords.find("In the end, put the hopper at the end of the line at (176,57,-603).", 0);
        assertEquals(1, idiom.size());
        assertEquals(0, idiom.get(0).dim());

        // Real dimension phrases override speaker dimension
        List<ChatCoords.Span> nether = ChatCoords.find("Portal exit is at (-22,64,78) in the nether.", 0);
        assertEquals(-1, nether.get(0).dim());

        List<ChatCoords.Span> twilight = ChatCoords.find("Miner running at (80,63,-596) in dim 7.", 0);
        assertEquals(7, twilight.get(0).dim());

        List<ChatCoords.Span> mixed = ChatCoords.find("Overworld side (176,58,-603) in overworld; portal (-22,64,78) in the nether.", 0);
        assertEquals(2, mixed.size());
        assertEquals(0, mixed.get(0).dim());
        assertEquals(-1, mixed.get(1).dim());
    }

    @Test
    void largeRangeSamplesCornersAndEdgesWithinCap() {
        ChatCoords.Span box = new ChatCoords.Span(0, 10, 100, 4, 200, 120, 4, 220, 0);
        assertFalse(box.isSingle());
        assertEquals(441L, box.volume());
        List<ChatCoords.Cell> sampled = box.cells(16);
        assertEquals(16, sampled.size());
        assertTrue(sampled.contains(new ChatCoords.Cell(100, 4, 200)));
        assertTrue(sampled.contains(new ChatCoords.Cell(100, 4, 220)));
        assertTrue(sampled.contains(new ChatCoords.Cell(120, 4, 200)));
        assertTrue(sampled.contains(new ChatCoords.Cell(120, 4, 220)));
    }

    @Test
    void linksChatComponentsPreservingUnformattedTextAndExistingClickEvents() {
        ChatComponentText speaker = new ChatComponentText("Alpha");
        speaker.getChatStyle()
            .setChatClickEvent(new ClickEvent(ClickEvent.Action.SUGGEST_COMMAND, "/msg Alpha "));

        ChatComponentText body = new ChatComponentText("Check chest at (176,58,-603) and 169,59,-613.");
        ChatComponentTranslation chat = new ChatComponentTranslation("chat.type.text", speaker, body);

        String beforeText = chat.getUnformattedText();
        IChatComponent linked = BlockHighlights.linkComponent(chat, 0);
        assertEquals(beforeText, linked.getUnformattedText());

        // Speaker click event is untouched
        ChatComponentTranslation tr = (ChatComponentTranslation) linked;
        assertSame(speaker, tr.getFormatArgs()[0]);

        List<ClickEvent> clicks = new ArrayList<>();
        collectClicks((IChatComponent) tr.getFormatArgs()[1], clicks);
        assertEquals(2, clicks.size());
        assertEquals(ClickEvent.Action.RUN_COMMAND, clicks.get(0).getAction());
        assertEquals("/aihighlight 0 176 58 -603", clicks.get(0).getValue());
        assertEquals("/aihighlight 0 169 59 -613", clicks.get(1).getValue());

        // Whisper style inheritance: non-coordinate text stays gray italic, link is aqua underlined
        ChatComponentText whisperBody = new ChatComponentText("Dropped near (185,50,-610), want them?");
        ChatComponentTranslation whisper = new ChatComponentTranslation(
            "commands.message.display.incoming",
            speaker,
            whisperBody);
        whisper.getChatStyle()
            .setColor(EnumChatFormatting.GRAY)
            .setItalic(Boolean.TRUE);
        IChatComponent linkedWhisper = BlockHighlights.linkComponent(whisper, 0);
        assertEquals(whisper.getUnformattedText(), linkedWhisper.getUnformattedText());

        IChatComponent rewrittenBody = (IChatComponent) ((ChatComponentTranslation) linkedWhisper).getFormatArgs()[1];
        @SuppressWarnings("unchecked")
        List<IChatComponent> parts = rewrittenBody.getSiblings();
        assertEquals(3, parts.size());
        assertEquals("Dropped near ", parts.get(0).getUnformattedTextForChat());
        assertEquals("(185,50,-610)", parts.get(1).getUnformattedTextForChat());
        assertEquals(EnumChatFormatting.AQUA, parts.get(1).getChatStyle().getColor());
        assertTrue(parts.get(1).getChatStyle().getUnderlined());
        assertNotNull(parts.get(1).getChatStyle().getChatHoverEvent());
        assertEquals(", want them?", parts.get(2).getUnformattedTextForChat());
    }

    @Test
    void detectsCoordinateRangesAcrossCornerPairsPermutedLabelsAndFormattingCodes() {
        // Alpha's live corner-pair trench ranges: bare "x1, y1, z1 to x2, y2, z2"
        String ewLine = "E-W 3x1 trench: 172, 53, -618 to 195, 53, -616 (2x2: 172, 53, -618 to 195, 54, -617).";
        List<ChatCoords.Span> ew = ChatCoords.find(ewLine, 0);
        assertEquals(2, ew.size());
        assertEquals("172, 53, -618 to 195, 53, -616", ewLine.substring(ew.get(0).start(), ew.get(0).end()));
        assertEquals("/aihighlight 0 172 53 -618 195 53 -616", ew.get(0).command());
        assertEquals(72L, ew.get(0).volume());
        assertEquals("172, 53, -618 to 195, 54, -617", ewLine.substring(ew.get(1).start(), ew.get(1).end()));
        assertEquals("/aihighlight 0 172 53 -618 195 54 -617", ew.get(1).command());
        assertEquals(96L, ew.get(1).volume());

        String nsLine = "N-S 3x1 trench: 180, 56, -621 to 182, 56, -607. Alt N-S 2x2: 175, 55, -621 to 176, 56, -607.";
        List<ChatCoords.Span> ns = ChatCoords.find(nsLine, 0);
        assertEquals(2, ns.size());
        assertEquals("/aihighlight 0 180 56 -621 182 56 -607", ns.get(0).command());
        assertEquals("/aihighlight 0 175 55 -621 176 56 -607", ns.get(1).command());
        assertArrayEquals(new int[] { 8, 8 }, BlockHighlights.allocateGlowQuotas(ns, 16));

        // Alpha's live labeled-axis trenches starting with y= instead of x=, ignoring trailing 2-axis note
        String yFirst = "Clean E-W 3x1 trench: y=53, z=-618..-616, x=172..195 (or 2x2 at y=53..54, z=-618..-617).";
        List<ChatCoords.Span> yf = ChatCoords.find(yFirst, 0);
        assertEquals(1, yf.size());
        assertEquals("y=53, z=-618..-616, x=172..195", yFirst.substring(yf.get(0).start(), yf.get(0).end()));
        assertEquals("/aihighlight 0 172 53 -618 195 53 -616", yf.get(0).command());

        String yxFirst = "Clean N-S 3x1 trench: y=56, x=180..182, z=-621..-607";
        List<ChatCoords.Span> yxf = ChatCoords.find(yxFirst, 0);
        assertEquals(1, yxf.size());
        assertEquals("/aihighlight 0 180 56 -621 182 56 -607", yxf.get(0).command());

        // Delimited corner pairs: "to", "..", "-", "between A and B", and "to" / "~" inside axes
        List<ChatCoords.Span> pTo = ChatCoords.find("Dig (172, 53, -618) to (195, 53, -616) and (180,56,-621)..(182,56,-607).", 0);
        assertEquals(2, pTo.size());
        assertEquals("/aihighlight 0 172 53 -618 195 53 -616", pTo.get(0).command());
        assertEquals("/aihighlight 0 180 56 -621 182 56 -607", pTo.get(1).command());

        List<ChatCoords.Span> pDash = ChatCoords.find("Box (172,53,-618)-(174,55,-616) or between (10,64,20) and (12,64,24).", 0);
        assertEquals(2, pDash.size());
        assertEquals("/aihighlight 0 172 53 -618 174 55 -616", pDash.get(0).command());
        assertEquals("/aihighlight 0 10 64 20 12 64 24", pDash.get(1).command());

        List<ChatCoords.Span> pAxis = ChatCoords.find("Lane (172 to 195, 53, -618~-616) or 172,53,-618..195,53,-616.", 0);
        assertEquals(2, pAxis.size());
        assertEquals("/aihighlight 0 172 53 -618 195 53 -616", pAxis.get(0).command());
        assertEquals("/aihighlight 0 172 53 -618 195 53 -616", pAxis.get(1).command());

        // Angelica & formatting codes wrapping bare coords and Chinese dimension cues
        List<ChatCoords.Span> fmt = ChatCoords.find("Spine &b172, 53, -618 to 195, 53, -616&r and &ey=56, x=180..182, z=-621..-607&r.", 0);
        assertEquals(2, fmt.size());
        assertEquals("/aihighlight 0 172 53 -618 195 53 -616", fmt.get(0).command());
        assertEquals("/aihighlight 0 180 56 -621 182 56 -607", fmt.get(1).command());

        List<ChatCoords.Span> zhDim = ChatCoords.find("\u4f20\u9001\u95e8\u5728\u4e0b\u754c (-22..0, 64, 78..80)\uff0c\u77ff\u673a\u5728 \u7ef4\u5ea6 7 (80, 63, -596)\u3002", 0);
        assertEquals(2, zhDim.size());
        assertEquals(-1, zhDim.get(0).dim());
        assertEquals(7, zhDim.get(1).dim());

        List<ChatCoords.Span> preClauseDim = ChatCoords.find("Portal in the nether (-22,64,78), miner in dim 7 (80,63,-596).", 0);
        assertEquals(2, preClauseDim.size());
        assertEquals(-1, preClauseDim.get(0).dim());
        assertEquals(7, preClauseDim.get(1).dim());

        // Guards: comma-separated list after a z-range stays two items; cross-map >512 endpoints stay separate; prose lists rejected
        List<ChatCoords.Span> listAfterRange = ChatCoords.find("Pipes at 186, 52, -608..-606, 190, 52, -608.", 0);
        assertEquals(2, listAfterRange.size());
        assertEquals("/aihighlight 0 186 52 -608 186 52 -606", listAfterRange.get(0).command());
        assertEquals("/aihighlight 0 190 52 -608", listAfterRange.get(1).command());

        List<ChatCoords.Span> far = ChatCoords.find("Rail runs from (172, 64, -618) to (1200, 64, 900).", 0);
        assertEquals(2, far.size());
        assertTrue(far.get(0).isSingle() && far.get(1).isSingle());

        assertTrue(ChatCoords.find("Upgrade tiers 1, 2, 3 to 4, 5, 6.", 0).isEmpty());

        // Glow quota gives a single block 1 cell and lets an accompanying range use the remaining 15
        List<ChatCoords.Span> rangeAndPoint = ChatCoords.find("Trench (172..195, 53, -618..-616) feeds chest (183, 57, -616).", 0);
        assertEquals(2, rangeAndPoint.size());
        assertArrayEquals(new int[] { 15, 1 }, BlockHighlights.allocateGlowQuotas(rangeAndPoint, 16));
    }

    private static void collectClicks(IChatComponent node, List<ClickEvent> out) {
        if (node.getChatStyle() != null && node.getChatStyle().getChatClickEvent() != null) {
            out.add(node.getChatStyle().getChatClickEvent());
        }
        @SuppressWarnings("unchecked")
        List<IChatComponent> siblings = node.getSiblings();
        for (IChatComponent s : siblings) collectClicks(s, out);
    }
}
