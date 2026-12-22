package alu.aiplayer.brain;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.Map;
import java.util.zip.GZIPOutputStream;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;

/** Small archives built in memory for the tests. */
final class Fixtures {

    private Fixtures() {}

    static byte[] utf8(String s) {
        return s.getBytes(StandardCharsets.UTF_8);
    }

    static String sha256(byte[] data) {
        return Hashes.hex(
            Hashes.sha256()
                .digest(data));
    }

    static byte[] zip(Map<String, byte[]> entries) throws IOException {
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        try (ZipOutputStream out = new ZipOutputStream(bytes)) {
            for (Map.Entry<String, byte[]> e : entries.entrySet()) {
                out.putNextEntry(new ZipEntry(e.getKey()));
                out.write(e.getValue());
                out.closeEntry();
            }
        }
        return bytes.toByteArray();
    }

    /** One tar entry: a header block and the content padded to whole blocks. */
    static byte[] tarEntry(String name, char type, byte[] content) throws IOException {
        byte[] header = new byte[512];
        byte[] n = utf8(name);
        if (n.length > 100) throw new IOException("name too long for a plain tar header");
        System.arraycopy(n, 0, header, 0, n.length);
        field(header, 100, "0000644");
        field(header, 108, "0000000");
        field(header, 116, "0000000");
        field(header, 124, String.format("%011o", content.length));
        field(header, 136, "00000000000");
        header[156] = (byte) type;
        field(header, 257, "ustar");
        header[263] = '0';
        header[264] = '0';
        long sum = 0;
        for (int i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? ' ' : header[i] & 0xff;
        field(header, 148, String.format("%06o", sum));
        header[155] = ' ';
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        out.write(header);
        out.write(content);
        out.write(new byte[(512 - content.length % 512) % 512]);
        return out.toByteArray();
    }

    static byte[] tarGz(byte[]... entries) throws IOException {
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        try (GZIPOutputStream out = new GZIPOutputStream(bytes)) {
            for (byte[] e : entries) out.write(e);
            out.write(new byte[1024]);
        }
        return bytes.toByteArray();
    }

    private static void field(byte[] header, int offset, String text) {
        byte[] b = text.getBytes(StandardCharsets.US_ASCII);
        System.arraycopy(b, 0, header, offset, b.length);
    }
}
