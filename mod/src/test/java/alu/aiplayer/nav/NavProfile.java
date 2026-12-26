package alu.aiplayer.nav;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Paths;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.function.Supplier;

/**
 * Where the route search spends its time, measured on the simulated terrains of {@link SimWorld}: run it with
 * {@code tools/gradle navProfile}. Each terrain is searched several times after a warm-up; a second thread reads
 * the searching thread's stack a few thousand times a second, and the table says in which part of the search and
 * in which method those readings fell. It also runs each search in slices of the game's 2.5 ms a tick and says how
 * long the longest slice really took, since the search looks at the clock only every 16 cells.
 */
public final class NavProfile {

    private static final long SLICE_NANOS = 2_500_000L;
    private static final int WARM = 6;
    private static final int RUNS = 12;
    /** The searching thread's own time, which other programs on the machine do not stretch. */
    private static final java.lang.management.ThreadMXBean CPU = java.lang.management.ManagementFactory.getThreadMXBean();

    private NavProfile() {}

    /** One reading of the stack: the search's own part that was running, and the deepest method of ours. */
    private static final class Sampler extends Thread {

        private final Thread target;
        final Map<String, Integer> phases = new HashMap<>();
        final Map<String, Integer> leaves = new HashMap<>();
        int samples;
        volatile boolean on = true;
        /** Only readings taken while a search runs count, not those of laying out its terrain. */
        volatile boolean searching;

        Sampler(Thread target) {
            this.target = target;
            setDaemon(true);
        }

        @Override
        public void run() {
            while (on) {
                StackTraceElement[] st = target.getStackTrace();
                String leaf = null, phase = null;
                for (StackTraceElement e : st) {
                    String c = e.getClassName();
                    if (!c.startsWith("alu.aiplayer.nav.")) continue;
                    String name = c.substring("alu.aiplayer.nav.".length()) + "." + e.getMethodName();
                    if (name.startsWith("NavProfile")) break;
                    if (leaf == null) leaf = name;
                    // The outermost method of the search under expand() (or step() itself) names the part.
                    if (c.endsWith(".PathSearch") && !e.getMethodName().equals("step") && !e.getMethodName().equals("expand")) phase = name;
                    if (c.endsWith(".PathSearch") && e.getMethodName().equals("step") && phase == null) phase = "PathSearch.step (queue, bookkeeping)";
                }
                if (leaf != null && searching) {
                    samples++;
                    leaves.merge(leaf, 1, Integer::sum);
                    phases.merge(phase == null ? leaf : phase, 1, Integer::sum);
                }
                try {
                    Thread.sleep(0, 200_000);
                } catch (InterruptedException ex) {
                    return;
                }
            }
        }
    }

    private static final class Result {

        String name, status;
        /** What the search came to, as one number: its way cell by cell, how it ended and how many cells it took. */
        int print;
        int nodes, steps, jumps;
        double totalMs, sliceMaxMs, sliceP95Ms;
        int slices;
        long groundCalls, classifyCalls;
        double groundShare;
        String phases, leaves;
    }

    private static String top(Map<String, Integer> counts, int total, int n) {
        List<Map.Entry<String, Integer>> list = new ArrayList<>(counts.entrySet());
        list.sort((a, b) -> b.getValue() - a.getValue());
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < Math.min(n, list.size()); i++) {
            if (i > 0) sb.append(", ");
            sb.append(list.get(i).getKey()).append(' ').append(Math.round(100.0 * list.get(i).getValue() / Math.max(1, total))).append('%');
        }
        return sb.toString();
    }

    private static Result measure(Supplier<SimWorld.Scenario> make) {
        Result r = new Result();
        for (int i = 0; i < WARM; i++) {
            PathSearch s = make.get().search();
            while (s.step(Long.MAX_VALUE / 4) == PathSearch.Status.RUNNING) {}
        }
        // The whole search in one go, with the stack read from the side.
        Sampler sampler = new Sampler(Thread.currentThread());
        double[] totals = new double[RUNS];
        long groundNanos = 0, searchNanos = 0;
        sampler.start();
        for (int i = 0; i < RUNS; i++) {
            SimWorld.Scenario sc = make.get();
            PathSearch s = sc.search();
            sampler.searching = true;
            long t = CPU.getCurrentThreadCpuTime();
            PathSearch.Status st = s.step(Long.MAX_VALUE / 4);
            long took = CPU.getCurrentThreadCpuTime() - t;
            sampler.searching = false;
            totals[i] = took / 1e6;
            searchNanos += took;
            groundNanos += sc.world.groundNanos;
            r.name = sc.name;
            r.status = st.name();
            r.nodes = s.expanded();
            r.steps = s.path().size();
            r.jumps = (int) s.path().stream().filter(step -> PathSearch.leaps(step.move)).count();
            r.print = SimWorld.print(s, st);
            r.groundCalls = sc.world.groundCalls;
            r.classifyCalls = sc.world.classifyCalls;
        }
        sampler.on = false;
        Arrays.sort(totals);
        r.totalMs = totals[RUNS / 2];
        r.groundShare = (double) groundNanos / searchNanos;
        r.phases = top(sampler.phases, sampler.samples, 5);
        r.leaves = top(sampler.leaves, sampler.samples, 6);
        // The same search as the game runs it: a slice a tick.
        List<Double> slices = new ArrayList<>();
        for (int i = 0; i < 5; i++) {
            PathSearch s = make.get().search();
            PathSearch.Status st = PathSearch.Status.RUNNING;
            int n = 0;
            while (st == PathSearch.Status.RUNNING) {
                long t = System.nanoTime();
                st = s.step(SLICE_NANOS);
                slices.add((System.nanoTime() - t) / 1e6);
                n++;
            }
            r.slices = n;
        }
        slices.sort(Double::compare);
        r.sliceMaxMs = slices.get(slices.size() - 1);
        r.sliceP95Ms = slices.get((int) (slices.size() * 0.95));
        return r;
    }

    public static void main(String[] args) throws IOException {
        List<Supplier<SimWorld.Scenario>> makers = Arrays.asList(SimWorld::flat, SimWorld::maze, SimWorld::hill, SimWorld::parkour,
            SimWorld::rough, SimWorld::walledIn, SimWorld::digIn, SimWorld::island);
        StringBuilder out = new StringBuilder();
        out.append("| Terrain | Ends | Cells | Whole search | Per cell | Ticks at 2.5 ms | Longest slice | 95% of slices | Way | Print |\n");
        out.append("|---|---|---|---|---|---|---|---|---|---|\n");
        StringBuilder where = new StringBuilder();
        for (Supplier<SimWorld.Scenario> make : makers) {
            Result r = measure(make);
            out.append(String.format("| %s | %s | %d | %.1f ms | %.1f µs | %d | %.1f ms | %.1f ms | %d steps, %d jumps | %08x |%n", r.name, r.status,
                r.nodes, r.totalMs, 1000 * r.totalMs / Math.max(1, r.nodes), r.slices, r.sliceMaxMs, r.sliceP95Ms, r.steps, r.jumps, r.print));
            where.append(String.format("%n### %s%n- Parts of the search: %s%n- Methods: %s%n- Run-up ground read %d times (%.0f%% of the time); %d cells classified%n",
                r.name, r.phases, r.leaves, r.groundCalls, 100 * r.groundShare, r.classifyCalls));
        }
        String text = "# Route search on simulated terrain\n\n" + out + "\n## Where the time goes\n" + where;
        System.out.println(text);
        if (args.length > 0) Files.write(Paths.get(args[0]), text.getBytes(StandardCharsets.UTF_8));
    }
}
