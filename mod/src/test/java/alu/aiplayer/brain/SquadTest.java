package alu.aiplayer.brain;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Arrays;
import java.util.List;
import java.util.Map;

import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;

import alu.aiplayer.brain.BrainSupervisor.State;

/** The bots the leader calls in: how many, under which names, and what becomes of them. */
class SquadTest {

    @TempDir
    Path tmp;

    private File home;
    private final Fakes.Clock clock = new Fakes.Clock();
    private Fakes.ManualWorker worker = new Fakes.ManualWorker();
    private Fakes.Launcher launcher = new Fakes.Launcher();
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
    }

    /** A server that has started, with its leader's brain up. */
    private void up() {
        brains = new BrainSupervisor(settings, launcher, worker, host);
        brains.start();
        brains.ensureLeader();
        worker.drain();
        brains.ready("leader", "Alu", "127.0.0.1", 28765);
    }

    private String create(String name) {
        JsonObject r = brains.squadCreate(name, null, null, null);
        assertEquals(
            "starting",
            r.get("state")
                .getAsString());
        assertEquals(
            name,
            r.get("name")
                .getAsString());
        worker.drain();
        return r.get("id")
            .getAsString();
    }

    private Fakes.Process processOf(String id) {
        Fakes.Process found = null;
        for (Fakes.Process p : launcher.started) if (p.spec.id().equals(id)) found = p;
        return found;
    }

    private JsonObject listed(String id) {
        for (com.google.gson.JsonElement e : brains.squadList()
            .getAsJsonArray("identities")) {
            if (e.getAsJsonObject()
                .get("id")
                .getAsString()
                .equals(id)) return e.getAsJsonObject();
        }
        return null;
    }

    private JsonObject file(String path) throws IOException {
        return new JsonParser().parse(new String(Files.readAllBytes(new File(home, path).toPath()), StandardCharsets.UTF_8))
            .getAsJsonObject();
    }

    private static String code(Refused e) {
        return e.code;
    }

    // ---- how many ---------------------------------------------------------------------------------------------

    @Test
    void theSeventhIsRefusedHoweverOftenItIsAsked() {
        up();
        for (int i = 1; i <= 6; i++) create("Bot" + i);
        assertEquals(7, launcher.started.size(), "the leader and six");
        for (int i = 0; i < 50; i++) {
            Refused e = assertThrows(Refused.class, () -> brains.squadCreate("Seventh", null, null, null));
            assertEquals("denied", code(e));
            assertEquals(
                "6 of at most 6 squad members are running; one has to be sent out before another can start.",
                e.getMessage());
        }
        worker.drain();
        assertEquals(7, launcher.started.size());
        JsonObject list = brains.squadList();
        assertEquals(
            6,
            list.get("max")
                .getAsInt());
        assertEquals(
            6,
            list.get("running")
                .getAsInt());
        assertEquals(
            6,
            list.getAsJsonArray("identities")
                .size(),
            "the one there was no place for was not stored either");
        assertFalse(new File(home, "bots/seventh").exists());
    }

    @Test
    void askingAgainForOneThatRunsTakesNoSecondPlace() {
        up();
        String id = create("Beta");
        for (int i = 0; i < 20; i++) {
            brains.reserve(id);
            brains.squadStart(id, null, null, null);
        }
        worker.drain();
        assertEquals(2, launcher.started.size());
        assertEquals(
            1,
            brains.squadList()
                .get("running")
                .getAsInt());
        // Its state is what it is, not "starting" again.
        brains.ready(id, "Beta", "127.0.0.1", 40001);
        assertEquals(
            "running",
            brains.squadStart(id, null, null, null)
                .get("state")
                .getAsString());
    }

    @Test
    void aPlaceIsFreeAgainOnlyWhenTheProcessIsGone() throws Exception {
        settings.maxSubordinates = 1;
        launcher.obedient = false;
        up();
        String beta = create("Beta");
        JsonObject stopping = brains.squadStop(beta);
        assertEquals(
            "stopping",
            stopping.get("state")
                .getAsString());
        worker.drain();
        assertTrue(processOf(beta).inputClosed);
        // Still there, so still counted.
        Refused e = assertThrows(Refused.class, () -> brains.squadCreate("Gamma", null, null, null));
        assertEquals("denied", code(e));
        processOf(beta).exit(0);
        worker.until(() -> brains.state(beta) == State.STOPPED);
        create("Gamma");
        assertEquals(3, launcher.started.size());
    }

    @Test
    void theSettingLowersTheLimitAndNeverRaisesIt() {
        settings.maxSubordinates = 2;
        up();
        assertEquals(2, brains.maxSubordinates());
        create("A1");
        create("A2");
        Refused e = assertThrows(Refused.class, () -> brains.squadCreate("A3", null, null, null));
        assertEquals("2 of at most 2 squad members are running; one has to be sent out before another can start.", e.getMessage());

        settings.maxSubordinates = 99;
        assertEquals(6, brains.maxSubordinates());
        settings.maxSubordinates = -1;
        assertEquals(0, brains.maxSubordinates());
        assertThrows(Refused.class, () -> brains.squadCreate("A4", null, null, null));
    }

    @Test
    void noMoreThanTwentyFourAreStored() throws Exception {
        up();
        for (int i = 1; i <= 24; i++) {
            String id = create("N" + i);
            brains.squadStop(id);
            worker.until(() -> brains.state(id) == State.STOPPED);
        }
        Refused e = assertThrows(Refused.class, () -> brains.squadCreate("N25", null, null, null));
        assertEquals("denied", code(e));
        assertTrue(
            e.getMessage()
                .startsWith("There are already 24 squad members stored"),
            e.getMessage());
        assertEquals(
            24,
            brains.squadList()
                .getAsJsonArray("identities")
                .size());
        // One of the stored ones can still be started.
        brains.squadStart("n7", null, null, null);
        worker.drain();
        assertEquals(State.STARTING, brains.state("n7"));
    }

    // ---- names and ids ----------------------------------------------------------------------------------------

    @Test
    void anIdIsMadeFromTheNameAndIsNeverAPath() {
        up();
        assertEquals("beta", create("Beta"));
        assertEquals("bot", create("小阿露"));
        assertEquals("bot-2", create("小贝"));
        assertEquals("a_b-c", create("A_b-c!"));
        // The leader's directory is not a called-in bot's.
        assertEquals("leader-2", create("Leader"));
        assertTrue(new File(home, "bots/beta/identity.json").isFile());
        assertTrue(new File(home, "bots/bot-2/identity.json").isFile());
    }

    @Test
    void whatIsNotAnIdFindsNothingAndTouchesNothing() {
        up();
        create("Beta");
        for (String id : Arrays
            .asList("../leader", "..", "beta/../leader", "/etc", "Beta", "beta ", "", "leader", "a\\b", "beta\u0000")) {
            assertEquals("not_found", code(assertThrows(Refused.class, () -> brains.squadStart(id, null, null, null))), id);
            assertEquals("not_found", code(assertThrows(Refused.class, () -> brains.squadStop(id))), id);
            assertEquals("not_found", code(assertThrows(Refused.class, () -> brains.reserve(id))), id);
        }
        Identities identities = new Identities(new File(home, "bots"));
        for (String id : Arrays.asList("../leader", "..", "a/b", "leader", "", "A", "x".concat(new String(new char[32])))) {
            assertFalse(Identities.validId(id), id);
            assertThrows(IllegalArgumentException.class, () -> identities.dir(id));
        }
        assertTrue(Identities.validId("beta-2_x"));
        worker.drain();
        assertEquals(2, launcher.started.size());
    }

    @Test
    void aNameIsRefusedWhenItIsSomeoneElses() {
        host.takenNames.add("Steve");
        up();
        create("Beta");
        assertEquals("denied", code(assertThrows(Refused.class, () -> brains.squadCreate("Steve", null, null, null))));
        Refused twice = assertThrows(Refused.class, () -> brains.squadCreate("beta", null, null, null));
        assertEquals("denied", code(twice));
        assertTrue(
            twice.getMessage()
                .contains("already a squad member named Beta (id beta)"),
            twice.getMessage());
        assertEquals("denied", code(assertThrows(Refused.class, () -> brains.squadCreate("alu", null, null, null))));
        for (String bad : Arrays.asList("", "two words", "a/b", "seventeen-letters", "x§y")) {
            assertThrows(IllegalArgumentException.class, () -> brains.squadCreate(bad, null, null, null), bad);
        }
        char[] long1 = new char[601];
        Arrays.fill(long1, 'j');
        char[] long2 = new char[2001];
        Arrays.fill(long2, 's');
        assertThrows(IllegalArgumentException.class, () -> brains.squadCreate("Ok1", new String(long1), null, null));
        assertThrows(IllegalArgumentException.class, () -> brains.squadCreate("Ok2", null, new String(long2), null));
        assertThrows(IllegalArgumentException.class, () -> brains.squadCreate("Ok3", null, null, "not a name"));
        assertEquals(
            1,
            brains.squadList()
                .getAsJsonArray("identities")
                .size());
    }

    // ---- what a called-in bot is given ------------------------------------------------------------------------

    @Test
    void aMemberGetsItsOwnDirectoryAFreePanelPortAndTheLeaderToCopyFrom() throws IOException {
        clock.now = 5_000_000L;
        up();
        String id = brains.squadCreate("Beta", "mines iron", "short answers", "Notch")
            .get("id")
            .getAsString();
        worker.drain();
        Fakes.Process p = processOf(id);
        Map<String, String> env = p.spec.environment();
        assertEquals("beta", env.get("AIPLAYER_IDENTITY"));
        assertEquals("member", env.get("AIPLAYER_SQUAD_ROLE"));
        assertEquals(new File(home, "bots/beta").getAbsolutePath(), env.get("AIPLAYER_DATA_DIR"));
        assertEquals(new File(home, "bots/leader").getAbsolutePath(), env.get("AIPLAYER_SEED_FROM"));
        assertEquals(new File(home, "shared").getAbsolutePath(), env.get("AIPLAYER_SQUAD_DIR"));
        assertEquals("127.0.0.1", env.get("AIPLAYER_PANEL_HOST"));
        assertEquals("0", env.get("AIPLAYER_PANEL_PORT"));
        assertTrue(p.token.startsWith("M-beta-"), "a member's token, for this identity");

        JsonObject identity = file("bots/beta/identity.json");
        assertEquals(
            new JsonParser().parse(
                "{\"id\":\"beta\",\"name\":\"Beta\",\"job\":\"mines iron\",\"style\":\"short answers\","
                    + "\"skin\":\"Notch\",\"createdAt\":5000000,\"lastStartedAt\":5000000}"),
            identity);
        JsonObject listed = listed("beta");
        assertEquals(
            "mines iron",
            listed.get("job")
                .getAsString());
        assertEquals(
            5_000_000L,
            listed.get("createdAt")
                .getAsLong());
        assertEquals(
            "starting",
            listed.get("state")
                .getAsString());
    }

    @Test
    void changesWaitInPendingUntilTheBrainIsUp() throws Exception {
        up();
        String id = create("Beta");
        brains.ready(id, "Beta", "127.0.0.1", 40001);
        brains.squadStop(id);
        worker.until(() -> brains.state(id) == State.STOPPED);

        brains.squadStart(id, "smelts", "", null);
        worker.drain();
        JsonObject identity = file("bots/beta/identity.json");
        assertEquals(
            "smelts",
            identity.get("job")
                .getAsString());
        assertEquals(new JsonParser().parse("{\"job\":\"smelts\",\"style\":\"\"}"), identity.get("pending"));
        assertEquals(State.STARTING, brains.state(id));

        // The brain is up: it has taken them over, and says its bot now has another name.
        brains.ready(id, "Betty", "127.0.0.1", 40002);
        worker.drain();
        identity = file("bots/beta/identity.json");
        assertFalse(identity.has("pending"));
        assertEquals(
            "Betty",
            identity.get("name")
                .getAsString());
        assertEquals(
            "Betty",
            listed("beta").get("name")
                .getAsString());
        // Sent away under the name it has now.
        brains.squadStop(id);
        assertTrue(host.despawned.contains("Betty"));
    }

    // ---- what becomes of them ---------------------------------------------------------------------------------

    @Test
    void sendingOneAwayTakesItsBodyOutAndEndsItsBrain() throws Exception {
        up();
        String id = create("Beta");
        brains.ready(id, "Beta", "127.0.0.1", 40001);
        Fakes.Process p = processOf(id);
        JsonObject r = brains.squadStop(id);
        assertEquals(
            "stopping",
            r.get("state")
                .getAsString());
        assertEquals(Arrays.asList("Beta"), host.despawned, "the body goes at once, on the server thread");
        assertFalse(p.inputClosed, "the process is the worker's to end");
        worker.until(() -> brains.state(id) == State.STOPPED);
        assertTrue(p.inputClosed);
        assertTrue(host.revoked.contains(p.token));
        assertEquals(Arrays.asList("starting", "running", "stopping", "stopped"), host.states(id));
        // Once more when it is gone, in case its brain brought it back meanwhile.
        assertEquals(Arrays.asList("Beta", "Beta"), host.despawned);
        // Stopping one that is stopped is no error.
        assertEquals(
            "stopped",
            brains.squadStop(id)
                .get("state")
                .getAsString());
        // And it is not started again, by the leader's brain restarting or anything else.
        assertTrue(worker.takeLater(0)
            .stream()
            .allMatch(l -> l.delay == BrainSupervisor.STOP_GRACE_MS));
        assertEquals(new JsonArray(), file("squad-state.json").get("subordinates"));
    }

    @Test
    void oneThatKeepsFailingIsGivenUpAfterFiveAndItsBodyTakenOut() throws Exception {
        up();
        String id = create("Beta");
        long[] waits = { 2_000, 4_000, 8_000, 16_000 };
        for (int i = 0; i < 4; i++) {
            clock.now += 500;
            processOf(id).exit(1);
            worker.await();
            assertEquals(State.RESTARTING, brains.state(id), "failure " + (i + 1));
            assertTrue(host.despawned.isEmpty(), "its body stays while it is being started again");
            List<Fakes.ManualWorker.Later> later = worker.takeLater(0);
            assertEquals(waits[i], later.get(0).delay);
            clock.now += later.get(0).delay;
            later.get(0).task.run();
        }
        assertEquals(
            1,
            brains.squadList()
                .get("running")
                .getAsInt(),
            "one that is being started again still has its place");
        processOf(id).exit(1);
        worker.await();
        assertEquals(State.FAILED, brains.state(id));
        assertTrue(worker.takeLater(0)
            .isEmpty());
        assertEquals(Arrays.asList("Beta"), host.despawned);
        JsonObject last = host.changes.get(host.changes.size() - 1);
        assertEquals(
            "failed",
            last.get("state")
                .getAsString());
        assertEquals(
            "it ended by itself (exit code 1)",
            last.get("reason")
                .getAsString());
        JsonObject listed = listed(id);
        assertEquals(
            "failed",
            listed.get("state")
                .getAsString());
        assertTrue(listed.has("error"));
        assertEquals(
            0,
            brains.squadList()
                .get("running")
                .getAsInt());
        assertEquals(State.RUNNING, brains.state("leader"), "the leader is not touched by it");
        // The leader may try it again.
        brains.squadStart(id, null, null, null);
        worker.drain();
        assertEquals(State.STARTING, brains.state(id));
    }

    @Test
    void oneThatRanAWhileBeforeEndingIsNotCountedAsFailing() throws Exception {
        up();
        String id = create("Beta");
        for (int i = 0; i < 8; i++) {
            clock.now += 61_000;
            processOf(id).exit(1);
            worker.await();
            assertEquals(State.RESTARTING, brains.state(id));
            List<Fakes.ManualWorker.Later> later = worker.takeLater(0);
            assertEquals(2_000, later.get(0).delay);
            later.get(0).task.run();
        }
    }

    @Test
    void thoseThatWereRunningComeBackWhenTheLeaderIsStarted() throws Exception {
        up();
        String beta = create("Beta");
        String gamma = create("Gamma");
        String delta = create("Delta");
        brains.squadStop(delta);
        worker.until(() -> brains.state(delta) == State.STOPPED);
        assertEquals(new JsonParser().parse("{\"leader\":true,\"subordinates\":[\"beta\",\"gamma\"]}"), file("squad-state.json"));
        brains.shutdown();
        worker.until(() -> host.revoked.size() == 4);
        assertEquals(new JsonParser().parse("{\"leader\":true,\"subordinates\":[\"beta\",\"gamma\"]}"), file("squad-state.json"));

        // The next server start, with the leader's brain not yet wanted by the file.
        Files.write(
            new File(home, "squad-state.json").toPath(),
            "{\"leader\":false,\"subordinates\":[\"beta\",\"gamma\",\"nobody\",\"../x\"]}".getBytes(StandardCharsets.UTF_8));
        launcher = new Fakes.Launcher();
        worker = new Fakes.ManualWorker();
        brains = new BrainSupervisor(settings, launcher, worker, host);
        brains.start();
        worker.drain();
        assertTrue(launcher.started.isEmpty(), "nobody without the leader");
        assertEquals(
            "stopped",
            listed(beta).get("state")
                .getAsString());
        brains.ensureLeader();
        worker.drain();
        assertEquals(3, launcher.started.size());
        assertEquals("leader", launcher.started.get(0).spec.id());
        assertEquals(State.STARTING, brains.state(beta));
        assertEquals(State.STARTING, brains.state(gamma));
        assertNull(brains.state("nobody"));
        assertEquals(new JsonParser().parse("{\"leader\":true,\"subordinates\":[\"beta\",\"gamma\"]}"), file("squad-state.json"));
        // The leader's brain crashing and coming back does not start anyone a second time.
        launcher.started.get(0)
            .exit(1);
        worker.await();
        worker.takeLater(0)
            .get(0).task.run();
        worker.drain();
        assertEquals(4, launcher.started.size());
    }

    @Test
    void theRuntimeNotBeingReadyIsBusyAndNothingIsStored() {
        // A launcher whose preparation fails: the leader's brain cannot have been started, but a test can ask.
        brains = new BrainSupervisor(settings, new BrainSupervisor.Launcher() {

            @Override
            public void prepare() throws IOException {
                throw new BrainRuntime.Unavailable(BrainRuntime.Reason.DOWNLOAD, "cannot download node");
            }

            @Override
            public BrainSupervisor.Running start(BrainSupervisor.Spec spec, String token) {
                throw new AssertionError("nothing is started");
            }
        }, worker, host);
        brains.start();
        worker.drain();
        Refused e = assertThrows(Refused.class, () -> brains.squadCreate("Beta", null, null, null));
        assertEquals("busy", code(e));
        assertEquals(
            0,
            brains.squadList()
                .getAsJsonArray("identities")
                .size());
    }
}
