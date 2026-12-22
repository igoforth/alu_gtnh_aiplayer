package alu.aiplayer.brain;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.io.Reader;
import java.net.HttpURLConnection;
import java.net.Proxy;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.nio.file.AtomicMoveNotSupportedException;
import java.nio.file.FileVisitResult;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.SimpleFileVisitor;
import java.nio.file.StandardCopyOption;
import java.nio.file.attribute.BasicFileAttributes;
import java.security.DigestInputStream;
import java.security.MessageDigest;
import java.util.Collections;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Set;
import java.util.function.Consumer;

import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParseException;
import com.google.gson.JsonParser;

/**
 * Puts on disk what a brain process is made of, and vouches for it before each start: the brain this jar carries
 * (resource {@code assets/aiplayer/brain.zip}) and the official Node build for this machine. Everything that will
 * be executed is pinned by a SHA-256 in the jar's {@code assets/aiplayer/runtime.json}; a file that does not match
 * its pin is never run, and the error names it.
 * <p>
 * Layout under the runtime directory ({@code <server>/aiplayer/runtime}):
 *
 * <pre>
 * brain/&lt;first 12 hex of brainSha256&gt;/   the unpacked brain; other versions are removed
 * node/&lt;version&gt;-&lt;platform&gt;/node[.exe]   only the binary of the official archive
 * downloads/&lt;archive name&gt;              an official archive put here by hand is used instead of downloading
 * </pre>
 *
 * Every method reads or writes files and may download; call them from a worker thread, never the server thread.
 * {@link #prepare()} replaces and removes directories, so it runs while no brain process is running;
 * {@link #verifyBrain()} and {@link #nodeBinary()} only read and belong before every start.
 */
public final class BrainRuntime {

    public static final String BRAIN_RESOURCE = "assets/aiplayer/brain.zip";
    public static final String MANIFEST_RESOURCE = "assets/aiplayer/runtime.json";
    /**
     * The Node pins by themselves ({@code mod/node-runtime.json}). Every build carries them, so that a build
     * without a brain can still run one from a working tree (the supervisor's development switch).
     */
    public static final String PINS_RESOURCE = "assets/aiplayer/node-runtime.json";

    private static final long MAX_BRAIN_BYTES = 512L << 20;
    private static final int MAX_BRAIN_ENTRIES = 50_000;
    private static final long MAX_NODE_ARCHIVE_BYTES = 512L << 20;
    private static final long MAX_NODE_BINARY_BYTES = 512L << 20;
    private static final long MAX_MANIFEST_BYTES = 16L << 20;

    /** Opens a download. Injected so that tests, proxies and mirrors need no change here. */
    public interface Fetcher {

        InputStream open(String url) throws IOException;
    }

    /** Where the jar's resources come from. */
    public interface Resources {

        /** The resource's bytes, or null when there is no such resource. */
        InputStream open(String name) throws IOException;
    }

    public enum Reason {
        /** The jar was built without a brain. Nothing can be started; a release jar is needed. */
        NO_BRAIN,
        /** No pinned Node build exists for this machine. */
        UNSUPPORTED_PLATFORM,
        /** A file on disk does not match its pin. It stays refused until someone replaces or removes it. */
        MISMATCH,
        /** The Node archive could not be downloaded, or what came was not the pinned archive. Worth a retry. */
        DOWNLOAD
    }

    /** Why there is nothing to run. The message is written for the server log and names the file concerned. */
    public static final class Unavailable extends IOException {

        private static final long serialVersionUID = 1L;

        public final Reason reason;

        Unavailable(Reason reason, String message) {
            super(message);
            this.reason = reason;
        }

        Unavailable(Reason reason, String message, Throwable cause) {
            super(message, cause);
            this.reason = reason;
        }
    }

    private static final class Manifest {

        final String brainSha256;
        final Map<String, String> files;
        final NodePins node;

        Manifest(String brainSha256, Map<String, String> files, NodePins node) {
            this.brainSha256 = brainSha256;
            this.files = files;
            this.node = node;
        }
    }

    private final File root;
    private final String platform;
    private final Resources resources;
    private final Fetcher fetcher;
    private final String nodeMirror;
    private final Consumer<String> log;
    private Manifest manifest;
    private NodePins pins;

    /**
     * @param runtimeDir {@code <server>/aiplayer/runtime}
     * @param platform   {@link Platform#current()}; null when the machine has no official Node build
     * @param nodeMirror a base URL that serves what {@code https://nodejs.org/dist} serves, or null or empty for
     *                   the pinned URL. The archive is checked against the same hash wherever it comes from.
     * @param log        receives one line for each thing done (unpacked, downloaded, removed)
     */
    public BrainRuntime(File runtimeDir, String platform, Resources resources, Fetcher fetcher, String nodeMirror,
        Consumer<String> log) {
        this.root = runtimeDir.getAbsoluteFile();
        this.platform = platform;
        this.resources = resources;
        this.fetcher = fetcher;
        this.nodeMirror = nodeMirror == null ? "" : nodeMirror.trim();
        this.log = log;
    }

    /** The resources of the jar this class was loaded from. */
    public static Resources jarResources() {
        return name -> BrainRuntime.class.getClassLoader()
            .getResourceAsStream(name);
    }

    /** Plain HTTP(S) downloads, through {@code proxy} when one is given. */
    public static Fetcher httpFetcher(Proxy proxy) {
        return url -> {
            URL u = new URL(url);
            if (!u.getProtocol()
                .equals("https")
                && !u.getProtocol()
                    .equals("http")) {
                throw new IOException("not an http(s) URL: " + url);
            }
            HttpURLConnection c = (HttpURLConnection) (proxy == null ? u.openConnection() : u.openConnection(proxy));
            c.setConnectTimeout(15_000);
            c.setReadTimeout(30_000);
            c.setInstanceFollowRedirects(true);
            c.setRequestProperty("User-Agent", "aiplayer-mod");
            int status = c.getResponseCode();
            if (status != 200) {
                c.disconnect();
                throw new IOException("HTTP " + status);
            }
            return c.getInputStream();
        };
    }

    /** Whether this jar carries a brain at all. Reads only the jar. */
    public synchronized boolean hasBrain() {
        try {
            manifest();
            return true;
        } catch (IOException e) {
            return false;
        }
    }

    /** The directory name of this jar's brain: the first 12 hex digits of its SHA-256. */
    public synchronized String brainVersion() throws IOException {
        return manifest().brainSha256.substring(0, 12);
    }

    public synchronized String nodeVersion() throws IOException {
        return pins().version;
    }

    /** Where the brain is unpacked; the working directory of a brain process. */
    public synchronized File brainDir() throws IOException {
        return new File(new File(root, "brain"), brainVersion());
    }

    /** Where an official Node archive can be put by hand for a server that cannot download. */
    public File downloadsDir() {
        return new File(root, "downloads");
    }

    /**
     * Makes the brain and Node ready: unpacks the brain unless a complete, unchanged copy is there, removes other
     * versions, and installs the Node binary from a dropped-in or downloaded archive unless the right one is
     * installed. Call it while no brain process runs.
     */
    public synchronized void prepare() throws IOException {
        prepareBrain();
        installNode();
    }

    /** Only the Node half of {@link #prepare()}, for running a brain that is not the jar's. */
    public synchronized void prepareNode() throws IOException {
        installNode();
    }

    /**
     * Checks the unpacked brain against the manifest: every listed file present with its hash, and no other file.
     * Returns the brain directory when it is exactly what the jar carries.
     */
    public synchronized File verifyBrain() throws IOException {
        File dir = brainDir();
        String problem = treeProblem(dir, manifest().files);
        if (problem != null) {
            throw new Unavailable(Reason.MISMATCH, "the brain in " + dir + " is not what this jar carries: " + problem);
        }
        return dir;
    }

    /** Checks the installed Node binary against its pin and returns it. */
    public synchronized File nodeBinary() throws IOException {
        NodePins.Build build = build();
        File node = nodeFile();
        if (!node.isFile()) {
            throw new Unavailable(Reason.MISMATCH, "Node is not installed: " + node + " is missing");
        }
        String actual = Hashes.sha256(node);
        if (!actual.equals(build.binarySha256)) {
            throw new Unavailable(
                Reason.MISMATCH,
                node + " is not the official Node " + pins().version
                    + " binary (sha256 "
                    + actual
                    + ", expected "
                    + build.binarySha256
                    + "); delete it to have it installed again");
        }
        return node;
    }

    // ---- the manifest ----

    private Manifest manifest() throws IOException {
        if (manifest != null) return manifest;
        JsonObject json;
        try (InputStream in = resources.open(MANIFEST_RESOURCE)) {
            if (in == null) throw noBrain();
            try (InputStream probe = resources.open(BRAIN_RESOURCE)) {
                if (probe == null) throw noBrain();
            }
            ByteArrayOutputStream bytes = new ByteArrayOutputStream();
            EntryPaths.copy(in, bytes, MAX_MANIFEST_BYTES, MANIFEST_RESOURCE);
            Reader reader = new InputStreamReader(new ByteArrayInputStream(bytes.toByteArray()), StandardCharsets.UTF_8);
            JsonElement parsed = new JsonParser().parse(reader);
            if (!parsed.isJsonObject()) throw new IOException(MANIFEST_RESOURCE + " is not a JSON object");
            json = parsed.getAsJsonObject();
        } catch (JsonParseException e) {
            throw new IOException(MANIFEST_RESOURCE + " is not valid JSON", e);
        }
        String sha = NodePins.string(json, "brainSha256");
        if (!Hashes.isSha256(sha)) throw new IOException(MANIFEST_RESOURCE + " has no brainSha256");
        JsonElement list = json.get("files");
        if (list == null || !list.isJsonObject()) throw new IOException(MANIFEST_RESOURCE + " has no files");
        Map<String, String> files = new LinkedHashMap<>();
        for (Map.Entry<String, JsonElement> e : list.getAsJsonObject()
            .entrySet()) {
            String hash = e.getValue()
                .isJsonPrimitive()
                    ? e.getValue()
                        .getAsString()
                    : null;
            if (!Hashes.isSha256(hash)) throw new IOException(MANIFEST_RESOURCE + " has no sha256 for " + e.getKey());
            files.put(EntryPaths.checked(e.getKey()), hash);
        }
        if (files.isEmpty()) throw new IOException(MANIFEST_RESOURCE + " lists no files");
        JsonElement node = json.get("node");
        if (node == null || !node.isJsonObject()) throw new IOException(MANIFEST_RESOURCE + " has no node pins");
        manifest = new Manifest(sha, Collections.unmodifiableMap(files), NodePins.parse(node.getAsJsonObject()));
        return manifest;
    }

    /** The Node pins: the manifest's, or in a build without a brain the ones it carries by themselves. */
    private NodePins pins() throws IOException {
        if (pins != null) return pins;
        try {
            pins = manifest().node;
        } catch (Unavailable e) {
            if (e.reason != Reason.NO_BRAIN) throw e;
            try (InputStream in = resources.open(PINS_RESOURCE)) {
                if (in == null) throw e;
                ByteArrayOutputStream bytes = new ByteArrayOutputStream();
                EntryPaths.copy(in, bytes, MAX_MANIFEST_BYTES, PINS_RESOURCE);
                JsonElement parsed = new JsonParser()
                    .parse(new String(bytes.toByteArray(), StandardCharsets.UTF_8));
                if (!parsed.isJsonObject()) throw new IOException(PINS_RESOURCE + " is not a JSON object");
                pins = NodePins.parse(parsed.getAsJsonObject());
            } catch (JsonParseException bad) {
                throw new IOException(PINS_RESOURCE + " is not valid JSON", bad);
            }
        }
        return pins;
    }

    private static Unavailable noBrain() {
        return new Unavailable(
            Reason.NO_BRAIN,
            "this build carries no brain (it was built without one); install a release jar to run AI players");
    }

    // ---- the brain ----

    private void prepareBrain() throws IOException {
        Manifest m = manifest();
        File dir = brainDir();
        for (File part = dir; part != null; part = part.getParentFile()) {
            if (part.getName()
                .equals("node_modules")) {
                // Node refuses to run TypeScript that lies under a node_modules directory.
                throw new Unavailable(
                    Reason.MISMATCH,
                    "the server directory is inside a node_modules directory (" + dir
                        + "); Node will not run the brain from there");
            }
        }
        File versions = dir.getParentFile();
        String problem = dir.isDirectory() ? treeProblem(dir, m.files) : "not unpacked";
        if (problem != null) {
            if (dir.exists()) log.accept("The brain in " + dir + " was changed (" + problem + "); unpacking it again");
            File tmp = new File(versions, "." + dir.getName() + ".unpacking");
            deleteTree(tmp);
            if (!tmp.mkdirs()) throw new IOException("cannot create " + tmp);
            try {
                unpackBrain(m, tmp);
                deleteTree(dir);
                move(tmp, dir);
            } finally {
                deleteTree(tmp);
            }
            log.accept("Unpacked the brain " + dir.getName() + " (" + m.files.size() + " files) to " + dir);
        }
        removeOthers(versions, dir.getName(), "brain");
    }

    private void unpackBrain(Manifest m, File into) throws IOException {
        MessageDigest md = Hashes.sha256();
        try (InputStream raw = resources.open(BRAIN_RESOURCE)) {
            if (raw == null) throw noBrain();
            DigestInputStream in = new DigestInputStream(raw, md);
            ZipFiles.extractAll(in, into, MAX_BRAIN_BYTES, MAX_BRAIN_ENTRIES);
            // The zip reader stops at the central directory; the hash is of the whole resource.
            byte[] rest = new byte[65536];
            while (in.read(rest) >= 0) {}
        }
        String actual = Hashes.hex(md.digest());
        if (!actual.equals(m.brainSha256)) {
            throw new Unavailable(
                Reason.MISMATCH,
                "the jar is damaged: " + BRAIN_RESOURCE
                    + " has sha256 "
                    + actual
                    + ", its manifest says "
                    + m.brainSha256);
        }
        String problem = treeProblem(into, m.files);
        if (problem != null) {
            throw new Unavailable(
                Reason.MISMATCH,
                "the jar is damaged: " + BRAIN_RESOURCE + " does not hold what its manifest lists: " + problem);
        }
    }

    /**
     * What makes the tree differ from the manifest (a missing, changed or extra file, or anything that is not a
     * plain file), or null when it holds exactly the listed files with the listed content.
     */
    private static String treeProblem(File dir, Map<String, String> files) throws IOException {
        if (!dir.isDirectory()) return dir + " is missing";
        final Path base = dir.toPath();
        final Set<String> seen = new HashSet<>();
        final String[] problem = new String[1];
        Files.walkFileTree(base, new SimpleFileVisitor<Path>() {

            @Override
            public FileVisitResult visitFile(Path file, BasicFileAttributes attrs) throws IOException {
                String name = base.relativize(file)
                    .toString()
                    .replace(File.separatorChar, '/');
                String expected = files.get(name);
                if (expected == null || !attrs.isRegularFile()) {
                    problem[0] = "unexpected " + (attrs.isSymbolicLink() ? "link " : "file ") + name;
                    return FileVisitResult.TERMINATE;
                }
                if (!Hashes.sha256(file.toFile())
                    .equals(expected)) {
                    problem[0] = name + " was changed";
                    return FileVisitResult.TERMINATE;
                }
                seen.add(name);
                return FileVisitResult.CONTINUE;
            }
        });
        if (problem[0] != null) return problem[0];
        for (String name : files.keySet()) {
            if (!seen.contains(name)) return name + " is missing";
        }
        return null;
    }

    // ---- Node ----

    private NodePins.Build build() throws IOException {
        NodePins pins = pins();
        NodePins.Build build = platform == null ? null : pins.platforms.get(platform);
        if (build == null) {
            throw new Unavailable(
                Reason.UNSUPPORTED_PLATFORM,
                "unsupported platform: there is no official Node " + pins.version
                    + " build for "
                    + (platform == null ? Platform.describe() : platform)
                    + ", so no brain can run on this machine");
        }
        return build;
    }

    private File nodeFile() throws IOException {
        File dir = new File(new File(root, "node"), pins().version + "-" + platform);
        return new File(dir, platform.startsWith("win-") ? "node.exe" : "node");
    }

    private void installNode() throws IOException {
        NodePins.Build build = build();
        File node = nodeFile();
        File dir = node.getParentFile();
        if (!node.isFile() || !Hashes.sha256(node)
            .equals(build.binarySha256)) {
            File archive = new File(downloadsDir(), build.archiveName);
            boolean downloaded = !archive.isFile();
            if (downloaded) {
                download(build, archive);
            } else {
                String actual = Hashes.sha256(archive);
                if (!actual.equals(build.archiveSha256)) {
                    throw new Unavailable(
                        Reason.MISMATCH,
                        archive + " is not the official archive (sha256 "
                            + actual
                            + ", expected "
                            + build.archiveSha256
                            + "); replace it with "
                            + build.url
                            + " or delete it so that it is downloaded");
                }
            }
            if (!dir.isDirectory() && !dir.mkdirs()) throw new IOException("cannot create " + dir);
            File tmp = new File(dir, "." + node.getName() + ".unpacking");
            try {
                boolean found;
                if (build.archiveName.endsWith(".zip")) {
                    found = ZipFiles.extractEntry(archive, build.binaryPath, tmp, MAX_NODE_BINARY_BYTES);
                } else {
                    try (InputStream in = new FileInputStream(archive)) {
                        found = TarGz.extractEntry(in, build.binaryPath, tmp, MAX_NODE_BINARY_BYTES);
                    }
                }
                if (!found) {
                    throw new Unavailable(Reason.MISMATCH, archive + " has no " + build.binaryPath);
                }
                String actual = Hashes.sha256(tmp);
                if (!actual.equals(build.binarySha256)) {
                    throw new Unavailable(
                        Reason.MISMATCH,
                        build.binaryPath + " in "
                            + archive
                            + " has sha256 "
                            + actual
                            + ", expected "
                            + build.binarySha256);
                }
                // Not on a POSIX file system there is no such bit, and nothing to set.
                tmp.setExecutable(true, true);
                move(tmp, node);
            } finally {
                Files.deleteIfExists(tmp.toPath());
            }
            if (downloaded) Files.deleteIfExists(archive.toPath());
            log.accept("Installed Node " + pins().version + " for " + platform + " to " + node);
        }
        removeOthers(dir.getParentFile(), dir.getName(), "Node");
    }

    private void download(NodePins.Build build, File archive) throws IOException {
        String url = build.url;
        if (!nodeMirror.isEmpty()) {
            url = nodeMirror.replaceAll("/+$", "") + "/v" + pins().version + "/" + build.archiveName;
        }
        File dir = archive.getParentFile();
        if (!dir.isDirectory() && !dir.mkdirs()) throw new IOException("cannot create " + dir);
        File part = new File(dir, build.archiveName + ".part");
        String hint = "; to install without a download, put " + build.url + " into " + dir;
        log.accept("Downloading Node " + pins().version + " for " + platform + " from " + url);
        MessageDigest md = Hashes.sha256();
        try {
            try (InputStream in = new DigestInputStream(fetcher.open(url), md);
                OutputStream out = new FileOutputStream(part)) {
                EntryPaths.copy(in, out, MAX_NODE_ARCHIVE_BYTES, url);
            } catch (IOException e) {
                throw new Unavailable(Reason.DOWNLOAD, "cannot download " + url + ": " + e.getMessage() + hint, e);
            }
            String actual = Hashes.hex(md.digest());
            if (!actual.equals(build.archiveSha256)) {
                throw new Unavailable(
                    Reason.DOWNLOAD,
                    "what " + url
                        + " sent is not the official archive (sha256 "
                        + actual
                        + ", expected "
                        + build.archiveSha256
                        + ")"
                        + hint);
            }
            move(part, archive);
        } finally {
            Files.deleteIfExists(part.toPath());
        }
    }

    // ---- files ----

    private void removeOthers(File dir, String keep, String what) throws IOException {
        File[] all = dir.listFiles();
        if (all == null) return;
        for (File f : all) {
            if (f.getName()
                .equals(keep)) continue;
            deleteTree(f);
            log.accept("Removed the old " + what + " " + f.getName());
        }
    }

    private static void move(File from, File to) throws IOException {
        try {
            Files.move(
                from.toPath(),
                to.toPath(),
                StandardCopyOption.ATOMIC_MOVE,
                StandardCopyOption.REPLACE_EXISTING);
        } catch (AtomicMoveNotSupportedException e) {
            Files.move(from.toPath(), to.toPath(), StandardCopyOption.REPLACE_EXISTING);
        }
    }

    /** Removes a file or a whole directory; a link is removed, never followed. */
    private static void deleteTree(File file) throws IOException {
        if (!Files.exists(file.toPath(), LinkOption.NOFOLLOW_LINKS)) return;
        Files.walkFileTree(file.toPath(), new SimpleFileVisitor<Path>() {

            @Override
            public FileVisitResult visitFile(Path f, BasicFileAttributes attrs) throws IOException {
                Files.delete(f);
                return FileVisitResult.CONTINUE;
            }

            @Override
            public FileVisitResult postVisitDirectory(Path d, IOException e) throws IOException {
                if (e != null) throw e;
                Files.delete(d);
                return FileVisitResult.CONTINUE;
            }
        });
    }
}
