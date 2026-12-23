package alu.aiplayer.brain;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;

import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import alu.aiplayer.brain.BrainSupervisor.State;

/** The leader's brain through a server's life, with a clock and a worker the test moves by hand. */
class BrainSupervisorTest {

    @TempDir
    Path tmp;

    private File home;
    private final Fakes.Clock clock = new Fakes.Clock();
    private final Fakes.ManualWorker worker = new Fakes.ManualWorker();
    private final Fakes.Launcher launcher = new Fakes.Launcher();
    private final Fakes.Host host = new Fakes.Host();
    private BrainSupervisor.Settings settings;
    private BrainSupervisor brains;

    @BeforeEach
    void create() {
        home = tmp.resolve("aiplayer")
            .toFile();
        settings = new BrainSupervisor.Settings();
        settings.home = home;
        settings.clock = clock;
        brains = new BrainSupervisor(settings, launcher, worker, host);
    }

    private String stateFile() throws IOException {
        return new String(Files.readAllBytes(new File(home, "squad-state.json").toPath()), StandardCharsets.UTF_8);
    }

    private void startLeader() {
        brains.start();
        brains.ensureLeader();
        worker.drain();
    }

    @Test
    void nothingRunsUntilSomeoneJoins() {
        brains.start();
        worker.drain();
        assertEquals(1, launcher.prepared, "the runtime is made ready in the background");
        assertTrue(launcher.started.isEmpty());
        assertEquals(State.STOPPED, brains.state("leader"));

        brains.ensureLeader();
        assertEquals(State.STARTING, brains.state("leader"));
        worker.drain();
        assertEquals(1, launcher.started.size());
        // A second person joining starts nothing more.
        brains.ensureLeader();
        worker.drain();
        assertEquals(1, launcher.started.size());
        assertEquals(1, launcher.prepared);
    }

    @Test
    void theLeaderGetsItsPlaceAndNothingSecretInItsEnvironment() {
        settings.panelHost = "0.0.0.0";
        settings.panelPort = 28999;
        host.port = 25777;
        startLeader();
        Fakes.Process p = launcher.last();
        Map<String, String> env = p.spec.environment;
        assertEquals("1", env.get("AIPLAYER_MANAGED"));
        assertEquals("leader", env.get("AIPLAYER_IDENTITY"));
        assertEquals("leader", env.get("AIPLAYER_SQUAD_ROLE"));
        assertEquals(new File(home, "bots/leader").getAbsolutePath(), env.get("AIPLAYER_DATA_DIR"));
        assertEquals(new File(home, "shared").getAbsolutePath(), env.get("AIPLAYER_SQUAD_DIR"));
        assertEquals(new File(home, "packdata").getAbsolutePath(), env.get("AIPLAYER_PACKDATA"));
        assertEquals(new File(home, "runtime/addons").getAbsolutePath(), env.get("AIPLAYER_ADDONS_DIR"));
        assertTrue(new File(home, "runtime/addons").isDirectory());
        assertFalse(env.containsKey("AIPLAYER_PACK_VERSION"), "left out when the pack is not known");
        assertFalse(env.containsKey("AIPLAYER_WORLD_ID"), "left out when the world is not known");
        assertFalse(env.containsKey("AIPLAYER_WORLD_NAME"));
        assertEquals("127.0.0.1", env.get("AIPLAYER_BRIDGE_HOST"));
        assertEquals("25777", env.get("AIPLAYER_BRIDGE_PORT"));
        assertEquals("0.0.0.0", env.get("AIPLAYER_PANEL_HOST"));
        assertEquals("28999", env.get("AIPLAYER_PANEL_PORT"));
        assertFalse(env.containsKey("AIPLAYER_SEED_FROM"));
        assertFalse(env.containsValue(p.token), "the token is not in the environment");
        assertEquals(new File(home, "logs/leader.log").getAbsoluteFile(), p.spec.log);
        // The directories the brain is pointed at exist.
        assertTrue(new File(home, "bots/leader").isDirectory());
        assertTrue(new File(home, "shared").isDirectory());
        assertTrue(new File(home, "packdata").isDirectory());
    }

    @Test
    void aBrainThatEndsIsStartedAgainLaterAndLater() throws Exception {
        startLeader();
        long[] expected = { 2_000, 4_000, 8_000, 16_000, 32_000, 64_000, 128_000, 256_000, 300_000, 300_000 };
        for (int i = 0; i < expected.length; i++) {
            Fakes.Process p = launcher.last();
            clock.now += 1_000;
            p.exit(1);
            worker.await();
            assertEquals(State.RESTARTING, brains.state("leader"), "the leader is never given up");
            assertTrue(host.revoked.contains(p.token), "its token is dead once it has ended");
            List<Fakes.ManualWorker.Later> later = worker.takeLater(0);
            assertEquals(1, later.size());
            assertEquals(expected[i], later.get(0).delay, "wait " + i);
            clock.now += later.get(0).delay;
            later.get(0).task.run();
            assertEquals(i + 2, launcher.started.size());
            assertEquals(State.STARTING, brains.state("leader"));
        }
        // One that ran a good while starts the series over.
        clock.now += 61_000;
        launcher.last()
            .exit(1);
        worker.await();
        assertEquals(2_000, worker.takeLater(0)
            .get(0).delay);
    }

    @Test
    void everyStartHasItsOwnToken() throws Exception {
        startLeader();
        Fakes.Process first = launcher.last();
        first.exit(1);
        worker.await();
        worker.takeLater(0)
            .get(0).task.run();
        Fakes.Process second = launcher.last();
        assertFalse(first.token.equals(second.token));
        assertEquals(1, host.revoked.size());
        assertFalse(host.revoked.contains(second.token));
    }

    @Test
    void aBrainThatRefusesItsSetupIsNotStartedAgain() throws Exception {
        startLeader();
        launcher.last()
            .exit(78);
        worker.await();
        assertEquals(State.FAILED, brains.state("leader"));
        assertTrue(worker.takeLater(0)
            .isEmpty());
        assertTrue(host.logged("exit code 78"));
        assertTrue(stateFile().contains("\"leader\": false"));
        // The next person to join has it tried once more.
        brains.ensureLeader();
        worker.drain();
        assertEquals(2, launcher.started.size());
    }

    @Test
    void aStopThatWasAskedForStaysAStop() throws Exception {
        startLeader();
        Fakes.Process p = launcher.last();
        assertEquals("Stopping the leader's brain.", brains.stopNow("leader"));
        assertEquals(State.STOPPING, brains.state("leader"));
        worker.until(() -> brains.state("leader") == State.STOPPED);
        assertTrue(p.inputClosed, "it is asked by ending its input");
        assertTrue(host.revoked.contains(p.token));
        assertTrue(stateFile().contains("\"leader\": false"));
        // The kill that was put off finds nothing to kill.
        for (Fakes.ManualWorker.Later l : worker.takeLater(0)) l.task.run();
        assertFalse(p.killed);
        assertEquals(1, launcher.started.size());
    }

    @Test
    void aBrainThatDoesNotStopIsEnded() throws Exception {
        launcher.obedient = false;
        startLeader();
        Fakes.Process p = launcher.last();
        brains.stopNow("leader");
        worker.drain();
        assertTrue(p.inputClosed);
        assertTrue(p.alive());
        List<Fakes.ManualWorker.Later> later = worker.takeLater(BrainSupervisor.STOP_GRACE_MS);
        assertEquals(1, later.size());
        later.get(0).task.run();
        assertTrue(p.killed);
        worker.await();
        assertEquals(State.STOPPED, brains.state("leader"));
    }

    @Test
    void restartStopsAndStartsAgain() throws Exception {
        startLeader();
        Fakes.Process first = launcher.last();
        assertEquals("Restarting the leader's brain.", brains.restart("leader"));
        worker.until(() -> launcher.started.size() == 2);
        assertTrue(first.inputClosed);
        assertEquals(State.STARTING, brains.state("leader"));
        assertTrue(stateFile().contains("\"leader\": true"));
    }

    @Test
    void readyMakesItRunningAndSaysWhereThePanelIsWithoutThePassword() {
        startLeader();
        brains.ready("leader", "Alu", "127.0.0.1", 28765);
        assertEquals(State.RUNNING, brains.state("leader"));
        String want = "AI player panel: http://127.0.0.1:28765/ (password: panel.password in "
            + new File(home, "bots/leader/config.json").getAbsolutePath()
            + ")";
        assertTrue(host.log.contains(want), host.log.toString());
        assertEquals("http://127.0.0.1:28765/", brains.panelUrl());
        // Said again after a reconnect: one line is enough.
        brains.ready("leader", "Alu", "127.0.0.1", 28765);
        int said = 0;
        for (String l : host.log) if (l.startsWith("AI player panel:")) said++;
        assertEquals(1, said);
    }

    @Test
    void readyFromABrainThatIsNotRunningIsIgnored() {
        brains.start();
        worker.drain();
        brains.ready("leader", "Alu", "127.0.0.1", 28765);
        brains.ready("nobody", "X", "127.0.0.1", 1);
        assertEquals(State.STOPPED, brains.state("leader"));
        assertNull(brains.panelUrl());
    }

    @Test
    void aLeaderThatWasRunningComesBackWithTheServer() throws Exception {
        startLeader();
        assertTrue(stateFile().contains("\"leader\": true"));
        Fakes.Process p = launcher.last();
        brains.shutdown();
        assertTrue(p.inputClosed, "the server stopping asks every brain to stop");
        worker.until(() -> host.revoked.contains(p.token));
        // Still remembered as running.
        assertTrue(stateFile().contains("\"leader\": true"));

        Fakes.Launcher next = new Fakes.Launcher();
        Fakes.ManualWorker nextWorker = new Fakes.ManualWorker();
        BrainSupervisor after = new BrainSupervisor(settings, next, nextWorker, host);
        after.start();
        nextWorker.drain();
        assertEquals(1, next.started.size(), "started with the server, without anyone joining");
    }

    @Test
    void aLeaderThatWasStoppedWaitsForSomeoneToJoin() throws Exception {
        startLeader();
        brains.stopNow("leader");
        worker.until(() -> brains.state("leader") == State.STOPPED);
        Fakes.Launcher next = new Fakes.Launcher();
        Fakes.ManualWorker nextWorker = new Fakes.ManualWorker();
        BrainSupervisor after = new BrainSupervisor(settings, next, nextWorker, host);
        after.start();
        nextWorker.drain();
        assertTrue(next.started.isEmpty());
    }

    @Test
    void nothingStartsOnceTheServerIsStopping() {
        brains.start();
        worker.drain();
        brains.shutdown();
        brains.ensureLeader();
        worker.drain();
        assertTrue(launcher.started.isEmpty());
        assertEquals("The server is not running.", brains.startNow("leader"));
    }

    @Test
    void aBuildWithoutABrainGivesUpAndSaysWhy() {
        launcher.failNext = new BrainRuntime.Unavailable(BrainRuntime.Reason.NO_BRAIN, "this build carries no brain");
        startLeader();
        assertEquals(State.FAILED, brains.state("leader"));
        assertTrue(worker.takeLater(0)
            .isEmpty());
        assertTrue(host.logged("this build carries no brain"));
        assertEquals(1, host.revoked.size(), "the token made for the start that failed is taken back");
    }

    @Test
    void aDownloadThatFailedIsTriedAgain() {
        launcher.failNext = new BrainRuntime.Unavailable(BrainRuntime.Reason.DOWNLOAD, "cannot download node");
        startLeader();
        assertEquals(State.RESTARTING, brains.state("leader"));
        List<Fakes.ManualWorker.Later> later = worker.takeLater(0);
        assertEquals(2_000, later.get(0).delay);
        later.get(0).task.run();
        assertEquals(1, launcher.started.size());
        assertEquals(2, launcher.prepared, "with nothing running, the runtime is made ready again");
    }

    @Test
    void noBrainWithoutABridgeToConnectTo() {
        host.port = 0;
        startLeader();
        assertTrue(launcher.started.isEmpty());
        assertEquals(State.RESTARTING, brains.state("leader"));
        assertTrue(host.logged("the Bridge is not listening"));
    }

    @Test
    void theDevelopmentSwitchStartsNothingAndSaysSoLoudly() {
        settings.noBrains = true;
        brains.start();
        brains.ensureLeader();
        worker.drain();
        assertTrue(launcher.started.isEmpty());
        assertEquals(0, launcher.prepared);
        assertTrue(host.logged("DEVELOPMENT: no brain is started (-Daiplayer.dev.noBrains=true)"));
        assertEquals("No brain is started: -Daiplayer.dev.noBrains=true.", brains.startNow("leader"));
    }

    @Test
    void thePackVersionIsHandedOnWhenKnown() {
        settings.packVersion = "2.9.3";
        startLeader();
        assertEquals("2.9.3", launcher.last().spec.environment.get("AIPLAYER_PACK_VERSION"));
    }

    @Test
    void theWorldIsHandedOnWhenKnown() {
        settings.worldId = "0b0e6c8e-6a2b-4b53-9d5c-3f2a8b1c7d10";
        settings.worldName = "World";
        startLeader();
        assertEquals("0b0e6c8e-6a2b-4b53-9d5c-3f2a8b1c7d10", launcher.last().spec.environment.get("AIPLAYER_WORLD_ID"));
        assertEquals("World", launcher.last().spec.environment.get("AIPLAYER_WORLD_NAME"));
    }

    @Test
    void aBrainThatTakesLongToConnectIsLeftAlone() {
        startLeader();
        // Ten minutes of downloading: nothing is put off, nothing is ended, and status says what it waits for.
        clock.now += 600_000;
        worker.drain();
        assertTrue(worker.takeLater(0)
            .isEmpty());
        assertEquals(State.STARTING, brains.state("leader"));
        assertTrue(launcher.last()
            .alive());
        assertTrue(
            brains.status()
                .get(0)
                .startsWith("leader: starting (not connected yet) for 600 s"),
            brains.status()
                .get(0));
    }

    @Test
    void aBrainThatIsUpAgainNoLongerSaysWhyItEnded() throws Exception {
        startLeader();
        brains.ready("leader", "Alu", "127.0.0.1", 28765);
        launcher.last()
            .exit(137);
        worker.await();
        assertTrue(
            brains.status()
                .get(0)
                .startsWith("leader: restarting, bot Alu (it ended by itself (exit code 137))"),
            brains.status()
                .get(0));
        worker.takeLater(0)
            .get(0).task.run();
        brains.ready("leader", "Alu", "127.0.0.1", 28765);
        String line = brains.status()
            .get(0);
        assertTrue(line.startsWith("leader: running for 0 s, started 2 times, bot Alu, panel http://127.0.0.1:28765/, log "), line);
    }

    @Test
    void statusNamesStateAndLog() {
        startLeader();
        brains.ready("leader", "Alu", "127.0.0.1", 28765);
        clock.now += 5_000;
        List<String> lines = brains.status();
        assertEquals(1, lines.size());
        assertTrue(lines.get(0)
            .startsWith("leader: running for 5 s, bot Alu, panel http://127.0.0.1:28765/, log "), lines.get(0));
    }
}
