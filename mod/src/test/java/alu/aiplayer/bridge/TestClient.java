package alu.aiplayer.bridge;

import static alu.aiplayer.Checks.json;

import java.io.ByteArrayOutputStream;
import java.io.Closeable;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.Socket;
import java.net.SocketTimeoutException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;

import com.google.gson.JsonObject;

import alu.aiplayer.util.J;

/**
 * A bridge client for tests. The test's own thread stands in for the server thread: while the client waits for an
 * answer it calls {@code pump()}.
 */
final class TestClient implements Closeable {

    private final BridgeServer server;
    private final Socket socket;
    private final InputStream in;
    private final OutputStream out;
    private final ByteArrayOutputStream line = new ByteArrayOutputStream();
    private int nextId = 1;
    private boolean ended;
    /** Events that arrived while waiting for answers. */
    final List<JsonObject> events = new ArrayList<>();

    TestClient(BridgeServer server) throws IOException {
        this.server = server;
        this.socket = new Socket(InetAddress.getByName("127.0.0.1"), server.port());
        this.socket.setSoTimeout(5);
        this.in = socket.getInputStream();
        this.out = socket.getOutputStream();
    }

    JsonObject hello(String token) throws IOException {
        JsonObject params = J.obj("token", token, "client", "test");
        return call("hello", params);
    }

    /** The answer to one request; null when the server closed the connection or stayed silent for 5 seconds. */
    JsonObject call(String method, JsonObject params) throws IOException {
        try {
            send(method, params);
        } catch (IOException e) {
            return null;
        }
        return read();
    }

    void send(String method, JsonObject params) throws IOException {
        JsonObject req = J.obj("id", nextId++, "method", method);
        if (params != null) req.add("params", params);
        out.write((req + "\n").getBytes(StandardCharsets.UTF_8));
        out.flush();
    }

    /** The next answer, whichever request it is to; null as for {@link #call}. */
    JsonObject read() throws IOException {
        return readFor(5000);
    }

    /** Reads what has arrived, for a moment, keeping the events. */
    void settle() throws IOException {
        while (readFor(200) != null) {}
    }

    boolean closedByServer() throws IOException {
        return read() == null && ended;
    }

    private JsonObject readFor(long millis) throws IOException {
        long deadline = System.currentTimeMillis() + millis;
        while (!ended && System.currentTimeMillis() < deadline) {
            JsonObject o = readLine();
            if (o == null) continue;
            if (!o.has("event")) return o;
            events.add(o);
        }
        return null;
    }

    private JsonObject readLine() throws IOException {
        server.pump();
        try {
            for (int b; (b = in.read()) >= 0; line.write(b)) {
                if (b != '\n') continue;
                String text = new String(line.toByteArray(), StandardCharsets.UTF_8);
                line.reset();
                return json(text);
            }
            ended = true;
        } catch (SocketTimeoutException e) {
            // Nothing yet.
        } catch (IOException e) {
            ended = true;
        }
        return null;
    }

    @Override
    public void close() throws IOException {
        socket.close();
    }
}
