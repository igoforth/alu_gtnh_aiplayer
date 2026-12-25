package alu.aiplayer.bridge;

import static alu.aiplayer.Checks.errorCode;
import static alu.aiplayer.Checks.number;
import static alu.aiplayer.Checks.result;
import static alu.aiplayer.Checks.text;
import static alu.aiplayer.Checks.yes;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.io.IOException;
import java.util.EnumSet;

import org.junit.jupiter.api.Test;

import com.google.gson.JsonObject;

import alu.aiplayer.bridge.BridgeServer.Role;
import alu.aiplayer.util.J;

/** The test's own thread stands in for the server thread: it calls {@code pump()} while a client waits. */
class BridgeServerTest extends BridgeFixture {

    @Override
    void prepare() {
        server.register("echo", params -> params);
        server.register("whoami", (caller, params) -> {
            JsonObject o = J.obj("role", caller.role().id, "managed", caller.managed());
            if (caller.identity() != null) o.addProperty("identity", caller.identity());
            return o;
        });
        server.register("leader.only", EnumSet.of(Role.LEADER), (caller, params) -> {
            return J.obj("by", caller.identity());
        });
        server.register("brains.only", EnumSet.of(Role.LEADER, Role.MEMBER), (caller, params) -> new JsonObject());
    }

    @Test
    void helloSaysThePackVersionWhenItIsKnown() throws IOException {
        assertFalse(result(connect().hello(fileToken())).has("packVersion"));
        server.setPackVersion("2.9.3");
        assertEquals("2.9.3", text(result(connect().hello(fileToken())), "packVersion"));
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
        TestClient c = connect();
        JsonObject hello = result(c.hello(fileToken()));
        // What every client has always been told.
        assertEquals(
            2,
            number(hello, "protocol"));
        assertEquals("1.7.10", text(hello, "mcVersion"));
        assertTrue(hello.has("modVersion") && hello.has("serverEpoch") && hello.has("seq"));
        // And who it is.
        assertEquals(
            "tool",
            text(hello, "role"));
        assertFalse(yes(hello, "managed"));
        assertFalse(hello.has("identity"));

        JsonObject params = J.obj("x", 7);
        assertEquals(params, result(c.call("echo", params)));
        JsonObject who = result(c.call("whoami", null));
        assertEquals("tool", text(who, "role"));
        assertFalse(who.has("identity"));
    }

    @Test
    void anIssuedTokenIsTheRoleAndIdentityItWasIssuedFor() throws IOException {
        String leader = server.issueToken(Role.LEADER, "leader");
        String member = server.issueToken(Role.MEMBER, "beta");
        assertNotEquals(leader, member);
        assertNotEquals(fileToken(), leader);

        JsonObject hello = result(connect().hello(leader));
        assertEquals("leader", text(hello, "role"));
        assertTrue(yes(hello, "managed"));
        assertEquals("leader", text(hello, "identity"));

        TestClient m = connect();
        hello = result(m.hello(member));
        assertEquals("member", text(hello, "role"));
        assertEquals("beta", text(hello, "identity"));
        JsonObject who = result(m.call("whoami", null));
        assertEquals("member", text(who, "role"));
        assertEquals("beta", text(who, "identity"));
        assertTrue(yes(who, "managed"));
    }

    @Test
    void aMethodForCertainRolesDeniesTheOthers() throws IOException {
        TestClient leader = connect(server.issueToken(Role.LEADER, "leader"));
        TestClient member = connect(server.issueToken(Role.MEMBER, "beta"));
        TestClient tool = connect(fileToken());
        assertEquals("leader", text(result(leader.call("leader.only", null)), "by"));
        assertEquals("denied", errorCode(member.call("leader.only", null)));
        assertEquals("denied", errorCode(tool.call("leader.only", null)));

        result(leader.call("brains.only", null));
        result(member.call("brains.only", null));
        assertEquals("denied", errorCode(tool.call("brains.only", null)));

        // A refusal leaves the connection as it was, and the methods for everyone stay for everyone.
        for (TestClient c : new TestClient[] { leader, member, tool }) {
            result(c.call("echo", null));
            assertEquals("unknown_method", errorCode(c.call("no.such", null)));
        }
    }

    @Test
    void aWrongTokenIsRefused() throws IOException {
        TestClient c = connect();
        assertEquals("unauthorized", errorCode(c.hello("0123456789abcdef0123456789abcdef0123456789abcdef")));
        assertTrue(c.closedByServer());
        TestClient first = connect();
        assertEquals("unauthorized", errorCode(first.call("echo", null)));
        assertTrue(first.closedByServer());
    }

    @Test
    void aRevokedTokenIsRefusedAndItsConnectionsEnd() throws IOException {
        String token = server.issueToken(Role.MEMBER, "beta");
        String other = server.issueToken(Role.MEMBER, "gamma");
        TestClient beta = connect(token);
        TestClient gamma = connect(other);
        TestClient tool = connect(fileToken());

        server.revokeToken(token);
        assertTrue(beta.closedByServer());
        TestClient again = connect();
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
        TestClient leader = connect(token);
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
        TestClient c = connect(fileToken());
        JsonObject params = J.obj("for", "it");
        c.send("wait", params);
        // hello was request 1, the wait is 2, and this one, sent behind it, is answered first.
        JsonObject echo = c.call("echo", new JsonObject());
        assertEquals(3, number(echo, "id"));
        assertTrue(asked[0] >= 2, "asked once in its own tick and once in each tick after");
        ready[0] = true;
        JsonObject res = c.read();
        assertEquals(2, number(res, "id"));
        assertEquals("it", text(result(res), "for"));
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
        TestClient c = connect(fileToken());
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
        TestClient c = connect(fileToken());
        for (int i = 0; i < BridgeServer.MAX_WAITING; i++) c.send("never", null);
        result(c.call("echo", new JsonObject()));
        TestClient other = connect(fileToken());
        assertEquals("too_large", errorCode(other.call("never", null)));
        c.close();
        // Its waits go with it: the next one has room, so the first answer is the one to the request behind it.
        sleep(150);
        server.pump();
        other.send("never", null);
        JsonObject echo = other.call("echo", new JsonObject());
        result(echo);
        assertEquals(4, number(echo, "id"));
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
        TestClient extra = connect();
        assertNull(extra.hello(fileToken()));
    }

    private static void sleep(long ms) {
        try {
            Thread.sleep(ms);
        } catch (InterruptedException e) {
            throw new IllegalStateException(e);
        }
    }
}
