package alu.aiplayer.brain;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.Arrays;
import java.util.HashSet;

import org.junit.jupiter.api.Test;

import com.google.gson.JsonObject;
import com.google.gson.JsonParser;

/** The committed pins (the test runs in mod/): readable, complete, and for the Node the brain is developed on. */
class NodePinsTest {

    private static String read(String path) throws IOException {
        return new String(Files.readAllBytes(new File(path).toPath()), StandardCharsets.UTF_8);
    }

    private static NodePins committed() throws IOException {
        return NodePins.parse(
            new JsonParser().parse(read("node-runtime.json"))
                .getAsJsonObject());
    }

    @Test
    void pinsTheVersionTheBrainIsDevelopedOn() throws IOException {
        String wanted = null;
        for (String line : read("../brain/.tool-versions").split("\n")) {
            String[] parts = line.trim()
                .split("\\s+");
            if (parts.length == 2 && parts[0].equals("nodejs")) wanted = parts[1];
        }
        assertEquals(wanted, committed().version, "run tools/pin-node after changing brain/.tool-versions");
    }

    @Test
    void pinsEveryPlatformTheModRecognises() throws IOException {
        NodePins pins = committed();
        assertEquals(
            new HashSet<>(
                Arrays.asList("linux-x64", "linux-arm64", "win-x64", "win-arm64", "darwin-x64", "darwin-arm64")),
            pins.platforms.keySet());
        for (NodePins.Build b : pins.platforms.values()) {
            assertTrue(b.url.startsWith("https://nodejs.org/dist/v" + pins.version + "/"), b.url);
            assertTrue(b.binaryPath.endsWith("/bin/node") || b.binaryPath.endsWith("/node.exe"), b.binaryPath);
        }
    }

    @Test
    void refusesMalformedPins() {
        String sha = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        String[] bad = {
            "{}",
            "{\"version\":\"24\",\"platforms\":{}}",
            pins("ftp://x/node.tar.gz", sha, "a/node", sha),
            pins("https://x/node.exe", sha, "a/node", sha),
            pins("https://x/node.tar.gz", "abc", "a/node", sha),
            pins("https://x/node.tar.gz", sha, "../node", sha),
            pins("https://x/node.tar.gz", sha, "a/node", sha.toUpperCase()) };
        for (String json : bad) {
            assertThrows(
                IOException.class,
                () -> NodePins.parse(
                    new JsonParser().parse(json)
                        .getAsJsonObject()),
                json);
        }
    }

    private static String pins(String url, String archiveSha, String path, String binarySha) {
        JsonObject build = new JsonObject();
        build.addProperty("url", url);
        build.addProperty("archiveSha256", archiveSha);
        build.addProperty("binaryPath", path);
        build.addProperty("binarySha256", binarySha);
        JsonObject platforms = new JsonObject();
        platforms.add("linux-x64", build);
        JsonObject o = new JsonObject();
        o.addProperty("version", "24.0.0");
        o.add("platforms", platforms);
        return o.toString();
    }
}
