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
}
