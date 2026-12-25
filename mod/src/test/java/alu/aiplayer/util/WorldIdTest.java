package alu.aiplayer.util;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.UUID;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class WorldIdTest {

    @TempDir
    Path dir;

    @Test
    void aSaveGetsAnIdOnceAndKeepsIt() throws IOException {
        File save = dir.resolve("world")
            .toFile();
        String id = WorldId.of(save);
        assertEquals(
            id,
            UUID.fromString(id)
                .toString());
        assertTrue(new File(save, WorldId.FILE).isFile());
        assertEquals(id, WorldId.of(save));
    }

    @Test
    void theIdTravelsWithTheSaveAndAnotherSaveHasAnother() throws IOException {
        File save = dir.resolve("world")
            .toFile();
        String id = WorldId.of(save);
        File moved = dir.resolve("renamed")
            .toFile();
        assertTrue(save.renameTo(moved));
        assertEquals(id, WorldId.of(moved));
        assertNotEquals(
            id,
            WorldId.of(
                dir.resolve("other")
                    .toFile()));
    }

    @Test
    void aFileThatHoldsNoIdIsWrittenAgain() throws IOException {
        File save = dir.resolve("world")
            .toFile();
        File file = new File(save, WorldId.FILE);
        Files.createDirectories(
            file.getParentFile()
                .toPath());
        Files.write(file.toPath(), new byte[0]);
        String id = WorldId.of(save);
        assertEquals(id, new String(Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8).trim());
        Files.write(file.toPath(), "not an id".getBytes(StandardCharsets.UTF_8));
        assertNotEquals("not an id", WorldId.of(save));
    }
}
