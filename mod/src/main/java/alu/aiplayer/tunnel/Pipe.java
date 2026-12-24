package alu.aiplayer.tunnel;

import java.io.Closeable;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.Socket;
import java.util.Arrays;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;

/**
 * One socket worked from two threads of its own: one writes what is handed to {@link #write}, in order, the other
 * reads and hands on what comes. Neither the game's threads nor the network's ever wait on the socket.
 */
public final class Pipe {

    /** What comes out of the socket. Called on the pipe's reading thread. */
    public interface Listener {

        void data(byte[] bytes);

        /** The socket is closed, whoever closed it. Called once. */
        void ended();
    }

    /** More than this waiting to be written means the other side has stopped reading. */
    private static final long MOST_WAITING = 16L * 1024 * 1024;
    private static final byte[] FINISH = new byte[0];
    private static final AtomicInteger THREADS = new AtomicInteger();

    public static final ExecutorService THREADS_POOL = Executors.newCachedThreadPool(r -> {
        Thread t = new Thread(r, "aiplayer-panel-tunnel-" + THREADS.incrementAndGet());
        t.setDaemon(true);
        return t;
    });

    private final LinkedBlockingQueue<byte[]> waiting = new LinkedBlockingQueue<>();
    private final AtomicLong waitingBytes = new AtomicLong();
    private final AtomicBoolean over = new AtomicBoolean();
    private final Listener listener;
    private final int chunk;
    private volatile Socket socket;

    private final Callable<Socket> open;

    /**
     * {@code open} gives the socket and runs on the writing thread, so connecting waits on nobody either; when it
     * fails the pipe ends at once. Nothing happens until {@link #start}.
     */
    public Pipe(Callable<Socket> open, int chunk, Listener listener) {
        this.open = open;
        this.listener = listener;
        this.chunk = chunk;
    }

    public void start() {
        THREADS_POOL.execute(this::run);
    }

    /** Queues bytes for the socket. */
    public void write(byte[] bytes) {
        if (bytes.length == 0 || over.get()) return;
        if (waitingBytes.addAndGet(bytes.length) > MOST_WAITING) {
            close();
            return;
        }
        waiting.add(bytes);
    }

    /** Closes the socket once everything queued so far is written. */
    public void finish() {
        waiting.add(FINISH);
    }

    /** Closes the socket now. */
    public void close() {
        if (!over.compareAndSet(false, true)) return;
        waiting.add(FINISH);
        shut(socket);
        listener.ended();
    }

    /** Closes it if there is one, whatever comes of that: closed is all it has to be. */
    static void shut(Closeable open) {
        try {
            if (open != null) open.close();
        } catch (IOException e) {
            // Closed is all it has to be.
        }
    }

    private void run() {
        try {
            Socket s = open.call();
            socket = s;
            // It may have been closed while it was being opened.
            if (over.get()) {
                s.close();
                return;
            }
            THREADS_POOL.execute(() -> read(s));
            OutputStream out = s.getOutputStream();
            while (true) {
                byte[] next = waiting.take();
                if (next == FINISH) break;
                waitingBytes.addAndGet(-next.length);
                out.write(next);
                out.flush();
            }
        } catch (Exception e) {
            // A socket that cannot be opened or written ends the pipe like any other close.
        }
        close();
    }

    private void read(Socket s) {
        byte[] buffer = new byte[chunk];
        try {
            InputStream in = s.getInputStream();
            int n;
            while ((n = in.read(buffer)) >= 0) {
                if (n > 0) listener.data(Arrays.copyOf(buffer, n));
            }
        } catch (IOException | RuntimeException e) {
            // Ends below.
        }
        close();
    }
}
