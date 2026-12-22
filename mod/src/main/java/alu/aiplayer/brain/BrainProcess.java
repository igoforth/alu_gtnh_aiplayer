package alu.aiplayer.brain;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.List;
import java.util.Map;
import java.util.concurrent.TimeUnit;

import com.google.gson.JsonObject;

/**
 * One run of a brain: the child process, its log file and the pipe to its standard input.
 * <p>
 * The pipe carries one line, the bridge token, and is then kept open and never written again. The brain takes its
 * end as "my parent is gone" and shuts down in good order, so closing it is how a brain is asked to stop, and a
 * server that is killed outright leaves no brain behind: the system closes the pipe for it. The token travels this
 * way because arguments and environment can be read by other processes, and the brain hands its environment on to
 * programs it starts itself.
 * <p>
 * What the process prints goes straight to its log file, appended by the system, so there is no thread copying it
 * and no pipe that fills up.
 */
public final class BrainProcess implements BrainSupervisor.Running {

    /** A log at least this long is set aside when a brain starts. */
    public static final long LOG_ROTATE_BYTES = 10L << 20;
    /** How many logs that were set aside are kept: {@code <id>.log.1} (the newest) to {@code <id>.log.5}. */
    public static final int LOG_KEEP = 5;

    private final Process process;
    private final Object inputLock = new Object();
    private OutputStream input;

    private BrainProcess(Process process, OutputStream input) {
        this.process = process;
        this.input = input;
    }

    /**
     * Starts the process and hands it the token.
     *
     * @param command     the whole command line; nothing is added to it
     * @param cwd         its working directory
     * @param environment its whole environment; nothing of this JVM's own is inherited
     * @param log         receives what it prints, after earlier runs' output
     */
    public static BrainProcess start(List<String> command, File cwd, Map<String, String> environment, File log,
        String token) throws IOException {
        File logs = log.getAbsoluteFile()
            .getParentFile();
        if (!logs.isDirectory() && !logs.mkdirs()) throw new IOException("cannot create " + logs);
        rotate(log, LOG_ROTATE_BYTES, LOG_KEEP);
        String stamp = new SimpleDateFormat("yyyy-MM-dd HH:mm:ss").format(new Date());
        try (OutputStream out = new FileOutputStream(log, true)) {
            out.write(("==== started " + stamp + " ====\n").getBytes(StandardCharsets.UTF_8));
        }
        ProcessBuilder builder = new ProcessBuilder(command);
        builder.directory(cwd);
        Map<String, String> env = builder.environment();
        env.clear();
        env.putAll(environment);
        builder.redirectErrorStream(true);
        builder.redirectOutput(ProcessBuilder.Redirect.appendTo(log));
        Process process = builder.start();
        OutputStream input = process.getOutputStream();
        JsonObject line = new JsonObject();
        line.addProperty("token", token);
        try {
            // At once: the brain gives up when the line has not come ten seconds after it started.
            input.write((line + "\n").getBytes(StandardCharsets.UTF_8));
            input.flush();
        } catch (IOException e) {
            process.destroyForcibly();
            throw new IOException("the brain process ended before it could be given its token; see " + log, e);
        }
        return new BrainProcess(process, input);
    }

    @Override
    public int waitFor() throws InterruptedException {
        return process.waitFor();
    }

    @Override
    public boolean waitFor(long millis) throws InterruptedException {
        return process.waitFor(millis, TimeUnit.MILLISECONDS);
    }

    @Override
    public boolean alive() {
        return process.isAlive();
    }

    /** Ends the pipe: the brain shuts down as it would on a stop signal. Harmless to call again. */
    @Override
    public void closeInput() {
        synchronized (inputLock) {
            if (input == null) return;
            try {
                input.close();
            } catch (IOException ignored) {
                // The process is gone already, and with it the other end.
            }
            input = null;
        }
    }

    /** Ends the process without asking it. */
    @Override
    public void kill() {
        closeInput();
        process.destroyForcibly();
    }

    /**
     * Sets a long log aside: {@code x.log} becomes {@code x.log.1}, the former {@code .1} becomes {@code .2}, and the
     * one past {@code keep} is deleted. A log that cannot be moved is left to grow; that must not stop a brain.
     */
    static void rotate(File log, long atBytes, int keep) {
        if (!log.isFile() || log.length() < atBytes) return;
        try {
            Files.deleteIfExists(numbered(log, keep).toPath());
            for (int n = keep - 1; n >= 1; n--) {
                File from = numbered(log, n);
                if (from.isFile()) {
                    Files.move(from.toPath(), numbered(log, n + 1).toPath(), StandardCopyOption.REPLACE_EXISTING);
                }
            }
            Files.move(log.toPath(), numbered(log, 1).toPath(), StandardCopyOption.REPLACE_EXISTING);
        } catch (IOException ignored) {
            // Appending to the long one works as well.
        }
    }

    private static File numbered(File log, int n) {
        return new File(log.getPath() + "." + n);
    }
}
