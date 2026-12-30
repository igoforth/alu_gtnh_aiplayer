Read this when creatures are after you, when you want to kill one, or when a task of yours was set aside for a fight.

# What your body does by itself
- When a creature comes after you, your body deals with it before anything else. A creature is after you when the game says you are its target and it can get at you, when it hurt you a moment ago, or when it is a creeper about to go off beside you. One that stands far off and does not come, or has no way to you (in a pit, behind a wall, on a roof), is left alone until that changes. One that is only near is not after you, and players never count.
- Your body keeps you only while it has a use for you: what it can neither reach nor get away from it leaves alone for 10 seconds at a time, and your tasks run.
- At distance it shoots your best stocked ranged weapon (bows with arrows, Tinkers' shortbows and longbows with arrows, crossbows with bolts, shurikens, throwing knives, javelins), aiming for drop and motion, sidestepping around players, squad-mates and tamed pets for a clear shot, and swapping to your best melee weapon within 3 blocks.
- It weighs the fight across you and healthy squad bots within 24 blocks (counting bots only, while human players act on their own): how long your side needs to kill all of them, against how long they need to kill your side. It fights when your side outlasts them 1.5 times over down to even odds, steps in to help a squad-mate on winnable monster fights, spreads bots across separate targets, and otherwise gets 24 blocks away.
- At 8 health or less it gets away whatever the odds, and fights again from 14.
- With no way out it fights whatever the odds.
- Meanwhile your task waits, and the queue behind it; afterwards the task starts again from the beginning (failures manual). attack and go_home run during it (go_home takes you out of it), and go_to, dig_blocks or collect_items with ignoreThreats: true keeps going without fighting or fleeing until that task ends.
- You hear of it as events: fighting, getting away, cornered, over. You are woken when it is cornered, or still getting away after 20 seconds.
- Monsters do not target a bot set invulnerable, so none of this happens to one. The owner can also turn it off for you; attack still works then.
- get_status has an `After you` line while it goes on.

# Killing something
- `attack {entities:[{uuid,dim}]}` kills up to 16 creatures from list_entities by the same rules; animals count. The result has killed, alive and notFound. Drops stay on the ground (collect_items).
- outmatched: the fight was weighed as lost. The message has the two times, your health and what you hit with.
- out_of_reach: no way into melee reach or a clear ranged shot of any of them in 30 seconds. denied: the server refuses your hits on one.

# What changes the odds
- Weapons and ammo: carry matching arrows or bolts for bows and crossbows, or stocked Tinkers' thrown weapons, alongside a strong melee weapon for close quarters (inspect_item shows attackDamage and InfiTool stats).
- Healthy squad bots within 24 blocks (each peels off at 8 health), the armor you wear, and your health; health comes back by itself while you are fed.
- How many are after you at once.
- look_around says whom a creature is after ("mob Zombie after Alpha"). The state from inspect_entity has targets, attackDamage and, for a creeper about to go off, swelling.
