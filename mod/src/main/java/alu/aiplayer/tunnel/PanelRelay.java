package alu.aiplayer.tunnel;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.Iterator;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * The server's end of one player's tunnel: every stream the client opens becomes one connection to the panel, which
 * listens on this machine. Each stream carries one request. Its head is read here, so that it reaches the panel
 * with the key that stands in for a session and with nothing of that kind the client wrote itself; the rest of the
 * request and all of the answer pass through as they are.
 */
public final class PanelRelay {

    /** Where the panel is and what key it takes, asked anew for every stream. */
    public interface Target {

        /** Null while there is no panel to reach. */
        InetSocketAddress panel();

        String key();
    }

    /** As many as a browser opens to one address, and a few more for the log's stream. */
    static final int MOST_STREAMS = 16;
    private static final int ENDED_KEPT = 4096;
    private static final int CONNECT_MS = 5000;

    private final String player;
    private final Frames.Sink sink;
    private final Target target;
    private final Map<Integer, Stream> streams = new HashMap<>();
    /**
     * The streams that ended lately, so that what still arrives for one of them does not open it again. A client
     * sends its streams' first frames from several threads, so a higher number can come before a lower one: the
     * order of the numbers says nothing about which stream is new.
     */
    private final Set<Integer> ended = new LinkedHashSet<>();
    private boolean closed;
    private volatile boolean ownerOnly;

    public PanelRelay(String player, Frames.Sink sink, Target target, boolean ownerOnly) {
        this.player = player;
        this.sink = sink;
        this.target = target;
        this.ownerOnly = ownerOnly;
    }

    /** Whether the panel is to let this player in only as one of the AI player's owners. */
    public void ownerOnly(boolean only) {
        ownerOnly = only;
    }

    /** A data or close frame from the client. */
    public void frame(byte[] frame) {
        int id = Frames.stream(frame);
        if (id <= 0) return;
        Stream stream;
        synchronized (streams) {
            if (closed) return;
            stream = streams.get(id);
            if (stream == null) {
                if (Frames.type(frame) != Frames.DATA || ended.contains(id)) return;
                stream = new Stream(id);
                if (streams.size() >= MOST_STREAMS) {
                    stream.refuse(503, "Service Unavailable", "Too many requests at once.");
                    return;
                }
                streams.put(id, stream);
            }
        }
        if (Frames.type(frame) == Frames.DATA) stream.fromClient(Frames.payload(frame));
        else if (Frames.type(frame) == Frames.CLOSE) stream.end(false);
    }

    /** Ends every stream and takes no more. */
    public void close() {
        List<Stream> open;
        synchronized (streams) {
            closed = true;
            open = new ArrayList<>(streams.values());
        }
        for (Stream s : open) s.end(true);
    }

    /**
     * Asks the panel whether it would let this player in: the status it answers a relayed request with (200 yes, 403
     * "not an owner"), or -1 when it cannot be reached. Waits for the answer.
     */
    public static int probe(Target target, String player, boolean ownerOnly) {
        InetSocketAddress panel = target.panel();
        if (panel == null) return -1;
        try (Socket socket = new Socket()) {
            socket.connect(new InetSocketAddress(panel.getHostString(), panel.getPort()), CONNECT_MS);
            socket.setSoTimeout(CONNECT_MS);
            byte[] first = "GET /api/session HTTP/1.1\r\n\r\n".getBytes(StandardCharsets.ISO_8859_1);
            HttpHead head = HttpHead.parse(first, first.length);
            head.add("Host", "127.0.0.1:" + panel.getPort());
            sign(head, target.key(), player, ownerOnly);
            socket.getOutputStream()
                .write(head.bytes());
            InputStream in = socket.getInputStream();
            byte[] line = new byte[12];
            int n = 0;
            while (n < line.length) {
                int r = in.read(line, n, line.length - n);
                if (r < 0) return -1;
                n += r;
            }
            // "HTTP/1.1 200"
            return Integer.parseInt(new String(line, 9, 3, StandardCharsets.ISO_8859_1));
        } catch (IOException | RuntimeException e) {
            return -1;
        }
    }

    private static void sign(HttpHead head, String key, String player, boolean ownerOnly) {
        head.add("Connection", "close");
        head.add(TunnelKey.KEY_HEADER, key);
        head.add(TunnelKey.PLAYER_HEADER, player);
        if (ownerOnly) head.add(TunnelKey.OWNER_HEADER, "1");
    }

    private final class Stream implements Pipe.Listener {

        private final int id;
        /** The request's head as it arrives; null once it is whole and sent on. */
        private ByteArrayOutputStream head = new ByteArrayOutputStream();
        /** How much of the request's body the panel is still owed. */
        private long bodyLeft;
        private Pipe pipe;
        private boolean over;

        Stream(int id) {
            this.id = id;
        }

        synchronized void fromClient(byte[] bytes) {
            if (over) return;
            if (head == null) {
                body(bytes, 0);
                return;
            }
            head.write(bytes, 0, bytes.length);
            byte[] all = head.toByteArray();
            int end = HttpHead.end(all, all.length);
            if (end < 0) {
                if (all.length > HttpHead.MAX) refuse(431, "Request Header Fields Too Large", "The request's headers are too long.");
                return;
            }
            head = null;
            InetSocketAddress panel = target.panel();
            if (panel == null) {
                refuse(503, "Service Unavailable", "The AI player's panel is not running.");
                return;
            }
            HttpHead request;
            try {
                request = HttpHead.parse(all, end);
                // One request to a stream, of a length said up front: nothing can follow it unseen.
                if (request.header("Transfer-Encoding") != null || request.count("Content-Length") > 1) {
                    throw new IOException("a body without one Content-Length");
                }
                String length = request.header("Content-Length");
                bodyLeft = length == null ? 0 : Long.parseLong(length);
                if (bodyLeft < 0) throw new IOException("a negative Content-Length");
            } catch (IOException | NumberFormatException e) {
                refuse(400, "Bad Request", "The request could not be read.");
                return;
            }
            for (String hop : new String[] { "Connection", "Keep-Alive", "Proxy-Connection", "Upgrade", "TE", "Trailer" }) {
                request.remove(hop);
            }
            // Headers of this kind are the mod's own word to the panel; a client's are not taken.
            request.removePrefix("x-aiplayer-");
            sign(request, target.key(), player, ownerOnly);
            pipe = new Pipe(() -> {
                Socket socket = new Socket();
                socket.connect(new InetSocketAddress(panel.getHostString(), panel.getPort()), CONNECT_MS);
                return socket;
            }, Frames.SERVER_CHUNK, this);
            pipe.start();
            pipe.write(request.bytes());
            body(all, end);
        }

        private void body(byte[] bytes, int from) {
            int take = (int) Math.min(bodyLeft, bytes.length - from);
            if (take <= 0) return;
            bodyLeft -= take;
            byte[] part = new byte[take];
            System.arraycopy(bytes, from, part, 0, take);
            pipe.write(part);
        }

        /** Answers the client here, without the panel, and ends the stream. */
        void refuse(int status, String reason, String text) {
            Frames.send(sink, id, HttpHead.answer(status, reason, text), Frames.SERVER_CHUNK);
            end(true);
        }

        /** Ends the stream; {@code tell} when the client does not know yet. */
        void end(boolean tell) {
            Pipe open;
            synchronized (this) {
                if (over) return;
                over = true;
                open = pipe;
            }
            synchronized (streams) {
                streams.remove(id);
                ended.add(id);
                if (ended.size() > ENDED_KEPT) {
                    Iterator<Integer> oldest = ended.iterator();
                    oldest.next();
                    oldest.remove();
                }
            }
            if (tell) sink.send(Frames.close(id));
            if (open != null) open.close();
        }

        @Override
        public void data(byte[] bytes) {
            sink.send(Frames.data(id, bytes, 0, bytes.length));
        }

        @Override
        public void ended() {
            end(true);
        }
    }
}
