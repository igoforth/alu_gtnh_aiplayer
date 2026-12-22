package alu.aiplayer.brain;

import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.Locale;

/**
 * Which official Node build fits the machine the server runs on, named the way nodejs.org names its archives.
 */
public final class Platform {

    private Platform() {}

    /** The platform id of this machine ("linux-x64", "win-arm64", …), or null when no official build fits it. */
    public static String current() {
        return id(System.getProperty("os.name"), System.getProperty("os.arch"), isMusl());
    }

    /** What this machine is, for the message that says it is unsupported. */
    public static String describe() {
        return System.getProperty("os.name") + " " + System.getProperty("os.arch") + (isMusl() ? " (musl libc)" : "");
    }

    /**
     * The platform id for the given {@code os.name} and {@code os.arch}, or null when there is none. nodejs.org
     * publishes no build for a musl libc (Alpine), so that is unsupported whatever the processor.
     */
    public static String id(String osName, String osArch, boolean musl) {
        String os = os(osName);
        String arch = arch(osArch);
        if (os == null || arch == null) return null;
        if (musl && os.equals("linux")) return null;
        return os + "-" + arch;
    }

    private static String os(String name) {
        String n = name == null ? "" : name.toLowerCase(Locale.ROOT);
        if (n.startsWith("linux")) return "linux";
        if (n.startsWith("windows")) return "win";
        if (n.startsWith("mac") || n.startsWith("darwin")) return "darwin";
        return null;
    }

    private static String arch(String name) {
        String n = name == null ? "" : name.toLowerCase(Locale.ROOT);
        if (n.equals("amd64") || n.equals("x86_64") || n.equals("x64")) return "x64";
        if (n.equals("aarch64") || n.equals("arm64")) return "arm64";
        return null;
    }

    /** Whether this JVM itself runs on musl: the libraries mapped into the process say so. */
    private static boolean isMusl() {
        String os = System.getProperty("os.name");
        if (os == null || !os.toLowerCase(Locale.ROOT)
            .startsWith("linux")) return false;
        try {
            return mapsNameMusl(
                new String(Files.readAllBytes(new File("/proc/self/maps").toPath()), StandardCharsets.UTF_8));
        } catch (IOException | RuntimeException e) {
            return false;
        }
    }

    /** Whether the text of {@code /proc/self/maps} shows the musl loader or its libc. */
    static boolean mapsNameMusl(String maps) {
        return maps.contains("/ld-musl-") || maps.contains("/libc.musl-");
    }
}
