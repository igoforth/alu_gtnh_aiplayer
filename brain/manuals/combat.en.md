Read this when creatures are after you, when you want to kill one, or when a task of yours was set aside for a fight.

# What your body does by itself
- When a creature comes after you, your body deals with it before anything else. A creature is after you when the game says you are its target and it can get at you, when it hurt you a moment ago, or when it is a creeper about to go off beside you. One that stands far off and does not come, or has no way to you (in a pit, behind a wall, on a roof), is left alone until that changes. One that is only near is not after you, and players never count.
- Your body keeps you only while it has a use for you: what it can neither reach nor get away from it leaves alone for 10 seconds at a time, and your tasks run.
- It weighs the fight: how long it needs to kill all of them with the best weapon you carry, against how long they need to kill you. It fights when you outlast them 1.5 times over, and keeps fighting down to even odds; otherwise it gets 24 blocks away from them.
- At 8 health or less it gets away whatever the odds, and fights again from 14.
- With no way out it fights whatever the odds.
- Meanwhile your task waits, and the queue behind it; afterwards the task starts again from the beginning (failures manual). attack and go_home run during it, and go_home takes you out of it.
- You hear of it as events: fighting, getting away, cornered, over. You are woken when it is cornered, or still getting away after 20 seconds.
- Monsters do not target a bot set invulnerable, so none of this happens to one. The owner can also turn it off for you; attack still works then.
- get_status has an `After you` line while it goes on.

# Killing something
- `attack {entities:[{uuid,dim}]}` kills up to 16 creatures from list_entities by the same rules; animals count. The result has killed, alive and notFound. Drops stay on the ground (collect_items).
- outmatched: the fight was weighed as lost. The message has the two times, your health and what you hit with.
- out_of_reach: no way on foot to within reach of any of them in 30 seconds. denied: the server refuses your hits on one.

# What changes the odds
- The weapon: what you carry with the highest attack damage is taken in hand by itself (inspect_item shows attackDamage).
- The armor you wear and your health; health comes back by itself while you are fed.
- How many are after you at once.
- look_around says whom a creature is after ("mob Zombie after Alpha"). The state from inspect_entity has targets, attackDamage and, for a creeper about to go off, swelling.
