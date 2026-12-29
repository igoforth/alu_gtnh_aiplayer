package alu.aiplayer.world;

import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.function.Consumer;

import net.minecraft.entity.player.EntityPlayerMP;
import net.minecraft.item.Item;
import net.minecraft.item.ItemStack;
import net.minecraft.nbt.NBTBase;
import net.minecraft.nbt.NBTTagCompound;
import net.minecraft.nbt.NBTTagList;
import net.minecraft.server.MinecraftServer;

import com.github.bsideup.jabel.Desugar;
import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonPrimitive;

import betterquesting.api.api.QuestingAPI;
import betterquesting.api.properties.NativeProps;
import betterquesting.api.questing.IQuest;
import betterquesting.api.questing.IQuestLine;
import betterquesting.api.questing.party.IParty;
import betterquesting.api.questing.rewards.IReward;
import betterquesting.api.questing.tasks.ITask;
import betterquesting.api2.storage.DBEntry;
import betterquesting.api2.utils.QuestTranslation;
import betterquesting.questing.QuestDatabase;
import betterquesting.questing.QuestLineDatabase;
import betterquesting.questing.party.PartyManager;
import betterquesting.storage.NameCache;
import bq_standard.rewards.RewardChoice;
import bq_standard.tasks.base.TaskProgressableBase;
import cpw.mods.fml.common.Loader;

import alu.aiplayer.bridge.RpcException;
import alu.aiplayer.util.J;
import alu.aiplayer.util.Names;
import alu.aiplayer.util.Reflect;

/**
 * The quest book (BetterQuesting), read on the server: its chapters, the quests in them with what each asks for
 * and gives, and how far a player has got. Nothing here changes anyone's progress.
 * <p>
 * Only {@link #present()} may be called without knowing the mod is installed; every other method touches its
 * classes.
 */
public final class Quests {

    private Quests() {}

    public static boolean present() {
        return Loader.isModLoaded("betterquesting");
    }

    private static String plain(String s) {
        if (s == null) return "";
        // Colour and style codes mean nothing outside the game.
        return s.replaceAll("\u00a7.", "")
            .replace("\r", "")
            .trim();
    }

    public static String name(UUID id, IQuest q) {
        return Reflect.or(id.toString(), () -> plain(QuestTranslation.translateQuestName(id, q)));
    }

    private static String description(UUID id, IQuest q) {
        return Reflect.or("", () -> plain(QuestTranslation.translateQuestDescription(id, q)));
    }

    /** The player whose progress is asked about: someone online, or anyone the quest book has seen. */
    public static UUID player(String name) {
        if (name == null || name.isEmpty()) return null;
        EntityPlayerMP online = MinecraftServer.getServer()
            .getConfigurationManager()
            .func_152612_a(name);
        if (online != null) return online.getUniqueID();
        UUID known = NameCache.INSTANCE.getUUID(name);
        if (known == null) throw RpcException.notFound("the quest book knows no player named " + name);
        return known;
    }

    /**
     * "complete", "complete, reward unclaimed", "available", "available, repeatable (done before)" or "locked"; null
     * without a player.
     */
    public static String state(IQuest q, UUID who) {
        if (who == null) return null;
        if (again(q, who)) return "available, repeatable (done before)";
        if (q.isComplete(who)) return q.hasClaimed(who) ? "complete" : "complete, reward unclaimed";
        return q.isUnlocked(who) ? "available" : "locked";
    }

    /**
     * Whether a quest that can be done over is waiting to be done again. When its time is up the quest book keeps it
     * as completed, takes its claim away and resets its tasks: it then reads as "complete, not claimed" although
     * there is nothing to claim until its tasks are done once more (QuestInstance.getState: REPEATABLE).
     */
    public static boolean again(IQuest q, UUID who) {
        if (!q.isComplete(who) || q.hasClaimed(who) || q.getProperty(NativeProps.REPEAT_TIME) < 0) return false;
        List<DBEntry<ITask>> tasks = q.getTasks()
            .getEntries();
        if (tasks.isEmpty()) return true;
        int done = 0;
        for (DBEntry<ITask> t : tasks) if (t.getValue()
            .isComplete(who)) done++;
        return !q.getProperty(NativeProps.LOGIC_TASK)
            .getResult(done, tasks.size());
    }

    /**
     * Everything one player has finished, as ids only. The book itself is the same for everybody and whoever asks
     * can keep a copy; who has done what lives in the save and changes while people play.
     */
    public static JsonObject progress(String name) {
        JsonObject out = J.obj("player", name);
        JsonArray completed = new JsonArray();
        JsonArray unclaimed = new JsonArray();
        JsonArray repeatable = new JsonArray();
        J.put(out, "completed", completed, "unclaimed", unclaimed, "repeatable", repeatable);
        UUID who;
        try {
            who = player(name);
        } catch (RpcException unknown) {
            out.addProperty("known", false);
            return out;
        }
        alu.aiplayer.bot.QuestPartyRewards.reconcileForPlayer(who);
        for (Map.Entry<UUID, IQuest> e : new ArrayList<>(QuestDatabase.INSTANCE.entrySet())) {
            IQuest q = e.getValue();
            if (!q.isComplete(who)) continue;
            String id = shortId(e.getKey());
            completed.add(new JsonPrimitive(id));
            if (again(q, who)) repeatable.add(new JsonPrimitive(id));
            else if (!q.hasClaimed(who) && q.getRewards()
                .size() > 0) unclaimed.add(new JsonPrimitive(id));
        }
        return out;
    }

    /** Which chapter each quest is in (the first one, for quests shown in several). */
    private static Map<UUID, String> chapters() {
        Map<UUID, String> out = new HashMap<>();
        for (Map.Entry<UUID, IQuestLine> line : QuestLineDatabase.INSTANCE.getOrderedEntries()) {
            String title = plain(QuestTranslation.translateQuestLineName(line));
            for (UUID quest : new ArrayList<>(
                line.getValue()
                    .keySet())) {
                out.putIfAbsent(quest, title);
            }
        }
        return out;
    }

    public static JsonObject lines(UUID who) {
        alu.aiplayer.bot.QuestPartyRewards.reconcileForPlayer(who);
        JsonArray lines = new JsonArray();
        for (Map.Entry<UUID, IQuestLine> line : QuestLineDatabase.INSTANCE.getOrderedEntries()) {
            JsonObject o = J.obj("name", plain(QuestTranslation.translateQuestLineName(line)));
            int total = 0, complete = 0, available = 0;
            for (UUID id : new ArrayList<>(
                line.getValue()
                    .keySet())) {
                IQuest q = QuestDatabase.INSTANCE.get(id);
                if (q == null) continue;
                total++;
                if (who == null) continue;
                if (again(q, who)) available++;
                else if (q.isComplete(who)) complete++;
                else if (q.isUnlocked(who)) available++;
            }
            o.addProperty("quests", total);
            if (who != null) J.put(o, "complete", complete, "available", available);
            lines.add(o);
        }
        return J.obj("lines", lines, "quests", QuestDatabase.INSTANCE.size());
    }

    @Desugar
    private record Hit(int score, UUID id, String title, String chapter, String state) {}

    /**
     * How well a quest fits the words, lower being better; -1 when one of them is neither in its title nor its text.
     */
    private static int score(String[] words, String title, UUID id, IQuest q) {
        if (words.length == 0) return 0;
        String lowTitle = title.toLowerCase(Locale.ROOT);
        String lowText = null;
        int score = lowTitle.length() / 8;
        for (String w : words) {
            if (lowTitle.contains(w)) continue;
            if (lowText == null) lowText = description(id, q).toLowerCase(Locale.ROOT);
            if (!lowText.contains(w)) return -1;
            score += 10; // found only in the text: a weaker match than in the title
        }
        return score;
    }

    /**
     * Quests by words in their title or text, by chapter, by state, or any mix of these.
     *
     * @param state "available", "complete", "locked" or null for any; needs {@code who}
     */
    public static JsonObject search(String query, String line, String state, UUID who, int limit) {
        if (state != null && who == null) throw RpcException.badRequest("state needs a player");
        alu.aiplayer.bot.QuestPartyRewards.reconcileForPlayer(who);
        String[] words = query == null || query.trim()
            .isEmpty() ? new String[0]
                : query.trim()
                    .toLowerCase(Locale.ROOT)
                    .split("\\s+");
        String wantLine = line == null ? null
            : line.trim()
                .toLowerCase(Locale.ROOT);
        Map<UUID, String> chapters = chapters();
        List<Hit> hits = new ArrayList<>();
        for (Map.Entry<UUID, IQuest> e : new ArrayList<>(QuestDatabase.INSTANCE.entrySet())) {
            UUID id = e.getKey();
            IQuest q = e.getValue();
            String chapter = chapters.get(id);
            if (wantLine != null && (chapter == null || !chapter.toLowerCase(Locale.ROOT)
                .contains(wantLine))) continue;
            String st = state(q, who);
            if (state != null && (st == null || !st.startsWith(state))) continue;
            String title = name(id, q);
            int score = score(words, title, id, q);
            if (score >= 0) hits.add(new Hit(score, id, title, chapter, st));
        }
        hits.sort(Comparator.comparingInt(Hit::score));
        JsonArray quests = new JsonArray();
        for (Hit h : hits) {
            if (quests.size() >= limit) break;
            JsonObject o = J.obj("id", shortId(h.id), "name", h.title);
            if (h.chapter != null) o.addProperty("line", h.chapter);
            if (h.state != null) o.addProperty("state", h.state);
            quests.add(o);
        }
        return J.obj("quests", quests, "total", hits.size());
    }

    private static final String LEGACY = "00000000-0000-0000-0000-";

    /** Old quests carry a number dressed up as a UUID; that number alone is easier to pass around. */
    public static String shortId(UUID id) {
        String s = id.toString();
        if (!s.startsWith(LEGACY)) return s;
        String tail = s.substring(LEGACY.length())
            .replaceFirst("^0+", "");
        return tail.isEmpty() ? "0" : tail;
    }

    /** A quest by the id quest.search and quest.get give: a short hex number or a UUID. */
    public static Map.Entry<UUID, IQuest> find(String id) {
        String want = id.trim()
            .toLowerCase(Locale.ROOT);
        UUID key;
        try {
            if (want.matches("[0-9a-f]{1,12}")) {
                key = UUID.fromString(LEGACY + "000000000000".substring(want.length()) + want);
            } else {
                key = UUID.fromString(want);
            }
        } catch (IllegalArgumentException e) {
            throw RpcException.badRequest("not a quest id: " + id);
        }
        IQuest q = QuestDatabase.INSTANCE.get(key);
        if (q == null) throw RpcException.notFound("there is no quest with id " + id);
        return new java.util.AbstractMap.SimpleImmutableEntry<>(key, q);
    }

    public static JsonObject get(String id, UUID who) {
        Map.Entry<UUID, IQuest> e = find(id);
        IQuest q = e.getValue();
        alu.aiplayer.bot.QuestPartyRewards.reconcileQuestForPlayer(e.getKey(), q, who);
        JsonObject o = J.obj("id", shortId(e.getKey()), "name", name(e.getKey(), q));
        String chapter = chapters().get(e.getKey());
        if (chapter != null) o.addProperty("line", chapter);
        String text = description(e.getKey(), q);
        if (text.length() > 3000) text = text.substring(0, 3000) + " …";
        o.addProperty("description", text);
        String st = state(q, who);
        if (st != null) o.addProperty("state", st);
        if (who != null) {
            JsonObject party = party(who);
            if (party != null) o.add("party", party);
            EntityPlayerMP online = online(who);
            if (online != null) o.add("buttons", buttons(q, online));
        }

        JsonArray needs = new JsonArray();
        for (UUID req : q.getRequirements()) {
            IQuest r = QuestDatabase.INSTANCE.get(req);
            if (r == null) continue;
            JsonObject n = J.obj("id", shortId(req), "name", name(req, r));
            if (who != null) n.addProperty("complete", r.isComplete(who));
            needs.add(n);
        }
        o.add("requires", needs);

        JsonArray tasks = new JsonArray();
        for (DBEntry<ITask> t : q.getTasks()
            .getEntries()) {
            ITask task = t.getValue();
            JsonObject j = J.obj("type", kind(task.getUnlocalisedName()));
            if (who != null) {
                j.addProperty("complete", task.isComplete(who));
                if (task.ignored(who)) j.addProperty("optional", true);
                JsonElement done = progress(task, who);
                if (done != null) j.add("progress", done);
            }
            describeTask(j, written(task::writeToNBT));
            tasks.add(j);
        }
        o.add("tasks", tasks);

        JsonArray rewards = new JsonArray();
        for (DBEntry<IReward> r : q.getRewards()
            .getEntries()) {
            IReward reward = r.getValue();
            JsonObject j = J.obj("type", kind(reward.getUnlocalisedName()));
            NBTTagCompound nbt = written(reward::writeToNBT);
            JsonArray items = items(nbt, "rewards");
            if (items.size() == 0) items = items(nbt, "choices");
            if (items.size() > 0) j.add("items", items);
            if (who != null && reward instanceof RewardChoice choice) {
                int chosen = choice.getSelecton(who);
                if (chosen >= 0) j.addProperty("chosen", chosen);
            }
            rewards.add(j);
        }
        o.add("rewards", rewards);
        return o;
    }

    /** What a part of a quest saves; whatever it wrote before failing is still worth showing. */
    private static NBTTagCompound written(Consumer<NBTTagCompound> part) {
        NBTTagCompound nbt = new NBTTagCompound();
        try {
            part.accept(nbt);
        } catch (Throwable ignored) {}
        return nbt;
    }

    /** The online player with this id, or null. */
    public static EntityPlayerMP online(UUID who) {
        for (Object each : MinecraftServer.getServer()
            .getConfigurationManager().playerEntityList) {
            EntityPlayerMP p = (EntityPlayerMP) each;
            if (who.equals(QuestingAPI.getQuestingUUID(p))) return p;
        }
        return null;
    }

    /**
     * The two buttons of the quest's screen as the player's client draws them: Detect/Submit is active when
     * {@code canSubmit}, Claim when the quest has rewards and {@code canClaim} (BetterQuesting's GuiQuest.updateButtons).
     */
    public static JsonObject buttons(IQuest q, EntityPlayerMP p) {
        return J.obj("submit", q.canSubmit(p), "claim", q.getRewards().size() > 0 && q.canClaim(p));
    }

    /** {name, members:[names], claimForAll, humans, rewardShares} of the player's party, or null when in none. */
    public static JsonObject party(UUID who) {
        DBEntry<IParty> entry = PartyManager.INSTANCE.getParty(who);
        if (entry == null) return null;
        JsonObject o = J.obj("name", plain(entry.getValue().getProperties().getProperty(NativeProps.NAME)));
        JsonArray members = new JsonArray();
        alu.aiplayer.bot.BotManager bots = alu.aiplayer.AiPlayerMod.bots();
        int humans = 0, partyBots = 0;
        for (UUID m : entry.getValue()
            .getMembers()) {
            if (bots != null && bots.isBotUuid(m)) partyBots++;
            else humans++;
            String n = NameCache.INSTANCE.getName(m);
            EntityPlayerMP p = online(m);
            members.add(new JsonPrimitive(p != null ? p.getCommandSenderName() : n != null ? n : m.toString()));
        }
        boolean sync = drethic.questbook.config.QBConfig.syncQuestRewards;
        J.put(o,
            "members", members,
            // Ticks and hand-ins always count for every member; a claim marks every member as claimed only with this set.
            "claimForAll", sync,
            "humans", humans,
            "rewardShares", alu.aiplayer.bot.PartyRewardPool.rewardShares(humans, partyBots, sync));
        return o;
    }

    /**
     * How far the player has got with a task that counts something, as the task keeps it: one number per item or
     * fluid it asks for (handed in or seen so far), or a single number (kills, experience). Null for tasks that count
     * nothing (a checkbox, a place).
     */
    public static JsonElement progress(ITask task, UUID who) {
        if (!(task instanceof TaskProgressableBase<?> counting)) return null;
        Object v = Reflect.or(null, () -> counting.getUsersProgress(who));
        if (v instanceof int[] counts) {
            JsonArray a = new JsonArray();
            for (int n : counts) a.add(new JsonPrimitive(n));
            return a;
        }
        return v instanceof Number n ? new JsonPrimitive(n) : null;
    }

    /**
     * Whether the tasks done (or optional) satisfy the quest's task logic, as BetterQuesting's own update counts them:
     * then it marks the quest complete at its next check of the player.
     */
    public static boolean tasksSatisfied(IQuest q, UUID who) {
        int done = 0, total = 0;
        for (DBEntry<ITask> t : q.getTasks()
            .getEntries()) {
            total++;
            if (t.getValue()
                .isComplete(who)
                || t.getValue()
                    .ignored(who))
                done++;
        }
        return total == 0 || q.getProperty(NativeProps.LOGIC_TASK)
            .getResult(done, total);
    }

    /** "bq_standard.task.retrieval" reads better as "retrieval". */
    public static String kind(String unlocalised) {
        if (unlocalised == null) return "unknown";
        int dot = unlocalised.lastIndexOf('.');
        return dot >= 0 && dot < unlocalised.length() - 1 ? unlocalised.substring(dot + 1) : unlocalised;
    }

    private static void describeTask(JsonObject j, NBTTagCompound nbt) {
        JsonArray items = items(nbt, "requiredItems");
        if (items.size() > 0) j.add("items", items);
        if (nbt.hasKey("consume")) j.addProperty("consumed", nbt.getBoolean("consume"));
        if (nbt.hasKey("requiredFluids", 9)) {
            JsonArray fluids = new JsonArray();
            NBTTagList list = nbt.getTagList("requiredFluids", 10);
            for (int i = 0; i < list.tagCount(); i++) {
                NBTTagCompound f = list.getCompoundTagAt(i);
                fluids.add(J.obj("fluid", f.getString("FluidName"), "mb", f.getInteger("Amount")));
            }
            if (fluids.size() > 0) j.add("fluids", fluids);
        }
        if (nbt.hasKey("target", 8)) {
            // Hunting tasks name a creature and how many.
            j.addProperty("target", nbt.getString("target"));
            if (nbt.hasKey("required")) j.addProperty("count", nbt.getInteger("required"));
        }
        if (nbt.hasKey("posX") && nbt.hasKey("posZ")) {
            JsonObject at = J.obj("x", nbt.getInteger("posX"), "y", nbt.getInteger("posY"), "z", nbt.getInteger("posZ"));
            if (nbt.hasKey("dimension")) at.addProperty("dim", nbt.getInteger("dimension"));
            j.add("location", at);
        }
    }

    /** The items in one of the lists quest tasks and rewards keep, as the quest book stores them. */
    private static JsonArray items(NBTTagCompound nbt, String key) {
        JsonArray out = new JsonArray();
        if (!nbt.hasKey(key, 9)) return out;
        NBTTagList list = nbt.getTagList(key, 10);
        for (int i = 0; i < list.tagCount(); i++) {
            NBTTagCompound it = list.getCompoundTagAt(i);
            JsonObject o = new JsonObject();
            NBTBase rawId = it.getTag("id");
            Item item = null;
            if (rawId != null && rawId.getId() == 8) {
                String id = it.getString("id");
                o.addProperty("id", id);
                item = Names.item(id);
            } else if (rawId != null) {
                item = Item.getItemById(it.getShort("id"));
                if (item != null) o.addProperty("id", Names.itemId(item));
            }
            int meta = it.getShort("Damage");
            int count = it.hasKey("Count", 3) ? it.getInteger("Count") : it.getByte("Count");
            if (meta >= 0 && meta != 32767) o.addProperty("meta", meta);
            o.addProperty("count", Math.max(1, count));
            if (item != null) {
                // Without one the id is enough to look it up.
                ItemStack one = new ItemStack(item, 1, meta == 32767 ? 0 : Math.max(0, meta));
                String name = Reflect.or(null, one::getDisplayName);
                if (name != null) o.addProperty("name", name);
            }
            String ore = it.getString("OreDict");
            if (ore != null && !ore.isEmpty()) o.addProperty("ore", ore);
            out.add(o);
        }
        return out;
    }
}
