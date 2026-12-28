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

    /** A single integer without leading zeros (0, 57, -603; never 000 or -0). */
    private static final String INT = "(?:0|-?[1-9]\\d{0,7})";

    /**
     * One axis value or closed interval: 57, -603, 57..58, -583..-589, 57–64, or non-negative 57-64.
     */
    private static final String AXIS = "(?:" + INT + "(?:(?:\\.\\.|\u2013|\u2014)" + INT + "|-(?:0|[1-9]\\d{0,7}))?)";

    /** (x,y,z), (x, y, z), [x, y, z], and axis ranges inside parens or brackets; also (x y z) with spaces. */
    private static final Pattern DELIMITED = Pattern.compile(
        "\\(\\s*(" + AXIS + ")\\s*,\\s*(" + AXIS + ")\\s*,\\s*(" + AXIS + ")\\s*\\)"
            + "|\\[\\s*(" + AXIS + ")\\s*,\\s*(" + AXIS + ")\\s*,\\s*(" + AXIS + ")\\s*\\]"
            + "|\\(\\s*(" + INT + ")\\s+(" + INT + ")\\s+(" + INT + ")\\s*\\)");

    /**
     * Labeled axes in x-y-z or x-z-y order: "x:176, y:59, z:-607", "x=176 y=59 z=-607", "x186 z-606 y52..59".
     */
    private static final Pattern LABELED = Pattern.compile(
        "(?<![A-Za-z0-9_])x\\s*[:=]?\\s*(" + AXIS + ")(?:\\s*,\\s*|\\s+)"
            + "(?:y\\s*[:=]?\\s*(" + AXIS + ")(?:\\s*,\\s*|\\s+)z\\s*[:=]?\\s*(" + AXIS + ")"
            + "|z\\s*[:=]?\\s*(" + AXIS + ")(?:\\s*,\\s*|\\s+)y\\s*[:=]?\\s*(" + AXIS + "))"
            + "(?![A-Za-z0-9_])",
        Pattern.CASE_INSENSITIVE);

    /** Bare comma-separated x,y,z or x, y, z (including ranges like 184,65,-583..-589). */
    private static final Pattern BARE_COMMA = Pattern.compile(
        "(?<![A-Za-z0-9_./:-])(" + AXIS + "),(\\s*)(" + AXIS + "),(\\s*)(" + AXIS + ")(?![A-Za-z0-9_/:]|\\.[A-Za-z0-9])");

    /** Bare space-separated x y z right after a place preposition ("at -510 70 84"). */
    private static final Pattern BARE_SPACE = Pattern.compile(
        "\\b(?:at|near|around|to|from|by|below|above)\\s+~?(" + INT + ")\\s+(" + INT + ")\\s+(" + INT + ")(?![A-Za-z0-9_/:]|\\.[A-Za-z0-9])",
        Pattern.CASE_INSENSITIVE);

    private static final Pattern PLACE_CUE_BEFORE = Pattern.compile(
        "(?:\\b(?:at|near|around|by|from|to|below|above|in|into|under|over)\\s+~?|[~@]\\s*)$",
        Pattern.CASE_INSENSITIVE);

    /** Single axis letter before a bare list like "x 160, 162, 164": lists one axis, not (x, y, z). */
    private static final Pattern SINGLE_AXIS_LIST_BEFORE = Pattern.compile(
        "\\b[xyz]\\s*[:=]?\\s*$",
        Pattern.CASE_INSENSITIVE);

    private static final Pattern DIM_EXPLICIT = Pattern.compile(
        "\\bdim(?:ension)?\\s*[:=]?\\s*(-?\\d{1,4})\\b"
            + "|(?:\\b(?:in|to|from|into)\\s+(?:the\\s+)?|\\(\\s*)(overworld)\\b"
            + "|(?:\\b(?:in|to|from|into)\\s+(?:the\\s+)?|\\(\\s*(?:the\\s+)?)(nether)\\b"
            + "(?!\\s+(?:quartz|brick|bricks|star|wart|rack|reactor|ore|ores|portal|chest|furnace)\\b)"
            + "|(?:\\b(?:in|to|from|into)\\s+|\\(\\s*)(the\\s+end)\\b"
            + "(?!\\s*(?:,|\\bof\\b|\\bstone\\b|\\bportal\\b|\\bchest\\b|\\brod\\b|\\bcity\\b))",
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
            String sx = firstNonNull(dm.group(1), dm.group(4), dm.group(7));
            String sy = firstNonNull(dm.group(2), dm.group(5), dm.group(8));
            String sz = firstNonNull(dm.group(3), dm.group(6), dm.group(9));
            Span span = buildSpan(text, dm.start(), dm.end(), sx, sy, sz, defaultDim);
            if (span != null) found.add(span);
        }

        Matcher lm = LABELED.matcher(text);
        while (lm.find()) {
            if (overlaps(found, lm.start(), lm.end())) continue;
            String sx = lm.group(1);
            String sy = lm.group(2) != null ? lm.group(2) : lm.group(5);
            String sz = lm.group(3) != null ? lm.group(3) : lm.group(4);
            Span span = buildSpan(text, lm.start(), lm.end(), sx, sy, sz, defaultDim);
            if (span != null) found.add(span);
        }

        Matcher cm = BARE_COMMA.matcher(text);
        while (cm.find()) {
            int start = cm.start();
            int end = cm.end();
            if (overlaps(found, start, end)) continue;
            // Minus sign immediately after a word/digit ("2026-12,5,8" or "foo-5,50,5") is subtraction/hyphenation.
            if (text.charAt(start) == '-' && start > 0 && Character.isLetterOrDigit(text.charAt(start - 1))) continue;
            String before = text.substring(Math.max(0, start - 24), start);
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
            if (Math.abs(span.x1) < 16 && Math.abs(span.z1) < 16 && span.x1 >= 0 && span.z1 >= 0) continue;
            found.add(span);
        }

        if (found.size() > 1) found.sort(Comparator.comparingInt(Span::start));
        return found;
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
        if (raw == null || raw.isEmpty()) return null;
        int sepIdx = -1;
        int sepLen = 0;
        int dots = raw.indexOf("..");
        if (dots > 0) {
            sepIdx = dots;
            sepLen = 2;
        } else {
            for (int i = 1; i < raw.length(); i++) {
                char ch = raw.charAt(i);
                if (ch == '\u2013' || ch == '\u2014') {
                    sepIdx = i;
                    sepLen = 1;
                    break;
                }
                if (ch == '-' && raw.charAt(0) != '-') {
                    sepIdx = i;
                    sepLen = 1;
                    break;
                }
            }
        }
        if (sepIdx < 0) {
            Integer v = parseCleanInt(raw, min, max);
            return v == null ? null : new int[] { v, v };
        }
        Integer a = parseCleanInt(raw.substring(0, sepIdx), min, max);
        Integer b = parseCleanInt(raw.substring(sepIdx + sepLen), min, max);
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
        // Prefer an explicit dimension cue right after the coordinate ("at (10,64,10) in the nether"),
        // then right before it ("in dim -1 at (10,64,10)"), then an unambiguous single dimension in the message.
        Integer after = firstDimIn(text.substring(end, Math.min(text.length(), end + 36)));
        if (after != null) return after;
        Integer before = lastDimIn(text.substring(Math.max(0, start - 28), start));
        if (before != null) return before;
        return messageDim(text, defaultDim);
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
        if (m.group(2) != null) return 0;
        if (m.group(3) != null) return -1;
        if (m.group(4) != null) return 1;
        return null;
    }

    private static boolean overlaps(List<Span> spans, int start, int end) {
        for (Span s : spans) {
            if (start < s.end() && end > s.start()) return true;
        }
        return false;
    }

    private static String firstNonNull(String a, String b, String c) {
        return a != null ? a : (b != null ? b : c);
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
