package alu.aiplayer.tunnel;

import java.io.Closeable;
import java.io.IOException;
import java.io.InputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * The client's end of the tunnel: a port on this computer only, which the player's browser opens the panel at.
 * Every connection to it becomes a stream to the server.
 * <p>
 * Whatever runs on this computer can reach the port, and so can a page in the browser that names it. So the door
 * answers only a browser that came through the link the game showed: the link carries a key made for this door,
 * which the first request trades for a cookie, and every later request has to bring that cookie and name the door
 * by its own address.
 */
public final class LocalDoor implements Closeable {

    private static final int HEAD_MS = 30_000;

    private final Frames.Sink sink;
    private final ServerSocket listener;
    private final String key;
    private final Map<Integer, Pipe> streams = new ConcurrentHashMap<>();
    private final AtomicInteger newest = new AtomicInteger();
    private volatile boolean closed;

    public LocalDoor(Frames.Sink sink) throws IOException {
        this.sink = sink;
        byte[] random = new byte[24];
        new SecureRandom().nextBytes(random);
        key = Base64.getUrlEncoder()
            .withoutPadding()
            .encodeToString(random);
        listener = new ServerSocket(0, 50, InetAddress.getByAddress(new byte[] { 127, 0, 0, 1 }));
        Pipe.THREADS_POOL.execute(this::accept);
    }

    public int port() {
        return listener.getLocalPort();
    }

    /** What the player opens: the door's address with its key. */
    public String link() {
        return "http://127.0.0.1:" + port() + "/?k=" + key;
    }

    /** A data or close frame from the server. */
    public void frame(byte[] frame) {
        Pipe pipe = streams.get(Frames.stream(frame));
        if (pipe == null) return;
        if (Frames.type(frame) == Frames.DATA) pipe.write(Frames.payload(frame));
        // What the server sent before it closed the stream still goes to the browser.
        else if (Frames.type(frame) == Frames.CLOSE) pipe.finish();
    }

    @Override
    public void close() {
        closed = true;
        try {
            listener.close();
        } catch (IOException e) {
            // Closed is all it has to be.
        }
        List<Pipe> open = new ArrayList<>(streams.values());
        for (Pipe p : open) p.close();
    }

    private void accept() {
        while (!closed) {
            try {
                Socket socket = listener.accept();
                Pipe.THREADS_POOL.execute(() -> serve(socket));
            } catch (IOException e) {
                if (closed) return;
            }
        }
    }

    private void serve(Socket socket) {
        try {
            socket.setSoTimeout(HEAD_MS);
            InputStream in = socket.getInputStream();
            byte[] buffer = new byte[HttpHead.MAX + Frames.CLIENT_CHUNK];
            int length = 0, end = -1;
            while (end < 0) {
                if (length > HttpHead.MAX) throw new IOException("the head is too long");
                int n = in.read(buffer, length, buffer.length - length);
                if (n < 0) throw new IOException("closed before the head was whole");
                length += n;
                end = HttpHead.end(buffer, length);
            }
            HttpHead head = HttpHead.parse(buffer, end);
            byte[] refusal = refusal(head);
            if (refusal != null) {
                socket.getOutputStream()
                    .write(refusal);
                socket.close();
                return;
            }
            socket.setSoTimeout(0);
            open(socket, Arrays.copyOf(buffer, length));
        } catch (IOException | RuntimeException e) {
            try {
                socket.close();
            } catch (IOException ignored) {
                // Closed is all it has to be.
            }
        }
    }

    /** The answer for a request that is not passed on, null for one that is. */
    private byte[] refusal(HttpHead head) {
        String host = head.header("Host");
        if (host == null || !(host.equals("127.0.0.1:" + port()) || host.equalsIgnoreCase("localhost:" + port()))) {
            return HttpHead.answer(403, "Forbidden", "This address is not the panel's.");
        }
        String cookie = "aiplayer_tunnel_" + port();
        // Traded for the cookie every time, so that the key does not stay in the address the browser shows.
        if (head.method.equals("GET") && same(head.target, "/?k=" + key)) {
            return HttpHead.answer(303, "See Other", "Opening the panel.", "Location: /", "Set-Cookie: " + cookie + "=" + key + "; Path=/; HttpOnly; SameSite=Strict");
        }
        if (same(cookie(head, cookie), key)) return null;
        return HttpHead.answer(403, "Forbidden", "Open the panel from the game: run /aipanel and click the link it shows.");
    }

    private static String cookie(HttpHead head, String name) {
        String all = head.header("Cookie");
        if (all == null) return null;
        for (String part : all.split(";")) {
            int eq = part.indexOf('=');
            if (eq > 0 && part.substring(0, eq)
                .trim()
                .equals(name)) return part.substring(eq + 1)
                    .trim();
        }
        return null;
    }

    private static boolean same(String given, String expected) {
        return given != null && MessageDigest.isEqual(given.getBytes(StandardCharsets.UTF_8), expected.getBytes(StandardCharsets.UTF_8));
    }

    private void open(Socket socket, byte[] soFar) {
        int id = newest.incrementAndGet();
        Pipe pipe = new Pipe(() -> socket, Frames.CLIENT_CHUNK, new Pipe.Listener() {

            @Override
            public void data(byte[] bytes) {
                sink.send(Frames.data(id, bytes, 0, bytes.length));
            }

            @Override
            public void ended() {
                if (streams.remove(id) != null) sink.send(Frames.close(id));
            }
        });
        streams.put(id, pipe);
        // The head goes first; only then is the rest of the request read and sent after it.
        Frames.send(sink, id, soFar, Frames.CLIENT_CHUNK);
        pipe.start();
        // The door may have closed between the stream's being made and its being listed.
        if (closed) pipe.close();
    }
}
