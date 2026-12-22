package alu.aiplayer.bridge;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import com.google.gson.JsonObject;
import com.google.gson.JsonParser;

import alu.aiplayer.brain.BrainSupervisor;
import alu.aiplayer.brain.BrainSupervisor.State;
import alu.aiplayer.brain.Fakes;
import alu.aiplayer.bridge.BridgeServer.Role;

/** The managed-mode methods over a real bridge, with brains that are only pretended. */
class BrainApiTest {

    @TempDir
    Path tmp;

    private BridgeServer server;
    private File tokenFile;
    private final Fakes.ManualWorker worker = new Fakes.ManualWorker();
    private final Fakes.Launcher launcher = new Fakes.Launcher();
    private final List<TestClient> clients = new ArrayList<>();
    private Fakes.Host host;
    private BrainSupervisor brains;

    @BeforeEach
    void start() {
        tokenFile = tmp.resolve("bridge-token.txt")
            .toFile();
        server = new BridgeServer("127.0.0.1", 0, tokenFile);
        // Tokens come from the real bridge, so that a hello with one is the brain it was made for.
        host = new Fakes.Host() {

            @Override
            public synchronized String issueToken(boolean leader, String identity) {
                String t = server.issueToken(leader ? Role.LEADER : Role.MEMBER, identity);
                issued.add(t);
                return t;
            }

            @Override
            public void revokeToken(String token) {
                super.revokeToken(token);
                server.revokeToken(token);
            }

            @Override
            public void changed(JsonObject data) {
                super.changed(data);
                server.emit("squad.changed", data);
            }
        };
        BrainSupervisor.Settings settings = new BrainSupervisor.Settings();
        settings.home = tmp.resolve("aiplayer")
            .toFile();
        brains = new BrainSupervisor(settings, launcher, worker, host);
        BrainApi.register(server, brains);
        server.start();
        brains.start();
        brains.ensureLeader();
        worker.drain();
    }

    @AfterEach
    void stop() throws IOException {
        for (TestClient c : clients) c.close();
        server.stop();
    }

    private TestClient connect(String token) throws IOException {
        TestClient c = new TestClient(server);
        clients.add(c);
        JsonObject res = c.hello(token);
        assertTrue(
            res.get("ok")
                .getAsBoolean(),
            res.toString());
        return c;
    }

    private String fileToken() throws IOException {
        return new String(Files.readAllBytes(tokenFile.toPath()), StandardCharsets.UTF_8).trim();
    }

    private static JsonObject json(String text) {
        return new JsonParser().parse(text)
            .getAsJsonObject();
    }

    private static String errorCode(JsonObject res) {
        assertFalse(
            res.get("ok")
                .getAsBoolean(),
            res.toString());
        return res.getAsJsonObject("error")
            .get("code")
            .getAsString();
    }

    @Test
    void theLeadersBrainSaysItIsReady() throws IOException {
        TestClient leader = connect(launcher.last().token);
        JsonObject res = leader.call("brain.ready", json("{\"name\":\"Alu\",\"panel\":{\"host\":\"127.0.0.1\",\"port\":28765}}"));
        assertTrue(
            res.get("ok")
                .getAsBoolean(),
            res.toString());
        assertEquals(new JsonObject(), res.getAsJsonObject("result"));
        assertEquals(State.RUNNING, brains.state("leader"));
        assertEquals("http://127.0.0.1:28765/", brains.panelUrl());
        assertTrue(host.logged("AI player panel: http://127.0.0.1:28765/ (password: panel.password in "));
    }

    @Test
    void aToolIsNotABrain() throws IOException {
        TestClient tool = connect(fileToken());
        JsonObject res = tool.call("brain.ready", json("{\"name\":\"Alu\",\"panel\":{\"host\":\"127.0.0.1\",\"port\":1}}"));
        assertEquals("denied", errorCode(res));
        assertEquals(State.STARTING, brains.state("leader"));
    }

    @Test
    void whatIsNotAnAddressIsRefused() throws IOException {
        TestClient leader = connect(launcher.last().token);
        assertEquals("bad_request", errorCode(leader.call("brain.ready", json("{\"name\":\"Alu\"}"))));
        assertEquals(
            "bad_request",
            errorCode(leader.call("brain.ready", json("{\"name\":\"Alu\",\"panel\":{\"host\":\"h\",\"port\":70000}}"))));
        assertEquals(
            "bad_request",
            errorCode(leader.call("brain.ready", json("{\"panel\":{\"host\":\"h\",\"port\":1}}"))));
        assertEquals(State.STARTING, brains.state("leader"));
    }

    @Test
    void theTokenDiesWithTheProcess() throws Exception {
        String token = launcher.last().token;
        TestClient leader = connect(token);
        launcher.last()
            .exit(1);
        worker.await();
        assertTrue(host.revoked.contains(token));
        // The connection it had is closed, and nobody can say hello with that token again.
        assertEquals(null, leader.call("brain.ready", json("{\"name\":\"Alu\",\"panel\":{\"host\":\"h\",\"port\":1}}")));
        TestClient late = new TestClient(server);
        clients.add(late);
        assertEquals("unauthorized", errorCode(late.hello(token)));
    }

    // ---- the squad ---------------------------------------------------------------------------------------------

    private TestClient leader() throws IOException {
        brains.ready("leader", "Alu", "127.0.0.1", 28765);
        return connect(launcher.started.get(0).token);
    }

    @Test
    void onlyTheLeadersBrainRunsTheSquad() throws Exception {
        TestClient leader = leader();
        JsonObject made = leader.call("squad.start", json("{\"create\":{\"name\":\"Beta\",\"job\":\"mines\"}}"));
        assertEquals(json("{\"id\":\"beta\",\"name\":\"Beta\",\"state\":\"starting\"}"), made.getAsJsonObject("result"));
        worker.drain();
        assertEquals(2, launcher.started.size());

        // A member is a brain the mod started too, and still not the leader; a tool even less.
        TestClient member = connect(launcher.last().token);
        TestClient tool = connect(fileToken());
        for (TestClient c : new TestClient[] { member, tool }) {
            assertEquals("denied", errorCode(c.call("squad.list", null)));
            assertEquals("denied", errorCode(c.call("squad.start", json("{\"create\":{\"name\":\"Gamma\"}}"))));
            assertEquals("denied", errorCode(c.call("squad.start", json("{\"id\":\"beta\"}"))));
            assertEquals("denied", errorCode(c.call("squad.stop", json("{\"id\":\"beta\"}"))));
        }
        worker.drain();
        assertEquals(2, launcher.started.size());
        assertEquals(State.STARTING, brains.state("beta"));

        // The member may say it is ready, and that is about itself, whatever it writes in the request.
        JsonObject ready = member.call("brain.ready", json("{\"identity\":\"leader\",\"name\":\"Beta\",\"panel\":{\"host\":\"127.0.0.1\",\"port\":40001}}"));
        assertTrue(
            ready.get("ok")
                .getAsBoolean());
        assertEquals(State.RUNNING, brains.state("beta"));
        assertEquals("http://127.0.0.1:28765/", brains.panelUrl());

        JsonObject list = leader.call("squad.list", null)
            .getAsJsonObject("result");
        assertEquals(
            6,
            list.get("max")
                .getAsInt());
        assertEquals(
            1,
            list.get("running")
                .getAsInt());
        JsonObject beta = list.getAsJsonArray("identities")
            .get(0)
            .getAsJsonObject();
        assertEquals(
            "running",
            beta.get("state")
                .getAsString());
        assertEquals(
            "mines",
            beta.get("job")
                .getAsString());
        assertTrue(
            beta.get("createdAt")
                .getAsJsonPrimitive()
                .isNumber());

        JsonObject stopped = leader.call("squad.stop", json("{\"id\":\"beta\"}"))
            .getAsJsonObject("result");
        assertEquals(
            "stopping",
            stopped.get("state")
                .getAsString());
        assertTrue(host.despawned.contains("Beta"));
    }

    @Test
    void refusalsCarryTheProtocolsCodes() throws Exception {
        TestClient leader = leader();
        assertEquals("not_found", errorCode(leader.call("squad.start", json("{\"id\":\"nobody\"}"))));
        assertEquals("not_found", errorCode(leader.call("squad.start", json("{\"id\":\"../leader\"}"))));
        assertEquals("not_found", errorCode(leader.call("squad.stop", json("{\"id\":\"nobody\"}"))));
        assertEquals("bad_request", errorCode(leader.call("squad.stop", json("{}"))));
        assertEquals("bad_request", errorCode(leader.call("squad.start", json("{}"))));
        assertEquals(
            "bad_request",
            errorCode(leader.call("squad.start", json("{\"id\":\"x\",\"create\":{\"name\":\"X\"}}"))));
        assertEquals("bad_request", errorCode(leader.call("squad.start", json("{\"create\":{\"name\":\"two words\"}}"))));
        assertEquals("bad_request", errorCode(leader.call("squad.start", json("{\"create\":{\"name\":\"X\",\"job\":7}}"))));
        assertEquals("bad_request", errorCode(leader.call("squad.start", json("{\"create\":{}}"))));
        host.takenNames.add("Steve");
        assertEquals("denied", errorCode(leader.call("squad.start", json("{\"create\":{\"name\":\"Steve\"}}"))));
        for (int i = 1; i <= 6; i++) {
            JsonObject r = leader.call("squad.start", json("{\"create\":{\"name\":\"B" + i + "\"}}"));
            assertTrue(
                r.get("ok")
                    .getAsBoolean(),
                r.toString());
        }
        JsonObject seventh = leader.call("squad.start", json("{\"create\":{\"name\":\"B7\"}}"));
        assertEquals("denied", errorCode(seventh));
        assertEquals(
            "6 of at most 6 squad members are running; one has to be sent out before another can start.",
            seventh.getAsJsonObject("error")
                .get("message")
                .getAsString());
        assertEquals("bad_request", errorCode(leader.call("squad.start", json("{\"id\":\"b1\",\"set\":\"job\"}"))));
        // null clears, like an empty text.
        JsonObject set = leader.call("squad.start", json("{\"id\":\"b1\",\"set\":{\"job\":null,\"style\":\"calm\"}}"));
        assertEquals(
            "starting",
            set.getAsJsonObject("result")
                .get("state")
                .getAsString());
    }

    @Test
    void everyClientHearsWhenASquadMembersStateChanges() throws Exception {
        TestClient leader = leader();
        TestClient tool = connect(fileToken());
        leader.call("squad.start", json("{\"create\":{\"name\":\"Beta\"}}"));
        worker.drain();
        tool.settle();
        JsonObject event = null;
        for (JsonObject e : tool.events) {
            if (e.get("event")
                .getAsString()
                .equals("squad.changed")) event = e;
        }
        assertEquals(json("{\"id\":\"beta\",\"name\":\"Beta\",\"state\":\"starting\"}"), event.getAsJsonObject("data"));
    }
}
