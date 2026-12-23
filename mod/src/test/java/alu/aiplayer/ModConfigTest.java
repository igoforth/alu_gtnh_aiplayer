package alu.aiplayer;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import com.google.gson.JsonObject;
import com.google.gson.JsonParser;

class ModConfigTest {

    @TempDir
    Path tmp;

    private static JsonObject read(File file) throws IOException {
        return new JsonParser().parse(new String(Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8))
            .getAsJsonObject();
    }

    @Test
    void aNewFileGetsTheDefaults() throws IOException {
        File file = tmp.resolve("aiplayer/aiplayer.json")
            .toFile();
        ModConfig c = ModConfig.load(file);
        assertEquals(7, c.maxBots);
        assertEquals("127.0.0.1", c.panelHost);
        assertEquals(28765, c.panelPort);
        assertEquals(6, c.maxSubordinates);
        assertEquals(java.util.Arrays.asList("ops"), c.panelAccess);
        assertTrue(c.panelWhitelist.isEmpty());
        assertEquals("", c.nodeMirror);
        assertEquals("", c.brainProxy);
        JsonObject o = read(file);
        assertEquals(
            7,
            o.get("maxBots")
                .getAsInt());
        assertEquals(
            28765,
            o.get("panelPort")
                .getAsInt());
        assertEquals(
            "127.0.0.1",
            o.get("panelHost")
                .getAsString());
        assertEquals(
            6,
            o.get("maxSubordinates")
                .getAsInt());
        assertTrue(o.has("nodeMirror") && o.has("brainProxy"));
        assertTrue(c.commandAllowed("home base"));
    }

    @Test
    void whatTheFileHoldsIsKeptThroughLoadAndSave() throws IOException {
        File file = tmp.resolve("aiplayer.json")
            .toFile();
        String written = "{\n" + "  \"bridgePort\": 25999,\n"
            + "  \"maxBots\": 4,\n"
            + "  \"allowedCommands\": [\"home\", \"help\", \"team join\"],\n"
            + "  \"somethingNewer\": {\"a\": [1, 2, 3]},\n"
            + "  \"note\": \"added by hand\",\n"
            + "  \"panelPort\": 28800,\n"
            + "  \"maxSubordinates\": 2\n"
            + "}\n";
        Files.write(file.toPath(), written.getBytes(StandardCharsets.UTF_8));
        ModConfig c = ModConfig.load(file);
        assertEquals(25999, c.bridgePort);
        assertEquals(4, c.maxBots, "a number someone wrote down is not raised behind their back");
        assertEquals(28800, c.panelPort);
        assertEquals(2, c.maxSubordinates);
        // The list is the file's, not the defaults with the file's added.
        assertTrue(c.commandAllowed("help"));
        assertTrue(c.commandAllowed("team join base"));
        assertFalse(c.commandAllowed("spawn"));
        assertFalse(c.commandAllowed("team leave"));

        JsonObject o = read(file);
        assertEquals(new JsonParser().parse("{\"a\": [1, 2, 3]}"), o.get("somethingNewer"));
        assertEquals(
            "added by hand",
            o.get("note")
                .getAsString());
        assertEquals(new JsonParser().parse("[\"help\", \"home\", \"team join\"]"), o.get("allowedCommands"));
        assertEquals(
            4,
            o.get("maxBots")
                .getAsInt());
        assertEquals(
            "127.0.0.1",
            o.get("panelHost")
                .getAsString());

        // And a second round changes nothing.
        String once = new String(Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8);
        ModConfig.load(file);
        assertEquals(once, new String(Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8));
    }

    @Test
    void aPanelPortThatIsNoPortFallsBackToTheDefault() throws IOException {
        File file = tmp.resolve("aiplayer.json")
            .toFile();
        Files.write(file.toPath(), "{\"panelPort\": 70000, \"maxSubordinates\": -3}".getBytes(StandardCharsets.UTF_8));
        ModConfig c = ModConfig.load(file);
        assertEquals(28765, c.panelPort);
        assertEquals(0, c.maxSubordinates);
    }
}
