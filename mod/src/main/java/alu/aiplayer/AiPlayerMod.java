package alu.aiplayer;

import java.io.File;

import net.minecraftforge.common.MinecraftForge;

import org.apache.logging.log4j.LogManager;
import org.apache.logging.log4j.Logger;

import alu.aiplayer.bot.BotManager;
import alu.aiplayer.brain.BrainLauncher;
import alu.aiplayer.brain.BrainRuntime;
import alu.aiplayer.brain.BrainSupervisor;
import alu.aiplayer.brain.Platform;
import alu.aiplayer.bridge.BridgeApi;
import alu.aiplayer.bridge.BridgeServer;
import alu.aiplayer.craft.RecipeBook;
import alu.aiplayer.net.PanelTunnel;
import alu.aiplayer.world.BlueprintStore;
import cpw.mods.fml.common.FMLCommonHandler;
import cpw.mods.fml.common.Mod;
import cpw.mods.fml.common.SidedProxy;
import cpw.mods.fml.common.event.FMLInitializationEvent;
import cpw.mods.fml.common.event.FMLPreInitializationEvent;
import cpw.mods.fml.common.event.FMLServerStartedEvent;
import cpw.mods.fml.common.event.FMLServerStartingEvent;
import cpw.mods.fml.common.event.FMLServerStoppingEvent;

/**
 * A server's mod. Adds no blocks or items, so clients connect without it.
 * It keeps AI players in the world (the "body"), serves the local bridge their brains talk to, and starts those
 * brains as processes of its own.
 * <p>
 * A client may have it too, for one thing: the AI player's panel through the game connection ({@link PanelTunnel}),
 * over the mod's one network channel.
 */
@Mod(
    modid = AiPlayerMod.MODID,
    name = "Alu AI Player",
    version = Tags.VERSION,
    acceptedMinecraftVersions = "[1.7.10]",
    acceptableRemoteVersions = "*")
public class AiPlayerMod {

    public static final String MODID = "aiplayer";
    public static final Logger LOG = LogManager.getLogger(MODID);

    @SidedProxy(clientSide = "alu.aiplayer.client.ClientProxy", serverSide = "alu.aiplayer.CommonProxy")
    public static CommonProxy proxy;

    private static AiPlayerMod instance;

    private File configDir;
    private ModConfig config;
    private BridgeServer bridge;
    private BotManager bots;
    private ServerEvents events;
    private BlueprintStore blueprints;
    private BrainHost brainHost;
    private BrainSupervisor.Settings brainSettings;
    private BrainSupervisor brains;
    private PanelTunnel tunnel;

    public AiPlayerMod() {
        instance = this;
    }

    public static BotManager bots() {
        return instance == null ? null : instance.bots;
    }

    public static ModConfig config() {
        return instance.config;
    }

    public static BlueprintStore blueprints() {
        return instance.blueprints;
    }

    @Mod.EventHandler
    public void preInit(FMLPreInitializationEvent event) {
        configDir = new File(event.getModConfigurationDirectory(), "aiplayer");
        config = ModConfig.load(new File(configDir, "aiplayer.json"));
        blueprints = new BlueprintStore(new File(configDir, "schematics"));
    }

    @Mod.EventHandler
    public void init(FMLInitializationEvent event) {
        tunnel = new PanelTunnel();
        FMLCommonHandler.instance()
            .bus()
            .register(tunnel);
        proxy.init(tunnel);
    }

    @Mod.EventHandler
    public void serverStarting(FMLServerStartingEvent event) {
        bridge = new BridgeServer(config.bridgeHost, config.bridgePort, new File(configDir, "bridge-token.txt"));
        bots = new BotManager(config, bridge);
        new BridgeApi(bridge, bots).registerAll();
        brainSettings = new BrainSupervisor.Settings();
        brains = newSupervisor(
            brainSettings,
            event.getServer()
                .getFile("aiplayer"));
        alu.aiplayer.bridge.BrainApi.register(bridge, brains);
        tunnel.serverStarting(config, brains);
        events = new ServerEvents(bridge, bots, brainHost, brains);
        MinecraftForge.EVENT_BUS.register(events);
        FMLCommonHandler.instance()
            .bus()
            .register(events);
        event.registerServerCommand(new CommandAiPlayer(bots, brains));
        event.registerServerCommand(new CommandAiTeam(bots));
        event.registerServerCommand(new CommandHighlight());
        alu.aiplayer.bot.WaypointShare.listen(bridge, bots);
        alu.aiplayer.bot.QuestPartyRewards.register();
    }

    @Mod.EventHandler
    public void serverStarted(FMLServerStartedEvent event) {
        bots.onServerStarted();
        // By now every mod is set up, the pack's own among them.
        alu.aiplayer.util.PackVersion.Found pack = alu.aiplayer.util.PackVersion.detect();
        if (pack == null) {
            LOG.info("The GTNH pack version is not known (NewHorizonsCoreMod is absent or its config names none)");
        } else {
            LOG.info("GTNH pack version {} (from {})", pack.version(), pack.source());
            bridge.setPackVersion(pack.version());
            brainSettings.packVersion = pack.version();
        }
        // Which world this is, for what the brains keep per world. Without it they keep everything as one.
        try {
            String worldId = alu.aiplayer.util.WorldId.of(net.minecraftforge.common.DimensionManager.getCurrentSaveRootDirectory());
            String worldName = net.minecraft.server.MinecraftServer.getServer()
                .getFolderName();
            LOG.info("World {} ({})", worldName, worldId);
            bridge.setWorld(worldId, worldName);
            brainSettings.worldId = worldId;
            brainSettings.worldName = worldName;
        } catch (java.io.IOException | RuntimeException e) {
            LOG.warn("The world's id could not be read or written, so the brains are not told which world this is", e);
        }
        bridge.start();
        brains.start();
        // By now mods and scripts have finished changing recipes.
        RecipeBook.reset();
        RecipeBook.buildInBackground();
    }

    @Mod.EventHandler
    public void serverStopping(FMLServerStoppingEvent event) {
        if (bridge == null) return;
        tunnel.serverStopping();
        bridge.emit("server.stopping", null);
        // Their standard input ends here, which is how a brain is asked to stop; none outlives the server.
        brains.shutdown();
        alu.aiplayer.bot.QuestPartyRewards.unregister();
        alu.aiplayer.bot.WaypointShare.stop();
        alu.aiplayer.bot.BlockHighlights.clear();
        bots.onServerStopping();
        bridge.stop();
        MinecraftForge.EVENT_BUS.unregister(events);
        FMLCommonHandler.instance()
            .bus()
            .unregister(events);
        bridge = null;
        bots = null;
        events = null;
        brains = null;
        brainHost = null;
        brainSettings = null;
    }

    /**
     * The supervisor of the brain processes, which keeps everything under {@code home}, the server's aiplayer
     * directory. Two JVM properties change what it runs, for development only:
     * {@code -Daiplayer.dev.brainDir=<dir>} runs the brain of a working tree in place of the jar's, and
     * {@code -Daiplayer.dev.noBrains=true} starts none.
     */
    private BrainSupervisor newSupervisor(BrainSupervisor.Settings settings, File home) {
        settings.home = home;
        settings.panelHost = config.panelHost;
        settings.panelPort = config.panelPort;
        settings.maxSubordinates = config.maxSubordinates;
        settings.noBrains = Boolean.parseBoolean(System.getProperty("aiplayer.dev.noBrains", "false"));
        String dev = System.getProperty("aiplayer.dev.brainDir", "")
            .trim();
        if (!dev.isEmpty()) settings.devBrainDir = new File(dev).getAbsoluteFile();
        BrainRuntime runtime = new BrainRuntime(
            new File(home, "runtime"),
            Platform.current(),
            BrainRuntime.jarResources(),
            BrainRuntime.httpFetcher(proxy(config.brainProxy)),
            config.nodeMirror,
            LOG::info);
        if (!runtime.hasBrain() && settings.devBrainDir == null && !settings.noBrains) {
            LOG.warn(
                "This build of the mod carries no brain (it was built without one), so no AI player can think. "
                    + "Install a release jar.");
        }
        int places = Math.min(BrainSupervisor.MAX_SUBORDINATES, settings.maxSubordinates);
        if (bots.maxBots() < 1 + places) {
            LOG.warn(
                "maxBots is {} in aiplayer.json: the leader may call in {} bots, but only {} of them can be in the "
                    + "game at once. Set maxBots to {} to have room for all.",
                bots.maxBots(),
                places,
                Math.max(0, bots.maxBots() - 1),
                1 + places);
        }
        brainHost = new BrainHost(config, bridge, bots);
        return new BrainSupervisor(
            settings,
            new BrainLauncher(runtime, settings.devBrainDir, System.getenv(), config.brainProxy),
            BrainSupervisor.worker(),
            brainHost);
    }

    /** The proxy named by a setting like http://host:port, or null when there is none or it cannot be read. */
    private static java.net.Proxy proxy(String url) {
        String u = url == null ? "" : url.trim();
        if (u.isEmpty()) return null;
        try {
            java.net.URI uri = new java.net.URI(u);
            if (uri.getHost() == null || uri.getPort() < 0) throw new IllegalArgumentException("no host and port");
            return new java.net.Proxy(
                java.net.Proxy.Type.HTTP,
                java.net.InetSocketAddress.createUnresolved(uri.getHost(), uri.getPort()));
        } catch (java.net.URISyntaxException | IllegalArgumentException e) {
            LOG.warn("brainProxy in aiplayer.json is not like http://host:port ({}); downloading without a proxy", u);
            return null;
        }
    }
}
