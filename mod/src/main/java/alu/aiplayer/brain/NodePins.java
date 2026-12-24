package alu.aiplayer.brain;

import java.io.IOException;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Map;

import com.github.bsideup.jabel.Desugar;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;

/**
 * The one Node version the brain runs on and, for each platform, where its official archive is and what it and
 * the binary inside must hash to. This is {@code mod/node-runtime.json} (written by {@code tools/pin-node}) and
 * the {@code node} object of the jar's {@code runtime.json}.
 *
 * @param platforms by platform id as {@link Platform#current()} gives it
 */
@Desugar
public record NodePins(String version, Map<String, Build> platforms) {

    /**
     * One platform's official build.
     *
     * @param url         where nodejs.org serves the archive
     * @param archiveName the archive's file name: the last part of {@code url}, and the name a dropped-in copy must
     *                    have
     * @param binaryPath  the {@code node} binary's path inside the archive
     */
    @Desugar
    public record Build(String url, String archiveName, String archiveSha256, String binaryPath, String binarySha256) {

        private static Build parse(JsonObject json) throws IOException {
            String url = string(json, "url");
            if (url == null || !(url.startsWith("https://") || url.startsWith("http://"))) {
                throw new IOException("the Node pins have a build without an http(s) url");
            }
            String name = url.substring(url.lastIndexOf('/') + 1);
            if (!name.matches("[A-Za-z0-9][A-Za-z0-9._-]*") || !(name.endsWith(".tar.gz") || name.endsWith(".zip"))) {
                throw new IOException("the Node pins name an archive that is neither .tar.gz nor .zip: " + url);
            }
            String archive = string(json, "archiveSha256");
            String binary = string(json, "binarySha256");
            if (!Hashes.isSha256(archive) || !Hashes.isSha256(binary)) {
                throw new IOException("the Node pins for " + name + " lack a sha256");
            }
            return new Build(url, name, archive, EntryPaths.checked(string(json, "binaryPath")), binary);
        }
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
            platforms.put(e.getKey(), Build.parse(e.getValue().getAsJsonObject()));
        }
        return new NodePins(version, Collections.unmodifiableMap(platforms));
    }

    static String string(JsonObject o, String key) {
        JsonElement e = o.get(key);
        return e != null && e.isJsonPrimitive() ? e.getAsString() : null;
    }
}
