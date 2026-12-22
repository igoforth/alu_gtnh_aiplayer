package alu.aiplayer.brain;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;
import java.util.zip.ZipInputStream;

/** Zip extraction that never writes outside the directory it was given. */
public final class ZipFiles {

    private ZipFiles() {}

    /**
     * Unpacks a whole zip into {@code dir}. An entry whose name would leave the directory, a name that occurs
     * twice, more than {@code maxEntries} entries or more than {@code maxBytes} of content is an error, and what
     * was written up to there stays for the caller to remove. Returns the number of files written.
     */
    public static int extractAll(InputStream zip, File dir, long maxBytes, int maxEntries) throws IOException {
        int files = 0;
        int entries = 0;
        long left = maxBytes;
        ZipInputStream in = new ZipInputStream(zip);
        for (ZipEntry e; (e = in.getNextEntry()) != null;) {
            if (++entries > maxEntries) throw new IOException("the zip has more than " + maxEntries + " entries");
            String name = e.getName();
            if (e.isDirectory()) {
                File d = EntryPaths.resolve(dir, name.substring(0, name.length() - 1));
                if (!d.isDirectory() && !d.mkdirs()) throw new IOException("cannot create " + d);
                continue;
            }
            File file = EntryPaths.resolve(dir, name);
            if (file.exists()) throw new IOException("the zip has two entries named " + name);
            File parent = file.getParentFile();
            if (!parent.isDirectory() && !parent.mkdirs()) throw new IOException("cannot create " + parent);
            try (OutputStream out = new FileOutputStream(file)) {
                left -= EntryPaths.copy(in, out, left, "the zip's content");
            }
            files++;
        }
        return files;
    }

    /**
     * Writes the file {@code entry} of the zip to {@code dest}. Returns false when the zip has no such entry.
     */
    public static boolean extractEntry(File zip, String entry, File dest, long maxBytes) throws IOException {
        EntryPaths.checked(entry);
        try (ZipFile z = new ZipFile(zip)) {
            ZipEntry e = z.getEntry(entry);
            if (e == null) return false;
            if (e.isDirectory()) throw new IOException(entry + " is not a regular file in the archive");
            try (InputStream in = z.getInputStream(e); OutputStream out = new FileOutputStream(dest)) {
                EntryPaths.copy(in, out, maxBytes, entry);
            }
            return true;
        }
    }
}
