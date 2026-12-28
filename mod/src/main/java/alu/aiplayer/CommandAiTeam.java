package alu.aiplayer;

import java.util.ArrayList;
import java.util.List;

import net.minecraft.command.CommandBase;
import net.minecraft.command.ICommandSender;
import net.minecraft.command.WrongUsageException;
import net.minecraft.entity.player.EntityPlayerMP;
import net.minecraft.util.ChatComponentText;

import alu.aiplayer.bot.Bot;
import alu.aiplayer.bot.BotManager;
import alu.aiplayer.bot.Teams;

/**
 * {@code /aiteam} — lets any survival player invite bots into all three GTNH team/party systems at once
 * (ServerUtilities claims, GTNH Teams shared wallet/veins, and BetterQuesting quest party/vending unlocks), using the
 * player's own normal permissions in each mod, and has online bots accept the invites immediately.
 */
public final class CommandAiTeam extends CommandBase {

    private final BotManager bots;

    CommandAiTeam(BotManager bots) {
        this.bots = bots;
    }

    @Override
    public String getCommandName() {
        return "aiteam";
    }

    @Override
    public int getRequiredPermissionLevel() {
        return 0;
    }

    @Override
    public boolean canCommandSenderUseCommand(ICommandSender sender) {
        return true;
    }

    @Override
    public String getCommandUsage(ICommandSender sender) {
        return "/aiteam [invite [bot|all] | status [bot]]";
    }

    @Override
    public void processCommand(ICommandSender sender, String[] args) {
        String action = args.length == 0 ? "invite" : args[0].toLowerCase();
        if ("status".equals(action)) {
            String target = args.length >= 2 ? args[1] : null;
            List<Bot> list = targets(target);
            if (list.isEmpty()) {
                reply(sender, target == null ? "No AI players known yet." : "No AI player named " + target + ".");
                return;
            }
            for (Bot b : list) reply(sender, Teams.summaryLine(b));
            return;
        }
        if ("invite".equals(action) || (args.length == 1 && bots.find(args[0]) != null)) {
            if (!(sender instanceof EntityPlayerMP player)) {
                reply(sender, "Run /aiteam from your in-game player so it invites bots to your teams and party.");
                return;
            }
            String target = "invite".equals(action) ? (args.length >= 2 ? args[1] : "all") : args[0];
            List<Bot> list = "all".equalsIgnoreCase(target) ? new ArrayList<>(bots.all()) : targets(target);
            if (list.isEmpty()) {
                reply(sender, "all".equalsIgnoreCase(target) ? "No AI players known yet." : "No AI player named " + target + ".");
                return;
            }
            for (Bot b : list) reply(sender, Teams.inviteAndJoin(player, b));
            return;
        }
        throw new WrongUsageException(getCommandUsage(sender));
    }

    private List<Bot> targets(String name) {
        if (name == null || "all".equalsIgnoreCase(name)) return new ArrayList<>(bots.all());
        Bot found = bots.find(name);
        List<Bot> out = new ArrayList<>();
        if (found != null) out.add(found);
        return out;
    }

    private static void reply(ICommandSender sender, String text) {
        sender.addChatMessage(new ChatComponentText("[aiteam] " + text));
    }

    @Override
    public List<String> addTabCompletionOptions(ICommandSender sender, String[] args) {
        if (args.length == 1) {
            List<String> opts = new ArrayList<>();
            opts.add("invite");
            opts.add("status");
            for (Bot b : bots.all()) opts.add(b.name);
            return getListOfStringsMatchingLastWord(args, opts.toArray(new String[0]));
        }
        if (args.length == 2 && ("invite".equalsIgnoreCase(args[0]) || "status".equalsIgnoreCase(args[0]))) {
            List<String> opts = new ArrayList<>();
            opts.add("all");
            for (Bot b : bots.all()) opts.add(b.name);
            return getListOfStringsMatchingLastWord(args, opts.toArray(new String[0]));
        }
        return new ArrayList<>();
    }
}
