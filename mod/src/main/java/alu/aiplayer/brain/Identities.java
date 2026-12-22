package alu.aiplayer.brain;

import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

import com.google.gson.GsonBuilder;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;

import alu.aiplayer.util.AtomicFile;

/**
 * The bots the leader can call in. Each is a directory {@code bots/<id>/} under the server's aiplayer directory:
 * the data directory of that bot's brain, with an {@code identity.json} in it that only the mod writes:
 *
 * <pre>
 * {"id", "name", "job"?, "style"?, "skin"?, "createdAt", "lastStartedAt"?, "pending"?: {"job"?, "style"?, "skin"?}}
 * </pre>
 *
 * The id never changes and is made here, from the letters {@code a-z 0-9 _ -} only: it becomes a directory name,
 * and nothing a client sends is ever joined to a path without having passed {@link #validId}. {@code job} is what
 * the bot is there for, {@code style} how it talks, {@code skin} the account whose skin it wears; the brain takes
 * them into its own settings when the identity is new, and {@code pending} holds what was changed since and is
 * still to be taken over at its next start. Times are milliseconds since 1970.
 * <p>
 * All of it is kept in memory, so that the server thread can answer without touching a file; {@link #load()} and
 * {@link #save} are the only methods that do, and belong on the worker thread (load also at server start).
 */
public final class Identities {

    /** No more than this many are stored; removing one is the admin's doing, with a file manager. */
    public static final int MAX_STORED = 24;
    public static final int MAX_JOB_LENGTH = 600;
    public static final int MAX_STYLE_LENGTH = 2000;

    /** One identity as it is at some moment; never changes. */
    public static final class Identity {

        public final String id;
        public final String name;
        /** Empty when not set, like {@link #style} and {@link #skin}. */
        public final String job;
        public final String style;
        public final String skin;
        public final long createdAt;
        /** 0 when it has never been started. */
        public final long lastStartedAt;
        /** Changes the brain has not taken over yet, by field; empty when there are none. */
        public final Map<String, String> pending;

        Identity(String id, String name, String job, String style, String skin, long createdAt, long lastStartedAt,
            Map<String, String> pending) {
            this.id = id;
            this.name = name;
            this.job = job;
            this.style = style;
            this.skin = skin;
            this.createdAt = createdAt;
            this.lastStartedAt = lastStartedAt;
            this.pending = Collections.unmodifiableMap(new LinkedHashMap<>(pending));
        }

        JsonObject toJson() {
            JsonObject o = new JsonObject();
            o.addProperty("id", id);
            o.addProperty("name", name);
            if (!job.isEmpty()) o.addProperty("job", job);
            if (!style.isEmpty()) o.addProperty("style", style);
            if (!skin.isEmpty()) o.addProperty("skin", skin);
            o.addProperty("createdAt", createdAt);
            if (lastStartedAt > 0) o.addProperty("lastStartedAt", lastStartedAt);
            if (!pending.isEmpty()) {
                JsonObject p = new JsonObject();
                for (Map.Entry<String, String> e : pending.entrySet()) p.addProperty(e.getKey(), e.getValue());
                o.add("pending", p);
            }
            return o;
        }
    }

    private final File botsDir;
    private final Map<String, Identity> byId = new LinkedHashMap<>();

    /** @param botsDir {@code <server>/aiplayer/bots} */
    public Identities(File botsDir) {
        this.botsDir = botsDir.getAbsoluteFile();
    }

    // ---- what may be an id, a name, a job ---------------------------------------------------------------------

    /** Whether the text can be an identity's id, and so a directory name: 1 to 32 of {@code a-z 0-9 _ -}. */
    public static boolean validId(String id) {
        return id != null && id.matches("[a-z0-9_-]{1,32}") && !id.equals(BrainSupervisor.LEADER);
    }

    /** A bot's name as the game takes it: 1 to 16 characters, none of them a space, a slash or a format sign. */
    public static boolean validName(String name) {
        return name != null && name.matches("[^\\s/\\\\§]{1,16}");
    }

    /** The field as it is stored: null (not given) stays null, anything else is trimmed and checked. */
    static String checked(String field, String value) {
        if (value == null) return null;
        String v = value.trim();
        int max = field.equals("job") ? MAX_JOB_LENGTH : field.equals("style") ? MAX_STYLE_LENGTH : 16;
        if (v.length() > max) {
            throw new IllegalArgumentException(
                "The " + field + " is " + v.length() + " characters long; it can have at most " + max + ".");
        }
        if (field.equals("skin") && !v.isEmpty() && !v.matches("[A-Za-z0-9_]{1,16}")) {
            throw new IllegalArgumentException(
                "The skin is given as the name of a Minecraft account, which has only letters, digits and _.");
        }
        for (int i = 0; i < v.length(); i++) {
            char c = v.charAt(i);
            if (c < 0x20 && c != '\n' && c != '\t') {
                throw new IllegalArgumentException("The " + field + " contains a control character.");
            }
        }
        return v;
    }

    /** The directory of an identity. Refuses anything that is not an id, whoever asks. */
    public File dir(String id) {
        if (!validId(id)) throw new IllegalArgumentException("not an identity id: " + id);
        return new File(botsDir, id);
    }

    // ---- reading ----------------------------------------------------------------------------------------------

    public synchronized Identity find(String id) {
        return id == null ? null : byId.get(id);
    }

    /** The identity whose bot has that name, whatever the case of its letters. */
    public synchronized Identity findByName(String name) {
        if (name == null) return null;
        for (Identity i : byId.values()) if (i.name.equalsIgnoreCase(name)) return i;
        return null;
    }

    /** All of them, the oldest first. */
    public synchronized List<Identity> list() {
        List<Identity> all = new ArrayList<>(byId.values());
        Collections.sort(all, new Comparator<Identity>() {

            @Override
            public int compare(Identity a, Identity b) {
                int c = Long.compare(a.createdAt, b.createdAt);
                return c != 0 ? c : a.id.compareTo(b.id);
            }
        });
        return all;
    }

    public synchronized int size() {
        return byId.size();
    }

    // ---- changing (in memory; the caller has save() run on the worker) ----------------------------------------

    /**
     * A new identity for a bot of that name. The name's shape and the lengths are checked here; whether the name
     * is free in the game is the caller's to check first.
     */
    public synchronized Identity create(String name, String job, String style, String skin, long now) {
        if (!validName(name)) {
            throw new IllegalArgumentException(
                "A bot's name has 1 to 16 characters and no space, slash or format sign in it.");
        }
        String j = checked("job", job);
        String st = checked("style", style);
        String sk = checked("skin", skin);
        if (findByName(name) != null) {
            Identity has = findByName(name);
            throw new Refused(
                "denied",
                "There is already a squad member named " + has.name
                    + " (id "
                    + has.id
                    + "); start that one, or choose another name for a new one.");
        }
        if (byId.size() >= MAX_STORED) {
            throw new Refused(
                "denied",
                "There are already " + MAX_STORED
                    + " squad members stored, the most there can be; start one of them, or have the server's admin "
                    + "remove one (each is a directory under "
                    + botsDir
                    + ").");
        }
        Identity i = new Identity(
            slug(name),
            name,
            j == null ? "" : j,
            st == null ? "" : st,
            sk == null ? "" : sk,
            now,
            0,
            Collections.<String, String>emptyMap());
        byId.put(i.id, i);
        return i;
    }

    /**
     * Changes what was given (null leaves a field as it is, empty clears it) and notes it as pending, for the brain
     * to take over at its next start.
     */
    public synchronized Identity change(String id, String job, String style, String skin) {
        Identity i = byId.get(id);
        if (i == null) return null;
        String j = checked("job", job);
        String st = checked("style", style);
        String sk = checked("skin", skin);
        Map<String, String> pending = new LinkedHashMap<>(i.pending);
        if (j != null) pending.put("job", j);
        if (st != null) pending.put("style", st);
        if (sk != null) pending.put("skin", sk);
        return put(
            new Identity(
                i.id,
                i.name,
                j == null ? i.job : j,
                st == null ? i.style : st,
                sk == null ? i.skin : sk,
                i.createdAt,
                i.lastStartedAt,
                pending));
    }

    /** Its brain is being started. */
    public synchronized Identity started(String id, long now) {
        Identity i = byId.get(id);
        if (i == null) return null;
        return put(new Identity(i.id, i.name, i.job, i.style, i.skin, i.createdAt, now, i.pending));
    }

    /**
     * Its brain is up, which means it has taken over what was pending, and says what its bot is called. A name
     * that is no name, or that another identity has, is not taken. Returns null when nothing changed.
     */
    public synchronized Identity confirmed(String id, String name) {
        Identity i = byId.get(id);
        if (i == null) return null;
        Identity other = findByName(name);
        String n = validName(name) && (other == null || other == i) ? name : i.name;
        if (n.equals(i.name) && i.pending.isEmpty()) return null;
        return put(
            new Identity(
                i.id,
                n,
                i.job,
                i.style,
                i.skin,
                i.createdAt,
                i.lastStartedAt,
                Collections.<String, String>emptyMap()));
    }

    private Identity put(Identity i) {
        byId.put(i.id, i);
        return i;
    }

    /** An id nobody has, made from the name: its letters and digits in lower case, with a number when taken. */
    private String slug(String name) {
        StringBuilder s = new StringBuilder();
        for (char c : name.toLowerCase(Locale.ROOT)
            .toCharArray()) {
            if (c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '_' || c == '-') s.append(c);
        }
        // A name in other letters (Chinese, say) leaves nothing.
        String base = s.length() == 0 ? "bot" : s.toString();
        if (base.length() > 28) base = base.substring(0, 28);
        for (int n = 1;; n++) {
            String id = n == 1 ? base : base + "-" + n;
            // A directory that is there without being an identity is somebody's, too.
            if (validId(id) && !byId.containsKey(id) && !new File(botsDir, id).exists()) return id;
        }
    }

    // ---- files ------------------------------------------------------------------------------------------------

    /**
     * Reads every {@code bots/<id>/identity.json}. Returns what was wrong with those it did not take, for the log.
     * A file needs only a name: the id is the directory's (and must be, when the file says one).
     */
    public synchronized List<String> load() {
        List<String> problems = new ArrayList<>();
        byId.clear();
        File[] dirs = botsDir.listFiles();
        if (dirs == null) return problems;
        java.util.Arrays.sort(dirs);
        for (File dir : dirs) {
            File file = new File(dir, "identity.json");
            if (!dir.isDirectory() || !file.isFile()) continue;
            String id = dir.getName();
            if (!validId(id)) {
                problems.add(file + ": the directory's name cannot be an identity's id (a-z 0-9 _ -, at most 32)");
                continue;
            }
            try {
                JsonElement e = new JsonParser()
                    .parse(new String(Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8));
                if (!e.isJsonObject()) throw new IllegalArgumentException("not a JSON object");
                JsonObject o = e.getAsJsonObject();
                String said = string(o, "id");
                if (said != null && !said.equals(id)) {
                    throw new IllegalArgumentException("it says id " + said + " but lies in " + id);
                }
                String name = string(o, "name");
                if (!validName(name)) throw new IllegalArgumentException("it has no usable name");
                if (findByName(name) != null) {
                    throw new IllegalArgumentException("the name " + name + " is " + findByName(name).id + "'s already");
                }
                Map<String, String> pending = new LinkedHashMap<>();
                JsonElement p = o.get("pending");
                if (p != null && p.isJsonObject()) {
                    for (String field : new String[] { "job", "style", "skin" }) {
                        String v = checked(field, string(p.getAsJsonObject(), field));
                        if (v != null) pending.put(field, v);
                    }
                }
                byId.put(
                    id,
                    new Identity(
                        id,
                        name,
                        orEmpty(checked("job", string(o, "job"))),
                        orEmpty(checked("style", string(o, "style"))),
                        orEmpty(checked("skin", string(o, "skin"))),
                        number(o, "createdAt"),
                        number(o, "lastStartedAt"),
                        pending));
            } catch (IOException | RuntimeException e) {
                problems.add(file + ": " + e.getMessage());
            }
        }
        return problems;
    }

    /** Writes one identity's file as it is in memory now. */
    public void save(String id) throws IOException {
        Identity i = find(id);
        if (i == null) return;
        String text = new GsonBuilder().setPrettyPrinting()
            .disableHtmlEscaping()
            .create()
            .toJson(i.toJson());
        AtomicFile.write(new File(dir(id), "identity.json"), (text + "\n").getBytes(StandardCharsets.UTF_8), false);
    }

    private static String string(JsonObject o, String key) {
        JsonElement e = o.get(key);
        return e != null && e.isJsonPrimitive()
            && e.getAsJsonPrimitive()
                .isString() ? e.getAsString() : null;
    }

    private static long number(JsonObject o, String key) {
        JsonElement e = o.get(key);
        try {
            return e != null && e.isJsonPrimitive() ? Math.max(0, e.getAsLong()) : 0;
        } catch (NumberFormatException bad) {
            return 0;
        }
    }

    private static String orEmpty(String s) {
        return s == null ? "" : s;
    }
}
