package alu.aiplayer.act;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;

import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.List;

import org.junit.jupiter.api.Test;

class ComputerKeysTest {

    private static String strokes(List<ComputerKeys.Stroke> strokes) {
        StringBuilder sb = new StringBuilder();
        for (ComputerKeys.Stroke s : strokes) sb.append(sb.length() == 0 ? "" : ", ")
            .append(s);
        return sb.toString();
    }

    @Test
    void enterIsCode28WithACarriageReturnGoingDownAndComingUp() {
        assertEquals("down 13/28, up 13/28", strokes(ComputerKeys.chord("enter")));
        assertEquals("down 0/200, up 0/200", strokes(ComputerKeys.chord("up")));
        assertEquals("down 9/15, up 9/15", strokes(ComputerKeys.chord("Tab")));
        assertEquals("down 0/88, up 0/88", strokes(ComputerKeys.chord("f12")));
        assertEquals("down 0/68, up 0/68", strokes(ComputerKeys.chord("f10")));
    }

    @Test
    void aChordHoldsItsModifiersAroundTheKeyAndReleasesThemInReverse() {
        // Ctrl+C: left Control is 29, C is 46 and arrives as the control character 3.
        assertEquals("down 0/29, down 3/46, up 3/46, up 0/29", strokes(ComputerKeys.chord("ctrl+c")));
        assertEquals("down 0/29, down 4/32, up 4/32, up 0/29", strokes(ComputerKeys.chord("Ctrl+D")));
        assertEquals(
            "down 0/29, down 0/56, down 3/46, up 3/46, up 0/56, up 0/29",
            strokes(ComputerKeys.chord("ctrl+alt+c")));
        assertEquals("down 0/42, down 9/15, up 9/15, up 0/42", strokes(ComputerKeys.chord("shift+tab")));
        assertEquals("down 0/42, down 65/30, up 65/30, up 0/42", strokes(ComputerKeys.chord("shift+a")));
    }

    @Test
    void aSingleCharacterIsItsKeyOnAUsKeyboardWithShiftWhenItNeedsIt() {
        assertEquals("down 97/30, up 97/30", strokes(ComputerKeys.chord("a")));
        assertEquals("down 32/57, up 32/57", strokes(ComputerKeys.chord(" ")));
        assertEquals("down 0/42, down 63/53, up 63/53, up 0/42", strokes(ComputerKeys.chord("?")));
        assertEquals("down 0/42, down 43/13, up 43/13, up 0/42", strokes(ComputerKeys.chord("+")));
        assertEquals("down 0/29, down 0/42, down 43/13, up 43/13, up 0/42, up 0/29", strokes(ComputerKeys.chord("ctrl++")));
    }

    @Test
    void aNameThatIsNoKeyIsRefusedWithTheNamesThatAre() {
        assertThrows(IllegalArgumentException.class, () -> ComputerKeys.chord(""));
        assertThrows(IllegalArgumentException.class, () -> ComputerKeys.chord("super+c"));
        assertThrows(IllegalArgumentException.class, () -> ComputerKeys.chord("ctrl+ctrl+c"));
        IllegalArgumentException e = assertThrows(IllegalArgumentException.class, () -> ComputerKeys.chord("return key"));
        assertEquals("\"return key\" is no key; keys are " + ComputerKeys.names(), e.getMessage());
    }

    @Test
    void textIsTypedKeyByKeyHoldingShiftAcrossARunOfShiftedCharacters() {
        assertEquals(
            "down 108/38, up 108/38, down 115/31, up 115/31, down 13/28, up 13/28",
            strokes(ComputerKeys.type("ls\n")));
        assertEquals(
            "down 0/42, down 72/35, up 72/35, down 73/23, up 73/23, up 0/42, down 49/2, up 49/2",
            strokes(ComputerKeys.type("HI1")));
        // A character no US key carries comes as an input method sends it: no key code.
        assertEquals("down 20013/0, up 20013/0", strokes(ComputerKeys.type("\u4e2d")));
        assertEquals("down 9/15, up 9/15", strokes(ComputerKeys.type("\r\t")));
        assertThrows(IllegalArgumentException.class, () -> ComputerKeys.type("a\u0003"));
        assertThrows(IllegalArgumentException.class, () -> ComputerKeys.type("\ud83d\ude00"));
    }

    @Test
    void aPathIsMadeOfItsSegmentsWithDotsResolvedAndNeverClimbsAboveTheRoot() {
        assertEquals(Arrays.asList("home", "a.lua"), ComputerKeys.segments("/home/./x/../a.lua"));
        assertEquals(Arrays.asList("etc"), ComputerKeys.segments("/../../etc/"));
        assertEquals(Arrays.asList(), ComputerKeys.segments("/"));
        assertThrows(IllegalArgumentException.class, () -> ComputerKeys.segments("home/a.lua"));
        assertThrows(IllegalArgumentException.class, () -> ComputerKeys.segments("/home/..\\..\\secret"));
        assertThrows(IllegalArgumentException.class, () -> ComputerKeys.segments("/C:/x"));
    }

    @Test
    void aDroppedFileIsNamedAsAClientNamesItRelativeAndWithoutClimbing() {
        assertNull(ComputerKeys.dropNameProblem("a.lua", 128));
        assertNull(ComputerKeys.dropNameProblem("lib/util/a.lua", 128));
        assertNotNull(ComputerKeys.dropNameProblem("/tmp/a.lua", 128));
        assertNotNull(ComputerKeys.dropNameProblem("../a.lua", 128));
        assertNotNull(ComputerKeys.dropNameProblem("a//b", 128));
        assertNotNull(ComputerKeys.dropNameProblem("", 128));
        assertEquals("name is longer than 4 characters", ComputerKeys.dropNameProblem("abcde", 4));
    }

    @Test
    void aReadThatEndsInsideACharacterGivesTheCharactersThatAreWhole() {
        byte[] text = "a\u4e2d\ud83d\ude00".getBytes(StandardCharsets.UTF_8);
        assertEquals(8, text.length);
        assertEquals(8, ComputerKeys.wholeCharacters(text, 8));
        assertEquals(4, ComputerKeys.wholeCharacters(text, 7));
        assertEquals(4, ComputerKeys.wholeCharacters(text, 5));
        assertEquals(4, ComputerKeys.wholeCharacters(text, 4));
        assertEquals(1, ComputerKeys.wholeCharacters(text, 3));
        assertEquals(1, ComputerKeys.wholeCharacters(text, 2));
        assertEquals(1, ComputerKeys.wholeCharacters(text, 1));
        assertEquals(0, ComputerKeys.wholeCharacters(text, 0));
    }
}
