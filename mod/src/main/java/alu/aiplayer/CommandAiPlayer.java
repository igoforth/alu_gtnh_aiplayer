package alu.aiplayer;

import java.io.File;
import java.io.FileDescriptor;
import java.io.FileOutputStream;
import java.io.PrintStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;

import net.minecraft.command.CommandBase;
import net.minecraft.command.ICommandSender;
import net.minecraft.command.WrongUsageException;
import net.minecraft.entity.player.EntityPlayerMP;
import net.minecraft.server.MinecraftServer;
import net.minecraft.util.ChatComponentText;

import alu.aiplayer.bot.Bot;
import alu.aiplayer.bot.BotManager;
import alu.aiplayer.brain.BrainSupervisor;
import alu.aiplayer.bridge.RpcException;
import alu.aiplayer.util.J;

import com.google.gson.JsonObject;

/**
 * /aiplayer, for server operators: a way to see and stop bots from inside the game when no brain is at hand, and to
 * start, stop and look at the brain processes themselves.
 */
public final class CommandAiPlayer extends CommandBase {

    private final BotManager bots;
    private final BrainSupervisor brains;

    CommandAiPlayer(BotManager bots, BrainSupervisor brains) {
        this.bots = bots;
        this.brains = brains;
    }

    @Override
    public String getCommandName() {
        return "aiplayer";
    }

    @Override
    public int getRequiredPermissionLevel() {
        return 2;
    }

    @Override
    public String getCommandUsage(ICommandSender sender) {
        return "/aiplayer list | spawn <name> | despawn <name> | stop <name> | brain start|stop|restart|status [id]"
            + " | panel";
    }

    @Override
    public void processCommand(ICommandSender sender, String[] args) {
        if (args.length == 0) throw new WrongUsageException(getCommandUsage(sender));
        try {
            switch (args[0]) {
                case "list":
                    if (bots.all()
                        .isEmpty()) reply(sender, "No AI players.");
                    for (Bot b : bots.all()) {
                        if (!b.online()) {
                            reply(sender, b.name + ": offline");
                            continue;
                        }
                        String task = b.tasks.active() == null ? "idle" : b.tasks.active().type;
                        reply(
                            sender,
                            b.name + ": dim "
                                + b.player().dimension
                                + " at "
                                + b.blockX()
                                + " "
                                + b.blockY()
                                + " "
                                + b.blockZ()
                                + ", "
                                + task);
                    }
                    break;
                case "spawn": {
                    String name = arg(sender, args);
                    double[] pos = null;
                    Integer dim = null;
                    if (sender instanceof EntityPlayerMP) {
                        EntityPlayerMP p = (EntityPlayerMP) sender;
                        pos = new double[] { p.posX, p.posY, p.posZ };
                        dim = p.dimension;
                    }
                    Bot existing = bots.find(name);
                    // A bot that has been online before returns to where it logged out.
                    Bot b = bots.spawn(name, dim, existing == null ? pos : null, null);
                    reply(sender, b.name + " is online.");
                    break;
                }
                case "despawn":
                    bots.despawn(bots.require(arg(sender, args)));
                    reply(sender, "Logged out.");
                    break;
                case "stop": {
                    int n = bots.require(arg(sender, args)).tasks.cancel(null)
                        .size();
                    reply(sender, "Canceled " + n + " task(s).");
                    break;
                }
                case "brain":
                    brain(sender, args);
                    break;
                case "panel":
                    panel(sender);
                    break;
                default:
                    throw new WrongUsageException(getCommandUsage(sender));
            }
        } catch (RpcException e) {
            reply(sender, e.getMessage());
        }
    }

    /** Starts, stops and shows brain processes; without an id, the leader's. */
    private void brain(ICommandSender sender, String[] args) {
        if (args.length < 2) throw new WrongUsageException(getCommandUsage(sender));
        String id = args.length > 2 ? args[2] : BrainSupervisor.LEADER;
        switch (args[1]) {
            case "start":
                reply(sender, brains.startNow(id));
                break;
            case "stop":
                reply(sender, brains.stopNow(id));
                break;
            case "restart":
                reply(sender, brains.restart(id));
                break;
            case "status":
                for (String line : brains.status()) reply(sender, line);
                break;
            default:
                throw new WrongUsageException(getCommandUsage(sender));
        }
    }

    /**
     * Where the leader's panel is and its password, for whoever sits at the server's console. Refused to players and
     * to remote consoles, and written to the console's own output rather than through the log, which goes to a file
     * that is passed around when something needs debugging.
     */
    private void panel(ICommandSender sender) {
        if (!(sender instanceof MinecraftServer)) {
            reply(sender, "Only the server's own console may ask for the panel's password.");
            return;
        }
        String url = brains.panelUrl();
        File file = brains.leaderConfigFile();
        String password = null;
        try {
            if (file.isFile()) {
                JsonObject panel = J.object(
                    J.parseObject(new String(Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8)),
                    "panel");
                password = J.str(panel, "password", null);
            }
        } catch (java.io.IOException | RuntimeException e) {
            reply(sender, "Cannot read " + file + ": " + e);
            return;
        }
        if (url == null) reply(sender, "The leader's brain has not said where its panel is; see /aiplayer brain status.");
        if (password == null || password.isEmpty()) {
            reply(sender, "No panel password is set yet in " + file + "; the brain makes one the first time it starts.");
            return;
        }
        PrintStream console = new PrintStream(new FileOutputStream(FileDescriptor.out), true);
        console.println("[aiplayer] Panel: " + (url == null ? "(not listening yet)" : url) + "  password: " + password);
    }

    private String arg(ICommandSender sender, String[] args) {
        if (args.length < 2) throw new WrongUsageException(getCommandUsage(sender));
        return args[1];
    }

    private static void reply(ICommandSender sender, String text) {
        sender.addChatMessage(new ChatComponentText("[aiplayer] " + text));
    }

    @Override
    public List<String> addTabCompletionOptions(ICommandSender sender, String[] args) {
        if (args.length == 1) {
            return getListOfStringsMatchingLastWord(args, "list", "spawn", "despawn", "stop", "brain", "panel");
        }
        if (args.length == 2 && args[0].equals("brain")) {
            return getListOfStringsMatchingLastWord(args, "start", "stop", "restart", "status");
        }
        if (args.length == 2 && !args[0].equals("panel")) {
            List<String> names = new ArrayList<>();
            for (Bot b : bots.all()) names.add(b.name);
            return getListOfStringsMatchingLastWord(args, names.toArray(new String[0]));
        }
        return new ArrayList<>(Arrays.<String>asList());
    }
}
