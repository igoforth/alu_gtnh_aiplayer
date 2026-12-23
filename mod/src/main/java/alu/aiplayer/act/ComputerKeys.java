package alu.aiplayer.act;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * What a client sends to an OpenComputers screen for a key: a character and a key code, once going down and once
 * coming up. The codes are LWJGL 2's, laid out as on a US keyboard, since that is what the programs on the computer
 * compare against (Enter is 28, left Control 29). Free of Minecraft, so that it can be tested by itself.
 */
public final class ComputerKeys {

    private ComputerKeys() {}

    public static final int LCONTROL = 29;
    public static final int LSHIFT = 42;
    public static final int LMENU = 56;
    public static final int ENTER = 28;

    /** One key going down or coming up. */
    public static final class Stroke {

        public final boolean down;
        public final char character;
        public final int code;

        Stroke(boolean down, char character, int code) {
            this.down = down;
            this.character = character;
            this.code = code;
        }

        @Override
        public String toString() {
            return (down ? "down " : "up ") + (int) character + "/" + code;
        }
    }

    /** Keys that have a name: {character, code}. */
    private static final Map<String, int[]> NAMED = new HashMap<>();
    /** The characters of a US keyboard without Shift, by code. */
    private static final Map<Character, Integer> PLAIN = new HashMap<>();
    /** Those with Shift held, by the code of the key they are on. */
    private static final Map<Character, Integer> SHIFTED = new HashMap<>();

    static {
        named("enter", 13, ENTER);
        named("return", 13, ENTER);
        named("tab", 9, 15);
        named("backspace", 8, 14);
        named("escape", 27, 1);
        named("esc", 27, 1);
        named("space", ' ', 57);
        named("up", 0, 200);
        named("down", 0, 208);
        named("left", 0, 203);
        named("right", 0, 205);
        named("home", 0, 199);
        named("end", 0, 207);
        named("pageup", 0, 201);
        named("pagedown", 0, 209);
        named("insert", 0, 210);
        named("delete", 127, 211);
        named("plus", '+', 13);
        for (int i = 1; i <= 10; i++) named("f" + i, 0, 58 + i);
        named("f11", 0, 87);
        named("f12", 0, 88);

        row("1234567890-=", 2);
        row("qwertyuiop[]", 16);
        row("asdfghjkl;'`", 30);
        row("\\zxcvbnm,./", 43);
        PLAIN.put(' ', 57);
        shiftedRow("!@#$%^&*()_+", 2);
        shiftedRow("QWERTYUIOP{}", 16);
        shiftedRow("ASDFGHJKL:\"~", 30);
        shiftedRow("|ZXCVBNM<>?", 43);
    }

    private static void named(String name, int character, int code) {
        NAMED.put(name, new int[] { character, code });
    }

    private static void row(String keys, int first) {
        for (int i = 0; i < keys.length(); i++) PLAIN.put(keys.charAt(i), first + i);
    }

    private static void shiftedRow(String keys, int first) {
        for (int i = 0; i < keys.length(); i++) SHIFTED.put(keys.charAt(i), first + i);
    }

    /** The names {@link #chord} knows besides single characters, for an error message. */
    public static String names() {
        return "enter, tab, backspace, escape, space, up, down, left, right, home, end, pageup, pagedown, insert, delete, f1..f12, "
            + "or one character, each with ctrl+, alt+ or shift+ in front (ctrl+c, ctrl+alt+c)";
    }

    /**
     * One key or chord by name ("enter", "ctrl+c", "ctrl+alt+c", "shift+tab", "a"): the modifiers go down in the
     * order given, the key goes down and up, the modifiers come up in reverse.
     *
     * @throws IllegalArgumentException for a name that is no key
     */
    public static List<Stroke> chord(String spec) {
        if (spec == null || spec.isEmpty()) throw new IllegalArgumentException("a key name is empty");
        String rest = spec;
        List<Integer> modifiers = new ArrayList<>();
        boolean ctrl = false, shift = false;
        while (true) {
            int plus = rest.indexOf('+');
            if (plus <= 0 || plus == rest.length() - 1) break;
            String head = rest.substring(0, plus)
                .trim()
                .toLowerCase(Locale.ROOT);
            int code;
            if (head.equals("ctrl") || head.equals("control")) {
                code = LCONTROL;
                ctrl = true;
            } else if (head.equals("alt")) {
                code = LMENU;
            } else if (head.equals("shift")) {
                code = LSHIFT;
                shift = true;
            } else {
                throw new IllegalArgumentException("\"" + spec + "\" is no key: " + head + " is not ctrl, alt or shift");
            }
            if (modifiers.contains(code)) throw new IllegalArgumentException("\"" + spec + "\" names " + head + " twice");
            modifiers.add(code);
            rest = rest.substring(plus + 1);
        }
        String name = rest.length() == 1 ? rest : rest.trim();
        int[] key = NAMED.get(name.toLowerCase(Locale.ROOT));
        char character;
        int code;
        boolean implicitShift = false;
        if (key != null) {
            character = (char) key[0];
            code = key[1];
            if (name.equalsIgnoreCase("plus")) implicitShift = !shift;
        } else if (name.length() == 1) {
            char c = name.charAt(0);
            // In a chord the letter names its key, however it is written: Ctrl+D is Ctrl+d.
            if (!modifiers.isEmpty() && Character.isLetter(c)) c = shift ? Character.toUpperCase(c) : Character.toLowerCase(c);
            if (PLAIN.containsKey(c)) {
                code = PLAIN.get(c);
            } else if (SHIFTED.containsKey(c)) {
                code = SHIFTED.get(c);
                implicitShift = !shift;
            } else {
                throw new IllegalArgumentException("\"" + spec + "\" is no key of a US keyboard; type other characters with text or paste");
            }
            character = c;
        } else {
            throw new IllegalArgumentException("\"" + spec + "\" is no key; keys are " + names());
        }
        // With Control held a client reports a letter as its control character (Ctrl+C is 3, Ctrl+D is 4).
        if (ctrl && Character.isLetter(character)) character = (char) (Character.toLowerCase(character) - 'a' + 1);
        List<Stroke> out = new ArrayList<>();
        for (int m : modifiers) out.add(new Stroke(true, (char) 0, m));
        if (implicitShift) out.add(new Stroke(true, (char) 0, LSHIFT));
        out.add(new Stroke(true, character, code));
        out.add(new Stroke(false, character, code));
        if (implicitShift) out.add(new Stroke(false, (char) 0, LSHIFT));
        for (int i = modifiers.size() - 1; i >= 0; i--) out.add(new Stroke(false, (char) 0, modifiers.get(i)));
        return out;
    }

    /**
     * Text typed key by key: a line feed is Enter, a tab is Tab, a character above Shift on its key is typed with
     * Shift held, and a character no US key carries arrives as an input method sends it, with code 0.
     *
     * @throws IllegalArgumentException for a control character other than tab and line feed, or half a surrogate pair
     */
    public static List<Stroke> type(String text) {
        List<Stroke> out = new ArrayList<>();
        boolean shiftHeld = false;
        for (int i = 0; i < text.length(); i++) {
            char c = text.charAt(i);
            if (c == '\r') continue;
            char character = c;
            int code;
            boolean shift = false;
            if (c == '\n') {
                character = 13;
                code = ENTER;
            } else if (c == '\t') {
                code = 15;
            } else if (c < 32 || c == 127) {
                throw new IllegalArgumentException("text has a control character (code " + (int) c + "); send it as a key");
            } else if (Character.isSurrogate(c)) {
                throw new IllegalArgumentException("text has a character outside the basic plane, which a key press cannot carry; use paste");
            } else if (PLAIN.containsKey(c)) {
                code = PLAIN.get(c);
            } else if (SHIFTED.containsKey(c)) {
                code = SHIFTED.get(c);
                shift = true;
            } else {
                code = 0;
            }
            if (shift != shiftHeld) {
                out.add(new Stroke(shift, (char) 0, LSHIFT));
                shiftHeld = shift;
            }
            out.add(new Stroke(true, character, code));
            out.add(new Stroke(false, character, code));
        }
        if (shiftHeld) out.add(new Stroke(false, (char) 0, LSHIFT));
        return out;
    }

    /**
     * A path as OpenOS reads it, made absolute and free of "." and "..": its segments. ".." above the root stays at
     * the root, as on the computer.
     *
     * @throws IllegalArgumentException for a path that is not absolute or has a character no file name there has
     */
    public static List<String> segments(String path) {
        if (path == null || !path.startsWith("/")) throw new IllegalArgumentException("path must be absolute, starting with /");
        List<String> out = new ArrayList<>();
        for (String s : path.split("/")) {
            if (s.isEmpty() || s.equals(".")) continue;
            if (s.equals("..")) {
                if (!out.isEmpty()) out.remove(out.size() - 1);
                continue;
            }
            if (s.indexOf('\\') >= 0 || s.indexOf('\0') >= 0 || s.indexOf(':') >= 0) {
                throw new IllegalArgumentException("path has a segment that is no file name: " + s);
            }
            out.add(s);
        }
        return out;
    }

    /**
     * Why a name is not one a client's file drop can carry, or null when it is. A client names the file it drops, or
     * the files of a folder it drops by their path inside that folder: never an absolute path or one that climbs.
     */
    public static String dropNameProblem(String name, int maxLength) {
        if (name == null || name.isEmpty()) return "name is empty";
        if (name.length() > maxLength) return "name is longer than " + maxLength + " characters";
        if (name.startsWith("/")) return "name must be relative: a dropped file lands under the directory the computer's shell is in";
        for (String s : name.split("/", -1)) {
            if (s.isEmpty() || s.equals(".") || s.equals("..")) return "name must be plain segments joined by /, without . or ..";
            if (s.indexOf('\\') >= 0 || s.indexOf('\0') >= 0) return "name has a character no file name carries";
        }
        return null;
    }

    /**
     * How many of the bytes can be decoded as UTF-8 without ending in the middle of a character: all of them, or up
     * to three fewer when the last character is cut off. A sequence that is wrong anywhere else is not looked for.
     */
    public static int wholeCharacters(byte[] bytes, int length) {
        int i = length - 1;
        int back = 0;
        while (i >= 0 && back < 3 && (bytes[i] & 0xC0) == 0x80) {
            i--;
            back++;
        }
        if (i < 0) return length;
        int lead = bytes[i] & 0xFF;
        int need = lead >= 0xF0 ? 4 : lead >= 0xE0 ? 3 : lead >= 0xC0 ? 2 : 1;
        return need > back + 1 ? i : length;
    }
}
