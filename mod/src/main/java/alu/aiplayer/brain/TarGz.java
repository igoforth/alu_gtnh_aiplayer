package alu.aiplayer.brain;

import java.io.EOFException;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.zip.GZIPInputStream;

/**
 * Reads one file out of a {@code .tar.gz}: enough of the tar format for the archives nodejs.org publishes (ustar
 * with GNU or pax long names), so that the mod needs no library for it. Only the entry asked for is written, to the
 * place the caller names, so nothing in the archive decides where a file lands.
 */
public final class TarGz {

    private static final int BLOCK = 512;
    private static final int MAX_NAME_BYTES = 1 << 20;

    private TarGz() {}

    /**
     * Writes the regular file {@code entry} of the archive to {@code dest}. Returns false when the archive has no
     * such entry. An entry of that name that is a link or a directory, or larger than {@code maxBytes}, is an
     * error.
     */
    public static boolean extractEntry(InputStream tarGz, String entry, File dest, long maxBytes)
        throws IOException {
        EntryPaths.checked(entry);
        InputStream in = new GZIPInputStream(tarGz, 65536);
        byte[] header = new byte[BLOCK];
        String longName = null;
        while (readBlock(in, header)) {
            if (isZero(header)) break;
            verifyChecksum(header);
            long size = size(header);
            int type = header[156] & 0xff;
            if (type == 'L' || type == 'x') {
                // The real name of the next entry, too long for the header: GNU as text, pax as "len path=name\n".
                if (size > MAX_NAME_BYTES) throw new IOException("tar name record is too large");
                byte[] data = new byte[(int) size];
                readFully(in, data, data.length);
                skip(in, padding(size));
                String found = type == 'L' ? text(data, 0, data.length) : paxPath(data);
                if (found != null) longName = found;
                continue;
            }
            String name = longName != null ? longName : headerName(header);
            longName = null;
            if (type == 'g') {
                skip(in, size + padding(size));
                continue;
            }
            if (name.startsWith("./")) name = name.substring(2);
            if (!name.equals(entry)) {
                skip(in, size + padding(size));
                continue;
            }
            if (type != '0' && type != 0) throw new IOException(entry + " is not a regular file in the archive");
            if (size > maxBytes) {
                throw new IOException(entry + " is " + size + " bytes, more than the " + maxBytes + " allowed");
            }
            try (OutputStream out = new FileOutputStream(dest)) {
                byte[] buf = new byte[65536];
                for (long left = size; left > 0;) {
                    int n = in.read(buf, 0, (int) Math.min(buf.length, left));
                    if (n < 0) throw new EOFException("the archive ends inside " + entry);
                    out.write(buf, 0, n);
                    left -= n;
                }
            }
            return true;
        }
        return false;
    }

    private static boolean readBlock(InputStream in, byte[] block) throws IOException {
        int first = in.read(block, 0, BLOCK);
        if (first < 0) return false;
        int got = first;
        while (got < BLOCK) {
            int n = in.read(block, got, BLOCK - got);
            if (n < 0) throw new EOFException("the archive ends inside a tar header");
            got += n;
        }
        return true;
    }

    private static void readFully(InputStream in, byte[] data, int length) throws IOException {
        for (int got = 0; got < length;) {
            int n = in.read(data, got, length - got);
            if (n < 0) throw new EOFException("the archive ends inside a tar record");
            got += n;
        }
    }

    private static void skip(InputStream in, long bytes) throws IOException {
        byte[] buf = new byte[65536];
        for (long left = bytes; left > 0;) {
            int n = in.read(buf, 0, (int) Math.min(buf.length, left));
            if (n < 0) throw new EOFException("the archive ends inside an entry");
            left -= n;
        }
    }

    private static long padding(long size) {
        return (BLOCK - size % BLOCK) % BLOCK;
    }

    private static boolean isZero(byte[] block) {
        for (byte b : block) if (b != 0) return false;
        return true;
    }

    private static long size(byte[] header) throws IOException {
        if ((header[124] & 0x80) != 0) throw new IOException("tar entry too large to read");
        return octal(header, 124, 12);
    }

    private static long octal(byte[] header, int offset, int length) throws IOException {
        long value = 0;
        boolean seen = false;
        for (int i = offset; i < offset + length; i++) {
            int c = header[i] & 0xff;
            if (c == 0 || c == ' ') {
                if (seen) break;
                continue;
            }
            if (c < '0' || c > '7') throw new IOException("malformed tar header");
            value = value * 8 + (c - '0');
            seen = true;
        }
        return value;
    }

    /** The header's checksum is the sum of its bytes with the checksum field itself read as spaces. */
    private static void verifyChecksum(byte[] header) throws IOException {
        long sum = 0;
        for (int i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? ' ' : header[i] & 0xff;
        if (sum != octal(header, 148, 8)) throw new IOException("malformed tar header (checksum)");
    }

    private static String headerName(byte[] header) {
        String name = text(header, 0, 100);
        boolean ustar = text(header, 257, 5).equals("ustar");
        String prefix = ustar ? text(header, 345, 155) : "";
        return prefix.isEmpty() ? name : prefix + "/" + name;
    }

    private static String text(byte[] data, int offset, int length) {
        int end = offset;
        while (end < offset + length && data[end] != 0) end++;
        return new String(data, offset, end - offset, StandardCharsets.UTF_8);
    }

    /** The {@code path} record of a pax extended header, or null when it has none. */
    private static String paxPath(byte[] data) {
        int at = 0;
        while (at < data.length) {
            int space = at;
            while (space < data.length && data[space] != ' ') space++;
            int length;
            try {
                length = Integer.parseInt(new String(data, at, space - at, StandardCharsets.US_ASCII));
            } catch (NumberFormatException e) {
                return null;
            }
            if (length <= space - at + 1 || at + length > data.length) return null;
            String record = new String(data, space + 1, at + length - space - 2, StandardCharsets.UTF_8);
            if (record.startsWith("path=")) return record.substring(5);
            at += length;
        }
        return null;
    }
}
