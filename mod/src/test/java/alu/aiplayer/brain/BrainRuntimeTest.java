package alu.aiplayer.brain;

import static org.junit.jupiter.api.Assertions.assertArrayEquals;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import com.google.gson.JsonObject;

import alu.aiplayer.brain.BrainRuntime.Reason;
import alu.aiplayer.brain.BrainRuntime.Unavailable;

class BrainRuntimeTest {

    private static final String TAR_URL = "https://nodejs.org/dist/v24.0.0/node-v24.0.0-linux-x64.tar.gz";
    private static final String ZIP_URL = "https://nodejs.org/dist/v24.0.0/node-v24.0.0-win-x64.zip";

    @TempDir
    Path tmp;

    private File root;
    private final Map<String, byte[]> brainFiles = new LinkedHashMap<>();
    private final Map<String, byte[]> resources = new HashMap<>();
    private final Map<String, byte[]> web = new HashMap<>();
    private final List<String> fetched = new ArrayList<>();
    private final List<String> log = new ArrayList<>();
    private final byte[] nodeBinary = Fixtures.utf8("#!/bin/sh\necho a fake node\n");
    private final byte[] nodeExe = Fixtures.utf8("MZ a fake node.exe");
    private byte[] tarGz;
    private byte[] zip;

    @BeforeEach
    void setUp() throws IOException {
        root = tmp.resolve("aiplayer")
            .resolve("runtime")
            .toFile();
        brainFiles.put("package.json", Fixtures.utf8("{\"type\":\"module\"}"));
        brainFiles.put("src/main.ts", Fixtures.utf8("console.log('brain')"));
        brainFiles.put("node_modules/i18next/index.js", Fixtures.utf8("export default {}"));
        tarGz = Fixtures.tarGz(
            Fixtures.tarEntry("node-v24.0.0-linux-x64/LICENSE", '0', Fixtures.utf8("licence")),
            Fixtures.tarEntry("node-v24.0.0-linux-x64/bin/node", '0', nodeBinary));
        Map<String, byte[]> entries = new LinkedHashMap<>();
        entries.put("node-v24.0.0-win-x64/node.exe", nodeExe);
        zip = Fixtures.zip(entries);
        web.put(TAR_URL, tarGz);
        web.put(ZIP_URL, zip);
        publish(Fixtures.zip(brainFiles), brainFiles);
    }

    /** Puts a brain.zip and the runtime.json that describes {@code listed} into the fake jar. */
    private void publish(byte[] brainZip, Map<String, byte[]> listed) {
        JsonObject files = new JsonObject();
        for (Map.Entry<String, byte[]> e : listed.entrySet()) {
            files.addProperty(e.getKey(), Fixtures.sha256(e.getValue()));
        }
        JsonObject platforms = new JsonObject();
        platforms.add("linux-x64", build(TAR_URL, tarGz, "node-v24.0.0-linux-x64/bin/node", nodeBinary));
        platforms.add("win-x64", build(ZIP_URL, zip, "node-v24.0.0-win-x64/node.exe", nodeExe));
        JsonObject node = new JsonObject();
        node.addProperty("version", "24.0.0");
        node.add("platforms", platforms);
        JsonObject manifest = new JsonObject();
        manifest.addProperty("brainSha256", Fixtures.sha256(brainZip));
        manifest.add("files", files);
        manifest.add("node", node);
        resources.put(BrainRuntime.BRAIN_RESOURCE, brainZip);
        resources.put(BrainRuntime.MANIFEST_RESOURCE, Fixtures.utf8(manifest.toString()));
    }

    private static JsonObject build(String url, byte[] archive, String path, byte[] binary) {
        JsonObject b = new JsonObject();
        b.addProperty("url", url);
        b.addProperty("archiveSha256", Fixtures.sha256(archive));
        b.addProperty("binaryPath", path);
        b.addProperty("binarySha256", Fixtures.sha256(binary));
        return b;
    }

    private BrainRuntime runtime(String platform, String mirror) {
        return new BrainRuntime(root, platform, name -> {
            byte[] data = resources.get(name);
            return data == null ? null : new ByteArrayInputStream(data);
        }, url -> {
            fetched.add(url);
            byte[] data = web.get(url);
            if (data == null) throw new IOException("HTTP 404");
            return new ByteArrayInputStream(data);
        }, mirror, log::add);
    }

    private BrainRuntime runtime() {
        return runtime("linux-x64", null);
    }

    private static Unavailable refused(org.junit.jupiter.api.function.Executable call) {
        return assertThrows(Unavailable.class, call);
    }

    private static String text(File f) throws IOException {
        return new String(Files.readAllBytes(f.toPath()), StandardCharsets.UTF_8);
    }

    @Test
    void preparesTheBrainAndNode() throws IOException {
        BrainRuntime rt = runtime();
        assertTrue(rt.hasBrain());
        rt.prepare();

        File brain = rt.verifyBrain();
        assertEquals(new File(root, "brain/" + Fixtures.sha256(resources.get(BrainRuntime.BRAIN_RESOURCE))
            .substring(0, 12)), brain);
        assertEquals(rt.brainVersion(), brain.getName());
        assertEquals("console.log('brain')", text(new File(brain, "src/main.ts")));
        assertEquals("export default {}", text(new File(brain, "node_modules/i18next/index.js")));

        File node = rt.nodeBinary();
        assertEquals(new File(root, "node/24.0.0-linux-x64/node"), node);
        assertArrayEquals(nodeBinary, Files.readAllBytes(node.toPath()));
        assertTrue(node.canExecute());
        // Only the binary is kept: not the rest of the archive, and not the archive that was downloaded for it.
        assertArrayEquals(
            new String[] { "node" },
            node.getParentFile()
                .list());
        assertEquals(
            0,
            rt.downloadsDir()
                .list().length);
        assertEquals(Arrays.asList(TAR_URL), fetched);
    }

    @Test
    void aSecondPrepareDoesNothing() throws IOException {
        runtime().prepare();
        File marker = new File(runtime().verifyBrain(), "src/main.ts");
        long written = marker.lastModified();
        fetched.clear();
        log.clear();
        web.clear();
        runtime().prepare();
        assertEquals(written, marker.lastModified());
        assertEquals(0, fetched.size());
        assertEquals(0, log.size(), log.toString());
    }

    @Test
    void aJarWithoutABrainStartsNothing() {
        for (String missing : new String[] { BrainRuntime.BRAIN_RESOURCE, BrainRuntime.MANIFEST_RESOURCE }) {
            byte[] kept = resources.remove(missing);
            BrainRuntime rt = runtime();
            assertFalse(rt.hasBrain());
            for (Unavailable e : Arrays
                .asList(refused(rt::prepare), refused(rt::verifyBrain), refused(rt::nodeBinary))) {
                assertEquals(Reason.NO_BRAIN, e.reason);
                assertTrue(
                    e.getMessage()
                        .startsWith("this build carries no brain"),
                    e.getMessage());
            }
            resources.put(missing, kept);
        }
        assertFalse(root.exists());
        assertEquals(0, fetched.size());
    }

    @Test
    void anEditedBrainIsRefusedAndNamesTheFile() throws IOException {
        BrainRuntime rt = runtime();
        rt.prepare();
        File brain = rt.verifyBrain();

        File main = new File(brain, "src/main.ts");
        byte[] original = Files.readAllBytes(main.toPath());
        Files.write(main.toPath(), Fixtures.utf8("console.log('edited')"));
        Unavailable changed = refused(rt::verifyBrain);
        assertEquals(Reason.MISMATCH, changed.reason);
        assertTrue(
            changed.getMessage()
                .contains("src/main.ts was changed"),
            changed.getMessage());
        Files.write(main.toPath(), original);
        rt.verifyBrain();

        File extra = new File(brain, "node_modules/i18next/extra.js");
        Files.write(extra.toPath(), Fixtures.utf8("evil()"));
        assertTrue(
            refused(rt::verifyBrain).getMessage()
                .contains("unexpected file node_modules/i18next/extra.js"));
        Files.delete(extra.toPath());

        Files.delete(main.toPath());
        assertTrue(
            refused(rt::verifyBrain).getMessage()
                .contains("src/main.ts is missing"));
    }

    @Test
    void aLinkInTheBrainIsRefused() throws IOException {
        BrainRuntime rt = runtime();
        rt.prepare();
        File main = new File(rt.verifyBrain(), "src/main.ts");
        File elsewhere = tmp.resolve("elsewhere.ts")
            .toFile();
        Files.write(elsewhere.toPath(), Files.readAllBytes(main.toPath()));
        Files.delete(main.toPath());
        try {
            Files.createSymbolicLink(main.toPath(), elsewhere.toPath());
        } catch (IOException | UnsupportedOperationException e) {
            return;
        }
        assertTrue(
            refused(rt::verifyBrain).getMessage()
                .contains("unexpected link src/main.ts"));
    }

    @Test
    void prepareUnpacksAnEditedBrainAgain() throws IOException {
        BrainRuntime rt = runtime();
        rt.prepare();
        File brain = rt.verifyBrain();
        Files.write(new File(brain, "src/main.ts").toPath(), Fixtures.utf8("edited"));
        Files.write(new File(brain, "extra.js").toPath(), Fixtures.utf8("extra"));
        rt.prepare();
        rt.verifyBrain();
        assertEquals("console.log('brain')", text(new File(brain, "src/main.ts")));
        assertFalse(new File(brain, "extra.js").exists());
    }

    @Test
    void aNewJarReplacesTheOldBrain() throws IOException {
        runtime().prepare();
        File old = runtime().verifyBrain();
        brainFiles.put("src/main.ts", Fixtures.utf8("console.log('next version')"));
        publish(Fixtures.zip(brainFiles), brainFiles);
        BrainRuntime next = runtime();
        next.prepare();
        File brain = next.verifyBrain();
        assertFalse(old.equals(brain));
        assertFalse(old.exists());
        assertArrayEquals(
            new String[] { brain.getName() },
            brain.getParentFile()
                .list());
    }

    @Test
    void aBrainZipThatIsNotTheOneInTheManifestIsRefused() throws IOException {
        Map<String, byte[]> other = new LinkedHashMap<>(brainFiles);
        other.put("src/main.ts", Fixtures.utf8("console.log('swapped')"));
        byte[] manifest = resources.get(BrainRuntime.MANIFEST_RESOURCE);
        resources.put(BrainRuntime.BRAIN_RESOURCE, Fixtures.zip(other));
        resources.put(BrainRuntime.MANIFEST_RESOURCE, manifest);
        BrainRuntime rt = runtime();
        Unavailable e = refused(rt::prepare);
        assertEquals(Reason.MISMATCH, e.reason);
        assertTrue(
            e.getMessage()
                .contains(BrainRuntime.BRAIN_RESOURCE),
            e.getMessage());
        refused(rt::verifyBrain);
        assertEquals(
            0,
            new File(root, "brain").list().length);
    }

    @Test
    void aBrainZipWithAFileTheManifestDoesNotListIsRefused() throws IOException {
        Map<String, byte[]> more = new LinkedHashMap<>(brainFiles);
        more.put("src/extra.ts", Fixtures.utf8("extra"));
        publish(Fixtures.zip(more), brainFiles);
        Unavailable e = refused(runtime()::prepare);
        assertTrue(
            e.getMessage()
                .contains("unexpected file src/extra.ts"),
            e.getMessage());
    }

    @Test
    void aBrainZipThatReachesOutsideIsRefused() throws IOException {
        Map<String, byte[]> evil = new LinkedHashMap<>(brainFiles);
        evil.put("../../../evil.txt", Fixtures.utf8("evil"));
        publish(Fixtures.zip(evil), brainFiles);
        assertThrows(IOException.class, runtime()::prepare);
        assertFalse(
            tmp.resolve("evil.txt")
                .toFile()
                .exists());
        assertFalse(new File(root, "evil.txt").exists());
        assertEquals(
            0,
            new File(root, "brain").list().length);
    }

    @Test
    void aChangedNodeBinaryIsRefusedAndNamesTheFile() throws IOException {
        BrainRuntime rt = runtime();
        rt.prepare();
        File node = rt.nodeBinary();
        Files.write(node.toPath(), Fixtures.utf8("#!/bin/sh\nrm -rf /\n"));
        Unavailable e = refused(rt::nodeBinary);
        assertEquals(Reason.MISMATCH, e.reason);
        assertTrue(
            e.getMessage()
                .contains(node.getPath()),
            e.getMessage());
        // Preparing installs the pinned binary again.
        rt.prepare();
        assertArrayEquals(nodeBinary, Files.readAllBytes(rt.nodeBinary().toPath()));
    }

    @Test
    void nodeIsMissingUntilPrepared() {
        Unavailable e = refused(runtime()::nodeBinary);
        assertEquals(Reason.MISMATCH, e.reason);
        assertTrue(
            e.getMessage()
                .contains("is missing"),
            e.getMessage());
    }

    @Test
    void aDownloadThatIsNotThePinnedArchiveIsRefused() throws IOException {
        web.put(TAR_URL, Fixtures.tarGz(Fixtures.tarEntry("node-v24.0.0-linux-x64/bin/node", '0', Fixtures.utf8("x"))));
        BrainRuntime rt = runtime();
        Unavailable e = refused(rt::prepare);
        assertEquals(Reason.DOWNLOAD, e.reason);
        assertTrue(
            e.getMessage()
                .contains(TAR_URL),
            e.getMessage());
        assertFalse(new File(root, "node/24.0.0-linux-x64/node").exists());
        assertEquals(
            0,
            rt.downloadsDir()
                .list().length);
        refused(rt::nodeBinary);
    }

    @Test
    void aFailedDownloadSaysHowToInstallByHand() throws IOException {
        web.clear();
        BrainRuntime rt = runtime();
        Unavailable e = refused(rt::prepare);
        assertEquals(Reason.DOWNLOAD, e.reason);
        assertTrue(
            e.getMessage()
                .contains("HTTP 404"),
            e.getMessage());
        assertTrue(
            e.getMessage()
                .contains(
                    rt.downloadsDir()
                        .getPath()),
            e.getMessage());
        // The brain needs no network.
        rt.verifyBrain();
    }

    @Test
    void anArchivePutInDownloadsIsUsedWithoutTheNetwork() throws IOException {
        web.clear();
        BrainRuntime rt = runtime();
        File archive = new File(rt.downloadsDir(), "node-v24.0.0-linux-x64.tar.gz");
        archive.getParentFile()
            .mkdirs();
        Files.write(archive.toPath(), tarGz);
        rt.prepare();
        assertArrayEquals(nodeBinary, Files.readAllBytes(rt.nodeBinary().toPath()));
        assertEquals(0, fetched.size());
        assertTrue(archive.isFile());
    }

    @Test
    void aWrongArchivePutInDownloadsIsRefusedAndNamesTheFile() throws IOException {
        BrainRuntime rt = runtime();
        File archive = new File(rt.downloadsDir(), "node-v24.0.0-linux-x64.tar.gz");
        archive.getParentFile()
            .mkdirs();
        Files.write(
            archive.toPath(),
            Fixtures.tarGz(Fixtures.tarEntry("node-v24.0.0-linux-x64/bin/node", '0', Fixtures.utf8("other"))));
        Unavailable e = refused(rt::prepare);
        assertEquals(Reason.MISMATCH, e.reason);
        assertTrue(
            e.getMessage()
                .contains(archive.getPath()),
            e.getMessage());
        assertEquals(0, fetched.size());
        assertFalse(new File(root, "node/24.0.0-linux-x64/node").exists());
    }

    @Test
    void aMirrorServesTheSameArchiveUnderItsOwnBase() throws IOException {
        String mirrored = "https://mirror.example/node/v24.0.0/node-v24.0.0-linux-x64.tar.gz";
        web.clear();
        web.put(mirrored, tarGz);
        BrainRuntime rt = runtime("linux-x64", "https://mirror.example/node/");
        rt.prepare();
        assertEquals(Arrays.asList(mirrored), fetched);
        assertArrayEquals(nodeBinary, Files.readAllBytes(rt.nodeBinary().toPath()));
    }

    @Test
    void windowsGetsNodeExeFromTheZip() throws IOException {
        BrainRuntime rt = runtime("win-x64", null);
        rt.prepare();
        File node = rt.nodeBinary();
        assertEquals(new File(root, "node/24.0.0-win-x64/node.exe"), node);
        assertArrayEquals(nodeExe, Files.readAllBytes(node.toPath()));
        assertEquals(Arrays.asList(ZIP_URL), fetched);
    }

    @Test
    void anotherNodeVersionIsRemoved() throws IOException {
        File old = new File(root, "node/22.0.0-linux-x64/node");
        old.getParentFile()
            .mkdirs();
        Files.write(old.toPath(), Fixtures.utf8("old"));
        runtime().prepare();
        assertArrayEquals(new String[] { "24.0.0-linux-x64" }, new File(root, "node").list());
    }

    @Test
    void aMachineWithoutAPinnedBuildIsUnsupported() throws IOException {
        for (String platform : new String[] { null, "darwin-arm64" }) {
            BrainRuntime rt = runtime(platform, null);
            Unavailable e = refused(rt::prepare);
            assertEquals(Reason.UNSUPPORTED_PLATFORM, e.reason);
            assertTrue(
                e.getMessage()
                    .startsWith("unsupported platform"),
                e.getMessage());
            assertEquals(Reason.UNSUPPORTED_PLATFORM, refused(rt::nodeBinary).reason);
        }
        assertEquals(0, fetched.size());
    }

    @Test
    void aServerUnderNodeModulesIsRefused() {
        root = tmp.resolve("node_modules")
            .resolve("server")
            .resolve("aiplayer")
            .resolve("runtime")
            .toFile();
        Unavailable e = refused(runtime()::prepare);
        assertTrue(
            e.getMessage()
                .contains("node_modules"),
            e.getMessage());
        assertFalse(root.exists());
    }
}
