package alu.aiplayer.bot;

import java.util.Collections;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;
import java.util.UUID;
import java.util.function.Predicate;

/**
 * Pure party reward-pool rules for BetterQuesting parties containing bots (when {@code syncQuestRewards} is false).
 * <p>
 * A party with {@code H >= 1} human members has {@code H} redeemable reward shares per quest (shared across humans and
 * bots alike, except material auto-claim quests where only humans receive the auto-claims); an all-bot party has 1
 * share across the squad.
 */
public final class PartyRewardPool {

    private PartyRewardPool() {}

    /**
     * Number of redeemable reward shares per quest for a party: 1 when {@code claimForAll} is enabled, otherwise 1 per
     * human member with a floor of 1 for a non-empty all-bot party.
     */
    public static int rewardShares(int humanCount, int botCount, boolean claimForAll) {
        if (humanCount <= 0 && botCount <= 0) return 0;
        if (claimForAll) return 1;
        return Math.max(1, humanCount);
    }

    /**
     * Members whose completed quest entry should be marked {@code claimed = true} without dispensing a reward because
     * the party's reward pool for that quest is already exhausted (or reserved for humans on a material auto-claim).
     *
     * @param orderedHumans       non-bot party members ordered by claim-consumption priority (owner, admin, member)
     * @param botMembers          bot party members
     * @param hasClaimed          true when {@code IQuest.hasClaimed(uuid)} is already set
     * @param isUnclaimedComplete true when {@code uuid} completed the quest, has not claimed it, and is not waiting on a
     *                            repeatable reset ({@code !Quests.again})
     * @param autoClaim           true when the quest auto-claims material rewards on completion
     */
    public static Set<UUID> reconcile(
        List<UUID> orderedHumans,
        List<UUID> botMembers,
        Predicate<UUID> hasClaimed,
        Predicate<UUID> isUnclaimedComplete,
        boolean autoClaim) {
        if (botMembers.isEmpty()) return Collections.emptySet();
        if (!orderedHumans.isEmpty()) {
            boolean exhausted = autoClaim || allMatch(orderedHumans, hasClaimed);
            if (!exhausted) return Collections.emptySet();
            return filter(botMembers, isUnclaimedComplete);
        }
        if (botMembers.size() <= 1 || !anyMatch(botMembers, hasClaimed)) return Collections.emptySet();
        return filter(botMembers, isUnclaimedComplete);
    }

    /**
     * Members whose quest entry must additionally be marked {@code claimed = true} immediately after {@code claimer}
     * claims the quest's reward. When a bot claims in a party with humans, one unclaimed human member's reward share is
     * consumed; once all human shares are claimed, all remaining bots in the party are marked claimed as well.
     */
    public static Set<UUID> afterClaim(
        UUID claimer,
        List<UUID> orderedHumans,
        List<UUID> botMembers,
        Predicate<UUID> hasClaimed,
        Predicate<UUID> isUnclaimedComplete,
        boolean autoClaim) {
        if (claimer == null || botMembers.isEmpty()) return Collections.emptySet();
        Set<UUID> mark = new LinkedHashSet<>();
        if (botMembers.contains(claimer) && !orderedHumans.isEmpty() && !autoClaim) {
            for (UUID human : orderedHumans) {
                if (!hasClaimed.test(human)) {
                    mark.add(human);
                    break;
                }
            }
        }
        Predicate<UUID> claimedNow = u -> u.equals(claimer) || mark.contains(u) || hasClaimed.test(u);
        Predicate<UUID> unclaimedNow = u -> !claimedNow.test(u) && isUnclaimedComplete.test(u);
        mark.addAll(reconcile(orderedHumans, botMembers, claimedNow, unclaimedNow, autoClaim));
        mark.remove(claimer);
        return mark;
    }

    private static boolean allMatch(List<UUID> list, Predicate<UUID> pred) {
        for (UUID id : list) if (!pred.test(id)) return false;
        return true;
    }

    private static boolean anyMatch(List<UUID> list, Predicate<UUID> pred) {
        for (UUID id : list) if (pred.test(id)) return true;
        return false;
    }

    private static Set<UUID> filter(List<UUID> list, Predicate<UUID> pred) {
        Set<UUID> out = new LinkedHashSet<>();
        for (UUID id : list) if (pred.test(id)) out.add(id);
        return out;
    }
}
