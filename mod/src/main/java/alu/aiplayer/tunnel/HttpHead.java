package alu.aiplayer.tunnel;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;

/** The head of an HTTP/1.1 request: its first line and its headers, up to the empty line. */
public final class HttpHead {

    /** A head longer than this is not taken. */
    public static final int MAX = 32 * 1024;

    public final String method;
    public final String target;
    private final String version;
    private final List<String[]> headers = new ArrayList<>();

    private HttpHead(String method, String target, String version) {
        this.method = method;
        this.target = target;
        this.version = version;
    }

    /** How many of the first {@code length} bytes the head takes, its empty line included; -1 while it is not all there. */
    public static int end(byte[] bytes, int length) {
        for (int i = 3; i < length; i++) {
            if (bytes[i] == '\n' && bytes[i - 1] == '\r' && bytes[i - 2] == '\n' && bytes[i - 3] == '\r') return i + 1;
        }
        return -1;
    }

    public static HttpHead parse(byte[] bytes, int end) throws IOException {
        String[] lines = new String(bytes, 0, end, StandardCharsets.ISO_8859_1).split("\r\n");
        String[] first = lines.length == 0 ? new String[0] : lines[0].split(" ");
        if (first.length != 3 || !first[2].startsWith("HTTP/1.")) throw new IOException("not an HTTP/1.1 request");
        HttpHead head = new HttpHead(first[0], first[1], first[2]);
        for (int i = 1; i < lines.length; i++) {
            String line = lines[i];
            int colon = line.indexOf(':');
            // A name with a space, or a line that continues the one before, is read differently by different servers.
            String name = colon <= 0 ? "" : line.substring(0, colon);
            if (name.isEmpty() || name.indexOf(' ') >= 0 || name.indexOf('\t') >= 0) {
                throw new IOException("a header line is not name: value");
            }
            head.headers.add(new String[] { line.substring(0, colon), line.substring(colon + 1).trim() });
        }
        return head;
    }

    /** The header's value, null when it is absent. With several of that name, the first. */
    public String header(String name) {
        for (String[] h : headers) if (h[0].equalsIgnoreCase(name)) return h[1];
        return null;
    }

    public int count(String name) {
        int n = 0;
        for (String[] h : headers) if (h[0].equalsIgnoreCase(name)) n++;
        return n;
    }

    public void remove(String name) {
        for (Iterator<String[]> it = headers.iterator(); it.hasNext();) if (it.next()[0].equalsIgnoreCase(name)) it.remove();
    }

    public void removePrefix(String prefix) {
        for (Iterator<String[]> it = headers.iterator(); it.hasNext();) {
            if (it.next()[0].toLowerCase(Locale.ROOT)
                .startsWith(prefix)) it.remove();
        }
    }

    public void add(String name, String value) {
        headers.add(new String[] { name, value });
    }

    public byte[] bytes() {
        StringBuilder s = new StringBuilder(method).append(' ')
            .append(target)
            .append(' ')
            .append(version)
            .append("\r\n");
        for (String[] h : headers) s.append(h[0])
            .append(": ")
            .append(h[1])
            .append("\r\n");
        return s.append("\r\n")
            .toString()
            .getBytes(StandardCharsets.ISO_8859_1);
    }

    /** A whole answer with a line of text, for what is refused before it reaches the panel. */
    public static byte[] answer(int status, String reason, String text, String... moreHeaders) {
        byte[] body = (text + "\n").getBytes(StandardCharsets.UTF_8);
        StringBuilder s = new StringBuilder("HTTP/1.1 ").append(status)
            .append(' ')
            .append(reason)
            .append("\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ")
            .append(body.length)
            .append("\r\nCache-Control: no-store\r\nConnection: close\r\n");
        for (String h : moreHeaders) s.append(h)
            .append("\r\n");
        byte[] head = s.append("\r\n")
            .toString()
            .getBytes(StandardCharsets.ISO_8859_1);
        byte[] out = new byte[head.length + body.length];
        System.arraycopy(head, 0, out, 0, head.length);
        System.arraycopy(body, 0, out, head.length, body.length);
        return out;
    }
}
