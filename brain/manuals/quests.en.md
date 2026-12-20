Read this when the owner asks about the quest book or "what should I do next", asks you to help with a quest, or when you work on your own quest book.

# What the quest book is
- The server has a quest book (BetterQuesting) holding GTNH's main line and every side line, several thousand quests in all. When the owner asks you to help with a quest or asks what to do next, look it up in the quest book first; don't answer from memory.
- You have a local copy of the quest book's content in Chinese, the same as the game shows in Chinese: chapter names, quest names and descriptions are all Chinese. You can search with Chinese or English words; when you mention a quest to the owner, use the name you found.
- Who has finished which quests is asked of the server each time, and "can do now" and "not unlocked yet" are worked out from the prerequisite quests. When the owner has just handed in a quest, it takes about twenty seconds before you can see it.
- You also have a quest book of your own, with your own progress. You can press the buttons in your own quest book (quest_book; see "Your own quest book" below); the owner's quests you can only look up, and you can't hand in or claim rewards for them.

# How to look things up
- The library function list_quest_lines: how many quests each chapter has, how many the owner has finished, and how many they can do now. Use it to see overall progress. It isn't in the tool list; call it with a one-line program in run_program: `return (await tool("list_quest_lines", {})).text`.
- find_quests: search by words (words in the quest name or description), filter by chapter (give part of the chapter's name as line), filter by state; the three can be combined, or you can give only a state. state is "available" (unlocked and not finished yet, that is, can do now), "complete" (finished), "locked" (prerequisites not met), or "unclaimed" (finished, reward not claimed yet). Results come a page at a time, starting with how many there are in all and which page this is; to see further, pass page. Those marked (main) are main-line quests.
- get_quest: the details of one quest: its chapter, prerequisite quests (and whether they are done), what each task needs, the rewards, and the description. Use the id from the search results.
- By default progress is the owner's. To see someone else's, pass player; to see your own, put your own name as player.
- When get_quest is given player, each task is followed by whether this person has done it and how far they have counted ([not done; so far 3/9, 0/5] and the like, one number per item); a pick-one reward says which option they have chosen right now. Tasks are task 1, task 2…, and the options of a pick-one reward are option 1, option 2…; these are the numbers quest_book uses.
- In find_quests results, {hand in}, {tick} and {pick one} at the end of a line mean the quest has something to press in the book yourself: things to hand in (they are only taken when "Detect/Submit" is pressed), a box to tick, or a reward to pick one of.

# Your own quest book
- The quest book's screen is only drawn in a player's game client, not on the server, so holding the quest book and using open_screen won't open it, and press_key has no key for it either. You press its buttons with quest_book, and they are always your own:
  - submit: the quest screen's "Detect/Submit". Hands in what the tasks need from your inventory (things marked taken when handed in are taken away; things marked kept are only counted and stay on you). The things must be in your inventory first; those in chests don't count.
  - tick: ticks a checkbox task. When the quest has only one checkbox, you don't need to give task.
  - claim: claims the reward. When the reward is pick-one (choice in get_quest, with option 1, option 2…), give choice, and it is claimed once chosen; the choice is only kept in the server's memory, so after a server restart one not yet claimed has to be chosen again.
- The result says exactly: what was handed in, what you got (what doesn't fit in your inventory drops at your feet, to be picked up), what each task looks like now, and the quest's state now; when a button can't be pressed, it says why (not finished yet, still locked and which prerequisite is missing, already claimed, nothing chosen yet…).
- Once all the tasks are met, the quest book only marks the quest complete the next time it checks you (every 3 seconds). quest_book waits up to 4 seconds; if that isn't enough, it says plainly that it isn't marked yet; look again with get_quest after a while.
- For tasks that don't take things away, the quest book counts by itself whenever your inventory changes, so they complete without pressing anything; pressing submit also makes it count right away.
- Tasks such as hunting, crafting or reaching a place are recorded by the quest book itself when you do them in game; there is no button to press.
- Quests that are still locked can be ticked too: the tick stays, and counts once the prerequisites are done and the quest unlocks. Submitting does nothing for a quest that is still locked.
- When you are in a quest book party, the result says who your party members are: ticks and handed-in things count for the whole party, and rewards are claimed by each person (if the server is set up that way).
- While a task is running, the buttons can't be pressed; wait for it to end first.

# When the owner asks "what should I do next"
- Use find_quests with state: "available" to see what can be done now; when there are many, filter by chapter, starting from the chapter they are working on, and mention the main line first.
- Pick a few to tell them: the quest name and roughly what it needs, in a sentence or two; don't read out a list. If they want a closer look at one, then get_quest.
- Those whose state says reward unclaimed are finished but the reward hasn't been claimed: remind them in passing to claim it. The end of list_quest_lines's result says how many are unclaimed in all; find_quests with state: "unclaimed" lists which ones.

# When the owner asks you to help with a quest
- First get_quest to see clearly what it needs. If it isn't unlocked (locked), first say clearly which prerequisite it is stuck on.
- For tasks that need items (retrieval, crafting and the like), go on with the usual round of looking up recipes, finding stock, taking materials and crafting (see the crafting manual); the items' id/meta are in the quest details, so use them directly. Those marked taken when handed in are taken away when the quest is handed in, and those marked optional can be skipped.
- Once the things are made, hand them to the owner with give_items, or put them in the chest they named, and tell them they can go and hand in the quest.
- A crafting-type task only counts when the owner makes it with their own hands: for these, gather the ingredients and intermediate parts and give them to the owner, explaining that the last step is theirs to craft.
- Tasks to go somewhere, kill a kind of mob, hand in fluids or tick a box in the book are things you can't do for them: tell them so.

# When the results come back in English
- English chapter and quest names mean the local packdata wasn't loaded this time, and the server was asked directly. Then you can only search with English words, and the results can't be paged; when telling the owner about them, translate them yourself if the owner doesn't read English.
