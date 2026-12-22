package alu.aiplayer.brain;

import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.file.Path;

/** Names of archive entries and manifest files, checked before anything is read or written under them. */
final class EntryPaths {

    private EntryPaths() {}

    /**
     * The name when it is a plain relative path with {@code /} between its parts. Anything that could leave the
     * directory it is resolved in (an absolute path, a drive, a backslash, {@code ..}) is an error.
     */
    static String checked(String name) throws IOException {
        if (name == null || name.isEmpty()) throw new IOException("an archive entry has no name");
        if (name.startsWith("/") || name.indexOf('\\') >= 0 || name.indexOf(':') >= 0 || name.indexOf('\0') >= 0) {
            throw new IOException("unsafe path in archive: " + name);
        }
        for (String part : name.split("/", -1)) {
            if (part.isEmpty() || part.equals(".") || part.equals("..")) {
                throw new IOException("unsafe path in archive: " + name);
            }
        }
        return name;
    }

    /** The file for a checked name inside {@code dir}. */
    static File resolve(File dir, String name) throws IOException {
        File file = new File(dir, checked(name).replace('/', File.separatorChar));
        Path base = dir.toPath()
            .toAbsolutePath()
            .normalize();
        Path path = file.toPath()
            .toAbsolutePath()
            .normalize();
        if (path.equals(base) || !path.startsWith(base)) throw new IOException("unsafe path in archive: " + name);
        return file;
    }

    /** Copies at most {@code max} bytes; a longer stream is an error, so a wrong archive cannot fill the disk. */
    static long copy(InputStream in, OutputStream out, long max, String what) throws IOException {
        byte[] buf = new byte[65536];
        long total = 0;
        for (int n; (n = in.read(buf)) >= 0;) {
            total += n;
            if (total > max) throw new IOException(what + " is larger than the " + max + " bytes allowed");
            out.write(buf, 0, n);
        }
        return total;
    }
}
