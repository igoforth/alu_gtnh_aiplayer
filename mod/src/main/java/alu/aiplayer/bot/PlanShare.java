package alu.aiplayer.bot;

import java.lang.reflect.Method;

import net.minecraft.entity.player.EntityPlayerMP;
import net.minecraft.nbt.NBTTagCompound;
import net.minecraft.nbt.NBTTagList;
import net.minecraft.nbt.NBTTagString;

import com.google.gson.JsonObject;

import alu.aiplayer.AiPlayerMod;
import alu.aiplayer.bridge.RpcException;

/**
 * A production plan shared in chat for the players who run GTNH Planner ({@code com.gtnhplanner}), a client mod. Its
 * Share in chat puts a whole plan on Not Enough Items' chat item link: the client hands NEI's server side a payload,
 * and the server keeps it with every client under a short id and prints a chat line whose click names that id. The
 * link's item is a paper named after the plan; a client with the planner shows the line as "<player> shared the plan
 * [name]" and opens the plan on a click, any other client sees NEI's own line and gets a paper bookmark.
 *
 * A bot shares a plan by handing NEI's server side that same payload. The plan is the planner's own text and is passed
 * on as it is; nothing here reads it.
 *
 * NEI is reached by name only; without it, or with a version that links no payloads, sharing answers not_found.
 */
public final class PlanShare {

    private PlanShare() {}

    public static final int NAME_MAX = 64;
    /** NEI's packet from a client holds under 32 KiB, and the planner refuses a payload over 30,000 bytes. */
    public static final int DATA_MAX = 28000;

    private static final Method SEND;

    static {
        Method send = null;
        try {
            send = Class.forName("codechicken.nei.NEIServerUtils")
                .getMethod("sendChatItemLink", EntityPlayerMP.class, NBTTagCompound.class);
        } catch (ClassNotFoundException | NoSuchMethodException e) {
            // No NEI, or one from before payload links.
        } catch (Throwable t) {
            AiPlayerMod.LOG.warn("Not Enough Items is here but its chat item link cannot be reached; bots cannot share plans", t);
        }
        SEND = send;
    }

    public static boolean available() {
        return SEND != null;
    }

    /**
     * Shares a plan with every player as this bot, the way the planner's Share in chat does. Returns what was sent:
     * {name, chars}.
     */
    public static JsonObject share(Bot bot, String name, String data) {
        if (!available()) {
            throw RpcException.notFound("this server's Not Enough Items cannot link a plan in chat, so the plan cannot be shared there");
        }
        name = clean(name);
        if (name.isEmpty()) throw RpcException.badRequest("name is empty");
        if (data == null || data.isEmpty()) throw RpcException.badRequest("data is empty");
        if (data.length() > DATA_MAX) {
            throw RpcException.tooLarge("the plan takes " + data.length() + " characters and a chat link holds at most " + DATA_MAX);
        }

        NBTTagCompound display = new NBTTagCompound();
        display.setString("Name", name);
        NBTTagList lore = new NBTTagList();
        lore.appendTag(new NBTTagString("\u00a77A plan from GTNH Planner"));
        display.setTag("Lore", lore);
        NBTTagCompound tag = new NBTTagCompound();
        tag.setTag("display", display);
        // An item as NEI writes one: the registry name, not the numeric id.
        NBTTagCompound paper = new NBTTagCompound();
        paper.setString("strId", "minecraft:paper");
        paper.setInteger("Count", 1);
        paper.setInteger("Damage", 0);
        paper.setTag("tag", tag);

        NBTTagCompound payload = new NBTTagCompound();
        payload.setString("linkType", "item");
        payload.setTag("item", paper);
        payload.setTag("items", new NBTTagList());
        payload.setTag("recipes", new NBTTagList());
        payload.setString("gtnhplanner_data", data);
        payload.setString("gtnhplanner_name", name);
        try {
            SEND.invoke(null, bot.player(), payload);
        } catch (Throwable t) {
            AiPlayerMod.LOG.warn("Sharing a plan for bot {} failed", bot.name, t);
            throw new RpcException("internal", "sharing the plan failed: " + t);
        }
        JsonObject o = new JsonObject();
        o.addProperty("name", name);
        o.addProperty("chars", data.length());
        return o;
    }

    /**
     * One line without control characters or formatting codes, and without the quotes and backslashes the planner
     * keeps out of a plan's name, at most NAME_MAX characters.
     */
    private static String clean(String text) {
        if (text == null) return "";
        String s = text.replaceAll("[\\u0000-\\u001f\\u007f\\u00a7]+", " ")
            .replace('"', '\'')
            .replace('\\', '/')
            .trim();
        return s.length() > NAME_MAX ? s.substring(0, NAME_MAX) : s;
    }
}
