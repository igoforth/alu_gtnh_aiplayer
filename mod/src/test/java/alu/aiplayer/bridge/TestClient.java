package alu.aiplayer.bridge;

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
import com.google.gson.JsonParser;

/**
 * A bridge client for tests. The test's own thread stands in for the server thread: while the client waits for an
 * answer it calls {@code pump()}.
 */
final class TestClient implements Closeable {

    private final BridgeServer server;
    private final Socket socket;
    private final InputStream in;
    private final OutputStream out;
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
        JsonObject params = new JsonObject();
        params.addProperty("token", token);
        params.addProperty("client", "test");
        return call("hello", params);
    }

    /** The answer to one request; null when the server closed the connection or stayed silent for 5 seconds. */
    JsonObject call(String method, JsonObject params) throws IOException {
        JsonObject req = new JsonObject();
        req.addProperty("id", nextId++);
        req.addProperty("method", method);
        if (params != null) req.add("params", params);
        out.write((req + "\n").getBytes(StandardCharsets.UTF_8));
        out.flush();
        long deadline = System.currentTimeMillis() + 5000;
        while (!ended && System.currentTimeMillis() < deadline) {
            JsonObject o = readLine();
            if (o == null) continue;
            if (o.has("event")) events.add(o);
            else return o;
        }
        return null;
    }

    /** Reads what has arrived, for a moment, keeping the events. */
    void settle() throws IOException {
        long deadline = System.currentTimeMillis() + 200;
        while (!ended && System.currentTimeMillis() < deadline) {
            JsonObject o = readLine();
            if (o != null && o.has("event")) events.add(o);
        }
    }

    private JsonObject readLine() throws IOException {
        server.pump();
        try {
            ByteArrayLine bytes = buffer;
            int b;
            while ((b = in.read()) >= 0) {
                if (b == '\n') {
                    String text = bytes.take();
                    return new JsonParser().parse(text)
                        .getAsJsonObject();
                }
                bytes.add(b);
            }
            ended = true;
        } catch (SocketTimeoutException e) {
            // Nothing yet.
        }
        return null;
    }

    private final ByteArrayLine buffer = new ByteArrayLine();

    private static final class ByteArrayLine {

        private final java.io.ByteArrayOutputStream bytes = new java.io.ByteArrayOutputStream();

        void add(int b) {
            bytes.write(b);
        }

        String take() {
            String s = new String(bytes.toByteArray(), StandardCharsets.UTF_8);
            bytes.reset();
            return s;
        }
    }

    @Override
    public void close() throws IOException {
        socket.close();
    }
}
