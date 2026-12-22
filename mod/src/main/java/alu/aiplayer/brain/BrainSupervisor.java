package alu.aiplayer.brain;

import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ScheduledThreadPoolExecutor;
import java.util.concurrent.TimeUnit;

import com.google.gson.GsonBuilder;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;

import alu.aiplayer.util.AtomicFile;

/**
 * Keeps the brains running: the processes the mod starts itself, one for each bot it is the body of. This class
 * decides when one is started, started again or given up; {@link Launcher} is what actually starts it.
 * <p>
 * Threads. Everything that touches a file or a process runs on one worker thread ({@code aiplayer-brains}), and
 * each running brain has one thread of its own that does nothing but wait for it to end. The public methods only
 * change what is wanted, in memory and under a lock held for an instant, and hand the rest to the worker; they are
 * safe to call from the server thread and never wait for a file, a download or a process.
 * <p>
 * Under the server's {@code aiplayer} directory:
 *
 * <pre>
 * runtime/            the unpacked brain and Node ({@link BrainRuntime})
 * bots/leader/        the leader's data directory
 * shared/             what the squad shares
 * packdata/           where the brains look for packdata
 * logs/&lt;id&gt;.log       what each brain prints
 * squad-state.json    which brains were running, so that they are started again after a server restart
 * </pre>
 */
public final class BrainSupervisor {

    /** The identity of the leader's brain. */
    public static final String LEADER = "leader";
    /** How long a brain that was asked to stop has before it is ended without asking. Its own limit is 8 s. */
    public static final long STOP_GRACE_MS = 10_000L;

    public enum State {

        STOPPED("stopped"),
        /** Being started, or started and not yet connected. */
        STARTING("starting"),
        /** Connected: it has told the mod it is ready. */
        RUNNING("running"),
        /** It ended by itself and will be started again after a wait. */
        RESTARTING("restarting"),
        /** Asked to stop and not yet gone. */
        STOPPING("stopping"),
        /** Given up; it stays so until someone starts it by hand. */
        FAILED("failed");

        /** The state's name in the protocol and in messages. */
        public final String id;

        State(String id) {
            this.id = id;
        }
    }

    /** A started brain, as much of it as the supervisor needs. */
    public interface Running {

        /** Blocks until the process has ended; its exit code. */
        int waitFor() throws InterruptedException;

        /** Waits that long at most; whether the process has ended. */
        boolean waitFor(long millis) throws InterruptedException;

        boolean alive();

        /** Asks the brain to stop, by ending its standard input. */
        void closeInput();

        /** Ends the process without asking. */
        void kill();
    }

    /** What one start of a brain is given. */
    public static final class Spec {

        public final String id;
        public final boolean leader;
        public final File dataDir;
        public final File log;
        /** The variables the supervisor sets for the brain; absolute paths, nothing secret. */
        public final Map<String, String> environment;

        Spec(String id, boolean leader, File dataDir, File log, Map<String, String> environment) {
            this.id = id;
            this.leader = leader;
            this.dataDir = dataDir;
            this.log = log;
            this.environment = Collections.unmodifiableMap(environment);
        }
    }

    /** Starts brain processes. Called on the worker thread only. */
    public interface Launcher {

        /** Puts on disk what a brain is made of. Called before the first start, while no brain runs. */
        void prepare() throws IOException;

        /** Starts one brain and gives it its token. */
        Running start(Spec spec, String token) throws IOException;
    }

    /** The one thread all file and process work runs on. */
    public interface Worker {

        void run(Runnable task);

        void later(long delayMillis, Runnable task);

        /** No new work; what is queued still runs. */
        void shutdown();
    }

    /** What the supervisor needs from the mod around it. Every method may be called from any thread. */
    public interface Host {

        /** A bridge token for one brain process, valid until revoked. */
        String issueToken(boolean leader, String identity);

        void revokeToken(String token);

        /** Where a brain on this machine reaches the bridge. The port is 0 while the bridge does not listen. */
        String bridgeHost();

        int bridgePort();

        void info(String line);

        void warn(String line);
    }

    public static final class Settings {

        /** The server's {@code aiplayer} directory. */
        public File home;
        /** Where the leader's panel listens. */
        public String panelHost = "127.0.0.1";
        public int panelPort = 28765;
        /** Development: start no brain at all. */
        public boolean noBrains;
        /** Development: the working tree brains are run from, only to say so in the log. */
        public File devBrainDir;
        public Backoff.Clock clock = System::currentTimeMillis;
    }

    private final class Child {

        final String id;
        final boolean leader;
        final Backoff backoff;
        State state = State.STOPPED;
        /** Whether it is to be running. False once someone stopped it or it was given up. */
        boolean wanted;
        /** Start it again as soon as the stop that is under way is done. */
        boolean restartAsked;
        /** Counts the starts that were scheduled, so that one scheduled earlier knows it is out of date. */
        int attempt;
        Running running;
        String token;
        long startedAt;
        int starts;
        /** The bot's name and the panel's address, as the brain reported them. */
        String botName;
        String panelHost;
        int panelPort = -1;
        String error;

        Child(String id) {
            this.id = id;
            this.leader = id.equals(LEADER);
            this.backoff = new Backoff(settings.clock);
        }

        String label() {
            return leader ? "the leader's brain" : "the brain of " + id;
        }
    }

    private final Object lock = new Object();
    private final Settings settings;
    private final Launcher launcher;
    private final Worker worker;
    private final Host host;
    private final File home;
    private final File stateFile;
    private final Map<String, Child> children = new LinkedHashMap<>();
    private final Child leader;
    private boolean prepared;
    private boolean started;
    private boolean shuttingDown;
    private boolean saidNoBrains;
    private Thread hook;

    public BrainSupervisor(Settings settings, Launcher launcher, Worker worker, Host host) {
        this.settings = settings;
        this.launcher = launcher;
        this.worker = worker;
        this.host = host;
        this.home = settings.home.getAbsoluteFile();
        this.stateFile = new File(home, "squad-state.json");
        this.leader = new Child(LEADER);
        children.put(LEADER, leader);
    }

    /** The worker of a real server: one daemon thread named {@code aiplayer-brains}. */
    public static Worker worker() {
        final ScheduledThreadPoolExecutor pool = new ScheduledThreadPoolExecutor(1, r -> {
            Thread t = new Thread(r, "aiplayer-brains");
            t.setDaemon(true);
            return t;
        });
        return new Worker() {

            @Override
            public void run(Runnable task) {
                pool.execute(task);
            }

            @Override
            public void later(long delayMillis, Runnable task) {
                pool.schedule(task, delayMillis, TimeUnit.MILLISECONDS);
            }

            @Override
            public void shutdown() {
                pool.shutdown();
            }
        };
    }

    // ---- the server's life ----------------------------------------------------------------------------------

    /**
     * The server has started. Gets the runtime ready in the background, so that the first start does not wait for
     * a download, and starts the leader's brain when it was running before the server stopped.
     */
    public void start() {
        boolean resume;
        synchronized (lock) {
            if (started) return;
            started = true;
            resume = readState();
        }
        if (settings.devBrainDir != null) {
            host.warn("==================================================================================");
            host.warn("DEVELOPMENT: brains run from the working tree " + settings.devBrainDir);
            host.warn("(-Daiplayer.dev.brainDir). Nothing in it is checked. Never use this on a real server.");
            host.warn("==================================================================================");
        }
        if (settings.noBrains) {
            host.warn("==================================================================================");
            host.warn("DEVELOPMENT: no brain is started (-Daiplayer.dev.noBrains=true).");
            host.warn("==================================================================================");
            return;
        }
        hook = new Thread(this::reap, "aiplayer-brains-exit");
        try {
            Runtime.getRuntime()
                .addShutdownHook(hook);
        } catch (IllegalStateException e) {
            // The JVM is already going down; nothing will be started.
        }
        submit(this::prepare);
        if (resume) ensureLeader();
    }

    /**
     * Makes sure the leader's brain is running or on its way. Called when a person joins; leaving never stops it.
     */
    public void ensureLeader() {
        synchronized (lock) {
            if (!usable()) return;
            if (leader.state == State.STOPPED || leader.state == State.FAILED) begin(leader);
            else if (leader.state == State.STOPPING) leader.restartAsked = true;
        }
    }

    /**
     * The server is stopping: every brain is asked to stop, and one that has not gone after
     * {@link #STOP_GRACE_MS} is ended. Returns at once; what was running is still remembered as running, so that
     * the next server start brings it back.
     */
    public void shutdown() {
        synchronized (lock) {
            if (shuttingDown) return;
            shuttingDown = true;
        }
        for (Running r : runningNow()) r.closeInput();
        Thread t = new Thread(() -> {
            reap();
            if (hook != null) {
                try {
                    Runtime.getRuntime()
                        .removeShutdownHook(hook);
                } catch (IllegalStateException ignored) {
                    // The JVM is exiting and runs the hook itself.
                }
            }
            worker.shutdown();
        }, "aiplayer-brains-stop");
        t.setDaemon(true);
        t.start();
    }

    /**
     * Sees every brain off: asks, waits {@link #STOP_GRACE_MS} in all, ends what is left. Also the JVM's shutdown
     * hook, because a dedicated server ends in {@code System.exit}, which waits for no thread but a hook.
     */
    private void reap() {
        synchronized (lock) {
            shuttingDown = true;
        }
        List<Running> all = runningNow();
        for (Running r : all) r.closeInput();
        long deadline = System.currentTimeMillis() + STOP_GRACE_MS;
        for (Running r : all) {
            try {
                r.waitFor(Math.max(1, deadline - System.currentTimeMillis()));
            } catch (InterruptedException e) {
                break;
            }
        }
        for (Running r : all) {
            if (r.alive()) r.kill();
        }
    }

    private List<Running> runningNow() {
        List<Running> all = new ArrayList<>();
        synchronized (lock) {
            for (Child c : children.values()) if (c.running != null) all.add(c.running);
        }
        return all;
    }

    // ---- by hand ----------------------------------------------------------------------------------------------

    /**
     * Starts a brain now, also one that was given up or is waiting to be started again.
     *
     * @return what happened, for whoever asked
     */
    public String startNow(String id) {
        synchronized (lock) {
            Child c = children.get(id);
            if (c == null) return "No brain " + id + ".";
            if (settings.noBrains) return "No brain is started: -Daiplayer.dev.noBrains=true.";
            if (shuttingDown || !started) return "The server is not running.";
            switch (c.state) {
                case STOPPED:
                case FAILED:
                case RESTARTING:
                    begin(c);
                    return "Starting " + c.label() + ".";
                case STOPPING:
                    c.restartAsked = true;
                    return capital(c.label()) + " is stopping and will be started again.";
                default:
                    return capital(c.label()) + " is already " + c.state.id + ".";
            }
        }
    }

    /** Stops a brain and starts it again. */
    public String restart(String id) {
        synchronized (lock) {
            Child c = children.get(id);
            if (c == null) return "No brain " + id + ".";
            if (shuttingDown) return "The server is stopping.";
            if (c.state == State.STARTING || c.state == State.RUNNING) {
                askToStop(c);
                c.restartAsked = true;
                return "Restarting " + c.label() + ".";
            }
        }
        return startNow(id);
    }

    /** Stops a brain until someone starts it again; a person joining starts the leader's. */
    public String stopNow(String id) {
        synchronized (lock) {
            Child c = children.get(id);
            if (c == null) return "No brain " + id + ".";
            if (shuttingDown) return "The server is stopping.";
            if (c.state == State.STOPPED || c.state == State.FAILED) return capital(c.label()) + " is not running.";
            askToStop(c);
            return "Stopping " + c.label() + ".";
        }
    }

    /** One line for each brain, and one for what they run on. */
    public List<String> status() {
        List<String> lines = new ArrayList<>();
        long now = settings.clock.millis();
        synchronized (lock) {
            for (Child c : children.values()) {
                StringBuilder s = new StringBuilder(c.id).append(": ")
                    .append(c.state.id);
                if (c.running != null) s.append(" for ")
                    .append((now - c.startedAt) / 1000)
                    .append(" s");
                if (c.starts > 1) s.append(", started ")
                    .append(c.starts)
                    .append(" times");
                if (c.botName != null) s.append(", bot ")
                    .append(c.botName);
                if (c.panelPort >= 0) s.append(", panel ")
                    .append(url(c.panelHost, c.panelPort));
                if (c.error != null) s.append(" (")
                    .append(c.error)
                    .append(")");
                s.append(", log ")
                    .append(logFile(c.id));
                lines.add(s.toString());
            }
        }
        if (settings.noBrains) lines.add("No brain is started: -Daiplayer.dev.noBrains=true.");
        if (settings.devBrainDir != null) lines.add("Brains run from the working tree " + settings.devBrainDir + ".");
        return lines;
    }

    // ---- what the brains tell ---------------------------------------------------------------------------------

    /**
     * A brain says it is connected, and where its panel listens ({@code brain.ready}). It says so after every
     * handshake, so also after it lost the connection and found it again.
     */
    public void ready(String id, String botName, String panelHost, int panelPort) {
        String line = null;
        synchronized (lock) {
            Child c = children.get(id);
            if (c == null || c.running == null) return;
            boolean moved = !panelHost.equals(c.panelHost) || panelPort != c.panelPort;
            c.botName = botName;
            c.panelHost = panelHost;
            c.panelPort = panelPort;
            if (c.state == State.STARTING) become(c, State.RUNNING, null);
            if (c.leader && moved) {
                // Where the password is, not the password: this goes to a log others can read.
                line = "AI player panel: " + url(panelHost, panelPort)
                    + " (password: panel.password in "
                    + new File(dataDir(c.id), "config.json")
                    + ")";
            }
        }
        if (line != null) host.info(line);
    }

    /** Where the leader's panel listens, or null while its brain has not said. */
    public String panelUrl() {
        synchronized (lock) {
            return leader.panelPort < 0 ? null : url(leader.panelHost, leader.panelPort);
        }
    }

    /** The leader's settings file, which holds the panel's password. */
    public File leaderConfigFile() {
        return new File(dataDir(LEADER), "config.json");
    }

    public State state(String id) {
        synchronized (lock) {
            Child c = children.get(id);
            return c == null ? null : c.state;
        }
    }

    // ---- starting and ending ----------------------------------------------------------------------------------

    private boolean usable() {
        if (settings.noBrains) {
            if (!saidNoBrains) host.warn("No brain is started: -Daiplayer.dev.noBrains=true.");
            saidNoBrains = true;
            return false;
        }
        return started && !shuttingDown;
    }

    /** Under the lock: from now on this brain is to run, and its start is on the worker's list. */
    private void begin(Child c) {
        c.wanted = true;
        c.restartAsked = false;
        c.error = null;
        c.backoff.reset();
        become(c, State.STARTING, null);
        schedule(c, 0);
        saveState();
    }

    private void schedule(final Child c, long delayMillis) {
        final int attempt = ++c.attempt;
        Runnable task = guarded(() -> launch(c, attempt));
        if (delayMillis <= 0) worker.run(task);
        else worker.later(delayMillis, task);
    }

    /** Under the lock: ask a brain to stop; it is ended when it has not gone in time. */
    private void askToStop(final Child c) {
        c.wanted = false;
        c.restartAsked = false;
        if (c.running == null) {
            // Nothing runs: it was waiting for its start, which now finds it unwanted.
            c.attempt++;
            become(c, State.STOPPED, null);
            saveState();
            return;
        }
        become(c, State.STOPPING, null);
        stop(c, c.running);
        saveState();
    }

    /** Asks a process to stop now and ends it when it is still there after {@link #STOP_GRACE_MS}. */
    private void stop(final Child c, final Running r) {
        worker.run(guarded(r::closeInput));
        worker.later(STOP_GRACE_MS, guarded(() -> {
            if (!r.alive()) return;
            host.warn(capital(c.label()) + " did not stop when asked; ending it");
            r.kill();
        }));
    }

    private void prepare() {
        synchronized (lock) {
            if (prepared || shuttingDown) return;
        }
        try {
            launcher.prepare();
            synchronized (lock) {
                prepared = true;
            }
        } catch (IOException e) {
            // Said again, with what follows from it, when a brain is to be started.
            host.warn("The brains cannot be made ready yet: " + e.getMessage());
        }
    }

    /** On the worker: one start of one brain. */
    private void launch(final Child c, int attempt) {
        final Spec spec;
        boolean prepare;
        synchronized (lock) {
            if (c.attempt != attempt || shuttingDown || !c.wanted || c.running != null) return;
            prepare = !prepared;
            c.backoff.started();
        }
        String token = null;
        final Running running;
        try {
            if (prepare) {
                launcher.prepare();
                synchronized (lock) {
                    prepared = true;
                }
            }
            spec = spec(c);
            for (File dir : new File[] { spec.dataDir, new File(home, "shared"), new File(home, "packdata"),
                spec.log.getParentFile() }) {
                if (!dir.isDirectory() && !dir.mkdirs()) throw new IOException("cannot create " + dir);
            }
            token = host.issueToken(c.leader, c.id);
            running = launcher.start(spec, token);
        } catch (IOException | RuntimeException e) {
            if (token != null) host.revokeToken(token);
            boolean never = e instanceof BrainRuntime.Unavailable
                && (((BrainRuntime.Unavailable) e).reason == BrainRuntime.Reason.NO_BRAIN
                    || ((BrainRuntime.Unavailable) e).reason == BrainRuntime.Reason.UNSUPPORTED_PLATFORM);
            synchronized (lock) {
                // What is on disk is not what it should be; with nothing running it may be put right again.
                if (e instanceof BrainRuntime.Unavailable && runningCount() == 0) prepared = false;
                ended(c, String.valueOf(e.getMessage()), never, "cannot start " + c.label() + ": " + e.getMessage());
            }
            return;
        }
        synchronized (lock) {
            boolean stopAtOnce;
            c.running = running;
            c.token = token;
            c.startedAt = settings.clock.millis();
            c.starts++;
            c.backoff.started();
            // Someone stopped it, or the server began to stop, while it was being started.
            stopAtOnce = !shuttingDown && !c.wanted;
            if (stopAtOnce) {
                become(c, State.STOPPING, null);
                stop(c, running);
            } else if (c.state != State.STARTING) {
                become(c, State.STARTING, null);
            }
        }
        host.info("Started " + c.label() + "; it writes to " + spec.log);
        Thread watcher = new Thread(() -> {
            int code;
            try {
                code = running.waitFor();
            } catch (InterruptedException e) {
                return;
            }
            final int exit = code;
            try {
                worker.run(guarded(() -> exited(c, running, exit)));
            } catch (RuntimeException e) {
                // The worker has shut down with the server; only the token is left to take back.
                exited(c, running, exit);
            }
        }, "aiplayer-brain-" + c.id);
        watcher.setDaemon(true);
        watcher.start();
        boolean late;
        synchronized (lock) {
            late = shuttingDown;
        }
        // The server began to stop meanwhile, and whoever sees the brains off may not have seen this one.
        if (late) running.closeInput();
    }

    /** On the worker: a brain's process has ended. */
    private void exited(Child c, Running running, int code) {
        String token;
        synchronized (lock) {
            if (c.running != running) return;
            token = c.token;
            c.running = null;
            c.token = null;
            c.panelHost = null;
            c.panelPort = -1;
            long ran = (settings.clock.millis() - c.startedAt) / 1000;
            if (shuttingDown) {
                c.state = State.STOPPED;
            } else if (!c.wanted) {
                become(c, State.STOPPED, null);
                host.info(capital(c.label()) + " has stopped");
                if (c.restartAsked) begin(c);
                else saveState();
            } else if (code == 78) {
                // The brain's own word for "I cannot run as I was set up": another start would end the same way.
                ended(
                    c,
                    "it refused to start as it was set up (exit code 78)",
                    true,
                    capital(c.label()) + " refused to start as it was set up (exit code 78); see " + logFile(c.id));
            } else {
                ended(
                    c,
                    "it ended by itself (exit code " + code + ")",
                    false,
                    capital(c.label()) + " ended by itself after "
                        + ran
                        + " s (exit code "
                        + code
                        + "); see "
                        + logFile(c.id));
            }
        }
        if (token != null) host.revokeToken(token);
    }

    /**
     * Under the lock: a brain that should be running is not, because it ended or could not be started. It is
     * started again after a wait, unless that is pointless ({@code never}).
     */
    private void ended(Child c, String error, boolean never, String line) {
        if (shuttingDown) return;
        c.error = error;
        if (!c.wanted) {
            become(c, State.STOPPED, null);
            return;
        }
        long delay = c.backoff.failed();
        if (never || giveUp(c)) {
            c.wanted = false;
            become(c, State.FAILED, error);
            host.warn(line + "; it is not started again until someone asks (/aiplayer brain start " + c.id + ")");
            saveState();
            return;
        }
        become(c, State.RESTARTING, error);
        host.warn(line + "; starting it again in " + delay / 1000 + " s");
        schedule(c, delay);
    }

    /** Whether a brain that keeps ending is given up. Never the leader's: without it there is no AI player at all. */
    private boolean giveUp(Child c) {
        return false;
    }

    private void become(Child c, State state, String reason) {
        c.state = state;
    }

    private int runningCount() {
        int n = 0;
        for (Child c : children.values()) if (c.running != null) n++;
        return n;
    }

    // ---- what a brain is given --------------------------------------------------------------------------------

    private File dataDir(String id) {
        return new File(new File(home, "bots"), id);
    }

    private File logFile(String id) {
        return new File(new File(home, "logs"), id + ".log");
    }

    private Spec spec(Child c) throws IOException {
        int port = host.bridgePort();
        if (port <= 0) throw new IOException("the Bridge is not listening, so a brain would have nothing to connect to");
        File data = dataDir(c.id);
        Map<String, String> env = new LinkedHashMap<>();
        env.put("AIPLAYER_MANAGED", "1");
        env.put("AIPLAYER_IDENTITY", c.id);
        env.put("AIPLAYER_DATA_DIR", data.getPath());
        env.put("AIPLAYER_SQUAD_DIR", new File(home, "shared").getPath());
        env.put("AIPLAYER_SQUAD_ROLE", c.leader ? "leader" : "member");
        env.put("AIPLAYER_PACKDATA", new File(home, "packdata").getPath());
        env.put("AIPLAYER_RUNTIME_DIR", new File(home, "runtime").getPath());
        env.put("AIPLAYER_BRIDGE_HOST", host.bridgeHost());
        env.put("AIPLAYER_BRIDGE_PORT", Integer.toString(port));
        env.put("AIPLAYER_PANEL_HOST", c.leader ? settings.panelHost : "127.0.0.1");
        // A bot the leader called in takes whatever port is free; its panel is reached through the leader's.
        env.put("AIPLAYER_PANEL_PORT", c.leader ? Integer.toString(settings.panelPort) : "0");
        if (!c.leader) env.put("AIPLAYER_SEED_FROM", dataDir(LEADER).getPath());
        return new Spec(c.id, c.leader, data, logFile(c.id), env);
    }

    // ---- what is remembered across a server restart -----------------------------------------------------------

    /** Whether the leader's brain was running when the server last stopped. */
    private boolean readState() {
        try {
            if (!stateFile.isFile()) return false;
            JsonElement e = new JsonParser()
                .parse(new String(Files.readAllBytes(stateFile.toPath()), StandardCharsets.UTF_8));
            if (!e.isJsonObject()) return false;
            JsonElement l = e.getAsJsonObject()
                .get("leader");
            return l != null && l.isJsonPrimitive() && l.getAsBoolean();
        } catch (IOException | RuntimeException e) {
            host.warn("Cannot read " + stateFile + " (" + e + "); no brain is started until a person joins");
            return false;
        }
    }

    /** Under the lock: have the worker write down what is wanted now. */
    private void saveState() {
        worker.run(guarded(() -> {
            JsonObject o = new JsonObject();
            synchronized (lock) {
                if (shuttingDown) return;
                o.addProperty("leader", leader.wanted || leader.restartAsked);
            }
            String text = new GsonBuilder().setPrettyPrinting()
                .create()
                .toJson(o);
            try {
                AtomicFile.write(stateFile, (text + "\n").getBytes(StandardCharsets.UTF_8), false);
            } catch (IOException e) {
                host.warn("Cannot write " + stateFile + ": " + e);
            }
        }));
    }

    // ---- small things -----------------------------------------------------------------------------------------

    private void submit(Runnable task) {
        worker.run(guarded(task));
    }

    /** A task that failing does not take the worker thread, or the tasks after it, with it. */
    private Runnable guarded(final Runnable task) {
        return () -> {
            try {
                task.run();
            } catch (Throwable t) {
                host.warn("The brain supervisor failed at a step: " + t);
            }
        };
    }

    private static String url(String host, int port) {
        return "http://" + (host.indexOf(':') >= 0 ? "[" + host + "]" : host) + ":" + port + "/";
    }

    private static String capital(String s) {
        return Character.toUpperCase(s.charAt(0)) + s.substring(1);
    }
}
