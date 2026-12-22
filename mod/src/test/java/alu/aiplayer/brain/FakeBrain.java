package alu.aiplayer.brain;

import java.io.BufferedReader;
import java.io.File;
import java.io.IOException;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.Map;
import java.util.TreeMap;

/**
 * A stand-in for a brain process, started by the tests with the JVM they run on. Like the real one it takes one
 * line with its token from standard input and stops when standard input ends. It writes down what it saw in the
 * directory named by FAKE_DIR: {@code token} (the line), {@code env} (its whole environment), {@code runs} (one
 * character for each start) and {@code eof} (when its input ended).
 * <p>
 * Its one argument says how it behaves: {@code wait} stops with 0 when its input ends; {@code crash-once} ends
 * with 3 the first time it is started and behaves like wait after that; {@code refuse} ends with 78;
 * {@code deaf} ignores the end of its input.
 */
public final class FakeBrain {

    private FakeBrain() {}

    public static void main(String[] args) throws IOException, InterruptedException {
        File dir = new File(System.getenv("FAKE_DIR"));
        String mode = args.length > 0 ? args[0] : "wait";
        BufferedReader in = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
        String line = in.readLine();
        if (line == null) System.exit(78);
        write(new File(dir, "token"), line);
        StringBuilder env = new StringBuilder();
        for (Map.Entry<String, String> e : new TreeMap<>(System.getenv()).entrySet()) {
            env.append(e.getKey())
                .append('=')
                .append(e.getValue())
                .append('\n');
        }
        write(new File(dir, "env"), env.toString());
        File runs = new File(dir, "runs");
        String before = runs.isFile() ? new String(Files.readAllBytes(runs.toPath()), StandardCharsets.UTF_8) : "";
        write(runs, before + "x");
        System.out.println("fake brain started as " + mode);
        if (mode.equals("refuse")) System.exit(78);
        if (mode.equals("crash-once") && before.isEmpty()) System.exit(3);
        while (in.read() >= 0) {
            // Whatever else comes is ignored, as the brain does.
        }
        write(new File(dir, "eof"), "x");
        if (mode.equals("deaf")) Thread.sleep(600_000);
        System.exit(0);
    }

    private static void write(File file, String text) throws IOException {
        File tmp = new File(file.getPath() + ".tmp");
        Files.write(tmp.toPath(), text.getBytes(StandardCharsets.UTF_8));
        Files.move(tmp.toPath(), file.toPath(), java.nio.file.StandardCopyOption.REPLACE_EXISTING);
    }

    /** The command that starts one with the JVM and class path of the test itself. */
    static java.util.List<String> command(String mode) {
        return java.util.Arrays.asList(
            new File(System.getProperty("java.home"), "bin/java").getPath(),
            "-Xmx32m",
            "-cp",
            System.getProperty("java.class.path"),
            FakeBrain.class.getName(),
            mode);
    }
}
