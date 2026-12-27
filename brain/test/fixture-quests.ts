// A small quest book (rows for writePackdata), in the shape the real GTNH quest book has: three chapters, quests with
// Chinese and English texts, one without a translation, a quest in two chapters, one in none, prerequisites with AND
// and OR, tasks of every kind the tools describe, and rewards.
//
// It is the pack's version of the book the mock bridge has (defaultQuestBook in mock-bridge.ts): 1, 2, 43, 47, 4a and
// the UUID quest are in both, so Steve's progress in the mock bridge (1 and 2 completed) fits it.

import { writePackdata } from './fixture-dataset.ts'

export const NIGHT_WATCH = 'a81f1f2c-3d7e-4a4c-9a55-1f2e3d4c5b6a'
export const TRAVEL_LINE = '6c06a5f2-4677-47c7-914f-068781b62428'

export const QUESTS: Record<string, unknown>[] = [
  {"id": "1", "name": "万事开头难", "en": "The Beginning", "desc": "欢迎来到格雷科技：新视野！\n\n先撸树，弄点木头。木头有 100% 的用处。", "descEn": "Welcome to GregTech: New Horizons!\n\nPunch a tree to get some wood.", "lines": ["1"], "main": true, "pre": [], "logic": "AND", "taskLogic": "AND", "tasks": [{"type": "retrieval", "items": [{"id": "minecraft:log", "count": 4, "ore": "logWood"}], "consume": false}], "rewards": [{"type": "item", "items": [{"id": "minecraft:apple", "meta": 0, "count": 4}]}]},
  {"id": "a81f1f2c-3d7e-4a4c-9a55-1f2e3d4c5b6a", "name": "守夜人", "en": "Night Watch", "desc": "夜里很危险。清一清僵尸，去一趟下界，再带一桶水来。", "descEn": "The nights are dangerous. Thin out the zombies, then visit the Nether and bring a bucket of water.", "lines": ["1"], "main": false, "pre": [], "logic": "AND", "taskLogic": "AND", "tasks": [{"type": "hunt", "target": "Zombie", "count": 10}, {"type": "location", "location": {"name": "THE NETHER", "dim": -1}}, {"type": "fluid", "consume": false, "fluids": [{"fluid": "water", "mb": 1000}]}], "rewards": []},
  {"id": "54", "name": "蜂后", "en": "Queen of the Hive", "desc": "抓一只公主蜂。", "descEn": "Catch a princess.", "lines": ["1"], "main": false, "pre": [], "logic": "AND", "taskLogic": "AND", "tasks": [{"type": "retrieval", "items": [{"id": "Forestry:beePrincessGE", "meta": 0, "count": 1, "nbt": {"Genome": {"Chromosomes": [{"UID0": "forestry.speciesForest", "UID1": "forestry.speciesForest"}]}}}], "consume": false}], "rewards": []},
  {"id": "2", "name": "趁手的工具", "en": "Tools of the Trade", "desc": "原版工具在这里不好使。做一把匠魂的镐子。", "descEn": "Vanilla tools do not work here. Build a Tinkers Construct pickaxe.", "lines": ["1"], "main": false, "pre": ["1"], "logic": "AND", "taskLogic": "AND", "tasks": [{"type": "crafting", "items": [{"id": "TConstruct:pickaxe", "meta": 0, "count": 1}], "ignoreNBT": true, "allow": ["craft", "smelt"]}], "rewards": [{"type": "choice", "items": [{"id": "minecraft:bread", "meta": 0, "count": 8}, {"id": "minecraft:torch", "meta": 0, "count": 16}]}]},
  {"id": "4a", "name": "飞向天空", "en": "Take to the Skies", "desc": "直升机背包能让你在基地上空悬停。做一个给我看看。", "descEn": "A Copter Pack lets you hover around your base. Build one and show it to me.", "lines": ["6c06a5f2-4677-47c7-914f-068781b62428", "2"], "main": false, "pre": [], "logic": "AND", "taskLogic": "AND", "tasks": [{"type": "retrieval", "items": [{"id": "adventurebackpack:copterPack", "meta": 0, "count": 1}], "consume": false}], "rewards": [{"type": "item", "items": [{"id": "gregtech:gt.metaitem.01", "meta": 32000, "count": 10}]}]},
  {"id": "53", "name": "每日面包", "en": "Daily Bread", "desc": "交面包或者曲奇，或者直接打个勾。做马达见“基础制作：马达”（任务 47）。", "descEn": "Hand in bread or a cookie, or just tick the box.", "lines": ["6c06a5f2-4677-47c7-914f-068781b62428"], "main": false, "pre": [], "logic": "AND", "taskLogic": "OR", "repeat": 72000, "tasks": [{"type": "retrieval", "items": [{"id": "minecraft:bread", "meta": 0, "count": 1}, {"id": "minecraft:cookie", "meta": 0, "count": 1}], "anyOne": true, "consume": true}, {"type": "checkbox"}], "rewards": [{"type": "xp", "amount": 3, "levels": true}, {"type": "questcompletion", "quest": "60"}]},
  {"id": "52", "name": "Tools of the Trade 4 - Rubber Boots", "desc": "Some crops do not enjoy being stepped on.\n\nWear rubber boots.", "lines": ["2"], "main": false, "pre": ["99"], "logic": "AND", "taskLogic": "AND", "tasks": [{"type": "retrieval", "items": [{"id": "dreamcraft:MoldBoots", "meta": 0, "count": 1}, {"id": "IC2:itemArmorRubBoots", "count": 1}], "consume": false}], "rewards": []},
  {"id": "43", "name": "导线，奇怪？", "en": "Wired, Weird?!", "desc": "线缆用来输电。做几根锡线缆，为 LV 做准备。", "descEn": "Cables carry electricity. Make some tin cables to get started with LV.", "lines": ["2"], "main": true, "pre": ["2"], "logic": "AND", "taskLogic": "AND", "tasks": [{"type": "retrieval", "items": [{"id": "gregtech:gt.blockmachines", "meta": 1246, "count": 4}], "consume": true}], "rewards": [{"type": "item", "items": [{"id": "gregtech:gt.metaitem.01", "meta": 32000, "count": 5}]}]},
  {"id": "51", "name": "二选一", "en": "One or the Other", "desc": "鱼和熊掌不可兼得。", "descEn": "You cannot have both.", "lines": ["2"], "main": false, "pre": ["1", "2"], "logic": "XOR", "taskLogic": "AND", "tasks": [{"type": "checkbox"}], "rewards": []},
  {"id": "47", "name": "基础制作：马达", "en": "Basic Crafting: Motors", "desc": "电动马达把电变成转动，以后要用很多。\n\n磁化铁杆要用红石。\n详见 https://wiki.gtnewhorizons.com", "descEn": "Motors are little devices that turn electricity into motion. You will need a lot of them.", "lines": ["2"], "main": true, "pre": ["43"], "logic": "AND", "taskLogic": "AND", "tasks": [{"type": "crafting", "items": [{"id": "gregtech:gt.metaitem.01", "meta": 32600, "count": 2}], "ignoreNBT": true, "allow": ["craft", "smelt"]}, {"type": "optional_retrieval", "items": [{"id": "gregtech:gt.metaitem.01", "meta": 23032, "count": 2}], "consume": false}], "rewards": [{"type": "item", "items": [{"id": "gregtech:gt.metaitem.01", "meta": 32000, "count": 15}]}]},
  {"id": "50", "name": "条条大路", "en": "Two Roads", "desc": "哪条路都能到这里。", "descEn": "Either way leads here.", "lines": ["2"], "main": false, "pre": ["2", "47"], "logic": "OR", "taskLogic": "AND", "tasks": [{"type": "checkbox"}], "rewards": []},
  {"id": "60", "name": "触发器：跳过", "en": "Trigger: Skip", "desc": "无描述", "descEn": "No Description", "lines": [], "main": false, "visibility": "HIDDEN", "pre": [], "logic": "AND", "taskLogic": "AND", "tasks": [{"type": "checkbox"}], "rewards": []},
]

export const QUEST_LINES: Record<string, unknown>[] = [
  {"id": "1", "name": "第0阶 - 石器时代", "en": "Tier 0 - Stone Age", "desc": "打基础，直到做出第一台蒸汽机器。", "descEn": "The basics, until your first steam machine.", "quests": ["1", "a81f1f2c-3d7e-4a4c-9a55-1f2e3d4c5b6a", "54", "2"]},
  {"id": "6c06a5f2-4677-47c7-914f-068781b62428", "name": "游历四方……", "en": "Getting Around...", "desc": "出行的办法。", "descEn": "Ways to travel.", "quests": ["4a", "53"]},
  {"id": "2", "name": "第0.5阶 - 蒸汽时代", "en": "Tier 0.5 - Steam", "desc": "蒸汽动力。", "descEn": "Steam power.", "quests": ["4a", "52", "43", "51", "47", "50"]},
]

/** Writes the quest book into dir's data.sqlite and returns dir. */
export const writeQuestFixture = (dir: string): string => writePackdata(dir, { quests: QUESTS, questLines: QUEST_LINES })
