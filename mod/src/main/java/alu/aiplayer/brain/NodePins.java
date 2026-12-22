package alu.aiplayer.brain;

import java.io.IOException;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Map;

import com.google.gson.JsonElement;
import com.google.gson.JsonObject;

/**
 * The one Node version the brain runs on and, for each platform, where its official archive is and what it and
 * the binary inside must hash to. This is {@code mod/node-runtime.json} (written by {@code tools/pin-node}) and
 * the {@code node} object of the jar's {@code runtime.json}.
 */
public final class NodePins {

    /** One platform's official build. */
    public static final class Build {

        /** Where nodejs.org serves the archive. */
        public final String url;
        /** The archive's file name: the last part of {@link #url}, and the name a dropped-in copy must have. */
        public final String archiveName;
        public final String archiveSha256;
        /** The {@code node} binary's path inside the archive. */
        public final String binaryPath;
        public final String binarySha256;

        Build(String url, String archiveSha256, String binaryPath, String binarySha256) throws IOException {
            if (url == null || !(url.startsWith("https://") || url.startsWith("http://"))) {
                throw new IOException("the Node pins have a build without an http(s) url");
            }
            String name = url.substring(url.lastIndexOf('/') + 1);
            if (!name.matches("[A-Za-z0-9][A-Za-z0-9._-]*") || !(name.endsWith(".tar.gz") || name.endsWith(".zip"))) {
                throw new IOException("the Node pins name an archive that is neither .tar.gz nor .zip: " + url);
            }
            if (!Hashes.isSha256(archiveSha256) || !Hashes.isSha256(binarySha256)) {
                throw new IOException("the Node pins for " + name + " lack a sha256");
            }
            this.url = url;
            this.archiveName = name;
            this.archiveSha256 = archiveSha256;
            this.binaryPath = EntryPaths.checked(binaryPath);
            this.binarySha256 = binarySha256;
        }
    }

    public final String version;
    /** By platform id as {@link Platform#current()} gives it. */
    public final Map<String, Build> platforms;

    private NodePins(String version, Map<String, Build> platforms) {
        this.version = version;
        this.platforms = Collections.unmodifiableMap(platforms);
    }

    public static NodePins parse(JsonObject json) throws IOException {
        String version = string(json, "version");
        if (version == null || !version.matches("[0-9]+\\.[0-9]+\\.[0-9]+")) {
            throw new IOException("the Node pins have no version");
        }
        JsonElement list = json.get("platforms");
        if (list == null || !list.isJsonObject()) throw new IOException("the Node pins have no platforms");
        Map<String, Build> platforms = new LinkedHashMap<>();
        for (Map.Entry<String, JsonElement> e : list.getAsJsonObject()
            .entrySet()) {
            if (!e.getKey()
                .matches("[a-z0-9]+-[a-z0-9]+")
                || !e.getValue()
                    .isJsonObject()) {
                throw new IOException("the Node pins have a malformed platform: " + e.getKey());
            }
            JsonObject b = e.getValue()
                .getAsJsonObject();
            platforms.put(
                e.getKey(),
                new Build(
                    string(b, "url"),
                    string(b, "archiveSha256"),
                    string(b, "binaryPath"),
                    string(b, "binarySha256")));
        }
        return new NodePins(version, platforms);
    }

    static String string(JsonObject o, String key) {
        JsonElement e = o.get(key);
        return e != null && e.isJsonPrimitive() ? e.getAsString() : null;
    }
}
