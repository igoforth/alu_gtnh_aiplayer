package alu.aiplayer.util;

/** Threads that do not keep the server's process alive. */
public final class Daemon {

    private Daemon() {}

    public static Thread thread(String name, Runnable work) {
        Thread t = new Thread(work, name);
        t.setDaemon(true);
        return t;
    }

    public static Thread start(String name, Runnable work) {
        Thread t = thread(name, work);
        t.start();
        return t;
    }
}
