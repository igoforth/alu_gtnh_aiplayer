package alu.aiplayer.bridge;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.SocketTimeoutException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.attribute.PosixFilePermission;
import java.nio.file.attribute.PosixFilePermissions;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.ArrayDeque;
import java.util.EnumSet;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentLinkedQueue;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.atomic.AtomicInteger;

import com.google.gson.JsonElement;
import com.google.gson.JsonObject;

import alu.aiplayer.AiPlayerMod;
import alu.aiplayer.Tags;
import alu.aiplayer.util.J;

/**
 * Line-delimited JSON over local TCP (see docs/PROTOCOL.md). Sockets are served by their own threads; every
 * request is executed on the server thread from {@link #pump()}, so handlers may touch the world freely.
 * <p>
 * A connection can do nothing until it has said hello with the token: before that it may send one short line and
 * has a few seconds to do it. After that, a client that sends faster than the server works is made to wait rather
 * than allowed to pile requests up in memory.
 * <p>
 * A request is answered in the tick that runs it, except by a method registered with {@link #registerLater}: its
 * handler hands back a {@link Later}, which is asked once each tick until it has the answer. That is how a client
 * waits for something in the world without asking again and again; replies carry the request's id, so the order
 * they come back in does not matter.
 * <p>
 * The token a connection says hello with decides who it is ({@link Caller}): the token in the file makes it a
 * {@link Role#TOOL}, as every client was before there were roles; a token from {@link #issueToken} makes it the
 * brain process that token was handed to. A method registered for certain roles answers {@code denied} to the
 * others.
 */
public final class BridgeServer {

    public interface Handler {

        JsonElement handle(JsonObject params) throws Exception;
    }

    /** A handler that is told which client is asking. */
    public interface CallerHandler {

        JsonElement handle(Caller caller, JsonObject params) throws Exception;
    }

    /**
     * An answer that may take ticks to come. It is asked on the server thread, once in the tick of its request and
     * then once each tick, so a look must cost next to nothing; what it throws is the request's error.
     */
    public interface Later {

        /** The result, or null while there is none yet. */
        JsonElement poll() throws Exception;
    }

    /** A handler whose answer may come on a later tick. */
    public interface LaterHandler {

        Later handle(Caller caller, JsonObject params) throws Exception;
    }

    /** What a connection is, as its token says. */
    public enum Role {

        /** The brain of the bot that leads the squad, started by the mod. */
        LEADER("leader"),
        /** The brain of a bot the leader called in, started by the mod. */
        MEMBER("member"),
        /** Anything that connects with the token file: debug scripts, live tests, a brain someone runs by hand. */
        TOOL("tool");

        /** The role's name in the protocol. */
        public final String id;

        Role(String id) {
            this.id = id;
        }
    }

    /** The client behind a request. */
    public static final class Caller {

        public final Role role;
        /** Which of the mod's brain identities this is; null for the token file's clients. */
        public final String identity;
        /** Whether the mod started this client and gave it its token. */
        public final boolean managed;

        Caller(Role role, String identity, boolean managed) {
            this.role = role;
            this.identity = identity;
            this.managed = managed;
        }

        @Override
        public String toString() {
            return identity == null ? role.id : role.id + " " + identity;
        }
    }

    private static final class Method {

        final Set<Role> roles;
        /** One of the two is set. */
        final CallerHandler handler;
        final LaterHandler later;

        Method(Set<Role> roles, CallerHandler handler, LaterHandler later) {
            this.roles = roles;
            this.handler = handler;
            this.later = later;
        }
    }

    /** A request whose answer has not come yet. */
    private static final class Waiting {

        final Conn conn;
        final JsonElement id;
        final String method;
        final Later later;

        Waiting(Conn conn, JsonElement id, String method, Later later) {
            this.conn = conn;
            this.id = id;
            this.method = method;
            this.later = later;
        }
    }

    private static final int MAX_LINE_BYTES = 4 * 1024 * 1024;
    private static final int MAX_HELLO_BYTES = 4096;
    private static final int HELLO_TIMEOUT_MS = 5000;
    private static final int MAX_CONNECTIONS = 12;
    private static final int MAX_PENDING_PER_CONNECTION = 64;
    private static final int EVENT_BUFFER = 1000;
    private static final int MAX_REQUESTS_PER_TICK = 200;
    private static final long PUMP_BUDGET_NANOS = 15_000_000L;
    private static final int MAX_QUEUED_LINES = 5000;
    /** How many requests may wait for their answer at once; each is asked every tick. */
    static final int MAX_WAITING = 16;

    private final String host;
    private final int port;
    private final String token;
    private final Caller fileCaller = new Caller(Role.TOOL, null, false);
    /** Tokens handed to brain processes; guarded by itself, together with each connection's {@code issued}. */
    private final Map<String, Caller> issued = new HashMap<>();
    private final SecureRandom random = new SecureRandom();
    private final String epoch;
    private final Thread serverThread = Thread.currentThread();
    private final Map<String, Method> methods = new HashMap<>();
    private final List<Conn> conns = new CopyOnWriteArrayList<>();
    private final ConcurrentLinkedQueue<Incoming> inbox = new ConcurrentLinkedQueue<>();
    private final ConcurrentLinkedQueue<Object[]> deferredEvents = new ConcurrentLinkedQueue<>();
    private final ArrayDeque<BufferedEvent> events = new ArrayDeque<>();
    /** Requests that wait for their answer; server thread only. */
    private final List<Waiting> waiting = new java.util.ArrayList<>();
    private long seq;
    private volatile ServerSocket serverSocket;
    private volatile String packVersion;
    private volatile String worldId;
    private volatile String worldName;

    /** Must be constructed on the server thread. */
    public BridgeServer(String host, int port, File tokenFile) {
        this.host = host;
        this.port = port;
        this.token = loadOrCreateToken(tokenFile);
        byte[] raw = new byte[9];
        random.nextBytes(raw);
        this.epoch = hex(raw);
    }

    /** A method every authenticated client may call. */
    public void register(String method, Handler handler) {
        methods.put(method, new Method(EnumSet.allOf(Role.class), (caller, params) -> handler.handle(params), null));
    }

    /** A method every authenticated client may call, whose handler is told who calls. */
    public void register(String method, CallerHandler handler) {
        methods.put(method, new Method(EnumSet.allOf(Role.class), handler, null));
    }

    /** A method only the given roles may call; a client of another role is answered {@code denied}. */
    public void register(String method, Set<Role> roles, CallerHandler handler) {
        methods.put(method, new Method(EnumSet.copyOf(roles), handler, null));
    }

    /**
     * A method every authenticated client may call, whose answer may come on a later tick. At most
     * {@link #MAX_WAITING} requests wait at once; one more is answered {@code too_large}.
     */
    public void registerLater(String method, LaterHandler handler) {
        methods.put(method, new Method(EnumSet.allOf(Role.class), null, handler));
    }

    /**
     * Makes a token for one brain process. A connection that says hello with it is that role and identity, for as
     * long as the token is not revoked. The token is random and exists only in memory; hand it to the process in a
     * way nothing else can read. May be called from any thread.
     */
    public String issueToken(Role role, String identity) {
        if (role == null || identity == null || identity.isEmpty()) {
            throw new IllegalArgumentException("a token is issued to a role and an identity");
        }
        byte[] raw = new byte[24];
        random.nextBytes(raw);
        String t = hex(raw);
        synchronized (issued) {
            issued.put(t, new Caller(role, identity, true));
        }
        return t;
    }

    /**
     * Ends a token from {@link #issueToken}: no hello with it is accepted any more, and connections that used it
     * are closed. A token that was never issued, or already revoked, is ignored. May be called from any thread.
     */
    public void revokeToken(String token) {
        synchronized (issued) {
            if (issued.remove(token) == null) return;
            for (Conn c : conns) {
                if (!token.equals(c.issued)) continue;
                // What it has already sent and the server has not yet run is refused too.
                c.authed = false;
                c.closeAfterFlush();
            }
        }
    }

    /** The GTNH pack version the server runs, for the hello result; null (the default) when it is not known. */
    public void setPackVersion(String version) {
        this.packVersion = version;
    }

    /**
     * Which world the server has loaded, for the hello result: its id (kept inside the save, util.WorldId) and the
     * name of the save; null (the default) when they are not known.
     */
    public void setWorld(String id, String name) {
        this.worldId = id;
        this.worldName = name;
    }

    /** The world's id as the hello result gives it; null when it is not known. */
    public String worldId() {
        return worldId;
    }

    /** The name of the save as the hello result gives it; null when it is not known. */
    public String worldName() {
        return worldName;
    }

    /** The port the bridge listens on (the one the system chose when it was configured as 0); 0 when not listening. */
    public int port() {
        ServerSocket ss = serverSocket;
        return ss == null ? 0 : ss.getLocalPort();
    }

    public void start() {
        try {
            ServerSocket ss = new ServerSocket();
            ss.setReuseAddress(true);
            ss.bind(new InetSocketAddress(InetAddress.getByName(host), port));
            serverSocket = ss;
        } catch (IOException e) {
            AiPlayerMod.LOG.error("Bridge cannot listen on {}:{}; the AI player cannot be controlled", host, port, e);
            return;
        }
        Thread t = new Thread(this::acceptLoop, "aiplayer-bridge-accept");
        t.setDaemon(true);
        t.start();
        AiPlayerMod.LOG.info("Bridge listening on {}:{}", host, port);
    }

    /** Sends what is queued, then closes everything. */
    public void stop() {
        ServerSocket ss = serverSocket;
        serverSocket = null;
        if (ss != null) {
            try {
                ss.close();
            } catch (IOException ignored) {}
        }
        for (Conn c : conns) c.closeAfterFlush();
        long deadline = System.currentTimeMillis() + 400;
        for (Conn c : conns) c.awaitWriter(Math.max(1, deadline - System.currentTimeMillis()));
        for (Conn c : conns) c.close();
        conns.clear();
    }

    private void acceptLoop() {
        while (true) {
            ServerSocket ss = serverSocket;
            if (ss == null || ss.isClosed()) return;
            Socket s = null;
            try {
                s = ss.accept();
                if (conns.size() >= MAX_CONNECTIONS) {
                    s.close();
                    continue;
                }
                s.setTcpNoDelay(true);
                s.setKeepAlive(true);
                s.setSoTimeout(HELLO_TIMEOUT_MS);
                Conn c = new Conn(s);
                conns.add(c);
                c.start();
            } catch (Throwable e) {
                if (serverSocket == null) return;
                // One bad connection (or a moment without file handles) must not end the bridge for good.
                AiPlayerMod.LOG.warn("Bridge accept failed; still listening", e);
                if (s != null) {
                    try {
                        s.close();
                    } catch (IOException ignored) {}
                }
                try {
                    Thread.sleep(200);
                } catch (InterruptedException ie) {
                    return;
                }
            }
        }
    }

    /** Runs queued requests. Call once per server tick on the server thread. */
    public void pump() {
        Object[] ev;
        while ((ev = deferredEvents.poll()) != null) emit((String) ev[0], (JsonObject) ev[1]);
        for (java.util.Iterator<Waiting> it = waiting.iterator(); it.hasNext();) {
            Waiting w = it.next();
            // A client that left, or whose token was revoked, is owed nothing.
            if (w.conn.closed || !w.conn.authed || answered(w)) it.remove();
        }
        long deadline = System.nanoTime() + PUMP_BUDGET_NANOS;
        for (int n = 0; n < MAX_REQUESTS_PER_TICK; n++) {
            Incoming in = inbox.poll();
            if (in == null) return;
            try {
                if (!in.conn.closed) handle(in);
            } finally {
                in.conn.pending.decrementAndGet();
            }
            if (System.nanoTime() > deadline) return;
        }
    }

    /**
     * Broadcasts an event to every authenticated client and keeps it for replay. From any other thread than the
     * server's it is queued and goes out on the next tick.
     */
    public void emit(String event, JsonObject data) {
        if (Thread.currentThread() != serverThread) {
            deferredEvents.add(new Object[] { event, data });
            return;
        }
        JsonObject o = new JsonObject();
        o.addProperty("event", event);
        o.addProperty("seq", ++seq);
        o.addProperty("time", System.currentTimeMillis());
        o.add("data", data == null ? new JsonObject() : data);
        String line = o.toString();
        events.addLast(new BufferedEvent(seq, line));
        while (events.size() > EVENT_BUFFER) events.removeFirst();
        for (Conn c : conns) {
            if (c.authed) c.send(line);
        }
    }

    private void handle(Incoming in) {
        Conn conn = in.conn;
        JsonElement id = null;
        try {
            if (!conn.authed && in.line.length() > MAX_HELLO_BYTES) {
                conn.send(error(null, "unauthorized", "the first request must be hello with a valid token"));
                conn.closeAfterFlush();
                return;
            }
            JsonObject req = J.parseObject(in.line);
            id = req.get("id");
            String method = J.str(req, "method", "");
            JsonObject params = J.object(req, "params");
            if (params == null) params = new JsonObject();
            if (method.equals("hello")) {
                hello(conn, id, params);
                return;
            }
            if (!conn.authed) {
                conn.send(error(id, "unauthorized", "the first request must be hello with a valid token"));
                conn.closeAfterFlush();
                return;
            }
            Method m = methods.get(method);
            if (m == null) {
                conn.send(error(id, "unknown_method", "unknown method: " + method));
                return;
            }
            Caller caller = conn.caller;
            if (!m.roles.contains(caller.role)) {
                conn.send(error(id, "denied", method + " is not for a client with the role " + caller.role.id));
                return;
            }
            if (m.later != null) {
                Waiting w = new Waiting(conn, id, method, m.later.handle(caller, params));
                if (answered(w)) return;
                if (waiting.size() >= MAX_WAITING) {
                    conn.send(error(id, "too_large", "at most " + MAX_WAITING + " requests may wait for an answer at once"));
                    return;
                }
                waiting.add(w);
                return;
            }
            reply(conn, id, method, m.handler.handle(caller, params));
        } catch (Throwable t) {
            conn.send(failure(id, t, in.line));
        }
    }

    /** Asks a waiting request for its answer and sends it, or its error; false while there is none. */
    private boolean answered(Waiting w) {
        try {
            JsonElement result = w.later.poll();
            if (result == null) return false;
            reply(w.conn, w.id, w.method, result);
        } catch (Throwable t) {
            w.conn.send(failure(w.id, t, w.method));
        }
        return true;
    }

    private void reply(Conn conn, JsonElement id, String method, JsonElement result) {
        JsonObject res = new JsonObject();
        res.add("id", id);
        res.addProperty("ok", true);
        res.add("result", result == null ? new JsonObject() : result);
        String line = res.toString();
        // Each char is at most 3 bytes in UTF-8, so only a long line needs counting.
        long bytes = (long) line.length() * 3 <= MAX_LINE_BYTES ? 0 : utf8Length(line);
        if (bytes > MAX_LINE_BYTES) {
            // A client reads lines of at most MAX_LINE_BYTES and drops the connection on a longer one, failing
            // every request it has open. Saying so for this one request lets the caller ask for less.
            AiPlayerMod.LOG.warn("Bridge reply to {} is {} bytes, over the line limit; answering too_large", method, bytes);
            conn.send(
                error(
                    id,
                    "too_large",
                    "the reply would be " + bytes
                        + " bytes, more than the "
                        + MAX_LINE_BYTES
                        + " a line may have; ask for less (a smaller area, limit or page)"));
            return;
        }
        conn.send(line);
    }

    /** The error line for what a handler threw; what is the request, for the log. */
    private static String failure(JsonElement id, Throwable t, String what) {
        if (t instanceof RpcException) return error(id, ((RpcException) t).code, t.getMessage());
        if (t instanceof IllegalArgumentException || t instanceof IllegalStateException
            || t instanceof ClassCastException
            || t instanceof com.google.gson.JsonParseException) {
            return error(id, "bad_request", String.valueOf(t.getMessage()));
        }
        AiPlayerMod.LOG.error("Bridge request failed: {}", abbreviate(what), t);
        return error(id, "internal", t.getClass().getSimpleName() + ": " + t.getMessage());
    }

    private void hello(Conn conn, JsonElement id, JsonObject params) {
        byte[] given = J.str(params, "token", "")
            .getBytes(StandardCharsets.UTF_8);
        Caller caller = null;
        // Under the lock a token cannot be revoked between being accepted here and being noted on the connection.
        synchronized (issued) {
            String from = null;
            for (Map.Entry<String, Caller> e : issued.entrySet()) {
                if (MessageDigest.isEqual(
                    given,
                    e.getKey()
                        .getBytes(StandardCharsets.UTF_8))) {
                    from = e.getKey();
                    caller = e.getValue();
                }
            }
            if (caller == null && MessageDigest.isEqual(given, token.getBytes(StandardCharsets.UTF_8))) {
                caller = fileCaller;
            }
            if (caller != null) {
                conn.issued = from;
                conn.caller = caller;
            }
        }
        if (caller == null) {
            conn.send(error(id, "unauthorized", "bad token"));
            conn.closeAfterFlush();
            return;
        }
        conn.authed = true;
        conn.client = J.str(params, "client", "?");
        try {
            conn.socket.setSoTimeout(0);
        } catch (IOException ignored) {}
        JsonObject result = new JsonObject();
        result.addProperty("protocol", 2);
        result.addProperty("modVersion", Tags.VERSION);
        result.addProperty("mcVersion", "1.7.10");
        result.addProperty("serverEpoch", epoch);
        result.addProperty("seq", seq);
        String pack = packVersion;
        if (pack != null) result.addProperty("packVersion", pack);
        String world = worldId;
        if (world != null) {
            result.addProperty("worldId", world);
            String name = worldName;
            if (name != null) result.addProperty("worldName", name);
        }
        result.addProperty("role", caller.role.id);
        result.addProperty("managed", caller.managed);
        if (caller.identity != null) result.addProperty("identity", caller.identity);
        JsonObject res = new JsonObject();
        res.add("id", id);
        res.addProperty("ok", true);
        res.add("result", result);
        conn.send(res.toString());
        // A client that has been here before gets what it missed: everything after its last event if the server
        // is the same one, or everything this server has emitted so far if it restarted in between.
        if (J.has(params, "serverEpoch")) {
            long last = epoch.equals(J.str(params, "serverEpoch", "")) ? J.l(params, "lastSeq", seq) : 0L;
            for (BufferedEvent e : events) {
                if (e.seq > last) conn.send(e.line);
            }
        }
        AiPlayerMod.LOG.info("Bridge client connected: {} ({})", conn.client, caller);
    }

    /** Bytes of the text in UTF-8, counted without encoding it (a lone surrogate counts 3, at most 2 too many). */
    static long utf8Length(String s) {
        long n = 0;
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (c < 0x80) n += 1;
            else if (c < 0x800) n += 2;
            else if (Character.isHighSurrogate(c) && i + 1 < s.length() && Character.isLowSurrogate(s.charAt(i + 1))) {
                n += 4;
                i++;
            } else n += 3;
        }
        return n;
    }

    private static String error(JsonElement id, String code, String message) {
        JsonObject err = new JsonObject();
        err.addProperty("code", code);
        err.addProperty("message", message);
        JsonObject res = new JsonObject();
        res.add("id", id);
        res.addProperty("ok", false);
        res.add("error", err);
        return res.toString();
    }

    private static String abbreviate(String s) {
        return s.length() > 300 ? s.substring(0, 300) + "…" : s;
    }

    private static final Set<PosixFilePermission> OWNER_ONLY = EnumSet
        .of(PosixFilePermission.OWNER_READ, PosixFilePermission.OWNER_WRITE);

    private static String loadOrCreateToken(File file) {
        try {
            if (file.isFile()) {
                String t = new String(Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8).trim();
                if (t.length() >= 16) {
                    restrict(file);
                    return t;
                }
                Files.delete(file.toPath());
            }
            byte[] raw = new byte[24];
            new SecureRandom().nextBytes(raw);
            String t = hex(raw);
            file.getParentFile()
                .mkdirs();
            try {
                // Created already closed to others, so the token is never readable in between.
                Files.createFile(file.toPath(), PosixFilePermissions.asFileAttribute(OWNER_ONLY));
            } catch (UnsupportedOperationException e) {
                Files.createFile(file.toPath());
            }
            Files.write(file.toPath(), (t + "\n").getBytes(StandardCharsets.UTF_8));
            return t;
        } catch (IOException e) {
            throw new IllegalStateException("cannot create bridge token file " + file, e);
        }
    }

    private static void restrict(File file) {
        try {
            Files.setPosixFilePermissions(file.toPath(), OWNER_ONLY);
        } catch (UnsupportedOperationException e) {
            // Not a POSIX file system; nothing to tighten.
        } catch (IOException e) {
            AiPlayerMod.LOG.warn("Cannot restrict {} to its owner; check who can read the bridge token", file, e);
        }
    }

    private static String hex(byte[] raw) {
        StringBuilder sb = new StringBuilder(raw.length * 2);
        for (byte b : raw) sb.append(String.format("%02x", b));
        return sb.toString();
    }

    private static final class BufferedEvent {

        final long seq;
        final String line;

        BufferedEvent(long seq, String line) {
            this.seq = seq;
            this.line = line;
        }
    }

    private static final class Incoming {

        final Conn conn;
        final String line;

        Incoming(Conn conn, String line) {
            this.conn = conn;
            this.line = line;
        }
    }

    private final class Conn {

        private static final String CLOSE_MARK = "\u0000close";
        final Socket socket;
        final LinkedBlockingQueue<String> out = new LinkedBlockingQueue<>();
        final AtomicInteger pending = new AtomicInteger();
        volatile boolean authed;
        volatile boolean closed;
        volatile String client = "?";
        /** Who this is, from its hello on. */
        volatile Caller caller;
        /** The issued token it said hello with, null for the token file's; guarded by {@code issued}. */
        String issued;
        private Thread writer;

        Conn(Socket socket) {
            this.socket = socket;
        }

        void start() {
            Thread r = new Thread(this::readLoop, "aiplayer-bridge-read");
            r.setDaemon(true);
            r.start();
            writer = new Thread(this::writeLoop, "aiplayer-bridge-write");
            writer.setDaemon(true);
            writer.start();
        }

        void send(String line) {
            if (closed) return;
            if (out.size() > MAX_QUEUED_LINES) {
                AiPlayerMod.LOG.warn("Bridge client {} is not reading; dropping it", client);
                close();
                return;
            }
            out.add(line);
        }

        void closeAfterFlush() {
            out.add(CLOSE_MARK);
        }

        void awaitWriter(long millis) {
            try {
                if (writer != null) writer.join(millis);
            } catch (InterruptedException e) {
                Thread.currentThread()
                    .interrupt();
            }
        }

        void close() {
            if (closed) return;
            closed = true;
            conns.remove(this);
            out.add(CLOSE_MARK);
            try {
                socket.close();
            } catch (IOException ignored) {}
        }

        private void readLoop() {
            try {
                InputStream in = socket.getInputStream();
                ByteArrayOutputStream line = new ByteArrayOutputStream(256);
                byte[] buf = new byte[8192];
                while (!closed) {
                    int n;
                    try {
                        n = in.read(buf);
                    } catch (SocketTimeoutException e) {
                        // The timeout only guards the wait for hello.
                        if (authed) continue;
                        throw e;
                    }
                    if (n < 0) break;
                    for (int i = 0; i < n; i++) {
                        byte b = buf[i];
                        if (b != '\n') {
                            if (line.size() >= (authed ? MAX_LINE_BYTES : MAX_HELLO_BYTES)) {
                                throw new IOException("line too long");
                            }
                            line.write(b);
                            continue;
                        }
                        String text = new String(line.toByteArray(), StandardCharsets.UTF_8).trim();
                        line.reset();
                        if (text.isEmpty()) continue;
                        // Hold the reader back while the server thread has plenty of this client's requests.
                        while (pending.get() >= MAX_PENDING_PER_CONNECTION && !closed) Thread.sleep(5);
                        pending.incrementAndGet();
                        inbox.add(new Incoming(this, text));
                    }
                }
            } catch (IOException | InterruptedException e) {
                // Closed by either side, too slow to say hello, or oversized; nothing to report.
            } finally {
                close();
            }
        }

        private void writeLoop() {
            try {
                OutputStream os = socket.getOutputStream();
                while (true) {
                    String line = out.take();
                    if (line == CLOSE_MARK) break;
                    os.write(line.getBytes(StandardCharsets.UTF_8));
                    os.write('\n');
                    if (out.isEmpty()) os.flush();
                }
                os.flush();
            } catch (IOException | InterruptedException e) {
                // Fall through to close.
            } finally {
                close();
            }
        }
    }
}
