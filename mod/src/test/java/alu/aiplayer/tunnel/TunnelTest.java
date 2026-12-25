package alu.aiplayer.tunnel;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

/** A browser, the client's door, the server's relay and a panel, joined the way the game's packets join them. */
class TunnelTest {

    /** Stands in for the panel: notes each request whole and answers it. */
    private static final class Panel implements PanelRelay.Target, AutoCloseable {

        final ServerSocket listener;
        final BlockingQueue<String> requests = new LinkedBlockingQueue<>();
        volatile int status = 200;
        volatile boolean there = true;

        Panel() throws IOException {
            listener = new ServerSocket(0, 50, InetAddress.getByAddress(new byte[] { 127, 0, 0, 1 }));
            Thread t = new Thread(this::accept, "test-panel");
            t.setDaemon(true);
            t.start();
        }

        private void accept() {
            while (true) {
                try (Socket s = listener.accept()) {
                    s.setSoTimeout(3000);
                    byte[] buffer = new byte[1 << 16];
                    int length = 0, end = -1;
                    InputStream in = s.getInputStream();
                    while (end < 0) {
                        int n = in.read(buffer, length, buffer.length - length);
                        if (n < 0) break;
                        length += n;
                        end = HttpHead.end(buffer, length);
                    }
                    if (end < 0) continue;
                    String declared = HttpHead.parse(buffer, end)
                        .header("Content-Length");
                    int want = end + (declared == null ? 0 : Integer.parseInt(declared));
                    while (length < want) {
                        int n = in.read(buffer, length, buffer.length - length);
                        if (n < 0) break;
                        length += n;
                    }
                    // A moment for anything sent past the body to show up, so a test can see that nothing was.
                    s.setSoTimeout(150);
                    try {
                        int n = in.read(buffer, length, buffer.length - length);
                        if (n > 0) length += n;
                    } catch (IOException e) {
                        // Nothing more came.
                    }
                    requests.add(new String(buffer, 0, length, StandardCharsets.ISO_8859_1));
                    s.getOutputStream()
                        .write(
                            ("HTTP/1.1 " + status + " X\r\nContent-Length: 5\r\nConnection: close\r\n\r\nhello")
                                .getBytes(StandardCharsets.ISO_8859_1));
                } catch (IOException e) {
                    if (listener.isClosed()) return;
                }
            }
        }

        @Override
        public InetSocketAddress panel() {
            return there ? InetSocketAddress.createUnresolved("127.0.0.1", listener.getLocalPort()) : null;
        }

        @Override
        public String key() {
            return "the-key";
        }

        @Override
        public void close() throws IOException {
            listener.close();
        }
    }

    private Panel panel;
    private LocalDoor door;
    private PanelRelay relay;

    @BeforeEach
    void join() throws IOException {
        panel = new Panel();
        door = new LocalDoor(frame -> relay.frame(frame));
        relay = new PanelRelay("Steve", frame -> door.frame(frame), panel, false);
    }

    @AfterEach
    void part() throws IOException {
        door.close();
        relay.close();
        panel.close();
    }

    /** What the door answers a browser that sends this. */
    private String browse(String request) throws IOException {
        try (Socket s = new Socket("127.0.0.1", door.port())) {
            s.setSoTimeout(5000);
            s.getOutputStream()
                .write(request.getBytes(StandardCharsets.ISO_8859_1));
            ByteArrayOutputStream all = new ByteArrayOutputStream();
            byte[] buffer = new byte[4096];
            int n;
            while ((n = s.getInputStream()
                .read(buffer)) >= 0) all.write(buffer, 0, n);
            return new String(all.toByteArray(), StandardCharsets.ISO_8859_1);
        }
    }

    private String host() {
        return "Host: 127.0.0.1:" + door.port() + "\r\n";
    }

    /** The cookie a browser holds once it has come through the game's link. */
    private String cookie() throws IOException {
        String target = door.link()
            .substring(("http://127.0.0.1:" + door.port()).length());
        String answer = browse("GET " + target + " HTTP/1.1\r\n" + host() + "\r\n");
        assertTrue(answer.startsWith("HTTP/1.1 303 "), answer);
        assertTrue(answer.contains("\r\nLocation: /\r\n"), answer);
        String set = answer.substring(answer.indexOf("Set-Cookie: ") + 12);
        assertTrue(set.contains("HttpOnly") && set.contains("SameSite=Strict"), set);
        return "Cookie: " + set.substring(0, set.indexOf(';')) + "\r\n";
    }

    private String relayed() throws InterruptedException {
        return panel.requests.poll(5, TimeUnit.SECONDS);
    }

    @Test
    void aBrowserThatCameThroughTheLinkReachesThePanel() throws Exception {
        String answer = browse(
            "POST /api/x HTTP/1.1\r\n" + host()
                + cookie()
                + "X-Aiplayer-Tunnel-Key: forged\r\nX-Aiplayer-Squad-Key: forged\r\nConnection: keep-alive\r\n"
                + "Content-Length: 4\r\n\r\nbody");
        assertTrue(answer.startsWith("HTTP/1.1 200 ") && answer.endsWith("hello"), answer);
        String got = relayed();
        assertTrue(got.startsWith("POST /api/x HTTP/1.1\r\n") && got.endsWith("\r\n\r\nbody"), got);
        assertTrue(got.contains("\r\nX-Aiplayer-Tunnel-Key: the-key\r\n"), got);
        assertTrue(got.contains("\r\nX-Aiplayer-Tunnel-Player: Steve\r\n"), got);
        assertTrue(got.contains("\r\nConnection: close\r\n"), got);
        assertFalse(got.contains("forged") || got.contains("keep-alive") || got.contains("Tunnel-Owner"), got);
    }

    @Test
    void theOwnerMarkGoesWithEveryRequestWhileItIsSet() throws Exception {
        relay.ownerOnly(true);
        browse("GET / HTTP/1.1\r\n" + host() + cookie() + "\r\n");
        assertTrue(relayed().contains("\r\nX-Aiplayer-Tunnel-Owner: 1\r\n"));
    }

    @Test
    void theDoorAnswersOnlyABrowserThatCameThroughTheLink() throws Exception {
        assertTrue(browse("GET / HTTP/1.1\r\n" + host() + "\r\n").startsWith("HTTP/1.1 403 "));
        assertTrue(
            browse("GET /?k=wrong HTTP/1.1\r\n" + host() + "\r\n").startsWith("HTTP/1.1 403 "));
        // A page elsewhere that names this port reaches it under its own name, not the door's.
        String cookie = cookie();
        assertTrue(browse("GET / HTTP/1.1\r\nHost: evil.example:" + door.port() + "\r\n" + cookie + "\r\n").startsWith("HTTP/1.1 403 "));
        assertNull(panel.requests.poll(300, TimeUnit.MILLISECONDS));
    }

    /** What the relay sends back for frames a client sends it without the door. */
    private String direct(String sent) throws InterruptedException {
        BlockingQueue<byte[]> back = new LinkedBlockingQueue<>();
        PanelRelay alone = new PanelRelay("Steve", back::add, panel, false);
        byte[] bytes = sent.getBytes(StandardCharsets.ISO_8859_1);
        alone.frame(Frames.data(1, bytes, 0, bytes.length));
        StringBuilder answer = new StringBuilder();
        while (true) {
            byte[] frame = back.poll(5, TimeUnit.SECONDS);
            if (frame == null || Frames.type(frame) == Frames.CLOSE) break;
            answer.append(new String(Frames.payload(frame), StandardCharsets.ISO_8859_1));
        }
        alone.close();
        return answer.toString();
    }

    @Test
    void aStreamWhoseFirstFrameComesAfterAHigherNumberedOnesIsStillOpened() throws Exception {
        BlockingQueue<byte[]> back = new LinkedBlockingQueue<>();
        PanelRelay alone = new PanelRelay("Steve", back::add, panel, false);
        byte[] second = "GET /api/second HTTP/1.1\r\n\r\n".getBytes(StandardCharsets.ISO_8859_1);
        byte[] first = "GET /api/first HTTP/1.1\r\n\r\n".getBytes(StandardCharsets.ISO_8859_1);
        alone.frame(Frames.data(2, second, 0, second.length));
        alone.frame(Frames.data(1, first, 0, first.length));
        String a = relayed(), b = relayed();
        assertTrue(a != null && b != null && (a + b).contains("/api/first") && (a + b).contains("/api/second"), a + b);
        // Both are answered and closed, and what comes late for one that ended opens nothing.
        int closed = 0;
        while (closed < 2) {
            byte[] frame = back.poll(5, TimeUnit.SECONDS);
            assertTrue(frame != null, "a stream was left open");
            if (Frames.type(frame) == Frames.CLOSE) closed++;
        }
        alone.frame(Frames.data(1, first, 0, first.length));
        assertNull(panel.requests.poll(300, TimeUnit.MILLISECONDS));
        alone.close();
    }

    @Test
    void nothingPastTheSaidLengthReachesThePanel() throws Exception {
        String second = "GET /api/second HTTP/1.1\r\nX-Aiplayer-Tunnel-Key: the-key\r\n\r\n";
        assertTrue(direct("POST /api/x HTTP/1.1\r\nContent-Length: 2\r\n\r\nok" + second).startsWith("HTTP/1.1 200 "));
        String got = relayed();
        assertTrue(got.endsWith("\r\n\r\nok"), got);
        assertFalse(got.contains("second"), got);
    }

    @Test
    void aBodyOfNoSaidLengthIsRefused() throws Exception {
        assertTrue(direct("POST /api/x HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n").startsWith("HTTP/1.1 400 "));
        assertTrue(direct("POST /api/x HTTP/1.1\r\nContent-Length: 1\r\nContent-Length: 2\r\n\r\nab").startsWith("HTTP/1.1 400 "));
        assertTrue(direct("GET /api/x HTTP/1.1\r\nX-A : b\r\n\r\n").startsWith("HTTP/1.1 400 "));
        assertNull(panel.requests.poll(300, TimeUnit.MILLISECONDS));
    }

    @Test
    void withoutAPanelTheRelayAnswersItself() throws Exception {
        panel.there = false;
        assertTrue(direct("GET / HTTP/1.1\r\n\r\n").startsWith("HTTP/1.1 503 "));
        assertEquals(-1, PanelRelay.probe(panel, "Steve", false));
    }

    @Test
    void theProbeGivesThePanelsAnswer() throws Exception {
        assertEquals(200, PanelRelay.probe(panel, "Steve", true));
        String got = relayed();
        assertTrue(got.startsWith("GET /api/session HTTP/1.1\r\n") && got.contains("\r\nX-Aiplayer-Tunnel-Owner: 1\r\n"), got);
        panel.status = 403;
        assertEquals(403, PanelRelay.probe(panel, "Steve", true));
    }

    @Test
    void theKeyIsTheOneTheBrainWorksOut() {
        // The same token gives this in brain/test/panel-tunnel.test.ts.
        assertEquals("Yq9XZp8wwoa-3OG1sPB5SM_6GVoYCtFPNsTPXMtNyFU", TunnelKey.of("a-bridge-token"));
    }

    @Test
    void whoIsLetIn() {
        List<String> none = Collections.emptyList();
        List<String> names = Arrays.asList("Alex");
        assertEquals(PanelAccess.Decision.OFF, PanelAccess.decide(none, names, "Alex", true));
        assertEquals(PanelAccess.Decision.ALLOWED, PanelAccess.decide(Arrays.asList("ops"), none, "Steve", true));
        assertEquals(PanelAccess.Decision.REFUSED, PanelAccess.decide(Arrays.asList("ops"), names, "Alex", false));
        assertEquals(PanelAccess.Decision.ALLOWED, PanelAccess.decide(Arrays.asList("Whitelist"), names, "alex", false));
        assertEquals(PanelAccess.Decision.IF_OWNER, PanelAccess.decide(Arrays.asList("owners", "ops"), none, "Steve", false));
        assertEquals(PanelAccess.Decision.ALLOWED, PanelAccess.decide(Arrays.asList("owners", "ops"), none, "Steve", true));
    }
}
