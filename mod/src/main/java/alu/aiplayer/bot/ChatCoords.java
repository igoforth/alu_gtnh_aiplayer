package alu.aiplayer.bot;

import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import com.github.bsideup.jabel.Desugar;

/**
 * Finds 3D block coordinates and block ranges inside chat prose. Kept free of Minecraft types so every pattern and
 * false-positive guard can be exercised directly in unit tests.
 */
public final class ChatCoords {

    private ChatCoords() {}

    public static final int MAX_XZ = 30_000_000;
    public static final int MAX_Y = 255;
    /** Maximum X/Z span when merging two endpoint coordinates ("A to B") into one 3D bounding box. */
    public static final int MAX_PAIR_SPAN = 512;

    /** A single integer without leading zeros (0, 57, -603; never 000 or -0). */
    private static final String INT = "(?:0|-?[1-9]\\d{0,7})";

    /**
     * One axis value or compact closed interval without internal spaces: 57, -603, 57..58, 57...58, -583..-589,
     * 57–64, -618~-616, or non-negative 57-64.
     */
    private static final String AXIS_COMPACT = "(?:" + INT
        + "(?:(?:\\.\\.\\.?|\u2013|\u2014|~|[\u81f3\u5230])"
        + INT
        + "|-(?:0|[1-9]\\d{0,7}))?)";

    /**
     * One axis value or closed interval where internal spaces are unambiguous (inside parens/brackets or labeled axes):
     * adds "172 to 195", "-618 - -616", "53 .. 54", and "53 ~ 54".
     */
    private static final String AXIS_FLEX = "(?:" + INT
        + "(?:(?:\\s*(?:\\.\\.\\.?|\u2013|\u2014|~|[\u81f3\u5230])\\s*|\\s+(?i:to|through|thru)\\s+|\\s+-\\s+)"
        + INT
        + "|-(?:0|[1-9]\\d{0,7}))?)";

    /** (x,y,z), (x, y, z), [x, y, z], and axis ranges inside parens or brackets; also (x y z) / [x y z] with spaces. */
    private static final Pattern DELIMITED = Pattern.compile(
        "\\(\\s*(" + AXIS_FLEX + ")\\s*,\\s*(" + AXIS_FLEX + ")\\s*,\\s*(" + AXIS_FLEX + ")\\s*\\)"
            + "|\\[\\s*(" + AXIS_FLEX + ")\\s*,\\s*(" + AXIS_FLEX + ")\\s*,\\s*(" + AXIS_FLEX + ")\\s*\\]"
            + "|\\(\\s*(" + AXIS_COMPACT + ")\\s+(" + AXIS_COMPACT + ")\\s+(" + AXIS_COMPACT + ")\\s*\\)"
            + "|\\[\\s*(" + AXIS_COMPACT + ")\\s+(" + AXIS_COMPACT + ")\\s+(" + AXIS_COMPACT + ")\\s*\\]");

    private static final String LABELED_SEP = "(?:\\s*[,;/]\\s*|\\s+(?:and|at|on)\\s+|\\s+)";

    /**
     * Labeled axes in any permutation of x, y, z: "x:176, y:59, z:-607", "y=53, z=-618..-616, x=172..195",
     * "x186 z-606 y52..59".
     */
    private static final Pattern LABELED = Pattern.compile(
        "(?<![0-9_])([xyz])\\s*[:=]?\\s*(" + AXIS_FLEX + ")"
            + LABELED_SEP + "([xyz])\\s*[:=]?\\s*(" + AXIS_FLEX + ")"
            + LABELED_SEP + "([xyz])\\s*[:=]?\\s*(" + AXIS_FLEX + ")"
            + "(?![A-Za-z0-9_]|\\.[A-Za-z0-9])",
        Pattern.CASE_INSENSITIVE);

    private static final String PAIR_SEP_EXPR = "(?:\\s+(?:to|through|thru)\\s+|\\s*(?:\\.\\.\\.?|\u2013|\u2014|~|[\u81f3\u5230])\\s*|\\s+-\\s+)";

    /**
     * Two bare comma-separated 3D endpoints joined by a range connector: "172, 53, -618 to 195, 53, -616" or
     * "172,53,-618..195,53,-616". Matched before single {@link #BARE_COMMA} so unspaced ".." between two triples does
     * not get misread as z1..x2 on the first triple.
     */
    private static final Pattern BARE_COMMA_PAIR = Pattern.compile(
        "(?<!\\d)(" + INT + "),(\\s*)(" + INT + "),(\\s*)(" + INT + ")"
            + PAIR_SEP_EXPR
            + "(" + INT + "),(\\s*)(" + INT + "),(\\s*)(" + INT + ")"
            + "(?![A-Za-z0-9_/:]|\\.[A-Za-z0-9]|\\s*,\\s*" + INT + ")",
        Pattern.CASE_INSENSITIVE);

    /** Bare comma-separated x,y,z or x, y, z (including ranges like 184,65,-583..-589). */
    private static final Pattern BARE_COMMA = Pattern.compile(
        "(?<!\\d)(" + AXIS_COMPACT + "),(\\s*)(" + AXIS_COMPACT + "),(\\s*)(" + AXIS_COMPACT + ")(?![A-Za-z0-9_/:]|\\.[A-Za-z0-9])");

    /** Bare space-separated x y z right after a place preposition ("at -510 70 84"). */
    private static final Pattern BARE_SPACE = Pattern.compile(
        "\\b(?:at|near|around|to|from|by|below|above|between)\\s+~?(" + AXIS_COMPACT + ")\\s+(" + AXIS_COMPACT + ")\\s+(" + AXIS_COMPACT + ")(?![A-Za-z0-9_/:]|\\.[A-Za-z0-9])",
        Pattern.CASE_INSENSITIVE);

    private static final Pattern PLACE_CUE_BEFORE = Pattern.compile(
        "(?:(?:(?<!\\d\\s)\\bto|\\b(?:at|near|around|by|from|below|above|between|in|into|under|over))\\s+~?|[~@]\\s*)$",
        Pattern.CASE_INSENSITIVE);

    private static final Pattern PAIR_CONNECTOR = Pattern.compile(PAIR_SEP_EXPR, Pattern.CASE_INSENSITIVE);
    private static final Pattern AND_CONNECTOR = Pattern.compile("\\s+and\\s+|\\s*[\u548c\u4e0e]\\s*", Pattern.CASE_INSENSITIVE);
    private static final Pattern BETWEEN_CUE_BEFORE = Pattern.compile("(?:\\bbetween\\s+|\u5728\\s*)$", Pattern.CASE_INSENSITIVE);
    private static final Pattern AXIS_WORD_SEP = Pattern.compile("\\s+(?:to|through|thru)\\s+", Pattern.CASE_INSENSITIVE);
    private static final Pattern AXIS_SPACED_DASH = Pattern.compile("\\s+-\\s+");

    /** Single axis letter before a bare list like "x 160, 162, 164": lists one axis, not (x, y, z). */
    private static final Pattern SINGLE_AXIS_LIST_BEFORE = Pattern.compile(
        "\\b[xyz]\\s*[:=]?\\s*$",
        Pattern.CASE_INSENSITIVE);

    private static final Pattern DIM_EXPLICIT = Pattern.compile(
        "(?:\\bdim(?:ension)?|\u7ef4\u5ea6)\\s*[:=\uff1a]?\\s*(-?\\d{1,4})(?!\\d)"
            + "|(?:\\b(?:in|to|from|into)\\s+(?:the\\s+)?|\\(\\s*)(overworld)\\b"
            + "|(?:[\u5728\u53bb\u5230\u4ece(\uff08]\\s*)(\u4e3b\u4e16\u754c)"
            + "|(?:\\b(?:in|to|from|into)\\s+(?:the\\s+)?|\\(\\s*(?:the\\s+)?)(nether)\\b"
            + "(?!\\s+(?:quartz|brick|bricks|star|wart|rack|reactor|ore|ores|portal|chest|furnace)\\b)"
            + "|(?:[\u5728\u53bb\u5230\u4ece(\uff08]\\s*)(\u4e0b\u754c|\u5730\u72f1)(?!\u77f3\u82f1|\u7816|\u4e4b\u661f|\u75a3|\u5ca9|\u77ff)"
            + "|(?:\\b(?:in|to|from|into)\\s+|\\(\\s*)(the\\s+end)\\b"
            + "(?!\\s*(?:,|\\bof\\b|\\bstone\\b|\\bportal\\b|\\bchest\\b|\\brod\\b|\\bcity\\b))"
            + "|(?:[\u5728\u53bb\u5230\u4ece(\uff08]\\s*)(\u672b\u5730)(?!\u77f3|\u7bb1|\u70db|\u57ce|\u4f20\u9001\u95e8)",
        Pattern.CASE_INSENSITIVE);

    @Desugar
    public record Cell(int x, int y, int z) {}

    @Desugar
    public record Span(int start, int end, int x1, int y1, int z1, int x2, int y2, int z2, int dim) {

        public boolean isSingle() {
            return x1 == x2 && y1 == y2 && z1 == z2;
        }

        public long volume() {
            return (long) (x2 - x1 + 1) * (long) (y2 - y1 + 1) * (long) (z2 - z1 + 1);
        }

        /** Server command triggered when a player clicks this coordinate span in chat (always well under 100 chars). */
        public String command() {
            if (isSingle()) return "/aihighlight " + dim + " " + x1 + " " + y1 + " " + z1;
            return "/aihighlight " + dim + " " + x1 + " " + y1 + " " + z1 + " " + x2 + " " + y2 + " " + z2;
        }

        /** Clean label for hover tooltips: "(176, 57, -603)" or "(176, 57..58, -604)". */
        public String label() {
            return "(" + axisText(x1, x2) + ", " + axisText(y1, y2) + ", " + axisText(z1, z2) + ")";
        }

        /**
         * Expands the span to at most {@code maxCells} block positions. Small ranges include every cell; boxes larger
         * than {@code maxCells} sample corners and perimeter edges so the outline still frames the whole region.
         */
        public List<Cell> cells(int maxCells) {
            if (maxCells <= 0) return Collections.emptyList();
            if (isSingle()) return Collections.singletonList(new Cell(x1, y1, z1));
            if (volume() <= maxCells) {
                List<Cell> out = new ArrayList<>((int) volume());
                for (int x = x1; x <= x2; x++) {
                    for (int y = y1; y <= y2; y++) {
                        for (int z = z1; z <= z2; z++) {
                            out.add(new Cell(x, y, z));
                        }
                    }
                }
                return out;
            }
            Set<Cell> sampled = new LinkedHashSet<>();
            int[] xs = x1 == x2 ? new int[] { x1 } : new int[] { x1, x2 };
            int[] ys = y1 == y2 ? new int[] { y1 } : new int[] { y1, y2 };
            int[] zs = z1 == z2 ? new int[] { z1 } : new int[] { z1, z2 };
            for (int x : xs) {
                for (int y : ys) {
                    for (int z : zs) {
                        if (sampled.size() < maxCells) sampled.add(new Cell(x, y, z));
                    }
                }
            }
            addEdgeSamples(sampled, maxCells, x1, y1, z1, x2, y1, z1);
            addEdgeSamples(sampled, maxCells, x1, y1, z2, x2, y1, z2);
            addEdgeSamples(sampled, maxCells, x1, y1, z1, x1, y1, z2);
            addEdgeSamples(sampled, maxCells, x2, y1, z1, x2, y1, z2);
            if (y2 > y1) {
                addEdgeSamples(sampled, maxCells, x1, y2, z1, x2, y2, z1);
                addEdgeSamples(sampled, maxCells, x1, y2, z2, x2, y2, z2);
                addEdgeSamples(sampled, maxCells, x1, y2, z1, x1, y2, z2);
                addEdgeSamples(sampled, maxCells, x2, y2, z1, x2, y2, z2);
                for (int x : xs) {
                    for (int z : zs) addEdgeSamples(sampled, maxCells, x, y1, z, x, y2, z);
                }
            }
            return new ArrayList<>(sampled);
        }

        private static String axisText(int a, int b) {
            return a == b ? Integer.toString(a) : a + ".." + b;
        }

        private static void addEdgeSamples(Set<Cell> out, int max, int ax, int ay, int az, int bx, int by, int bz) {
            if (out.size() >= max) return;
            int steps = Math.max(Math.abs(bx - ax), Math.max(Math.abs(by - ay), Math.abs(bz - az)));
            if (steps <= 1) return;
            int stride = Math.max(1, steps / 6);
            for (int s = stride; s < steps && out.size() < max; s += stride) {
                int x = ax + (bx - ax) * s / steps;
                int y = ay + (by - ay) * s / steps;
                int z = az + (bz - az) * s / steps;
                out.add(new Cell(x, y, z));
            }
        }
    }

    /**
     * Finds every non-overlapping 3D coordinate span in {@code text}, ordered from left to right.
     */
    public static List<Span> find(String text, int defaultDim) {
        if (text == null || text.length() < 5) return Collections.emptyList();
        List<Span> found = new ArrayList<>();

        Matcher dm = DELIMITED.matcher(text);
        while (dm.find()) {
            String sx = firstNonNull(dm.group(1), dm.group(4), dm.group(7), dm.group(10));
            String sy = firstNonNull(dm.group(2), dm.group(5), dm.group(8), dm.group(11));
            String sz = firstNonNull(dm.group(3), dm.group(6), dm.group(9), dm.group(12));
            Span span = buildSpan(text, dm.start(), dm.end(), sx, sy, sz, defaultDim);
            if (span != null) found.add(span);
        }

        Matcher lm = LABELED.matcher(text);
        while (lm.find()) {
            int start = lm.start();
            int end = lm.end();
            if (overlaps(found, start, end) || !isCleanStart(text, start, false)) continue;
            String sx = null;
            String sy = null;
            String sz = null;
            for (int g = 1; g <= 5; g += 2) {
                char axis = Character.toLowerCase(lm.group(g).charAt(0));
                String val = lm.group(g + 1);
                if (axis == 'x') sx = val;
                else if (axis == 'y') sy = val;
                else if (axis == 'z') sz = val;
            }
            if (sx == null || sy == null || sz == null) continue;
            Span span = buildSpan(text, start, end, sx, sy, sz, defaultDim);
            if (span != null) found.add(span);
        }

        Matcher pm = BARE_COMMA_PAIR.matcher(text);
        while (pm.find()) {
            int start = pm.start();
            int end = pm.end();
            if (overlaps(found, start, end) || !isCleanStart(text, start, true)) continue;
            String before = stripTrailingFmtCode(text.substring(Math.max(0, start - 24), start));
            if (SINGLE_AXIS_LIST_BEFORE.matcher(before).find()) continue;

            Span a = buildSpan(text, pm.start(1), pm.end(5), pm.group(1), pm.group(3), pm.group(5), defaultDim);
            Span b = buildSpan(text, pm.start(6), pm.end(10), pm.group(6), pm.group(8), pm.group(10), defaultDim);
            if (a == null || b == null) continue;

            boolean hasNeg = a.x1 < 0 || a.z1 < 0 || b.x1 < 0 || b.z1 < 0;
            boolean hasLargeXZ = Math.abs(a.x1) >= 16 || Math.abs(a.z1) >= 16
                || Math.abs(b.x1) >= 16
                || Math.abs(b.z1) >= 16;
            boolean hasPlaceCue = PLACE_CUE_BEFORE.matcher(before).find();
            if (!hasNeg && !hasLargeXZ && !hasPlaceCue) continue;

            Span merged = combinePair(a, b, start, end);
            if (merged != null) {
                found.add(merged);
            } else {
                found.add(a);
                found.add(b);
            }
        }

        Matcher cm = BARE_COMMA.matcher(text);
        while (cm.find()) {
            int start = cm.start();
            int end = cm.end();
            if (overlaps(found, start, end) || !isCleanStart(text, start, true)) continue;
            String before = stripTrailingFmtCode(text.substring(Math.max(0, start - 24), start));
            if (SINGLE_AXIS_LIST_BEFORE.matcher(before).find()) continue;

            Span span = buildSpan(text, start, end, cm.group(1), cm.group(3), cm.group(5), defaultDim);
            if (span == null) continue;

            boolean hasSpaces = !cm.group(2).isEmpty() || !cm.group(4).isEmpty();
            boolean hasRange = !span.isSingle();
            boolean hasNeg = span.x1 < 0 || span.z1 < 0;
            boolean hasLargeXZ = Math.abs(span.x1) >= 16 || Math.abs(span.x2) >= 16
                || Math.abs(span.z1) >= 16
                || Math.abs(span.z2) >= 16;
            boolean hasPlaceCue = PLACE_CUE_BEFORE.matcher(before).find();

            // Bare "10, 20, 30" in prose is a number list unless marked by negative coords, a range, or a place cue;
            // compact "1,3,9" needs at least world-scale x/z (>= 16), negative coords, a range, or a place cue.
            if (hasSpaces) {
                if (!hasNeg && !hasRange && !hasPlaceCue) continue;
            } else {
                if (!hasLargeXZ && !hasNeg && !hasRange && !hasPlaceCue) continue;
            }
            found.add(span);
        }

        Matcher sm = BARE_SPACE.matcher(text);
        while (sm.find()) {
            int start = sm.start(1);
            int end = sm.end(3);
            if (overlaps(found, start, end)) continue;
            Span span = buildSpan(text, start, end, sm.group(1), sm.group(2), sm.group(3), defaultDim);
            if (span == null) continue;
            if (span.isSingle() && Math.abs(span.x1) < 16 && Math.abs(span.z1) < 16 && span.x1 >= 0 && span.z1 >= 0) {
                continue;
            }
            found.add(span);
        }

        if (found.size() > 1) {
            found.sort(Comparator.comparingInt(Span::start));
            found = mergeRangePairs(text, found);
        }
        return found;
    }

    /**
     * Merges adjacent 3D endpoint spans joined by a range connector ("(172, 53, -618) to (195, 53, -616)",
     * "(172,53,-618)..(195,53,-616)", "between (172, 53, -618) and (195, 53, -616)") when they share a dimension and
     * lie within {@link #MAX_PAIR_SPAN}.
     */
    private static List<Span> mergeRangePairs(String text, List<Span> sorted) {
        List<Span> out = new ArrayList<>(sorted.size());
        int i = 0;
        while (i < sorted.size()) {
            Span a = sorted.get(i);
            if (i + 1 < sorted.size()) {
                Span b = sorted.get(i + 1);
                String between = text.substring(a.end(), b.start());
                boolean bracketDash = "-".equals(between) && isClosingBracket(text.charAt(a.end() - 1))
                    && isOpeningBracket(text.charAt(b.start()));
                boolean isRangeSep = bracketDash || PAIR_CONNECTOR.matcher(between).matches();
                if (!isRangeSep && AND_CONNECTOR.matcher(between).matches()) {
                    String before = stripTrailingFmtCode(text.substring(Math.max(0, a.start() - 20), a.start()));
                    isRangeSep = BETWEEN_CUE_BEFORE.matcher(before).find();
                }
                if (isRangeSep) {
                    Span merged = combinePair(a, b, a.start(), b.end());
                    if (merged != null) {
                        out.add(merged);
                        i += 2;
                        continue;
                    }
                }
            }
            out.add(a);
            i++;
        }
        return out;
    }

    private static Span combinePair(Span a, Span b, int start, int end) {
        if (a.dim() != b.dim()) return null;
        int minX = Math.min(a.x1(), b.x1());
        int maxX = Math.max(a.x2(), b.x2());
        int minY = Math.min(a.y1(), b.y1());
        int maxY = Math.max(a.y2(), b.y2());
        int minZ = Math.min(a.z1(), b.z1());
        int maxZ = Math.max(a.z2(), b.z2());
        if ((long) maxX - minX > MAX_PAIR_SPAN || (long) maxZ - minZ > MAX_PAIR_SPAN) return null;
        return new Span(start, end, minX, minY, minZ, maxX, maxY, maxZ, a.dim());
    }

    private static boolean isClosingBracket(char ch) {
        return ch == ')' || ch == ']';
    }

    private static boolean isOpeningBracket(char ch) {
        return ch == '(' || ch == '[';
    }

    /**
     * Checks that {@code start} is not glued onto an identifier, path, date, or decimal, while allowing Angelica
     * {@code &} formatting codes immediately before a coordinate (such as {@code &b172, 53, -618&r}).
     */
    private static boolean isCleanStart(String text, int start, boolean bareNumber) {
        if (start <= 0) return true;
        char prev = text.charAt(start - 1);
        if (text.charAt(start) == '-' && Character.isLetterOrDigit(prev)) {
            return hasPrecedingFmtCode(text, start);
        }
        if (Character.isLetterOrDigit(prev) || prev == '_') {
            return hasPrecedingFmtCode(text, start);
        }
        if (bareNumber && (prev == '.' || prev == '/' || prev == ':' || prev == '-')) {
            return false;
        }
        return true;
    }

    private static boolean hasPrecedingFmtCode(String text, int pos) {
        if (pos >= 2 && text.charAt(pos - 2) == '&' && Character.isLetter(text.charAt(pos - 1))) {
            return pos == 2 || !Character.isLetterOrDigit(text.charAt(pos - 3));
        }
        if (pos >= 8 && text.charAt(pos - 8) == '&' && text.charAt(pos - 7) == '#') {
            for (int i = pos - 6; i < pos; i++) {
                if (Character.digit(text.charAt(i), 16) < 0) return false;
            }
            return pos == 8 || !Character.isLetterOrDigit(text.charAt(pos - 9));
        }
        return false;
    }

    private static String stripTrailingFmtCode(String prefix) {
        int end = prefix.length();
        while (end >= 2) {
            if (prefix.charAt(end - 2) == '&' && Character.isLetterOrDigit(prefix.charAt(end - 1))) {
                end -= 2;
                continue;
            }
            if (end >= 8 && prefix.charAt(end - 8) == '&' && prefix.charAt(end - 7) == '#') {
                boolean hex = true;
                for (int i = end - 6; i < end; i++) {
                    if (Character.digit(prefix.charAt(i), 16) < 0) {
                        hex = false;
                        break;
                    }
                }
                if (hex) {
                    end -= 8;
                    continue;
                }
            }
            break;
        }
        return end == prefix.length() ? prefix : prefix.substring(0, end);
    }

    private static Span buildSpan(String fullText, int start, int end, String sx, String sy, String sz,
        int defaultDim) {
        int[] xr = parseAxis(sx, -MAX_XZ, MAX_XZ);
        int[] yr = parseAxis(sy, 0, MAX_Y);
        int[] zr = parseAxis(sz, -MAX_XZ, MAX_XZ);
        if (xr == null || yr == null || zr == null) return null;
        int dim = resolveDim(fullText, start, end, defaultDim);
        return new Span(start, end, xr[0], yr[0], zr[0], xr[1], yr[1], zr[1], dim);
    }

    static int[] parseAxis(String raw, int min, int max) {
        if (raw == null) return null;
        String trimmed = raw.trim();
        if (trimmed.isEmpty()) return null;
        int sepIdx = -1;
        int sepLen = 0;

        Matcher wm = AXIS_WORD_SEP.matcher(trimmed);
        if (wm.find()) {
            sepIdx = wm.start();
            sepLen = wm.end() - wm.start();
        }
        if (sepIdx < 0) {
            Matcher dm = AXIS_SPACED_DASH.matcher(trimmed);
            if (dm.find()) {
                sepIdx = dm.start();
                sepLen = dm.end() - dm.start();
            }
        }
        if (sepIdx < 0) {
            int dots3 = trimmed.indexOf("...");
            int dots2 = trimmed.indexOf("..");
            if (dots3 > 0) {
                sepIdx = dots3;
                sepLen = 3;
            } else if (dots2 > 0) {
                sepIdx = dots2;
                sepLen = 2;
            } else {
                for (int i = 1; i < trimmed.length(); i++) {
                    char ch = trimmed.charAt(i);
                    if (ch == '\u2013' || ch == '\u2014' || ch == '~' || ch == '\u81f3' || ch == '\u5230') {
                        sepIdx = i;
                        sepLen = 1;
                        break;
                    }
                    if (ch == '-' && trimmed.charAt(0) != '-') {
                        sepIdx = i;
                        sepLen = 1;
                        break;
                    }
                }
            }
        }
        if (sepIdx < 0) {
            Integer v = parseCleanInt(trimmed, min, max);
            return v == null ? null : new int[] { v, v };
        }
        Integer a = parseCleanInt(trimmed.substring(0, sepIdx).trim(), min, max);
        Integer b = parseCleanInt(trimmed.substring(sepIdx + sepLen).trim(), min, max);
        if (a == null || b == null) return null;
        return a <= b ? new int[] { a, b } : new int[] { b, a };
    }

    private static Integer parseCleanInt(String s, int min, int max) {
        if (s.isEmpty()) return null;
        if (s.equals("-0")) return null;
        if (s.length() > 1 && s.charAt(0) == '0') return null;
        if (s.length() > 2 && s.charAt(0) == '-' && s.charAt(1) == '0') return null;
        try {
            long v = Long.parseLong(s);
            if (v < min || v > max) return null;
            return (int) v;
        } catch (NumberFormatException e) {
            return null;
        }
    }

    private static int resolveDim(String text, int start, int end, int defaultDim) {
        // Prefer an explicit dimension cue right after the coordinate within the same clause
        // ("at (10,64,10) in the nether"), then right before it ("in dim -1 at (10,64,10)"),
        // then an unambiguous single dimension in the message.
        String afterSlice = sameClauseAfter(text.substring(end, Math.min(text.length(), end + 36)));
        Integer after = firstDimIn(afterSlice);
        if (after != null) return after;
        Integer before = lastDimIn(text.substring(Math.max(0, start - 28), start));
        if (before != null) return before;
        return messageDim(text, defaultDim);
    }

    private static String sameClauseAfter(String slice) {
        for (int i = 0; i < slice.length(); i++) {
            char ch = slice.charAt(i);
            if (ch == ',' || ch == ';' || ch == '.' || ch == '!' || ch == '?' || ch == '\n'
                || ch == '\uff0c'
                || ch == '\uff1b'
                || ch == '\u3002'
                || ch == '\uff01'
                || ch == '\uff1f') {
                return slice.substring(0, i);
            }
        }
        return slice;
    }

    /**
     * Returns the single dimension explicitly named in {@code text}, or {@code defaultDim} when none (or more than
     * one) is named.
     */
    public static int messageDim(String text, int defaultDim) {
        if (text == null || text.isEmpty()) return defaultDim;
        Integer sole = null;
        Matcher m = DIM_EXPLICIT.matcher(text);
        while (m.find()) {
            Integer d = matchedDim(m);
            if (d == null) continue;
            if (sole != null && !sole.equals(d)) return defaultDim;
            sole = d;
        }
        return sole != null ? sole : defaultDim;
    }

    private static Integer firstDimIn(String slice) {
        Matcher m = DIM_EXPLICIT.matcher(slice);
        return m.find() ? matchedDim(m) : null;
    }

    private static Integer lastDimIn(String slice) {
        Matcher m = DIM_EXPLICIT.matcher(slice);
        Integer last = null;
        while (m.find()) last = matchedDim(m);
        return last;
    }

    private static Integer matchedDim(Matcher m) {
        if (m.group(1) != null) {
            try {
                return Integer.parseInt(m.group(1));
            } catch (NumberFormatException e) {
                return null;
            }
        }
        if (m.group(2) != null || m.group(3) != null) return 0;
        if (m.group(4) != null || m.group(5) != null) return -1;
        if (m.group(6) != null || m.group(7) != null) return 1;
        return null;
    }

    private static boolean overlaps(List<Span> spans, int start, int end) {
        for (Span s : spans) {
            if (start < s.end() && end > s.start()) return true;
        }
        return false;
    }

    private static String firstNonNull(String a, String b, String c, String d) {
        if (a != null) return a;
        if (b != null) return b;
        return c != null ? c : d;
    }

    /** Human-readable dimension name for feedback messages. */
    public static String dimName(int dim) {
        return switch (dim) {
            case 0 -> "the Overworld (dim 0)";
            case -1 -> "the Nether (dim -1)";
            case 1 -> "the End (dim 1)";
            default -> String.format(Locale.ROOT, "dimension %d", dim);
        };
    }
}
