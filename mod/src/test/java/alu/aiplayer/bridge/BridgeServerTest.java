package alu.aiplayer.bridge;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.io.Closeable;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.Socket;
import java.net.SocketTimeoutException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.EnumSet;
import java.util.List;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import com.google.gson.JsonObject;
import com.google.gson.JsonParser;

import alu.aiplayer.bridge.BridgeServer.Role;

/** The test's own thread stands in for the server thread: it calls {@code pump()} while a client waits. */
class BridgeServerTest {

    @TempDir
    Path tmp;

    private File tokenFile;
    private BridgeServer server;
    private final List<Client> clients = new ArrayList<>();

    @BeforeEach
    void start() {
        tokenFile = tmp.resolve("bridge-token.txt")
            .toFile();
        server = new BridgeServer("127.0.0.1", 0, tokenFile);
        server.register("echo", params -> params);
        server.register("whoami", (caller, params) -> {
            JsonObject o = new JsonObject();
            o.addProperty("role", caller.role.id);
            o.addProperty("managed", caller.managed);
            if (caller.identity != null) o.addProperty("identity", caller.identity);
            return o;
        });
        server.register("leader.only", EnumSet.of(Role.LEADER), (caller, params) -> {
            JsonObject o = new JsonObject();
            o.addProperty("by", caller.identity);
            return o;
        });
        server.register("brains.only", EnumSet.of(Role.LEADER, Role.MEMBER), (caller, params) -> new JsonObject());
        server.start();
        assertNotEquals(0, server.port());
    }

    @AfterEach
    void stop() throws IOException {
        for (Client c : clients) c.close();
        server.stop();
    }

    private String fileToken() throws IOException {
        return new String(Files.readAllBytes(tokenFile.toPath()), StandardCharsets.UTF_8).trim();
    }

    private Client connect() throws IOException {
        Client c = new Client();
        clients.add(c);
        return c;
    }

    private Client connect(String token) throws IOException {
        Client c = connect();
        JsonObject res = c.hello(token);
        assertTrue(
            res.get("ok")
                .getAsBoolean(),
            res.toString());
        return c;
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

    private static JsonObject result(JsonObject res) {
        assertTrue(
            res.get("ok")
                .getAsBoolean(),
            res.toString());
        return res.getAsJsonObject("result");
    }

    @Test
    void helloSaysThePackVersionWhenItIsKnown() throws IOException {
        assertFalse(result(connect().hello(fileToken())).has("packVersion"));
        server.setPackVersion("2.9.3");
        assertEquals(
            "2.9.3",
            result(connect().hello(fileToken())).get("packVersion")
                .getAsString());
    }

    @Test
    void helloSaysWhichWorldWhenItIsKnown() throws IOException {
        JsonObject before = result(connect().hello(fileToken()));
        assertFalse(before.has("worldId"));
        assertFalse(before.has("worldName"));
        server.setWorld("0b0e6c8e-6a2b-4b53-9d5c-3f2a8b1c7d10", "World");
        JsonObject after = result(connect().hello(fileToken()));
        assertEquals(
            "0b0e6c8e-6a2b-4b53-9d5c-3f2a8b1c7d10",
            after.get("worldId")
                .getAsString());
        assertEquals(
            "World",
            after.get("worldName")
                .getAsString());
    }

    @Test
    void theFileTokenIsATool() throws IOException {
        Client c = connect();
        JsonObject hello = result(c.hello(fileToken()));
        // What every client has always been told.
        assertEquals(
            2,
            hello.get("protocol")
                .getAsInt());
        assertEquals(
            "1.7.10",
            hello.get("mcVersion")
                .getAsString());
        assertTrue(hello.has("modVersion") && hello.has("serverEpoch") && hello.has("seq"));
        // And who it is.
        assertEquals(
            "tool",
            hello.get("role")
                .getAsString());
        assertFalse(
            hello.get("managed")
                .getAsBoolean());
        assertFalse(hello.has("identity"));

        JsonObject params = new JsonObject();
        params.addProperty("x", 7);
        assertEquals(params, result(c.call("echo", params)));
        JsonObject who = result(c.call("whoami", null));
        assertEquals(
            "tool",
            who.get("role")
                .getAsString());
        assertFalse(who.has("identity"));
    }

    @Test
    void anIssuedTokenIsTheRoleAndIdentityItWasIssuedFor() throws IOException {
        String leader = server.issueToken(Role.LEADER, "leader");
        String member = server.issueToken(Role.MEMBER, "beta");
        assertNotEquals(leader, member);
        assertNotEquals(fileToken(), leader);

        JsonObject hello = result(connect().hello(leader));
        assertEquals(
            "leader",
            hello.get("role")
                .getAsString());
        assertTrue(
            hello.get("managed")
                .getAsBoolean());
        assertEquals(
            "leader",
            hello.get("identity")
                .getAsString());

        Client m = connect();
        hello = result(m.hello(member));
        assertEquals(
            "member",
            hello.get("role")
                .getAsString());
        assertEquals(
            "beta",
            hello.get("identity")
                .getAsString());
        JsonObject who = result(m.call("whoami", null));
        assertEquals(
            "member",
            who.get("role")
                .getAsString());
        assertEquals(
            "beta",
            who.get("identity")
                .getAsString());
        assertTrue(
            who.get("managed")
                .getAsBoolean());
    }

    @Test
    void aMethodForCertainRolesDeniesTheOthers() throws IOException {
        Client leader = connect(server.issueToken(Role.LEADER, "leader"));
        Client member = connect(server.issueToken(Role.MEMBER, "beta"));
        Client tool = connect(fileToken());

        assertEquals(
            "leader",
            result(leader.call("leader.only", null)).get("by")
                .getAsString());
        assertEquals("denied", errorCode(member.call("leader.only", null)));
        assertEquals("denied", errorCode(tool.call("leader.only", null)));

        result(leader.call("brains.only", null));
        result(member.call("brains.only", null));
        assertEquals("denied", errorCode(tool.call("brains.only", null)));

        // A refusal leaves the connection as it was, and the methods for everyone stay for everyone.
        for (Client c : new Client[] { leader, member, tool }) {
            result(c.call("echo", null));
            assertEquals("unknown_method", errorCode(c.call("no.such", null)));
        }
    }

    @Test
    void aWrongTokenIsRefused() throws IOException {
        Client c = connect();
        assertEquals("unauthorized", errorCode(c.hello("0123456789abcdef0123456789abcdef0123456789abcdef")));
        assertTrue(c.closedByServer());
        Client first = connect();
        assertEquals("unauthorized", errorCode(first.call("echo", null)));
        assertTrue(first.closedByServer());
    }

    @Test
    void aRevokedTokenIsRefusedAndItsConnectionsEnd() throws IOException {
        String token = server.issueToken(Role.MEMBER, "beta");
        String other = server.issueToken(Role.MEMBER, "gamma");
        Client beta = connect(token);
        Client gamma = connect(other);
        Client tool = connect(fileToken());

        server.revokeToken(token);
        assertTrue(beta.closedByServer());
        Client again = connect();
        assertEquals("unauthorized", errorCode(again.hello(token)));
        assertTrue(again.closedByServer());

        // The others are untouched, and revoking twice or revoking the file token changes nothing.
        server.revokeToken(token);
        server.revokeToken(fileToken());
        result(gamma.call("brains.only", null));
        result(tool.call("echo", null));
        result(connect().hello(fileToken()));
    }

    @Test
    void aRequestStillQueuedWhenItsTokenIsRevokedIsNotRun() throws IOException {
        String token = server.issueToken(Role.LEADER, "leader");
        Client leader = connect(token);
        leader.send("leader.only", null);
        // Let the request reach the inbox before the token goes; nothing runs until the next pump.
        sleep(150);
        server.revokeToken(token);
        JsonObject res = leader.read();
        assertTrue(res == null || errorCode(res).equals("unauthorized"), String.valueOf(res));
        assertTrue(leader.closedByServer());
    }

    @Test
    void aMethodThatWaitsAnswersOnALaterTickAfterRequestsSentBehindIt() throws IOException {
        boolean[] ready = { false };
        int[] asked = { 0 };
        server.registerLater("wait", (caller, params) -> () -> {
            asked[0]++;
            return ready[0] ? params : null;
        });
        Client c = connect(fileToken());
        JsonObject params = new JsonObject();
        params.addProperty("for", "it");
        c.send("wait", params);
        // hello was request 1, the wait is 2, and this one, sent behind it, is answered first.
        JsonObject echo = c.call("echo", new JsonObject());
        assertEquals(
            3,
            echo.get("id")
                .getAsInt());
        assertTrue(asked[0] >= 2, "asked once in its own tick and once in each tick after");
        ready[0] = true;
        JsonObject res = c.read();
        assertEquals(
            2,
            res.get("id")
                .getAsInt());
        assertEquals(
            "it",
            result(res).get("for")
                .getAsString());
        // Answered once: it is not asked again.
        int after = asked[0];
        result(c.call("echo", new JsonObject()));
        assertEquals(after, asked[0]);
    }

    @Test
    void aMethodThatWaitsMayAnswerAtOnceAndWhatItThrowsIsTheRequestsError() throws IOException {
        server.registerLater("now", (caller, params) -> () -> params);
        server.registerLater("refused", (caller, params) -> { throw RpcException.notFound("nothing there"); });
        boolean[] broken = { false };
        server.registerLater("breaks", (caller, params) -> () -> {
            if (broken[0]) throw new RpcException("io_error", "it went away");
            return null;
        });
        Client c = connect(fileToken());
        result(c.call("now", new JsonObject()));
        assertEquals("not_found", errorCode(c.call("refused", null)));
        c.send("breaks", null);
        result(c.call("echo", new JsonObject()));
        broken[0] = true;
        assertEquals("io_error", errorCode(c.read()));
    }

    @Test
    void onlySoManyRequestsWaitAtOnceAndAClientThatLeavesIsOwedNothing() throws IOException {
        server.registerLater("never", (caller, params) -> () -> null);
        Client c = connect(fileToken());
        for (int i = 0; i < BridgeServer.MAX_WAITING; i++) c.send("never", null);
        result(c.call("echo", new JsonObject()));
        Client other = connect(fileToken());
        assertEquals("too_large", errorCode(other.call("never", null)));
        c.close();
        // Its waits go with it: the next one has room, so the first answer is the one to the request behind it.
        sleep(150);
        server.pump();
        other.send("never", null);
        JsonObject echo = other.call("echo", new JsonObject());
        result(echo);
        assertEquals(
            4,
            echo.get("id")
                .getAsInt());
    }

    @Test
    void aTokenNeedsARoleAndAnIdentity() {
        assertThrows(IllegalArgumentException.class, () -> server.issueToken(null, "x"));
        assertThrows(IllegalArgumentException.class, () -> server.issueToken(Role.MEMBER, null));
        assertThrows(IllegalArgumentException.class, () -> server.issueToken(Role.MEMBER, ""));
    }

    @Test
    void sevenBrainsAndToolsFitAtOnce() throws IOException {
        connect(server.issueToken(Role.LEADER, "leader"));
        for (int i = 1; i <= 6; i++) connect(server.issueToken(Role.MEMBER, "member" + i));
        for (int i = 0; i < 5; i++) connect(fileToken());
        // The thirteenth is turned away at the door.
        Client extra = connect();
        assertNull(extra.hello(fileToken()));
    }

    private static void sleep(long ms) {
        try {
            Thread.sleep(ms);
        } catch (InterruptedException e) {
            throw new IllegalStateException(e);
        }
    }

    /** A bridge client that drives the server's tick itself while it waits for a line. */
    private final class Client implements Closeable {

        private final Socket socket;
        private final InputStream in;
        private final OutputStream out;
        private final StringBuilder line = new StringBuilder();
        private boolean ended;
        private int nextId = 1;

        Client() throws IOException {
            socket = new Socket(InetAddress.getByName("127.0.0.1"), server.port());
            socket.setSoTimeout(10);
            in = socket.getInputStream();
            out = socket.getOutputStream();
        }

        void send(String method, JsonObject params) throws IOException {
            JsonObject req = new JsonObject();
            req.addProperty("id", nextId++);
            req.addProperty("method", method);
            if (params != null) req.add("params", params);
            out.write((req + "\n").getBytes(StandardCharsets.UTF_8));
            out.flush();
        }

        JsonObject call(String method, JsonObject params) throws IOException {
            try {
                send(method, params);
            } catch (IOException e) {
                return null;
            }
            return read();
        }

        JsonObject hello(String token) throws IOException {
            JsonObject params = new JsonObject();
            params.addProperty("token", token);
            params.addProperty("client", "test");
            return call("hello", params);
        }

        /** The next line from the server, or null when it closed the connection or stayed silent for 5 seconds. */
        JsonObject read() throws IOException {
            long deadline = System.currentTimeMillis() + 5000;
            while (!ended && System.currentTimeMillis() < deadline) {
                server.pump();
                try {
                    int b = in.read();
                    if (b < 0) {
                        ended = true;
                    } else if (b == '\n') {
                        String text = line.toString();
                        line.setLength(0);
                        return new JsonParser().parse(text)
                            .getAsJsonObject();
                    } else {
                        line.append((char) b);
                    }
                } catch (SocketTimeoutException e) {
                    // Nothing yet; pump again.
                } catch (IOException e) {
                    ended = true;
                }
            }
            return null;
        }

        boolean closedByServer() throws IOException {
            return read() == null && ended;
        }

        @Override
        public void close() throws IOException {
            socket.close();
        }
    }
}
