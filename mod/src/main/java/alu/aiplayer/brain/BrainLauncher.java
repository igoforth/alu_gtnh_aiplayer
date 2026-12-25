package alu.aiplayer.brain;

import java.io.File;
import java.io.IOException;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * Starts brains for the supervisor: the pinned Node on the unpacked brain, both checked against their hashes right
 * before, with a command line and an environment that depend on nothing but this jar and the mod's settings.
 * <p>
 * The command is always {@code node --disable-sigusr1 src/main.ts} in the brain's directory. The environment is
 * built from nothing: what the supervisor sets for the brain, plus the few variables named in {@link #PASSED_ON}
 * taken from the server's own. {@code NODE_OPTIONS} is never among them, and neither is the token.
 */
public final class BrainLauncher implements BrainSupervisor.Launcher {

    /**
     * What a brain gets from the server's own environment: where programs and the home directory are, the locale and
     * time zone, the proxy and certificates it reaches its models through, and the brain's own optional switches.
     */
    static final List<String> PASSED_ON = Arrays.asList(
        "PATH",
        "HOME",
        "USER",
        "LOGNAME",
        "SHELL",
        "LANG",
        "TZ",
        "TMPDIR",
        "HTTPS_PROXY",
        "HTTP_PROXY",
        "NO_PROXY",
        "https_proxy",
        "http_proxy",
        "no_proxy",
        "NODE_USE_ENV_PROXY",
        "NODE_EXTRA_CA_CERTS",
        "AIPLAYER_CLAUDE_CODE_PATH",
        "AIPLAYER_VIEW_CHROME",
        "AIPLAYER_VIEW_TIMEOUT_MS",
        "AIPLAYER_LANGUAGE");

    /** The same on Windows, where names are in any case and programs fail without a few of the system's own. */
    private static final List<String> PASSED_ON_WINDOWS = Arrays.asList(
        "SYSTEMROOT",
        "SYSTEMDRIVE",
        "WINDIR",
        "COMSPEC",
        "PATHEXT",
        "USERPROFILE",
        "USERNAME",
        "HOMEDRIVE",
        "HOMEPATH",
        "APPDATA",
        "LOCALAPPDATA",
        "PROGRAMDATA",
        "TEMP",
        "TMP");

    private final BrainRuntime runtime;
    private final File devBrainDir;
    private final Map<String, String> serverEnvironment;
    private final String proxy;
    private final boolean windows;

    /**
     * @param devBrainDir       a brain's working tree to run in place of the jar's, unchecked; null outside
     *                          development
     * @param serverEnvironment {@code System.getenv()}
     * @param proxy             an HTTP proxy URL the brains are to use instead of whatever the server's environment
     *                          names; null or empty for none
     */
    public BrainLauncher(BrainRuntime runtime, File devBrainDir, Map<String, String> serverEnvironment, String proxy) {
        this.runtime = runtime;
        this.devBrainDir = devBrainDir;
        this.serverEnvironment = serverEnvironment;
        this.proxy = proxy == null ? "" : proxy.trim();
        this.windows = System.getProperty("os.name", "")
            .toLowerCase(Locale.ROOT)
            .startsWith("windows");
    }

    @Override
    public void prepare() throws IOException {
        if (devBrainDir != null) runtime.prepareNode();
        else runtime.prepare();
    }

    @Override
    public BrainSupervisor.Running start(BrainSupervisor.Spec spec, String token) throws IOException {
        File cwd;
        if (devBrainDir != null) {
            cwd = devBrainDir;
            if (!new File(cwd, "src/main.ts").isFile()) {
                throw new IOException("-Daiplayer.dev.brainDir=" + cwd + " is not a brain: it has no src/main.ts");
            }
        } else {
            cwd = runtime.verifyBrain();
        }
        File node = runtime.nodeBinary();
        List<String> command = Arrays.asList(node.getPath(), "--disable-sigusr1", "src/main.ts");
        return BrainProcess.start(command, cwd, environment(serverEnvironment, spec.environment(), proxy, windows), spec.log(), token);
    }

    /** The whole environment of a brain: {@code own} as given, and from {@code server} only what is passed on. */
    static Map<String, String> environment(Map<String, String> server, Map<String, String> own, String proxy,
        boolean windows) {
        Map<String, String> env = new LinkedHashMap<>();
        for (Map.Entry<String, String> e : server.entrySet()) {
            String name = e.getKey();
            if (e.getValue() == null) continue;
            boolean pass = PASSED_ON.contains(name) || name.startsWith("LC_");
            if (windows) {
                String upper = name.toUpperCase(Locale.ROOT);
                pass = pass || PASSED_ON.contains(upper) || PASSED_ON_WINDOWS.contains(upper);
            }
            if (pass) env.put(name, e.getValue());
        }
        if (proxy != null && !proxy.isEmpty()) {
            env.remove("https_proxy");
            env.remove("http_proxy");
            env.put("HTTPS_PROXY", proxy);
            env.put("HTTP_PROXY", proxy);
            // Node only heeds the two above when told to.
            env.put("NODE_USE_ENV_PROXY", "1");
            if (!env.containsKey("NO_PROXY") && !env.containsKey("no_proxy")) {
                env.put("NO_PROXY", "localhost,127.0.0.1,::1");
            }
        }
        env.putAll(own);
        return env;
    }
}
