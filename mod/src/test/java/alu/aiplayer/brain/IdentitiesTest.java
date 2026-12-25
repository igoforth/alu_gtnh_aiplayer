package alu.aiplayer.brain;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class IdentitiesTest {

    @TempDir
    Path tmp;

    private void write(String id, String json) throws IOException {
        File dir = new File(tmp.toFile(), id);
        dir.mkdirs();
        Files.write(new File(dir, "identity.json").toPath(), json.getBytes(StandardCharsets.UTF_8));
    }

    @Test
    void whatWasSavedIsReadBack() throws IOException {
        Identities a = new Identities(tmp.toFile());
        Identities.Identity made = a.create("Beta", "mines", "terse\nand kind", "Notch", 1000);
        a.started(made.id(), 2000);
        a.change(made.id(), null, "", "Jeb_");
        a.save(made.id());

        Identities b = new Identities(tmp.toFile());
        assertTrue(b.load()
            .isEmpty());
        Identities.Identity read = b.find("beta");
        assertEquals("Beta", read.name());
        assertEquals("mines", read.job());
        assertEquals("", read.style());
        assertEquals("Jeb_", read.skin());
        assertEquals(1000, read.createdAt());
        assertEquals(2000, read.lastStartedAt());
        assertEquals("{style=, skin=Jeb_}", read.pending().toString());
        assertEquals(read, b.findByName("BETA"));
    }

    @Test
    void aFileWithOnlyANameIsEnough() throws IOException {
        // What a migration writes by hand for a bot that existed before.
        write("gamma", "{\"name\": \"Gamma\"}");
        Identities ids = new Identities(tmp.toFile());
        assertTrue(ids.load()
            .isEmpty());
        Identities.Identity g = ids.find("gamma");
        assertNotNull(g);
        assertEquals("Gamma", g.name());
        assertEquals(0, g.createdAt());
        assertEquals("", g.job());
    }

    @Test
    void filesThatAreNotIdentitiesAreNamedAndLeftOut() throws IOException {
        write("good", "{\"id\":\"good\",\"name\":\"Good\"}");
        write("other", "{\"id\":\"elsewhere\",\"name\":\"Other\"}");
        write("Upper", "{\"name\":\"Upper\"}");
        write("noname", "{}");
        write("broken", "{not json");
        write("twin", "{\"name\":\"good\"}");
        write("leader", "{\"name\":\"Alu\"}");
        new File(tmp.toFile(), "empty").mkdirs();
        Identities ids = new Identities(tmp.toFile());
        List<String> problems = ids.load();
        assertEquals(1, ids.size());
        assertNotNull(ids.find("good"));
        assertNull(ids.find("leader"));
        assertEquals(6, problems.size(), problems.toString());
    }

    @Test
    void aNewIdDoesNotLandInADirectoryThatIsThere() {
        new File(tmp.toFile(), "beta").mkdirs();
        Identities ids = new Identities(tmp.toFile());
        assertEquals("beta-2", ids.create("Beta", null, null, null, 1).id());
        String longName = "ABCDEFGHIJKLMNOP";
        assertEquals("abcdefghijklmnop", ids.create(longName, null, null, null, 1).id());
    }
}
