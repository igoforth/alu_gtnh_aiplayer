package alu.aiplayer.util;

import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.UUID;

/**
 * Which world a save is, for good: an id kept inside the save itself, so it stays the same when the save's folder
 * is renamed, moved or restored from a backup, and a different save has a different one. The brains keep what they
 * know about a world (places, to-dos, conversations) under it.
 */
public final class WorldId {

    /** Where the id is kept, relative to the save's root. */
    public static final String FILE = "aiplayer/world-id";

    private WorldId() {}

    /**
     * The id of the save in this folder, made and written the first time. A file that holds no id (emptied by a
     * crash, edited by hand) is written again with a new one.
     */
    public static String of(File saveRoot) throws IOException {
        File file = new File(saveRoot, FILE);
        String known = read(file);
        if (known != null) return known;
        String made = UUID.randomUUID()
            .toString();
        AtomicFile.write(file, (made + "\n").getBytes(StandardCharsets.UTF_8), false);
        return made;
    }

    /** The id in the file; null when the file is missing or holds none. */
    static String read(File file) {
        if (!file.isFile()) return null;
        try {
            String text = new String(Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8).trim();
            return UUID.fromString(text)
                .toString()
                .equals(text.toLowerCase()) ? text.toLowerCase() : null;
        } catch (IOException | IllegalArgumentException e) {
            return null;
        }
    }
}
