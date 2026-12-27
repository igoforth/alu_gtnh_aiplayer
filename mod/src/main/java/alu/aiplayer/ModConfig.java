package alu.aiplayer;

import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collection;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.TreeSet;

import com.google.gson.GsonBuilder;
import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;

import alu.aiplayer.bot.BotManager;
import alu.aiplayer.brain.BrainSupervisor;
import alu.aiplayer.util.J;
import alu.aiplayer.util.JsonFile;

/**
 * Settings in config/aiplayer/aiplayer.json. Missing keys are filled with defaults and written back; keys this
 * version does not know stay in the file as they are.
 */
public final class ModConfig {

    public String bridgeHost = "127.0.0.1";
    public int bridgePort = 25590;
    /**
     * How many bots may be online at once: the leader and those it calls in. Never more than
     * {@link BotManager#MAX_BOTS}, whatever is written here.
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
     * {@link BrainSupervisor#MAX_SUBORDINATES}; a lower number here lowers it, a higher one does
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
     * Whether a new bot deals by itself with creatures that come after it: fights the ones it can beat, gets away
     * from the ones it cannot. Each bot has the setting of its own (bot.configure: defends).
     */
    public boolean defaultDefends = true;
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
            "gtnhteam accept",
            "gtnhteam deny",
            "gtnhteam info",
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
                o = JsonFile.object(file);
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
        c.panelAccess = strings(o, "panelAccess", c.panelAccess, new ArrayList<>());
        c.panelWhitelist = strings(o, "panelWhitelist", c.panelWhitelist, new ArrayList<>());
        c.maxSubordinates = Math.max(0, J.i(o, "maxSubordinates", c.maxSubordinates));
        c.nodeMirror = J.str(o, "nodeMirror", c.nodeMirror);
        c.brainProxy = J.str(o, "brainProxy", c.brainProxy);
        strings(o, "newBotCommands", c.newBotCommands, c.newBotCommands);
        c.defaultInvulnerable = J.bool(o, "defaultInvulnerable", c.defaultInvulnerable);
        c.defaultHunger = J.bool(o, "defaultHunger", c.defaultHunger);
        c.sprint = J.bool(o, "sprint", c.sprint);
        c.allowedCommands = strings(o, "allowedCommands", c.allowedCommands, new HashSet<>());
        c.maxTravel = Math.max(16, J.i(o, "maxTravel", c.maxTravel));
        c.excludedTools = strings(o, "excludedTools", c.excludedTools, new HashSet<>());
        c.naturalBlocks = strings(o, "naturalBlocks", c.naturalBlocks, new HashSet<>());
        c.doorBlocks = strings(o, "doorBlocks", c.doorBlocks, new HashSet<>());
        c.fillerBlocks = strings(o, "fillerBlocks", c.fillerBlocks, new ArrayList<>());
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
            if (Arrays.asList(words).subList(0, want.length).equals(Arrays.asList(want))) return true;
        }
        return false;
    }

    /** Fills {@code out} with the texts of a list setting; {@code def} when the file has none. */
    private static <C extends Collection<String>> C strings(JsonObject o, String key, C def, C out) {
        JsonArray a = J.array(o, key);
        if (a == null) return def;
        for (JsonElement e : a) out.add(e.getAsString());
        return out;
    }

    /** Writes the settings into what the file held, so that keys only another version knows are kept. */
    private void save(File file, JsonObject o) {
        J.put(o,
            "bridgeHost", bridgeHost, "bridgePort", bridgePort, "maxBots", maxBots, "panelHost", panelHost,
            "panelPort", panelPort, "panelAccess", J.strings(panelAccess), "panelWhitelist", J.strings(panelWhitelist),
            "maxSubordinates", maxSubordinates, "nodeMirror", nodeMirror, "brainProxy", brainProxy,
            "newBotCommands", J.strings(newBotCommands), "defaultInvulnerable", defaultInvulnerable,
            "defaultHunger", defaultHunger, "sprint", sprint,
            "allowedCommands", J.strings(new TreeSet<>(allowedCommands)), "maxTravel", maxTravel,
            "excludedTools", J.strings(new TreeSet<>(excludedTools)),
            "naturalBlocks", J.strings(new TreeSet<>(naturalBlocks)),
            "doorBlocks", J.strings(new TreeSet<>(doorBlocks)), "fillerBlocks", J.strings(fillerBlocks));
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

}
