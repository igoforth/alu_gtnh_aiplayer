package alu.aiplayer.brain;

import java.io.IOException;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

/** Stand-ins for what surrounds a {@link BrainSupervisor}, so that a test decides when time passes and work runs. */
public final class Fakes {

    private Fakes() {}

    public static final class Clock implements Backoff.Clock {

        public volatile long now = 1_000_000L;

        @Override
        public long millis() {
            return now;
        }
    }

    /** Runs nothing by itself: the test runs what was handed in, and sees what was put off and for how long. */
    public static final class ManualWorker implements BrainSupervisor.Worker {

        public static final class Later {

            public final long delay;
            public final Runnable task;

            Later(long delay, Runnable task) {
                this.delay = delay;
                this.task = task;
            }
        }

        private final LinkedBlockingQueue<Runnable> now = new LinkedBlockingQueue<>();
        public final List<Later> later = Collections.synchronizedList(new ArrayList<Later>());
        public volatile boolean shutDown;

        @Override
        public void run(Runnable task) {
            now.add(task);
        }

        @Override
        public void later(long delayMillis, Runnable task) {
            later.add(new Later(delayMillis, task));
        }

        @Override
        public void shutdown() {
            shutDown = true;
        }

        /** Runs everything handed in so far, and what that hands in. */
        public void drain() {
            Runnable r;
            while ((r = now.poll()) != null) r.run();
        }

        /** Waits for work another thread hands in (a brain that ended), then runs all there is. */
        public void await() throws InterruptedException {
            Runnable r = now.poll(5, TimeUnit.SECONDS);
            if (r == null) throw new AssertionError("no work arrived");
            r.run();
            drain();
        }

        /** Runs what is handed in, also by other threads, until the condition holds. */
        public void until(java.util.function.BooleanSupplier done) throws InterruptedException {
            long deadline = System.currentTimeMillis() + 5000;
            while (true) {
                drain();
                if (done.getAsBoolean()) return;
                if (System.currentTimeMillis() > deadline) throw new AssertionError("it never came to that");
                Runnable r = now.poll(20, TimeUnit.MILLISECONDS);
                if (r != null) r.run();
            }
        }

        /** The put-off tasks with at least this delay, removed from the list. */
        public List<Later> takeLater(long atLeast) {
            List<Later> out = new ArrayList<>();
            synchronized (later) {
                for (Later l : new ArrayList<>(later)) {
                    if (l.delay >= atLeast) {
                        out.add(l);
                        later.remove(l);
                    }
                }
            }
            return out;
        }
    }

    public static final class Process implements BrainSupervisor.Running {

        public final BrainSupervisor.Spec spec;
        public final String token;
        private final CompletableFuture<Integer> exit = new CompletableFuture<>();
        /** Whether it stops when asked, as a brain does. */
        public volatile boolean obedient = true;
        public volatile boolean inputClosed;
        public volatile boolean killed;

        Process(BrainSupervisor.Spec spec, String token) {
            this.spec = spec;
            this.token = token;
        }

        public void exit(int code) {
            exit.complete(code);
        }

        @Override
        public int waitFor() throws InterruptedException {
            try {
                return exit.get();
            } catch (ExecutionException e) {
                throw new AssertionError(e);
            }
        }

        @Override
        public boolean waitFor(long millis) throws InterruptedException {
            try {
                exit.get(millis, TimeUnit.MILLISECONDS);
                return true;
            } catch (TimeoutException e) {
                return false;
            } catch (ExecutionException e) {
                throw new AssertionError(e);
            }
        }

        @Override
        public boolean alive() {
            return !exit.isDone();
        }

        @Override
        public void closeInput() {
            inputClosed = true;
            if (obedient) exit.complete(0);
        }

        @Override
        public void kill() {
            killed = true;
            exit.complete(137);
        }
    }

    public static final class Launcher implements BrainSupervisor.Launcher {

        public final List<Process> started = Collections.synchronizedList(new ArrayList<Process>());
        public volatile int prepared;
        /** Thrown by the next start, once. */
        public volatile IOException failNext;
        public volatile boolean obedient = true;

        @Override
        public void prepare() {
            prepared++;
        }

        @Override
        public BrainSupervisor.Running start(BrainSupervisor.Spec spec, String token) throws IOException {
            IOException e = failNext;
            if (e != null) {
                failNext = null;
                throw e;
            }
            Process p = new Process(spec, token);
            p.obedient = obedient;
            started.add(p);
            return p;
        }

        public Process last() {
            return started.get(started.size() - 1);
        }
    }

    public static class Host implements BrainSupervisor.Host {

        public final List<String> issued = Collections.synchronizedList(new ArrayList<String>());
        public final List<String> revoked = Collections.synchronizedList(new ArrayList<String>());
        public final List<String> log = Collections.synchronizedList(new ArrayList<String>());
        public volatile int port = 25999;
        private int n;

        @Override
        public synchronized String issueToken(boolean leader, String identity) {
            String t = (leader ? "L" : "M") + "-" + identity + "-" + ++n;
            issued.add(t);
            return t;
        }

        @Override
        public void revokeToken(String token) {
            revoked.add(token);
        }

        @Override
        public String bridgeHost() {
            return "127.0.0.1";
        }

        @Override
        public int bridgePort() {
            return port;
        }

        @Override
        public void info(String line) {
            log.add(line);
        }

        @Override
        public void warn(String line) {
            log.add(line);
        }

        public final List<com.google.gson.JsonObject> changes = Collections
            .synchronizedList(new ArrayList<com.google.gson.JsonObject>());
        public final List<String> despawned = Collections.synchronizedList(new ArrayList<String>());
        /** Names a person has played under. */
        public final List<String> takenNames = new ArrayList<>();

        @Override
        public void changed(com.google.gson.JsonObject data) {
            changes.add(data);
        }

        @Override
        public void despawn(String botName) {
            despawned.add(botName);
        }

        @Override
        public void checkNewName(String name) {
            if (takenNames.contains(name)) {
                throw new Refused("denied", "A player named " + name + " has already played on this server.");
            }
        }

        @Override
        public Boolean botOnline(String name) {
            return null;
        }

        /** The states one bot went through, as squad.changed told them. */
        public List<String> states(String id) {
            List<String> out = new ArrayList<>();
            synchronized (changes) {
                for (com.google.gson.JsonObject c : changes) {
                    if (c.get("id")
                        .getAsString()
                        .equals(id)) out.add(
                            c.get("state")
                                .getAsString());
                }
            }
            return out;
        }

        public boolean logged(String part) {
            synchronized (log) {
                for (String l : log) if (l.contains(part)) return true;
            }
            return false;
        }
    }
}
