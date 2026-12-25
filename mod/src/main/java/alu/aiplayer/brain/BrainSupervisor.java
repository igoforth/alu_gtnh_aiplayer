package alu.aiplayer.brain;

import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ScheduledThreadPoolExecutor;
import java.util.concurrent.TimeUnit;

import com.google.gson.GsonBuilder;
import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.google.gson.JsonPrimitive;

import alu.aiplayer.util.AtomicFile;

/**
 * Keeps the brains running: the processes the mod starts itself, one for each bot it is the body of. This class
 * decides when one is started, started again or given up; {@link Launcher} is what actually starts it.
 * <p>
 * There is the leader's brain, and those of the bots the leader calls in ({@link Identities}). Of the latter at
 * most {@link #MAX_SUBORDINATES} have a process at any moment: {@link #reserve} is the one place a slot is given
 * out, and no process is started without one.
 * <p>
 * Threads. Everything that touches a file or a process runs on one worker thread ({@code aiplayer-brains}), and
 * each running brain has one thread of its own that does nothing but wait for it to end. The public methods only
 * change what is wanted, in memory and under a lock held for an instant, and hand the rest to the worker; they are
 * safe to call from the server thread and never wait for a file, a download or a process.
 * <p>
 * Under the server's {@code aiplayer} directory:
 *
 * <pre>
 * runtime/            the unpacked brain and Node ({@link BrainRuntime}); runtime/addons/ is the brains' own
 * packdata/           where the brains look for packdata, and put what they download of it
 * bots/leader/        the leader's data directory
 * bots/&lt;id&gt;/          one for each bot the leader can call in, with its identity.json
 * shared/             what the squad shares
 * logs/&lt;id&gt;.log       what each brain prints
 * squad-state.json    which brains were running, so that they are started again after a server restart: the
 *                     leader's with the server, the others once the leader's is started
 * </pre>
 */
public final class BrainSupervisor {

    /** The identity of the leader's brain. */
    public static final String LEADER = "leader";
    /**
     * The most bots the leader can have called in at once, each with a process of its own. A setting can lower it
     * and nothing can raise it.
     */
    public static final int MAX_SUBORDINATES = 6;
    /** A called-in bot's brain that ends this many times in a row without having run a minute is given up. */
    public static final int FAST_FAILURES_BEFORE_GIVING_UP = 5;
    /** How long a brain that was asked to stop has before it is ended without asking. Its own limit is 8 s. */
    public static final long STOP_GRACE_MS = 10_000L;

    public enum State {

        STOPPED("stopped"),
        /**
         * Being started, or started and not yet connected. However long that takes (a first start downloads its
         * data), it is never taken for a failure: only the process ending is.
         */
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

        /** A called-in bot's brain changed state: the data of the event {@code squad.changed}. */
        void changed(JsonObject data);

        /** Takes the bot of that name out of the game, if it is in it. Runs on the server thread, now or soon. */
        void despawn(String botName);

        /**
         * Whether a new bot may take that name: throws {@link Refused} when a person has played under it or
         * another bot has it. Called on the server thread.
         */
        void checkNewName(String name);

        /** Whether the bot of that name is in the game; null when there is no such bot. On the server thread. */
        Boolean botOnline(String name);
    }

    public static final class Settings {

        /** The server's {@code aiplayer} directory. */
        public File home;
        /** Where the leader's panel listens. */
        public String panelHost = "127.0.0.1";
        public int panelPort = 28765;
        /** The admin's own limit on called-in bots; counts only when lower than {@link #MAX_SUBORDINATES}. */
        public int maxSubordinates = MAX_SUBORDINATES;
        /** The GTNH pack version the server runs (2.9.3), told to the brains; null when it is not known. */
        public String packVersion;
        /**
         * Which world the server has loaded, told to the brains: the id kept inside the save and the save's name;
         * null when not known.
         */
        public String worldId;
        public String worldName;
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

        /** Whether it takes up one of the places for called-in bots: it has a process, or is to get one. */
        boolean holdsSlot() {
            return !leader && state != State.STOPPED && state != State.FAILED;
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
    private final Identities identities;
    /** The called-in bots that were running when the server last stopped and have not been started again yet. */
    private final Set<String> toRestore = new LinkedHashSet<>();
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
        this.identities = new Identities(new File(home, "bots"));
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
            for (String problem : identities.load()) host.warn("Not a usable identity: " + problem);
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
        else host.info(
            "The AI player's brain and its panel start when the first player joins, or now with: aiplayer brain start");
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
            Child c = known(id);
            if (c == null) return "No brain " + id + ".";
            if (settings.noBrains) return "No brain is started: -Daiplayer.dev.noBrains=true.";
            if (shuttingDown || !started) return "The server is not running.";
            switch (c.state) {
                case STOPPED:
                case FAILED:
                case RESTARTING:
                    if (!c.leader && !c.holdsSlot()) {
                        try {
                            reserve(id);
                        } catch (Refused e) {
                            return e.getMessage();
                        }
                    } else {
                        begin(c);
                    }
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
            Child c = known(id);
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
        String bot;
        String label;
        synchronized (lock) {
            Child c = known(id);
            if (c == null) return "No brain " + id + ".";
            if (shuttingDown) return "The server is stopping.";
            if (c.state == State.STOPPED || c.state == State.FAILED) return capital(c.label()) + " is not running.";
            askToStop(c);
            bot = c.leader ? null : botName(c);
            label = c.label();
        }
        if (bot != null) host.despawn(bot);
        return "Stopping " + label + ".";
    }

    /** One line for each brain, and one for what they run on. */
    public List<String> status() {
        List<String> lines = new ArrayList<>();
        long now = settings.clock.millis();
        synchronized (lock) {
            for (Child c : children.values()) {
                StringBuilder s = new StringBuilder(c.id).append(": ")
                    .append(c.state.id);
                // A brain may take minutes before it connects: the first time it downloads what it needs.
                if (c.state == State.STARTING && c.running != null) s.append(" (not connected yet)");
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
        int stored = identities.size();
        if (stored > 0) {
            int held;
            synchronized (lock) {
                held = held();
            }
            lines.add(stored + " called-in bot(s) stored, " + held + " of at most " + maxSubordinates() + " running.");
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
            if (!c.leader) {
                // It is up, so it has taken over what was pending; and its bot is called what it says.
                if (identities.confirmed(id, botName) != null) saveIdentity(id);
            }
            if (c.state == State.STARTING) {
                // Why it ended before is in the log; a brain that is up again has nothing wrong with it.
                c.error = null;
                become(c, State.RUNNING, null);
            }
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

    /**
     * Where the leader's panel is reached from this machine, unresolved, or null while its brain has not said. A
     * panel that listens on every address is reached on this machine's own.
     */
    public java.net.InetSocketAddress panelAddress() {
        synchronized (lock) {
            if (leader.panelPort < 0) return null;
            String host = leader.panelHost;
            boolean every = host.equals("0.0.0.0") || host.equals("::") || host.equals("[::]");
            return java.net.InetSocketAddress.createUnresolved(every ? "127.0.0.1" : host, leader.panelPort);
        }
    }

    /** The bridge token the leader's brain was started with, or null while it is not running. */
    public String leaderToken() {
        synchronized (lock) {
            return leader.token;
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

    // ---- the squad: what the leader's brain asks for ------------------------------------------------------------
    // Called on the server thread, by the bridge's handlers.

    /** How many bots the leader may have called in at once. */
    public int maxSubordinates() {
        return Math.max(0, Math.min(MAX_SUBORDINATES, settings.maxSubordinates));
    }

    /**
     * Gives the identity one of the places for called-in bots and has its brain started. This is the only way a
     * called-in bot's process comes to be, so the count can never pass {@link #MAX_SUBORDINATES}.
     *
     * @throws Refused {@code not_found} when there is no such identity, {@code denied} when every place is taken
     *                 or no brain can be started here, {@code busy} while the brains are still being made ready
     */
    public void reserve(String id) {
        synchronized (lock) {
            if (identities.find(id) == null) throw new Refused("not_found", "There is no squad member with the id " + id + "; squad.list shows the ones there are.");
            Child c = known(id);
            if (c.holdsSlot()) return;
            checkPlace();
            toRestore.remove(id);
            begin(c);
        }
    }

    /** Under the lock: throws unless one more called-in bot's brain can be started now. */
    private void checkPlace() {
        if (settings.noBrains) {
            throw new Refused(
                "denied",
                "This server starts no brains at all (it runs with -Daiplayer.dev.noBrains=true), so no squad member "
                    + "can be started.");
        }
        if (!started || shuttingDown) {
            throw new Refused("denied", "The game server is stopping, so no squad member can be started now.");
        }
        int max = maxSubordinates();
        if (max == 0) {
            throw new Refused(
                "denied",
                "This server allows no squad members (maxSubordinates is 0 in its aiplayer.json); only its admin can "
                    + "change that.");
        }
        if (held() >= max) {
            throw new Refused(
                "denied",
                held() + " of at most "
                    + max
                    + " squad members are running; one has to be sent out before another can start.");
        }
        if (!prepared) {
            throw new Refused(
                "busy",
                "The game server is still getting the brain program ready; try again in a moment.");
        }
    }

    /** {@code squad.list}: every stored identity with the state of its brain. */
    public JsonObject squadList() {
        JsonObject o = new JsonObject();
        JsonArray list = new JsonArray();
        synchronized (lock) {
            o.addProperty("max", maxSubordinates());
            o.addProperty("running", held());
            for (Identities.Identity i : identities.list()) {
                Child c = children.get(i.id);
                JsonObject e = new JsonObject();
                e.addProperty("id", i.id);
                e.addProperty("name", i.name);
                if (!i.job.isEmpty()) e.addProperty("job", i.job);
                if (!i.style.isEmpty()) e.addProperty("style", i.style);
                if (!i.skin.isEmpty()) e.addProperty("skin", i.skin);
                e.addProperty("state", (c == null ? State.STOPPED : c.state).id);
                e.addProperty("createdAt", i.createdAt);
                if (i.lastStartedAt > 0) e.addProperty("lastStartedAt", i.lastStartedAt);
                Boolean online = host.botOnline(c == null ? i.name : botName(c));
                if (online != null) e.addProperty("botOnline", online);
                if (c != null && c.error != null && (c.state == State.FAILED || c.state == State.RESTARTING)) {
                    e.addProperty("error", c.error);
                }
                list.add(e);
            }
        }
        o.add("identities", list);
        return o;
    }

    /**
     * {@code squad.start} with an id: starts that bot's brain. The fields given (null: not given) are stored first
     * and reach the brain at its next start. One that is on its way, running or stopping is left as it is; the
     * answer says which.
     */
    public JsonObject squadStart(String id, String job, String style, String skin) {
        synchronized (lock) {
            if (!Identities.validId(id) || identities.find(id) == null) {
                throw new Refused("not_found", "There is no squad member with the id " + id + "; squad.list shows the ones there are.");
            }
            if (job != null || style != null || skin != null) {
                identities.change(id, job, style, skin);
                saveIdentity(id);
            }
            reserve(id);
            return brief(children.get(id));
        }
    }

    /** {@code squad.start} with create: a new identity, and its brain started. */
    public JsonObject squadCreate(String name, String job, String style, String skin) {
        synchronized (lock) {
            if (!Identities.validName(name)) {
                throw new IllegalArgumentException(
                    "A bot's name has 1 to 16 characters and no space, slash or format sign in it.");
            }
            Identities.checked("job", job);
            Identities.checked("style", style);
            Identities.checked("skin", skin);
            if (name.equalsIgnoreCase(leader.botName)) throw new Refused("denied", name + " is the leader's own name, so a squad member cannot take it.");
            host.checkNewName(name);
            // Asked before anything is stored: a bot there is no place for is not created.
            checkPlace();
            Identities.Identity identity = identities.create(name, job, style, skin, settings.clock.millis());
            saveIdentity(identity.id);
            reserve(identity.id);
            return brief(children.get(identity.id));
        }
    }

    /**
     * {@code squad.stop}: takes that bot out of the game and ends its brain. Its identity and everything it knows
     * stay, for the next time it is called in.
     */
    public JsonObject squadStop(String id) {
        String bot;
        JsonObject answer;
        synchronized (lock) {
            if (!Identities.validId(id) || identities.find(id) == null) {
                throw new Refused("not_found", "There is no squad member with the id " + id + "; squad.list shows the ones there are.");
            }
            if (shuttingDown) {
                throw new Refused("denied", "The game server is stopping, and every brain with it.");
            }
            Child c = known(id);
            bot = botName(c);
            if (c.holdsSlot() && c.state != State.STOPPING) askToStop(c);
            answer = brief(c);
        }
        // The body first: the brain that is about to end must not leave a bot standing in the world.
        host.despawn(bot);
        return answer;
    }

    private JsonObject brief(Child c) {
        JsonObject o = new JsonObject();
        o.addProperty("id", c.id);
        o.addProperty("name", botName(c));
        o.addProperty("state", c.state.id);
        return o;
    }

    /** Under the lock: how many places for called-in bots are taken. */
    private int held() {
        int n = 0;
        for (Child c : children.values()) if (c.holdsSlot()) n++;
        return n;
    }

    /** Under the lock: the brain with that id, also one that has not been started since the server started. */
    private Child known(String id) {
        Child c = children.get(id);
        if (c == null && identities.find(id) != null) {
            c = new Child(id);
            children.put(id, c);
        }
        return c;
    }

    /** What the bot is called: as its brain last said, else as its identity says. */
    private String botName(Child c) {
        if (c.botName != null) return c.botName;
        Identities.Identity i = identities.find(c.id);
        return i == null ? c.id : i.name;
    }

    private void saveIdentity(final String id) {
        worker.run(guarded(() -> {
            try {
                identities.save(id);
            } catch (IOException e) {
                host.warn("Cannot write the identity of " + id + ": " + e);
            }
        }));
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
            // The brains write to all of these themselves; nothing in them is ever checked or removed here.
            for (File dir : new File[] { spec.dataDir, new File(home, "shared"), new File(home, "packdata"),
                new File(new File(home, "runtime"), "addons"), spec.log.getParentFile() }) {
                if (!dir.isDirectory() && !dir.mkdirs()) throw new IOException("cannot create " + dir);
            }
            if (!c.leader && identities.started(c.id, settings.clock.millis()) != null) identities.save(c.id);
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
        else if (c.leader) restoreSquad();
    }

    /**
     * On the worker, once the leader's brain has a process: the bots that were with it when the server stopped are
     * started again, as many as there are places for.
     */
    private void restoreSquad() {
        List<String> ids;
        synchronized (lock) {
            ids = new ArrayList<>(toRestore);
            toRestore.clear();
        }
        for (String id : ids) {
            try {
                reserve(id);
                host.info("Starting " + id + " again, which was called in when the server stopped");
            } catch (Refused e) {
                host.warn("Not starting " + id + " again: " + e.getMessage());
            }
        }
        if (!ids.isEmpty()) {
            synchronized (lock) {
                saveState();
            }
        }
    }

    /** On the worker: a brain's process has ended. */
    private void exited(Child c, Running running, int code) {
        String token;
        String gone = null;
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
        synchronized (lock) {
            // Stopped or given up: nothing thinks for the bot any more, so it does not stay in the game.
            if (!c.leader && !shuttingDown && (c.state == State.STOPPED || c.state == State.FAILED)) gone = botName(c);
        }
        if (gone != null) host.despawn(gone);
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
        return !c.leader && c.backoff.fastFailures() >= FAST_FAILURES_BEFORE_GIVING_UP;
    }

    /** Under the lock. A called-in bot's change of state is told to every bridge client ({@code squad.changed}). */
    private void become(Child c, State state, String reason) {
        if (c.state == state) return;
        c.state = state;
        if (c.leader) return;
        JsonObject data = new JsonObject();
        data.addProperty("id", c.id);
        data.addProperty("name", botName(c));
        data.addProperty("state", state.id);
        if (reason != null) data.addProperty("reason", reason);
        host.changed(data);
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
        // Shared by all brains, which install what they fetch themselves there (the Agent SDK).
        env.put("AIPLAYER_ADDONS_DIR", new File(new File(home, "runtime"), "addons").getPath());
        if (settings.packVersion != null) env.put("AIPLAYER_PACK_VERSION", settings.packVersion);
        if (settings.worldId != null) {
            env.put("AIPLAYER_WORLD_ID", settings.worldId);
            if (settings.worldName != null) env.put("AIPLAYER_WORLD_NAME", settings.worldName);
        }
        env.put("AIPLAYER_BRIDGE_HOST", host.bridgeHost());
        env.put("AIPLAYER_BRIDGE_PORT", Integer.toString(port));
        env.put("AIPLAYER_PANEL_HOST", c.leader ? settings.panelHost : "127.0.0.1");
        // A bot the leader called in takes whatever port is free; its panel is reached through the leader's.
        env.put("AIPLAYER_PANEL_PORT", c.leader ? Integer.toString(settings.panelPort) : "0");
        if (!c.leader) env.put("AIPLAYER_SEED_FROM", dataDir(LEADER).getPath());
        return new Spec(c.id, c.leader, data, logFile(c.id), env);
    }

    // ---- what is remembered across a server restart -----------------------------------------------------------

    /**
     * Reads {@code squad-state.json}: {@code {"leader": true, "subordinates": ["<id>", …]}}. Returns whether the
     * leader's brain was running when the server last stopped, and notes which called-in bots were.
     */
    private boolean readState() {
        try {
            if (!stateFile.isFile()) return false;
            JsonElement e = new JsonParser()
                .parse(new String(Files.readAllBytes(stateFile.toPath()), StandardCharsets.UTF_8));
            if (!e.isJsonObject()) return false;
            JsonObject o = e.getAsJsonObject();
            JsonElement subs = o.get("subordinates");
            if (subs != null && subs.isJsonArray()) {
                for (JsonElement id : subs.getAsJsonArray()) {
                    if (!id.isJsonPrimitive()) continue;
                    if (identities.find(id.getAsString()) != null) toRestore.add(id.getAsString());
                    else host.warn(stateFile + " names " + id + ", which is not a stored bot; left out");
                }
            }
            JsonElement l = o.get("leader");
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
                JsonArray subs = new JsonArray();
                Set<String> ids = new LinkedHashSet<>(toRestore);
                for (Child c : children.values()) if (!c.leader && (c.wanted || c.restartAsked)) ids.add(c.id);
                for (String id : ids) subs.add(new JsonPrimitive(id));
                o.add("subordinates", subs);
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
