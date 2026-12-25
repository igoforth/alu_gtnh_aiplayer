package alu.aiplayer.brain;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.TimeUnit;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import alu.aiplayer.brain.BrainSupervisor.State;

/** Real child processes: a small Java program that takes its token and its leave the way the brain does. */
class BrainProcessTest {

    @TempDir
    Path tmp;

    private final List<BrainSupervisor.Running> started = new ArrayList<>();
    private final List<Process> parents = new ArrayList<>();

    @AfterEach
    void leaveNothingRunning() {
        for (BrainSupervisor.Running r : started) r.kill();
        for (Process p : parents) p.destroyForcibly();
    }

    private File dir() {
        return tmp.toFile();
    }

    private String read(String name) throws IOException {
        return new String(Files.readAllBytes(new File(dir(), name).toPath()), StandardCharsets.UTF_8);
    }

    private void awaitFile(String name) throws InterruptedException {
        File f = new File(dir(), name);
        long deadline = System.currentTimeMillis() + 20_000;
        while (!f.isFile()) {
            if (System.currentTimeMillis() > deadline) throw new AssertionError(name + " never appeared");
            Thread.sleep(20);
        }
    }

    private BrainProcess fake(String mode, String token) throws IOException {
        Map<String, String> env = new HashMap<>();
        env.put("FAKE_DIR", dir().getPath());
        BrainProcess p = BrainProcess.start(FakeBrain.command(mode), dir(), env, new File(dir(), "logs/x.log"), token);
        started.add(p);
        return p;
    }

    @Test
    void theTokenComesOnStandardInputAndNothingOfOursIsInherited() throws Exception {
        BrainProcess p = fake("wait", "s3cret-token");
        awaitFile("env");
        assertEquals("{\"token\":\"s3cret-token\"}", read("token"));
        String env = read("env");
        assertTrue(env.contains("FAKE_DIR="));
        assertFalse(env.contains("s3cret-token"));
        // The test JVM has a PATH; the child was given none.
        assertFalse(env.contains("\nPATH=") || env.startsWith("PATH="), env);
        assertTrue(p.alive());

        p.closeInput();
        assertTrue(p.waitFor(10_000), "it stops when its input ends");
        assertEquals(0, p.waitFor());
        assertTrue(new File(dir(), "eof").isFile());
        String log = read("logs/x.log");
        assertTrue(log.startsWith("==== started "), log);
        assertTrue(log.contains("fake brain started as wait"));
    }

    @Test
    void aProcessThatIgnoresTheAskingIsKilled() throws Exception {
        BrainProcess p = fake("deaf", "t");
        awaitFile("env");
        p.closeInput();
        awaitFile("eof");
        assertFalse(p.waitFor(300));
        p.kill();
        assertTrue(p.waitFor(10_000));
    }

    @Test
    void aBrainDoesNotOutliveAServerThatIsKilled() throws Exception {
        ProcessBuilder b = new ProcessBuilder(
            new File(System.getProperty("java.home"), "bin/java").getPath(),
            "-Xmx32m",
            "-cp",
            System.getProperty("java.class.path"),
            FakeParent.class.getName(),
            dir().getPath());
        b.redirectErrorStream(true);
        b.redirectOutput(new File(dir(), "parent.log"));
        Process parent = b.start();
        parents.add(parent);
        awaitFile("env");
        assertEquals("{\"token\":\"token-from-the-parent\"}", read("token"));
        assertFalse(new File(dir(), "eof").isFile());
        // No shutdown hook, no goodbye: what kill -9 or a crash of the server does.
        parent.destroyForcibly();
        assertTrue(parent.waitFor(10, TimeUnit.SECONDS));
        awaitFile("eof");
    }

    @Test
    void aLongLogIsSetAsideAtStart() throws Exception {
        File log = new File(dir(), "a.log");
        Files.write(log.toPath(), new byte[2000]);
        Files.write(new File(dir(), "a.log.1").toPath(), "one".getBytes(StandardCharsets.UTF_8));
        Files.write(new File(dir(), "a.log.2").toPath(), "two".getBytes(StandardCharsets.UTF_8));
        BrainProcess.rotate(log, 3000, 2);
        assertTrue(log.isFile(), "a short log is left alone");
        BrainProcess.rotate(log, 1000, 2);
        assertFalse(log.isFile());
        assertEquals(2000, new File(dir(), "a.log.1").length());
        assertEquals("one", read("a.log.2"));
        assertFalse(new File(dir(), "a.log.3").exists(), "only two are kept");
    }

    /** The supervisor with real processes and its real worker thread: crash, restart after the wait, stop. */
    @Test
    void theSupervisorRestartsACrashedProcessAndStopsItWithTheServer() throws Exception {
        final String mode = "crash-once";
        Fakes.Host host = new Fakes.Host();
        BrainSupervisor.Settings settings = new BrainSupervisor.Settings();
        settings.home = new File(dir(), "aiplayer");
        final List<BrainProcess> runs = Collections.synchronizedList(new ArrayList<BrainProcess>());
        BrainSupervisor brains = new BrainSupervisor(settings, new BrainSupervisor.Launcher() {

            @Override
            public void prepare() {}

            @Override
            public BrainSupervisor.Running start(BrainSupervisor.Spec spec, String token) throws IOException {
                Map<String, String> env = new HashMap<>(spec.environment());
                env.put("FAKE_DIR", dir().getPath());
                BrainProcess p = BrainProcess.start(FakeBrain.command(mode), dir(), env, spec.log(), token);
                runs.add(p);
                started.add(p);
                return p;
            }
        }, BrainSupervisor.worker(), host);
        brains.start();
        brains.ensureLeader();

        // The first run ends with 3; two seconds later there is a second, which stays.
        long deadline = System.currentTimeMillis() + 30_000;
        while (runs.size() < 2 || !read("runs").equals("xx")) {
            if (System.currentTimeMillis() > deadline) throw new AssertionError("no second start; " + host.log);
            Thread.sleep(50);
        }
        assertTrue(host.logged("ended by itself"), host.log.toString());
        assertTrue(host.logged("starting it again in 2 s"), host.log.toString());
        assertEquals(1, host.revoked.size());
        assertEquals("{\"token\":\"" + host.issued.get(1) + "\"}", read("token"));
        assertEquals(State.STARTING, brains.state("leader"));
        brains.ready("leader", "Alu", "127.0.0.1", 28765);
        assertEquals(State.RUNNING, brains.state("leader"));
        BrainProcess second = runs.get(1);
        assertTrue(second.alive());
        String env = read("env");
        assertTrue(env.contains("AIPLAYER_MANAGED=1\n"));
        assertTrue(
            Arrays.asList(env.split("\n"))
                .contains("AIPLAYER_DATA_DIR=" + new File(settings.home, "bots/leader").getAbsolutePath()));

        brains.shutdown();
        assertTrue(second.waitFor(10_000), "the server stopping ends the brain");
        assertEquals(0, second.waitFor());
        deadline = System.currentTimeMillis() + 10_000;
        while (host.revoked.size() < 2) {
            if (System.currentTimeMillis() > deadline) throw new AssertionError("the token was not revoked");
            Thread.sleep(20);
        }
        assertTrue(host.revoked.contains(host.issued.get(1)));
        assertEquals("xx", read("runs"), "and it is not started again");
        assertTrue(
            new String(
                Files.readAllBytes(new File(settings.home, "logs/leader.log").toPath()),
                StandardCharsets.UTF_8).contains("fake brain started as crash-once"));
    }
}
