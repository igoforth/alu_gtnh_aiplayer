# Local pack data (packdata)

*English translation of [PACKDATA.md](PACKDATA.md). The Chinese original is authoritative when they differ.*

Static data lives locally in the brain; only live state is asked of the server.

The parts of the modpack that do not change as the game is played (the quest book's names, descriptions, prerequisites, requirements and rewards; item and fluid names; the recipe book; the in-game guide; item tooltips; multiblock structures; block colors and pictures) are the same for everyone, and a client has them in Chinese as well as English. The server has only English, and every lookup costs a trip through the bridge. So the brain looks these up in a dataset on its own disk, and the server only answers questions about things that change (who has completed which quests, what is in a chest, which machines are nearby).

The dataset is [gtnh-almanac](https://github.com/igoforth/gtnh-almanac)'s: two SQLite databases read from the running game, one pair for each GTNH version.

| File | Holds | Needed |
|---|---|---|
| `data.sqlite` | Items, fluids, recipes, quests, guide, tooltips, structures, chisel groups, block colors | Yes: without it there is no packdata |
| `images.sqlite` | Item and fluid icons, block textures | No: only pictures depend on it |

## Overview

| | |
|---|---|
| Where it lives | On a server, `<server>/aiplayer/packdata/` (the mod sets `AIPLAYER_PACKDATA` for its brains). For a brain run from a working tree, `brain/packdata/` (not in git). To move it: the `AIPLAYER_PACKDATA` environment variable, or `packdataDir` in `config.json`; relative paths are relative to `brain/` |
| How it gets there | The brain downloads it, or you place the two files by hand; see "Where the dataset comes from" |
| When the brain reads it | It opens the databases once at startup and keeps them open, read-only. Restart the brain after replacing a file |
| What happens if it is missing | Without `data.sqlite` the log says `No packdata (<dir> has no data.sqlite): …` and the brain goes on, asking the server for what it can. A part the dataset lacks, or that cannot be read, is treated as not there; the last column of "The tables read" says what follows. Lines starting with `[packdata]` in the startup log say, part by part, what was read |
| Do tests use it | No. The tests in `brain/test/` write small databases of their own in the same schema (`fixture-dataset.ts`) |

## Where the dataset comes from

**Downloaded by the brain.** gtnh-almanac publishes the two databases, zstd-compressed, on its GitHub releases: `gtnh-<version>.sqlite.zst` (about 40 MB, 155 MB as a database) and `gtnh-<version>.images.sqlite.zst` (about 50 MB, 105 MB) on the `data-<version>` release. `brain/almanac-data.json` pins them for each pack version by URL and sha256, with the build they are from. A brain whose packdata directory has no `data.sqlite` downloads the pair for the server's pack version before it reads its packdata (`brain/src/packdata/fetch.ts`):

- The pack version is `AIPLAYER_PACK_VERSION`, which the game server's mod sets for the brains it starts. Without it, or for a version that is not pinned, nothing is downloaded and one log line says so.
- A download is hashed as it arrives and decompressed (Node's built-in zstd) into a file beside the target, which is renamed into place only when the hash is the pinned one.
- `almanac.json` in the packdata directory is the brain's note of which files it put there and from which release. A file it fetched is replaced when the pack version or the pin changes.
- Brains that share the directory and start together: one downloads, the others wait for it.
- The start waits up to three minutes, then goes on with what is there while the download finishes; the dataset is read at the next start. A failed download is one `[packdata]` line that says why and gives the two URLs.

**Placed by hand.** Download the two `.zst` files of the release, decompress them (`zstd -d`) and save them in the packdata directory as `data.sqlite` and `images.sqlite`. This is the offline way. A file the brain did not fetch itself, or that changed since it did, is yours: it is used as it is and never replaced.

**A pack version that is not pinned.** Build the dataset for it with gtnh-almanac (its repository says how) and place the two files by hand.

**Pinning (maintainers).** `tools/pin-almanac` regenerates `brain/almanac-data.json` from the notes of gtnh-almanac's releases; `--check` compares without writing, and `--verify` also downloads every pinned file and checks its sha256. `pnpm dist` ships the file with the brain.

## What the brain checks when it opens a file

Both files are opened read-only (`openAlmanacDb` in `brain/src/packdata/sqlite.ts`), and each must pass two checks:

| Check | Expected |
|---|---|
| `PRAGMA application_id` | `1196707400` (ASCII `GTNH`) |
| `PRAGMA user_version` | `1`, the schema version this brain reads |

A `data.sqlite` that fails is one log line (`Cannot open …`), and the brain starts without packdata. An `images.sqlite` that fails costs only the pictures.

The log then gives the dataset's release, build and languages (from the `dataset` table), any collector gtnh-almanac recorded as not complete (`collectors`), and any recipe category it recorded as truncated (`categories.truncated`), so that incomplete data is known as such.

## The tables read

The parts of `PackData` (`brain/src/packdata/index.ts`) and the tables each is read from (`brain/src/packdata/sqlite.ts`). A part whose tables are absent or empty is left out. The schema itself is documented in the gtnh-almanac project.

Everything in the dataset that has a name is a row of `subjects` (an item, an NBT stack, a fluid, an ore dictionary name, a choice between items), and `names` holds its names by language. Every part below uses those two.

| Part | Tables in `data.sqlite` | Used for | Without it |
|---|---|---|---|
| `items` | `items`; `stacks` (items named only with NBT); `ore_members` (ore dictionary names); `search` and `search_cjk` when present, for finding by words | `find_item`; naming everything with an id that the server sends back | `find_item` asks the server (English names only), and names are the server's English ones |
| `fluids` | `fluids` | Fluid names; finding fluids like items | Fluid names are the body's, unchanged |
| `recipes` | `recipes`, `categories`, `slots` (all three required); `category_machines`, `choice_members`, `ore_members`, `stacks`; `gt_recipe_categories` when present | `find_recipes`, crafting and processing by recipe number, material totals, the production planner | `find_recipes` asks the server (English, the first few per machine, only how an item is made, by its id), crafting uses the recipes the server knows |
| `quests` | `quest_lines`, `quests`, `quest_line_members`, `quest_prerequisites`, `quest_tasks`, `quest_task_items`, `quest_rewards`, `quest_reward_items`, `quest_text`, `quest_line_text` | `list_quest_lines`, `find_quests`, `get_quest`; only "who has finished which quests" is asked of the server | These three tools ask the server (in English) |
| `guide` | `guide_pages`; `guide_redirects` when present | `read_guide`; the line other tools add for an item that has a page | `read_guide` says plainly that the dataset has no guide |
| `tooltips` | `tooltips` | The tooltips `find_item` shows and its `tip` search; the panel's inventory | `find_item` shows no tooltips and cannot search by them |
| `structures` | `structures`; the controllers' rows of `tooltips` | `find_structure`, `check_structure`, `data.structures()` in programs | Structures cannot be looked up |
| `carving` | `carving_groups`, `carving_members` | Chisel variants in recipe lookups and material totals; `data.chiselGroups()` in programs | Lookups do not mention the chisel |
| `blocks` | `blocks` (joined to `items`, meta 0–15) | Pixel-art palettes, coloring sketches, the 3D preview | The built-in 16 wool and 16 stained clay colors |
| `datasetInfo` | `dataset` | The dataset's release, build key, content hash and languages | – |

The recipe book stays in the database. A real pack has about three hundred thousand recipes and more than a million ingredient slots; a recipe is read when it is asked for, and "which recipes make this" and "which recipes use this" are answered by the database's index over `slots`. A recipe's number (the `#number` in `find_recipes`) is its `recipes.id`: it changes with the dataset, so it is used only within one run. Its `recipes.key` stays the same from one dataset to the next.

## Names in two languages

The brain reads the `en_US` and `zh_CN` rows of `names`, `quest_text`, `quest_line_text` and `tooltips`.

- A thing's `name` is its `zh_CN` name when the dataset has one, otherwise its `en_US` name. `en` is the `en_US` name, kept only where it differs from `name`. Quest and chapter titles and descriptions work the same way (`name` / `en`, `desc` / `descEn`).
- A bot that speaks Chinese is given `name`; one that speaks English is given `en`, and `name` where there is none (`brain/src/packdata/names.ts`). Search matches both languages whatever the bot speaks.
- A tooltip is in one language for all its views (no key, Shift, Ctrl): Chinese when the dataset has it for that item, otherwise English.
- Guide pages are read in every language the dataset has; each page carries its own language.
- A dataset with only `en_US` works: every name is then English.

## Pictures: `images.sqlite`

`images` holds each picture once as a PNG, by sha256; `icons` and `block_textures` point into it.

| Part | Tables | Used for | Without it |
|---|---|---|---|
| `icons` | `icons` (kinds `item`, `stack`, `fluid`), `images` | Item and fluid icons on the panel | The panel draws a block by its texture or color, and anything else as a colored square with the first character of its name |
| `textures` | `block_textures`, `images`; the texture names in the `blocks` table of `data.sqlite` | The panel's 3D preview; the first-person view (`view_area` with `view: "eyes"`) | The 3D preview draws in plain colors; the first-person view is unavailable |

The brain puts the sheets together when they are first asked for (`brain/src/packdata/png.ts`): icons as sheets of 64 × 64 cells of 32 px, block textures as one atlas of 16 px tiles. The panel fetches them from `GET /api/icons/sheet?n=` and `GET /api/textures/atlas.png`, with the version of the images in the address so that a browser can keep them.
