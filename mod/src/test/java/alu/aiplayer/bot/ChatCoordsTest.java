package alu.aiplayer.bot;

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

    private static void collectClicks(IChatComponent node, List<ClickEvent> out) {
        if (node.getChatStyle() != null && node.getChatStyle().getChatClickEvent() != null) {
            out.add(node.getChatStyle().getChatClickEvent());
        }
        @SuppressWarnings("unchecked")
        List<IChatComponent> siblings = node.getSiblings();
        for (IChatComponent s : siblings) collectClicks(s, out);
    }
}
