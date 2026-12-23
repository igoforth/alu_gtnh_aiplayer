package alu.aiplayer;

import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashSet;
import java.util.List;
import java.util.Set;

import com.google.gson.GsonBuilder;
import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;

import alu.aiplayer.util.J;

/**
 * Settings in config/aiplayer/aiplayer.json. Missing keys are filled with defaults and written back; keys this
 * version does not know stay in the file as they are.
 */
public final class ModConfig {

    public String bridgeHost = "127.0.0.1";
    public int bridgePort = 25590;
    /**
     * How many bots may be online at once: the leader and those it calls in. Never more than
     * {@link alu.aiplayer.bot.BotManager#MAX_BOTS}, whatever is written here.
     */
    public int maxBots = 7;
    /** Where the leader's web panel listens. The bots it calls in take a free port on 127.0.0.1. */
    public String panelHost = "127.0.0.1";
    public int panelPort = 28765;
    /**
     * Who may have the panel through the game connection, with the mod on their client: any of {@code ops},
     * {@code whitelist} and {@code owners}; a player who fits one is let in. Empty: nobody.
     */
    public List<String> panelAccess = new ArrayList<>(Arrays.asList("ops"));
    /** The player names {@code whitelist} in {@link #panelAccess} stands for. */
    public List<String> panelWhitelist = new ArrayList<>();
    /**
     * How many bots the leader may call in, each with a brain process of its own (about 350 MB). At most
     * {@link alu.aiplayer.brain.BrainSupervisor#MAX_SUBORDINATES}; a lower number here lowers it, a higher one does
     * not raise it.
     */
    public int maxSubordinates = 6;
    /**
     * A base URL that serves what https://nodejs.org/dist serves, for a server that cannot reach nodejs.org. Empty
     * for nodejs.org itself. Whatever it sends is checked against the same pinned hash.
     */
    public String nodeMirror = "";
    /**
     * An HTTP proxy, as http://host:port, for what the brains fetch (their models) and for the Node download. Empty
     * for none, in which case the brains use the proxy the server's own environment names, if any.
     */
    public String brainProxy = "";
    /**
     * Console commands the server runs once for each bot the first time it joins, with {name} standing for the
     * bot's name. For giving every bot the same skin or team, e.g. "skin {name} set SomeAccount".
     */
    public List<String> newBotCommands = new ArrayList<>();
    public boolean defaultInvulnerable = true;
    public boolean defaultHunger = false;
    /** Whether a bot runs along straight, level stretches of its way, as a player holding sprint would. */
    public boolean sprint = true;
    /**
     * Commands a bot may run. An entry is one or more words; a command is allowed when it begins with all the words
     * of some entry ("team join" allows "team join base" but not "team leave"; the "chunks" entries leave out unclaim_all and unload_all).
     */
    public Set<String> allowedCommands = new HashSet<>(
        Arrays.asList(
            "home",
            "sethome",
            "delhome",
            "homes",
            "spawn",
            "back",
            "tell",
            "msg",
            "w",
            "tpa",
            "tpaccept",
            "team join",
            "chunks claim",
            "chunks unclaim",
            "chunks load",
            "chunks unload",
            "chunks info"));
    /** How far, in blocks, a task may send a bot on foot. Farther than this it should use /home first. */
    public int maxTravel = 256;
    /**
     * Tools the bot never digs with: ones that break several blocks at once, which would reach outside the area a
     * task was given.
     */
    public Set<String> excludedTools = new HashSet<>(
        Arrays.asList(
            "TConstruct:hammer",
            "TConstruct:excavator",
            "TConstruct:lumberaxe",
            "TConstruct:scythe",
            "TConstruct:mattock"));
    /**
     * Blocks a bot may break on its own initiative while finding a way (outside the region a task names).
     * Anything else outside a task region is left alone, so walking around never damages a base. Stone, wood and
     * the like are deliberately absent: people build with them.
     */
    public Set<String> naturalBlocks = new HashSet<>(
        Arrays.asList(
            "minecraft:dirt",
            "minecraft:grass",
            "minecraft:sand",
            "minecraft:gravel",
            "minecraft:snow",
            "minecraft:snow_layer",
            "minecraft:clay",
            "minecraft:mycelium",
            "minecraft:netherrack",
            "minecraft:leaves",
            "minecraft:leaves2",
            "minecraft:tallgrass",
            "minecraft:double_plant",
            "minecraft:deadbush",
            "minecraft:red_flower",
            "minecraft:yellow_flower",
            "minecraft:vine",
            "minecraft:cactus",
            "minecraft:reeds",
            "minecraft:web"));
    /** Blocks used as throwaway filler and scaffolding, in order of preference. */
    public List<String> fillerBlocks = new ArrayList<>(
        Arrays.asList("minecraft:dirt", "minecraft:cobblestone", "minecraft:stone", "minecraft:netherrack"));

    /**
     * Doors of kinds the game does not recognise as doors by itself, which a right-click opens. Vanilla-style
     * wooden doors and fence gates, and mod doors built on them, need no listing.
     */
    public Set<String> doorBlocks = new HashSet<>(
        Arrays.asList(
            "CarpentersBlocks:blockCarpentersGarageDoor",
            "CarpentersBlocks:blockCarpentersDoor",
            "CarpentersBlocks:blockCarpentersGate"));

    public static ModConfig load(File file) {
        ModConfig c = new ModConfig();
        JsonObject o = new JsonObject();
        try {
            if (file.isFile()) {
                o = J.parseObject(new String(Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8));
            }
        } catch (Exception e) {
            AiPlayerMod.LOG.error("Cannot read {}; using defaults", file, e);
        }
        c.bridgeHost = J.str(o, "bridgeHost", c.bridgeHost);
        c.bridgePort = J.i(o, "bridgePort", c.bridgePort);
        c.maxBots = J.i(o, "maxBots", c.maxBots);
        c.panelHost = J.str(o, "panelHost", c.panelHost);
        c.panelPort = J.i(o, "panelPort", c.panelPort);
        if (c.panelPort < 0 || c.panelPort > 65535) c.panelPort = new ModConfig().panelPort;
        c.panelAccess = stringList(o, "panelAccess", c.panelAccess);
        c.panelWhitelist = stringList(o, "panelWhitelist", c.panelWhitelist);
        c.maxSubordinates = Math.max(0, J.i(o, "maxSubordinates", c.maxSubordinates));
        c.nodeMirror = J.str(o, "nodeMirror", c.nodeMirror);
        c.brainProxy = J.str(o, "brainProxy", c.brainProxy);
        JsonArray first = J.array(o, "newBotCommands");
        if (first != null) for (JsonElement e : first) c.newBotCommands.add(e.getAsString());
        c.defaultInvulnerable = J.bool(o, "defaultInvulnerable", c.defaultInvulnerable);
        c.defaultHunger = J.bool(o, "defaultHunger", c.defaultHunger);
        c.sprint = J.bool(o, "sprint", c.sprint);
        c.allowedCommands = stringSet(o, "allowedCommands", c.allowedCommands);
        c.maxTravel = Math.max(16, J.i(o, "maxTravel", c.maxTravel));
        c.excludedTools = stringSet(o, "excludedTools", c.excludedTools);
        c.naturalBlocks = stringSet(o, "naturalBlocks", c.naturalBlocks);
        c.doorBlocks = stringSet(o, "doorBlocks", c.doorBlocks);
        JsonArray filler = J.array(o, "fillerBlocks");
        if (filler != null) {
            c.fillerBlocks = new ArrayList<>();
            for (JsonElement e : filler) c.fillerBlocks.add(e.getAsString());
        }
        c.save(file, o);
        return c;
    }

    /** Whether a command line (without the slash) is one the bots may run. */
    public boolean commandAllowed(String command) {
        String[] words = command.trim()
            .toLowerCase()
            .split("\\s+");
        for (String entry : allowedCommands) {
            String[] want = entry.trim()
                .toLowerCase()
                .split("\\s+");
            if (want.length == 0 || want.length > words.length) continue;
            boolean match = true;
            for (int i = 0; i < want.length; i++) if (!want[i].equals(words[i])) match = false;
            if (match) return true;
        }
        return false;
    }

    private static List<String> stringList(JsonObject o, String key, List<String> def) {
        JsonArray a = J.array(o, key);
        if (a == null) return def;
        List<String> out = new ArrayList<>();
        for (JsonElement e : a) out.add(e.getAsString());
        return out;
    }

    private static Set<String> stringSet(JsonObject o, String key, Set<String> def) {
        JsonArray a = J.array(o, key);
        if (a == null) return def;
        Set<String> out = new HashSet<>();
        for (JsonElement e : a) out.add(e.getAsString());
        return out;
    }

    /** Writes the settings into what the file held, so that keys only another version knows are kept. */
    private void save(File file, JsonObject o) {
        o.addProperty("bridgeHost", bridgeHost);
        o.addProperty("bridgePort", bridgePort);
        o.addProperty("maxBots", maxBots);
        o.addProperty("panelHost", panelHost);
        o.addProperty("panelPort", panelPort);
        o.add("panelAccess", toArray(panelAccess));
        o.add("panelWhitelist", toArray(panelWhitelist));
        o.addProperty("maxSubordinates", maxSubordinates);
        o.addProperty("nodeMirror", nodeMirror);
        o.addProperty("brainProxy", brainProxy);
        o.add("newBotCommands", toArray(newBotCommands));
        o.addProperty("defaultInvulnerable", defaultInvulnerable);
        o.addProperty("defaultHunger", defaultHunger);
        o.addProperty("sprint", sprint);
        o.add("allowedCommands", toArray(new java.util.TreeSet<>(allowedCommands)));
        o.addProperty("maxTravel", maxTravel);
        o.add("excludedTools", toArray(new java.util.TreeSet<>(excludedTools)));
        o.add("naturalBlocks", toArray(new java.util.TreeSet<>(naturalBlocks)));
        o.add("doorBlocks", toArray(new java.util.TreeSet<>(doorBlocks)));
        o.add("fillerBlocks", toArray(fillerBlocks));
        try {
            file.getParentFile()
                .mkdirs();
            String text = new GsonBuilder().setPrettyPrinting()
                .create()
                .toJson(o);
            Files.write(file.toPath(), (text + "\n").getBytes(StandardCharsets.UTF_8));
        } catch (Exception e) {
            AiPlayerMod.LOG.warn("Cannot write {}", file, e);
        }
    }

    private static JsonArray toArray(Iterable<String> values) {
        JsonArray a = new JsonArray();
        for (String v : values) a.add(J.prim(v));
        return a;
    }
}
