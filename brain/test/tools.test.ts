import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import { BridgeApi } from '../src/bridge/api.ts'
import { BridgeError } from '../src/bridge/protocol.ts'
import path from 'node:path'
import { ManualStore } from '../src/store/manuals.ts'
import { MemoryStore } from '../src/store/memory.ts'
import { ALL_TOOLS, LEGACY_TOOLS, LIBRARY_TOOLS, programTools, runTool } from '../src/tools/index.ts'
import type { ToolContext, ToolResult } from '../src/tools/index.ts'
import { holdResultLines } from '../src/tools/format.ts'
import { DEFAULT_MANUALS_DIR, FakeGame } from './agent-harness.ts'
import { tmpDir } from './helpers.ts'

const NOW = 1_800_000_000_000

function setup(t: { onTestFinished(fn: () => void): void }) {
  const tmp = tmpDir()
  t.onTestFinished(tmp.cleanup)
  const game = new FakeGame()
  const memory = new MemoryStore(tmp.dir, () => 300)
  // The default manuals are those released with the code; those the owner writes go into this test's temporary
  // directory
  const manuals = new ManualStore(DEFAULT_MANUALS_DIR, path.join(tmp.dir, 'manuals'))
  /** Whose quest progress is looked at by default (the first on the owner list, or whoever just spoke with it). */
  const who: { defaultPlayer: string | undefined } = { defaultPlayer: undefined }
  const reminders: { dueAt: number; note: string }[] = []
  const spoke: { kind: string; to?: string; text: string }[] = []
  const started: string[] = []
  /** The cancelled ids the body reported at the end of each "request that cancels tasks". */
  const cancels: string[][] = []
  let cancelsOpen = 0
  let commandsOpen = 0
  const ctx: ToolContext = {
    botName: 'Alu',
    bridge: new BridgeApi(game),
    memory,
    manuals,
    defaultPlayer: () => who.defaultPlayer,
    reminders: {
      add: (dueAt, note) => {
        reminders.push({ dueAt, note })
        return { id: 'r1', dueAt }
      },
    },
    hooks: {
      spoke: (info) => spoke.push(info),
      taskStarted: (task) => started.push(task.id),
      cancelStart: () => cancelsOpen++,
      cancelEnd: (ids) => {
        cancelsOpen--
        cancels.push([...ids])
      },
      commandStart: () => commandsOpen++,
      commandEnd: () => commandsOpen--,
    },
    now: () => NOW,
  }
  const run = (name: string, input: unknown = {}, max?: number): Promise<ToolResult> =>
    runTool(ALL_TOOLS, ctx, name, input, max === undefined ? {} : { maxResultChars: max })
  return { game, memory, manuals, who, reminders, spoke, started, cancels, open: () => ({ cancels: cancelsOpen, commands: commandsOpen }), run }
}

// Which tools the model gets, how library functions are called and whether old names still work: see
// tool-list.test.ts. Here only whether each tool itself is written properly.
describe('how tools are written', () => {
  it('Every one that can be called by name (tools, library functions, old names): names are not repeated, the parameter schema is an object, the description is in English', () => {
    const all = programTools(ALL_TOOLS)
    // Two library functions are also tools in the talk line's list, and count once
    const listed = LIBRARY_TOOLS.filter((tool) => ALL_TOOLS.includes(tool)).map((tool) => tool.name)
    assert.deepEqual(listed, ['recent_chat', 'read_log'])
    assert.equal(all.length, ALL_TOOLS.length + LIBRARY_TOOLS.length - listed.length + LEGACY_TOOLS.length)
    assert.equal(new Set(all.map((x) => x.name)).size, all.length)
    for (const tool of all) {
      assert.equal(tool.inputSchema.type, 'object', tool.name)
      assert.ok(tool.description.length > 10 && /^[\x20-\x7e×≤–—“”’]+$/.test(tool.description), `${tool.name} description should be English`)
    }
  })

  it('Every tool that starts a task has the queue parameter', () => {
    const taskTools = [
      'go_to', 'go_to_player', 'follow_player', 'go_home', 'flatten_area', 'clear_area', 'fill_area', 'dig_blocks',
      'place_blocks', 'build_blueprint', 'deposit_items', 'withdraw_items', 'haul_items', 'collect_items', 'give_items', 'use_item', 'hold_keys', 'craft_item', 'process_items',
    ]
    for (const name of taskTools) {
      const tool = programTools(ALL_TOOLS).find((x) => x.name === name)!
      assert.equal(tool.inputSchema.properties.queue?.type, 'boolean', name)
    }
  })
})

describe('speaking', () => {
  // Public chat isn't in this suite: the talk line speaks there with say (joined into one line, leading / removed,
  // what was cut or dropped told truthfully), see lines.test.ts.
  it('When a whisper is too long only the beginning is sent, and it says how much was sent and how much there was', async (t) => {
    const s = setup(t)
    s.game.handlers['bot.command'] = () => ({ output: [] })
    const res = await s.run('whisper', { player: 'Steve', message: '字'.repeat(300) })
    assert.equal(res.content, 'Whisper sent. Only the first 220 of 300 characters were sent: a whisper holds at most 220. Send the rest in another whisper.')
    assert.equal(s.game.callsOf('bot.command').map((p) => String(p.command).slice('tell Steve '.length)).join(''), '字'.repeat(220))
  })

  it("whisper sends private words to a named player with the tell command; when the name isn't valid, no command is run", async (t) => {
    const s = setup(t)
    s.game.handlers['bot.command'] = (p) => ({ output: [`You whisper to Steve: ${String(p.command).slice('tell Steve '.length)}`] })
    const ok = await s.run('whisper', { player: 'Steve', message: 'Put it in your chest' })
    assert.deepEqual(ok, { content: 'Whisper sent.' })
    assert.deepEqual(s.game.callsOf('bot.command'), [{ bot: 'Alu', command: 'tell Steve Put it in your chest' }])
    assert.deepEqual(s.spoke, [{ kind: 'whisper', to: 'Steve', text: 'Put it in your chest' }])
    const bad = await s.run('whisper', { player: 'Steve op', message: 'x' })
    assert.equal(bad.isError, true)
    assert.equal(s.game.callsOf('bot.command').length, 1)
    assert.deepEqual(s.open(), { cancels: 0, commands: 0 })
  })

  it('On a server without account verification players can have Chinese names: whispering, walking over, following and handing things all accept them', async (t) => {
    const s = setup(t)
    s.game.handlers['bot.command'] = () => ({ output: ['You whisper to 阿露: Here'] })
    assert.deepEqual(await s.run('whisper', { player: '阿露', message: 'Here' }), { content: 'Whisper sent.' })
    assert.deepEqual(s.game.callsOf('bot.command'), [{ bot: 'Alu', command: 'tell 阿露 Here' }])
    for (const tool of ['go_to_player', 'follow_player']) {
      const res = await s.run(tool, { player: '阿露' })
      assert.equal(res.isError, undefined, `${tool}: ${res.content}`)
    }
    const give = await s.run('give_items', { player: '阿露', items: [{ id: 'minecraft:dirt', count: 1 }] })
    assert.equal(give.isError, undefined, give.content)
    // Spaces inside a name are still not accepted: put into the command, the second half would become another
    // argument.
    assert.equal((await s.run('whisper', { player: '阿露 op', message: 'x' })).isError, true)
  })

  it('A long whisper is split into several tell commands, none longer than the 99 characters the body allows', async (t) => {
    const s = setup(t)
    s.game.handlers['bot.command'] = () => ({ output: [] })
    const long = 'Aquietlongwhisper'.repeat(10).slice(0, 165) // 165 characters
    const res = await s.run('whisper', { player: 'LongPlayerName16', message: long })
    assert.equal(res.isError, undefined)
    const commands = s.game.callsOf('bot.command').map((p) => String(p.command))
    assert.ok(commands.length >= 2 && commands.length <= 3, `split into ${commands.length} commands`)
    for (const c of commands) {
      assert.ok(c.length <= 99, `command is ${c.length} chars`)
      assert.ok(c.startsWith('tell LongPlayerName16 '))
    }
    // Put together again it is the original sentence
    assert.equal(commands.map((c) => c.slice('tell LongPlayerName16 '.length)).join(''), long)
  })

  it('When the body refuses because of speaking or commanding too often, the model learns to "wait a few seconds and say it again" rather than that it "isn\'t allowed"', async (t) => {
    const s = setup(t)
    // The real mod's two kinds of denied, with the original messages
    s.game.handlers['bot.command'] = () => {
      throw new BridgeError('denied', 'too many chat lines and commands in a short time; try again in a few seconds')
    }
    const busy = await s.run('whisper', { player: 'Steve', message: 'One more thing' })
    s.game.handlers['bot.command'] = () => {
      throw new BridgeError('denied', 'command is not on the bot allow list: team leave')
    }
    assert.equal(busy.isError, true)
    assert.match(busy.content, /wait a few seconds, then do it once more/)
    assert.equal(/not allowed|ask a player/i.test(busy.content), false)
    assert.deepEqual(s.spoke, [], 'what was not said does not count as having spoken')

    const forbidden = await s.run('list_homes')
    assert.equal(forbidden.isError, true)
    assert.match(forbidden.content, /Bots are not allowed to use this command/)
    assert.equal(/wait a few seconds/.test(forbidden.content), false)
  })

  it("When the one whispered to is offline, the model learns that it wasn't delivered, and it doesn't count as having spoken", async (t) => {
    const s = setup(t)
    s.game.handlers['bot.command'] = () => ({ output: ['That player cannot be found'] })
    const res = await s.run('whisper', { player: 'Herobrine', message: 'Are you there' })
    assert.equal(res.isError, true)
    assert.match(res.content, /Herobrine did not get it\. The server replied: That player cannot be found/)
    assert.deepEqual(s.spoke, [])
  })
})

describe('observing', () => {
  it('get_status merges the inventory by item', async (t) => {
    const s = setup(t)
    s.game.handlers['bot.status'] = () => ({
      name: 'Alu',
      online: true,
      dim: 0,
      block: { x: 1, y: 70, z: 2 },
      health: 18,
      maxHealth: 20,
      food: 17,
      freeSlots: 31,
      inventory: [
        { slot: 0, id: 'minecraft:iron_pickaxe', meta: 0, count: 1, name: 'Iron Pickaxe', durability: 0.25 },
        { slot: 9, id: 'minecraft:dirt', meta: 0, count: 64, name: 'Dirt' },
        { slot: 10, id: 'minecraft:dirt', meta: 0, count: 32, name: 'Dirt' },
        { slot: 11, id: 'minecraft:wool', meta: 14, count: 5, name: 'Red Wool' },
        { slot: 12, id: 'gregtech:gt.metaitem.01', meta: 5036, count: 3, name: 'Crushed Zinc Ore' },
        // GT tools disabled in the modpack have no translated name on the server
        { slot: 13, id: 'gregtech:gt.metatool.01', meta: 12, count: 2, name: 'gt.metatool.01.12.name' },
      ],
      task: { id: 't7', type: 'flatten', state: 'running', progress: { done: 120, total: 400, phase: 'clearing' } },
      queue: [{ id: 't8', type: 'deposit', state: 'queued' }],
    })
    const res = await s.run('get_status')
    assert.match(res.content, /at block \(1,70,2\), health 18\/20, food 17/)
    assert.match(res.content, /96× minecraft:dirt "Dirt"/)
    assert.match(res.content, /5× minecraft:wool\/14 "Red Wool"/)
    // GregTech's ordinary items have normal display names, which the model sees as usual (along with id/meta)
    assert.match(res.content, /3× gregtech:gt\.metaitem\.01\/5036 "Crushed Zinc Ore"/)
    // Untranslated display names (language keys) aren't shown to the model; only id/meta is left
    assert.match(res.content, /2× gregtech:gt\.metatool\.01\/12(,|$)/m)
    assert.equal(res.content.includes('12.name'), false)
    assert.match(res.content, /^Tools: 1× minecraft:iron_pickaxe "Iron Pickaxe" \(25% durability\)$/m)
    assert.match(res.content, /^Inventory \(31 of 36 slots free\): 96× minecraft:dirt/m)
    assert.match(res.content, /Current task: t7 flatten \[running\] 120\/400 clearing/)
    assert.match(res.content, /Queued tasks: t8 deposit/)
  })

  it('scan_area: up to 24×24 it gives the exact height of every column', async (t) => {
    const s = setup(t)
    s.game.handlers['world.scan'] = () => ({
      x1: 100,
      z1: 200,
      x2: 102,
      z2: 201,
      heights: [
        [64, 64, 65],
        [63, 64, -1],
      ],
      tops: [
        [0, 0, 0],
        [1, 0, 0],
      ],
      palette: ['minecraft:grass', 'minecraft:water'],
      liquidPalette: [1],
      liquidColumns: 1,
      tileEntities: [{ x: 101, y: 65, z: 200, id: 'minecraft:chest' }],
    })
    const res = await s.run('scan_area', { x1: 102, z1: 201, x2: 100, z2: 200 })
    assert.equal(res.isError, undefined)
    assert.match(res.content, /^z=200: 64 64 65$/m)
    // The column with water on top has ~
    assert.match(res.content, /^z=201: 63~ 64 --$/m)
    assert.match(res.content, /min 63, max 65, most common 64/)
    assert.match(res.content, /63:1 64:3 65:1/)
    assert.match(res.content, /minecraft:grass 4, minecraft:water \(liquid\) 1/)
    assert.match(res.content, /1 columns have liquid on top \(marked ~ in the grid\)/)
    assert.match(res.content, /Blocks with data near the surface.*: minecraft:chest \(101,65,200\)$/m)
  })

  it('scan_area: for a larger area it gives a histogram and a downsampled grid, not the full grid', async (t) => {
    const s = setup(t)
    s.game.handlers['world.scan'] = () => ({
      x1: 0,
      z1: 0,
      x2: 39,
      z2: 39,
      // 64 in the western half, 70 in the eastern
      heights: Array.from({ length: 40 }, () => Array.from({ length: 40 }, (_, x) => (x < 20 ? 64 : 70))),
    })
    const res = await s.run('scan_area', { x1: 0, z1: 0, x2: 39, z2: 39 })
    assert.match(res.content, /Downsampled height grid: each cell is the rounded mean height of a 2×2 block/)
    assert.match(res.content, /64:800 70:800/)
    const rows = res.content.split('\n').filter((l) => l.startsWith('z='))
    assert.equal(rows.length, 20)
    assert.equal(rows[0], `z=0: ${[...Array(10).fill('64'), ...Array(10).fill('70')].join(' ')}`)
    assert.equal(rows[19]!.startsWith('z=38: '), true)
  })

  it('scan_area: over 64×64 it is an error right away telling the model to split it, without asking the game', async (t) => {
    const s = setup(t)
    const res = await s.run('scan_area', { x1: 0, z1: 0, x2: 64, z2: 10 })
    assert.equal(res.isError, true)
    assert.equal(res.content, 'The area is 65×11; one scan covers at most 64×64, so this area is 2 scans: (0, 0)–(63, 10); (64, 0)–(64, 10).')
    assert.equal(s.game.callsOf('world.scan').length, 0)
    // An absurdly large area (found in a review: listing every part first would block the process with hundreds of
    // millions of parts, and coordinates so large that adding 64 doesn't change them would loop forever) is still
    // answered at once
    const started = Date.now()
    const huge = await s.run('scan_area', { x1: 0, z1: 0, x2: 1_000_000_000_000, z2: 1_000_000 })
    assert.match(huge.content, /^The area is 1000000000001×1000001; one scan covers at most 64×64, so this area is 244156250015626 scans: \(0, 0\)–\(63, 63\); \(64, 0\)–\(127, 63\)/)
    const flat = await s.run('scan_area', { x1: 1e20, z1: 0, x2: 1e20, z2: 100 })
    assert.match(flat.content, /so this area is 2 scans: /)
    assert.ok(Date.now() - started < 1000)
  })

  it("look_around combines entities, a summary of the chests and a summary of the terrain; when one of them can't be had the others are still given", async (t) => {
    const s = setup(t)
    s.game.handlers['world.entities'] = () => ({
      entities: [
        { type: 'player', name: 'Alu', pos: { x: 10.5, y: 64, z: -3.5 }, dist: 0 },
        { type: 'player', name: 'Steve', pos: { x: 12.5, y: 64, z: 3.5 }, dist: 7.3 },
        { type: 'mob', name: 'Zombie', dist: 9 },
        { type: 'mob', name: 'Zombie', dist: 14 },
        { type: 'item', name: 'Dirt', dist: 2, item: { id: 'minecraft:dirt', meta: 0, count: 3 } },
      ],
    })
    s.game.handlers['world.containers'] = () => {
      throw new BridgeError('internal', 'chunk not loaded')
    }
    s.game.handlers['world.scan'] = () => ({ x1: -6, z1: -20, x2: 26, z2: 12, heights: [[64, 64], [64, 66]], tops: [[0, 0], [0, 0]], palette: ['minecraft:grass'] })
    const res = await s.run('look_around')
    assert.equal(res.isError, undefined)
    assert.match(res.content, /player Steve at \(12,64,3\) \(7 blocks away\)/)
    assert.equal(/player Alu/.test(res.content), false)
    assert.match(res.content, /2× mob Zombie \(nearest 9 away\)/)
    assert.match(res.content, /3× dropped item minecraft:dirt/)
    assert.match(res.content, /Containers: unavailable \(chunk not loaded\)/)
    assert.match(res.content, /ground height 64\.\.66 \(most common 64\)/)
    // Searches around the bot without having to work out coordinates first
    assert.deepEqual(s.game.callsOf('world.entities')[0], { bot: 'Alu', radius: 16 })
  })

  it('find_blocks / list_containers are centred on the bot; when there are more results than shown, the total is stated', async (t) => {
    const s = setup(t)
    s.game.handlers['world.find'] = () => ({
      matches: [
        { x: -47, y: 99, z: -83, id: 'minecraft:chest', meta: 3, dist: 22.02 },
        { x: -51, y: 99, z: -87, id: 'minecraft:chest', meta: 3, dist: 26.32 },
      ],
      total: 57,
    })
    s.game.handlers['world.containers'] = () => ({
      containers: [{ x: -47, y: 99, z: -83, id: 'minecraft:chest', name: 'Chest', slots: 27, usedSlots: 2, items: [{ id: 'minecraft:dirt', meta: 0, count: 27, name: 'Dirt' }] }],
      total: 1,
    })
    const found = await s.run('find_blocks', { ids: ['minecraft:chest'], radius: 48 })
    assert.match(found.content, /Found 2 \(57 in range, showing the nearest 2\)/)
    assert.match(found.content, /\(-47,99,-83\) minecraft:chest\/3 — 22 away/)
    assert.deepEqual(s.game.callsOf('world.find')[0], { bot: 'Alu', blocks: ['minecraft:chest'], radius: 48, limit: 32 })
    const boxes = await s.run('list_containers')
    assert.match(boxes.content, /\(-47,99,-83\) Chest \[minecraft:chest\] 2\/27 slots used: 27× minecraft:dirt "Dirt"/)
    // Asked page by page: 20 from the beginning, with everything in each container
    assert.deepEqual(s.game.callsOf('world.containers')[0], { bot: 'Alu', radius: 16, offset: 0, limit: 20, kinds: 2000 })
    // bot.status wasn't queried even once more
    assert.equal(s.game.callsOf('bot.status').length, 0)
  })

  it('The owner means things at a place over fifty blocks away: centred on itself nothing is seen, and the result suggests another centre; with at it looks around there, the same for all six tools that look around', async (t) => {
    const s = setup(t)
    // The drawer controller is at (60,64,-4) with the owner's chest and a lathe next to it; it stands at (10,64,-4),
    // fifty blocks away.
    // Like the body, each query sees only what is within radius blocks around the center, and a center of {bot} is
    // where it stands
    const CHEST = { x: 61, y: 64, z: -4 }
    const sees = (p: Record<string, unknown>): boolean => {
      const c = typeof p.x === 'number' ? (p as unknown as { x: number; y: number; z: number }) : { x: 10, y: 64, z: -4 }
      return Math.max(Math.abs(CHEST.x - c.x), Math.abs(CHEST.y - c.y), Math.abs(CHEST.z - c.z)) <= Number(p.radius)
    }
    const dirt = { id: 'minecraft:dirt', meta: 0, count: 27, name: 'Dirt' }
    s.game.handlers['world.containers'] = (p) => (sees(p) ? { containers: [{ ...CHEST, id: 'minecraft:chest', name: 'Chest', slots: 27, usedSlots: 1, items: [dirt] }], total: 1, offset: 0 } : { containers: [], total: 0, offset: 0 })
    s.game.handlers['world.find'] = (p) => (sees(p) ? { matches: [{ ...CHEST, id: 'minecraft:chest', meta: 3, dist: 1 }], total: 1 } : { matches: [], total: 0 })
    s.game.handlers['world.stock'] = (p) => (sees(p) ? { items: [{ id: 'minecraft:dirt', meta: 0, total: 27, places: [{ ...CHEST, container: 'Chest', count: 27 }] }], containersLookedInto: 1 } : { items: [{ id: 'minecraft:dirt', meta: 0, total: 0, places: [] }], containersLookedInto: 0 })
    s.game.handlers['world.machines'] = (p) => (sees(p) ? { machines: [{ x: 62, y: 64, z: -4, name: 'Basic Lathe', recipes: 'Lathe', tier: 'LV', inputSlots: 1, active: false, storedEU: 900, inputVoltage: 32, dist: 2 }], total: 1 } : { machines: [], total: 0 })
    s.game.handlers['world.entities'] = () => ({ entities: [] })
    s.game.handlers['world.scan'] = (p) => ({ ...p, heights: [[64]], tops: [[0]], palette: ['minecraft:grass'] })

    const AT = { x: 60, y: 64, z: -4 }
    const hint = ' If it is at some other place (where your owner is, or a position they named), look around that place: give "at".'
    // Around itself: nothing. That doesn't mean there is nothing over there, so every result says that another center
    // can be given
    assert.equal((await s.run('list_containers')).content, `No containers within 16 blocks of you.${hint}`)
    assert.equal((await s.run('list_stock')).content, `No containers within 16 blocks of you.${hint}`)
    assert.equal((await s.run('find_blocks', { ids: ['minecraft:chest'] })).content, `No minecraft:chest within 24 blocks of you.${hint}`)
    assert.match((await s.run('find_machines')).content, /^No GregTech machine within 32 blocks of you .* give "at"\.$/)
    // Without a range find_in_containers looks at the whole base (160 blocks around it, in parts the body can look at in
    // one go): it sees the chest fifty blocks away
    assert.match((await s.run('find_in_containers', { items: [{ id: 'minecraft:dirt' }] })).content, /^Looked into 1 container\(s\) within 160 blocks of you \(looked in 18 piece\(s\) of 129×129×129 blocks covering x -183\.\.203, y 0\.\.241, z -197\.\.189\)\.[^\n]*\n- minecraft:dirt \(any meta\): 27 in total\n  - \(61,64,-4\) Chest: 27$/)
    // A large radius for list_containers and list_stock works the same: in parts of 32 blocks in each direction (100
    // blocks each way: 201 blocks in x and z make 4 parts, 0–164 vertically makes 3)
    assert.match((await s.run('list_containers', { radius: 100 })).content, /^Within 100 blocks of you \(looked in 48 piece\(s\) of 65×65×65 blocks covering x -119\.\.140, y 0\.\.179, z -133\.\.126\): 1 container\(s\)\.\n- \(61,64,-4\) Chest/)
    assert.match((await s.run('list_stock', { radius: 100 })).content, /^Looked into 1 chest\(s\) and drawer\(s\) within 100 blocks of you \(looked in 48 piece\(s\) of 65×65×65 blocks covering x -119\.\.140, y 0\.\.179, z -133\.\.126\): 1 kind\(s\) of item\./)
    // With a radius only that far around it: nothing, and it says that another center can be given
    assert.match((await s.run('find_in_containers', { items: [{ id: 'minecraft:dirt' }], radius: 32 })).content, /^There is no container within 32 blocks of you .*give "at" \(the position of a chest or drawer controller there, or where your owner stands\), or go there\.$/)
    assert.match((await s.run('look_around')).content, /\nContainers: none near you \(to look around another place, give "at"\)\n/)

    // Around the drawer controller: all of it is visible, and the result states that it is around that place
    const boxes = await s.run('list_containers', { at: AT })
    assert.deepEqual(boxes.content.split('\n'), ['Within 16 blocks of (60,64,-4): 1 container(s).', '- (61,64,-4) Chest [minecraft:chest] 1/27 slots used: 27× minecraft:dirt "Dirt"'])
    assert.match((await s.run('list_stock', { at: AT })).content, /^Looked into 1 chest\(s\) and drawer\(s\) within 16 blocks of \(60,64,-4\): 1 kind\(s\) of item\. 1 item\(s\), most first:\n- 27× /)
    assert.equal((await s.run('find_blocks', { ids: ['minecraft:chest'], at: AT })).content, 'Found 1, nearest to (60,64,-4) first:\n(61,64,-4) minecraft:chest/3 — 1 away')
    assert.match((await s.run('find_machines', { at: AT })).content, /^1 GregTech machine\(s\) within 32 blocks of \(60,64,-4\), nearest first\.[^\n]*\n- \(62,64,-4\) "Basic Lathe"/)
    assert.deepEqual((await s.run('find_in_containers', { items: [{ id: 'minecraft:dirt' }], at: AT })).content.split('\n').map((l) => l.replace(/\. withdraw_items takes things out.*$/, '.')), ['Looked into 1 container(s) within 32 blocks of (60,64,-4).', '- minecraft:dirt: 27 in total', '  - (61,64,-4) Chest: 27'])
    const around = await s.run('look_around', { at: AT })
    assert.match(around.content, /^You are at \(10,64,-4\) in overworld \(dim 0\)\. Within 16 blocks of \(60,64,-4\):\n/)
    assert.match(around.content, /\nContainers \(1\):\n- \(61,64,-4\) Chest /)
    // The terrain is that place's too and not the one below its feet
    assert.deepEqual(s.game.callsOf('world.scan').at(-1), { x1: 44, z1: -20, x2: 76, z2: 12, dim: 0 })
    // Coordinates have no dimension, and the body takes that as the overworld: the dimension it is in is sent along
    assert.deepEqual(s.game.callsOf('world.containers').at(-1), { x: 60, y: 64, z: -4, dim: 0, radius: 16 })
    // at has to be complete
    const half = await s.run('list_containers', { at: { x: 60, z: -4 } })
    assert.equal(half.isError, true)
  })

  it('Drawers are marked [drawers] in list_containers and look_around, and the counts are the real stock in the drawers; chests are as before', async (t) => {
    const s = setup(t)
    s.game.handlers['world.containers'] = () => ({
      containers: [
        { x: -47, y: 99, z: -83, id: 'minecraft:chest', name: 'Chest', slots: 27, usedSlots: 1, items: [{ id: 'minecraft:dirt', meta: 0, count: 27, name: 'Dirt' }] },
        // A drawer with two compartments: one with over ten thousand cobblestone, the other empty
        { x: -45, y: 99, z: -83, id: 'StorageDrawers:fullDrawers2', name: 'Oak Drawers 1x2', slots: 2, usedSlots: 1, kind: 'drawers', items: [{ id: 'minecraft:cobblestone', meta: 0, count: 12800, name: 'Cobblestone' }] },
      ],
      total: 2,
    })
    const listed = (await s.run('list_containers')).content.split('\n')
    assert.equal(listed[1], '- (-47,99,-83) Chest [minecraft:chest] 1/27 slots used: 27× minecraft:dirt "Dirt"')
    assert.equal(listed[2], '- (-45,99,-83) Oak Drawers 1x2 [StorageDrawers:fullDrawers2] [drawers] 1/2 drawer slots used: 12800× minecraft:cobblestone "Cobblestone"')
    const around = await s.run('look_around')
    assert.match(around.content, /^- \(-45,99,-83\) Oak Drawers 1x2 \[StorageDrawers:fullDrawers2\] \[drawers\] .*12800× minecraft:cobblestone/m)
  })

  it('JABBA barrels are marked [bulk storage] in list_containers, and the count is the real amount in the barrel, not the one stack in the output slot', async (t) => {
    // Feedback f2: the barrel has 914 steel ingots, and only the 64 in the output slot were reported
    const s = setup(t)
    s.game.handlers['world.containers'] = () => ({
      containers: [
        { x: 176, y: 58, z: 406, id: 'JABBA:barrel', name: 'Better Barrel', kind: 'deep_storage', capacity: 4096, slots: 1, usedSlots: 1, items: [{ id: 'gregtech:gt.metaitem.01', meta: 11305, count: 914, name: 'Steel Ingot' }] },
      ],
      total: 1,
    })
    const listed = (await s.run('list_containers')).content.split('\n')
    assert.equal(listed[1], '- (176,58,406) Better Barrel [JABBA:barrel] [bulk storage] 1/1 slots used (holds one kind of item in bulk; real count, room for 4096 in all): 914× gregtech:gt.metaitem.01/11305 "Steel Ingot"')
  })

  it('The tool descriptions the model sees say that the positions for storing, taking, hauling, supplying and unloading can all be drawers', () => {
    // When the user tried it, the model said "drawers may not be recognized as containers" and didn't even try; only
    // these descriptions can tell it whether that works
    const tool = (name: string) => programTools(ALL_TOOLS).find((x) => x.name === name)!
    for (const name of ['deposit_items', 'withdraw_items', 'haul_items', 'list_containers', 'look_around']) {
      assert.match(tool(name).description, /drawers/i, name)
    }
    for (const name of ['flatten_area', 'clear_area', 'fill_area', 'place_blocks', 'build_blueprint']) {
      const props = tool(name).inputSchema.properties
      for (const key of ['supply', 'dropoff']) {
        if (props[key]) assert.match(JSON.stringify(props[key]), /drawers/i, `${name}.${key}`)
      }
    }
  })

  it("inspect_block: when the chunk isn't loaded it says that it can't be seen, instead of reporting an empty block", async (t) => {
    const s = setup(t)
    s.game.handlers['world.block'] = (p) => ({ x: p.x, y: p.y, z: p.z, loaded: false })
    const far = await s.run('inspect_block', { x: 5000, y: 64, z: 5000 })
    assert.match(far.content, /\(5000,64,5000\): unknown: that chunk is not loaded/)
    s.game.handlers['world.block'] = () => ({ id: 'minecraft:chest', meta: 3, name: 'Chest', air: false, solid: true, hardness: 2.5, tileEntity: true, inventory: true })
    const chest = await s.run('inspect_block', { x: -51, y: 99, z: -87 })
    assert.equal(chest.content, '(-51,99,-87): minecraft:chest/3 "Chest" [solid, tileEntity, inventory] hardness 2.5')
  })

  it('What is asked about a place is asked in the dimension the bot is in', async (t) => {
    const s = setup(t)
    s.game.handlers['world.block'] = (p) => ({ x: p.x, y: p.y, z: p.z, loaded: false })
    s.game.handlers['world.scan'] = () => ({ heights: [[64]] })
    s.game.handlers['world.drawers'] = () => ({ slots: [] })
    await s.run('inspect_block', { x: 25, y: 64, z: -84 })
    await s.run('inspect_block', { x: 25, y: 64, z: -84, detail: true })
    await s.run('scan_area', { x1: 0, z1: 0, x2: 0, z2: 0 })
    await s.run('list_drawers', { x: 1, y: 64, z: 1 })
    const asked = ['world.block', 'world.scan', 'world.drawers'].flatMap((m) => s.game.callsOf(m))
    assert.equal(asked.length, 4)
    for (const p of asked) assert.equal(p.bot, 'Alu')

    // look_around reads the ground around the bot by coordinates: those are of the dimension it stands in
    s.game.handlers['bot.status'] = () => ({ name: 'Alu', online: true, dim: -1, pos: { x: 25.5, y: 63, z: -82.5 }, block: { x: 25, y: 63, z: -83 }, health: 20, maxHealth: 20, food: 20, inventory: [], freeSlots: 36, task: null, queue: [] })
    s.game.handlers['world.entities'] = () => ({ entities: [] })
    s.game.handlers['world.containers'] = () => ({ containers: [] })
    await s.run('look_around', {})
    assert.equal(s.game.callsOf('world.scan').at(-1)?.dim, -1)
  })

  it('probe_block: a block inside spawn protection is reported truthfully as not allowed by the server even when a tool could dig it: what it is, where the spawn point is, how far it reaches, whom it is for; it doesn\'t say "you can dig it"', async (t) => {
    const s = setup(t)
    // Exactly what the body gave on the test server (spawn-protection=1, spawn point (-136, 154))
    s.game.handlers['bot.probe'] = () => ({
      id: 'TConstruct:ToolStationBlock', meta: 10, name: 'Stencil Table', air: false, solid: true, hardness: 2, tileEntity: true, inventory: true,
      canDig: true, digTicks: 14, toolSlot: 0, inReach: true,
      candidates: [{ slot: 0, item: 'TConstruct:hatchet:16', harvest: true, ticks: 14 }],
      protection: { by: 'spawn protection', spawn: { x: -136, z: 154 }, range: 1, x1: -137, z1: 153, x2: -135, z2: 155 },
    })
    const lines = (await s.run('probe_block', { x: -136, y: 70, z: 153 })).content.split('\n')
    assert.equal(
      lines[1],
      "The server refuses your hand on this block: the server's spawn protection covers it: in the overworld, within 1 block(s) of the world spawn (-136, 154), that is x -137 to -135 and z 153 to 155 at every height, a player who is not a server operator can neither click, dig nor place, and you are not an operator. Digging it, clicking it or placing against it ends in denied.",
    )
    assert.equal(lines.length, 2)
  })

  it('probe_block: says whether it can be dug now, with which tool and how long it takes', async (t) => {
    const s = setup(t)
    s.game.handlers['bot.probe'] = () => ({
      id: 'minecraft:grass', meta: 0, name: 'Grass Block', air: false, solid: true, hardness: 0.6,
      canDig: true, digTicks: 3, toolSlot: 1, inReach: true,
      candidates: [
        { slot: -1, item: 'hand', harvest: true, strength: 0.055, ticks: 18 },
        { slot: 1, item: 'TConstruct:shovel:3', harvest: true, strength: 0.388, ticks: 3 },
        { slot: 3, item: 'TConstruct:pickaxe:15', harvest: true, strength: 0.055, ticks: 18 },
      ],
    })
    const ok = await s.run('probe_block', { x: -45, y: 89, z: -63 })
    assert.match(ok.content, /minecraft:grass "Grass Block"/)
    assert.match(ok.content, /You can dig it in about 0\.15 s \(3 ticks\) using TConstruct:shovel:3 \(slot 1\)\./)
    assert.match(ok.content, /Other options: hand 18 ticks; TConstruct:pickaxe:15 18 ticks/)
    assert.deepEqual(s.game.callsOf('bot.probe')[0], { bot: 'Alu', x: -45, y: 89, z: -63 })

    // Stone without a Tinkers' pickaxe: nothing can dig it
    s.game.handlers['bot.probe'] = () => ({
      id: 'minecraft:stone', meta: 0, name: 'Stone', air: false, solid: true, hardness: 1.5,
      canDig: false, digTicks: 0, toolSlot: -1, inReach: false,
      candidates: [{ slot: -1, item: 'hand', harvest: false, strength: 0.02, ticks: 0 }, { slot: 0, item: 'minecraft:iron_pickaxe:0', harvest: false, strength: 0, ticks: 0 }],
    })
    const no = await s.run('probe_block', { x: 0, y: 60, z: 0 })
    assert.match(no.content, /You cannot dig it: nothing you carry can break this block\. A digging task here would fail with no_tool\./)
    assert.match(no.content, /out of reach from where you stand/)

    // The only thing in the inventory that can dig stone is a Tinkers' hammer (which digs a whole patch at a time),
    // and the body doesn't use it: the same as not being able to
    s.game.handlers['bot.probe'] = () => ({
      id: 'minecraft:stone', meta: 0, name: 'Stone', air: false, solid: true, hardness: 1.5,
      canDig: false, digTicks: 0, toolSlot: -1, inReach: true,
      candidates: [{ slot: -1, item: 'hand', harvest: false, ticks: 150 }, { slot: 4, item: 'TConstruct:hammer:0', harvest: true, ticks: 9, excluded: true }],
    })
    const hammer = await s.run('probe_block', { x: 0, y: 60, z: 0 })
    assert.match(hammer.content, /You cannot dig it: nothing you carry can break this block/)
    assert.match(hammer.content, /TConstruct:hammer:0 is never used \(it breaks several blocks at once\)/)
  })

  it("Looking up how to harvest flax: breaking by hand doesn't mean flax drops, whether shears can harvest it is said separately, and the lookup doesn't promise a drop table", async (t) => {
    const s = setup(t)
    const block = { id: 'BiomesOPlenty:foliage', meta: 3, name: 'Flax', hardness: 0, canDig: true, digTicks: 1, toolSlot: -1,
      needs: { toolRequired: false }, candidates: [{ slot: -1, item: 'hand', harvest: true, ticks: 1 }],
      shearing: { item: 'minecraft:shears', shearable: true } }
    s.game.handlers['bot.probe'] = () => block
    const r = await s.run('probe_block', { x: -702, y: 90, z: 174 })
    assert.match(r.content, /accepts minecraft:shears for shearing/)
    assert.match(r.content, /does not predict the drops/)
    assert.doesNotMatch(r.content, /a fitting tool is only faster/)
    assert.deepEqual(r.data, block)
  })

  it("probe_block states which tool at which level the block needs, and why each tool in the inventory won't do (while the video was filmed the steel pipe casing only gave harvest:false, and it didn't know that it needed a wrench)", async (t) => {
    const s = setup(t)
    // Exactly what the body gave on the test server: an iron pickaxe, a wrench without a material (level 0) and a
    // steel wrench (level 3) on a Steel Pipe Casing
    const casing = { id: 'gregtech:gt.blockcasings2', meta: 13, name: 'Steel Pipe Casing', air: false, solid: true, hardness: 5, inReach: false, needs: { tool: 'wrench', level: 2, toolRequired: true } }
    s.game.handlers['bot.probe'] = () => ({
      ...casing, canDig: false, digTicks: 500, toolSlot: -1,
      candidates: [
        { slot: -1, item: 'hand', harvest: false, strength: 0.002, ticks: 500 },
        { slot: 7, item: 'minecraft:iron_pickaxe:0', harvest: false, strength: 0, level: -1, classes: { pickaxe: 3 }, ticks: -1 },
        { slot: 8, item: 'gregtech:gt.metatool.01:16', harvest: false, strength: 0, level: 0, ticks: -1 },
      ],
    })
    const no = (await s.run('probe_block', { x: -567, y: 69, z: 149 })).content
    assert.ok(no.includes('It needs a tool of class "wrench" at level 2 or higher (what the block itself names).'), no)
    assert.ok(no.includes('You cannot dig it: nothing you carry can break this block.'), no)
    assert.ok(no.includes('What you have: hand cannot harvest it; minecraft:iron_pickaxe:0 (a tool of class pickaxe 3) cannot harvest it: not a "wrench"; gregtech:gt.metatool.01:16 cannot harvest it: as a "wrench" it is level 0, 2 needed'), no)
    s.game.handlers['bot.probe'] = () => ({
      ...casing, canDig: true, digTicks: 25, toolSlot: 9,
      candidates: [
        { slot: -1, item: 'hand', harvest: false, strength: 0.002, ticks: 500 },
        { slot: 7, item: 'minecraft:iron_pickaxe:0', harvest: false, strength: 0, level: -1, classes: { pickaxe: 3 }, ticks: -1 },
        { slot: 9, item: 'gregtech:gt.metatool.01:16', harvest: true, strength: 0.04, level: 3, ticks: 25 },
      ],
    })
    const ok = (await s.run('probe_block', { x: -567, y: 69, z: 149 })).content
    assert.ok(ok.includes('You can dig it in about 1.25 s (25 ticks) using gregtech:gt.metatool.01:16 (slot 9).'), ok)
    assert.ok(ok.includes('Other options: hand cannot harvest it; minecraft:iron_pickaxe:0 (a tool of class pickaxe 3) cannot harvest it: not a "wrench"'), ok)
    // Some blocks name no class, and some can be dug by hand: said truthfully
    s.game.handlers['bot.probe'] = () => ({ ...casing, needs: { toolRequired: true }, canDig: false, toolSlot: -1, candidates: [] })
    assert.ok((await s.run('probe_block', { x: 0, y: 60, z: 0 })).content.includes("It needs a tool, and the block names no tool class: whether a tool harvests it is that tool's own call."))
    s.game.handlers['bot.probe'] = () => ({ ...casing, needs: { tool: 'shovel', level: 0, toolRequired: false }, canDig: true, digTicks: 18, toolSlot: -1, candidates: [{ slot: -1, item: 'hand', harvest: true, ticks: 18 }] })
    assert.ok((await s.run('probe_block', { x: 0, y: 60, z: 0 })).content.includes('It needs no required tool; drops still depend on the block and the tool used.'))
  })

  it('use_item right-clicks a face while holding a block: the result says which cell the block went into and what that cell was before and is now; when it didn\'t go in, it says why (feedback book f16: the ladder had in fact been placed, but the result only said "the clicked cell is still concrete", so it thought it had missed)', async (t) => {
    const s = setup(t)
    // That click on production as it was, plus the cell the body reports now
    const ladder = { used: 'Ladder', clicks: 1, side: 'west', blockBefore: 'chisel:cobblestone/14', blockNow: 'chisel:cobblestone/14', placeCell: { x: -622, y: 69, z: 134, before: 'minecraft:air/0', now: 'minecraft:ladder/5' }, gained: [], lost: [{ id: 'minecraft:ladder', meta: 0, name: 'Ladder', count: 1 }], health: 20, food: 20, freeSlots: 15 }
    const refused = { used: 'Ladder', clicks: 1, side: 'up', blockBefore: 'minecraft:stone/0', blockNow: 'minecraft:stone/0', placeCell: { x: 22, y: 131, z: -110, before: 'minecraft:air/0', now: 'minecraft:air/0' }, notPlaced: "the block's own rule says it cannot stand in (22,131,-110) placed against that face (some blocks need a solid block behind them, or a certain ground)", gained: [], lost: [], health: 20, food: 20, freeSlots: 15 }
    const grass = { used: 'Stone', clicks: 1, side: 'up', blockBefore: 'minecraft:tallgrass/1', blockNow: 'minecraft:stone/0', placeCell: { x: 5, y: 64, z: 5, clicked: true, before: 'minecraft:tallgrass/1', now: 'minecraft:stone/0' }, gained: [], lost: [{ id: 'minecraft:stone', meta: 0, name: 'Stone', count: 1 }], health: 20, food: 20, freeSlots: 15 }
    s.game.handlers['task.list'] = () => ({
      active: null,
      queue: [],
      recent: [
        { id: 't3', type: 'use', state: 'done', finishedAt: 300, params: { type: 'use', item: { id: 'minecraft:stone' }, on: { x: 5, y: 64, z: 5 }, side: 'up' }, result: grass },
        { id: 't2', type: 'use', state: 'done', finishedAt: 200, params: { type: 'use', item: { id: 'minecraft:ladder' }, on: { x: 22, y: 130, z: -110 }, side: 'up' }, result: refused },
        { id: 't1', type: 'use', state: 'done', finishedAt: 100, params: { type: 'use', item: { id: 'minecraft:ladder' }, on: { x: -621, y: 69, z: 134 }, side: 'west' }, result: ladder },
      ],
    })
    const lines = (await s.run('task_status')).content.split('\n')
    assert.ok(lines.at(-1)!.includes('the block there is still [chisel:cobblestone/14]; the cell on that face, (-622,69,134), where a block from the hand goes, was [minecraft:air/0], now [minecraft:ladder/5]; gained: nothing; lost: 1× minecraft:ladder "Ladder"'), lines.at(-1))
    assert.ok(lines.at(-2)!.includes("the cell on that face, (22,131,-110), where a block from the hand goes, is still [minecraft:air/0]; the block in your hand did not go in: the block's own rule says it cannot stand in (22,131,-110) placed against that face"), lines.at(-2))
    assert.ok(lines.at(-3)!.includes('the clicked block gives way, so a block from the hand goes into its own cell (5,64,5) was [minecraft:tallgrass/1], now [minecraft:stone/0]'), lines.at(-3))
  })

  it('check_blueprint: blocks of a blueprint whose facing depends on how they are placed (stairs, slabs, logs) are now placed by the body following the picture, and the materials state which item to fetch (a stair facing south is the ordinary stair item with meta 0, an upper slab the ordinary slab item)', async (t) => {
    const s = setup(t)
    s.game.handlers['blueprint.check'] = () => ({
      name: 'cabin', origin: { x: 30, y: 65, z: 30 }, cells: 12, done: 0, toPlace: 12, byHand: 0, blocked: 0, extra: 0, willRemove: 0,
      materials: [
        { id: 'minecraft:spruce_stairs', meta: 2, name: 'Spruce Wood Stairs', need: 4, have: 8, item: { id: 'minecraft:spruce_stairs', meta: 0 } },
        { id: 'minecraft:stone_slab', meta: 8, name: 'Stone Slab', need: 8, have: 0, item: { id: 'minecraft:stone_slab', meta: 0 } },
      ],
    })
    const text = (await s.run('check_blueprint', { name: 'cabin', x: 30, y: 65, z: 30 })).content
    assert.ok(text.includes('4× minecraft:spruce_stairs/2 "Spruce Wood Stairs" (placed with [minecraft:spruce_stairs]) (you carry 8)'), text)
    assert.ok(text.includes('8× minecraft:stone_slab/8 "Stone Slab" (placed with [minecraft:stone_slab]) (you carry 0)'), text)
  })

  it("use_item on water (feedback book f24: an empty cell on a water source clicked 8 times and a bucket on a water source once, all without effect): the result says which face of the water was right-clicked, where the crosshair fell, that the item was used again along the line of sight, and which water cell it saw; when it was filled that is stated; flowing water and an item that can't hold water are stated truthfully too", async (t) => {
    const s = setup(t)
    // Exactly what the body gave on the test server (a copy of production's save): the same bucket, the same water
    // source
    const water = { fluid: 'water', name: 'Water', source: true }
    const bucket = { used: 'Bucket', clicks: 1, lookedAt: 'west', liquid: water, crosshairNone: true, fluidContainer: { filledIs: { id: 'minecraft:water_bucket', meta: 0, name: 'Water Bucket' } }, blockBefore: 'minecraft:water/0', blockNow: 'minecraft:flowing_water/1', alsoInAir: 1, looking: { x: -484, y: 62, z: 79, side: 'west', block: 'minecraft:water/0' }, gained: [{ id: 'minecraft:water_bucket', meta: 0, name: 'Water Bucket', count: 1 }], lost: [{ id: 'minecraft:bucket', meta: 0, name: 'Bucket', count: 1 }], health: 20, food: 20, freeSlots: 34 }
    const cells = { used: 'Empty Cell', clicks: 8, lookedAt: 'up', liquid: water, crosshair: { x: -523, y: 62, z: 30, side: 'west', block: 'minecraft:ice/0' }, fluidContainer: { filledIs: { id: 'IC2:itemCellEmpty', meta: 1, name: 'Water Cell' } }, blockBefore: 'minecraft:water/0', blockNow: 'minecraft:water/1', alsoInAir: 7, looking: { x: -523, y: 62, z: 30, side: 'west', block: 'minecraft:ice/0' }, gained: [{ id: 'IC2:itemCellEmpty', meta: 1, name: 'Water Cell', count: 1 }], lost: [{ id: 'IC2:itemCellEmpty', meta: 0, name: 'Empty Cell', count: 1 }], health: 20, food: 20, freeSlots: 33 }
    const flowing = { used: 'Bucket', clicks: 1, lookedAt: 'south', liquid: { ...water, source: false }, crosshair: { x: -483, y: 62, z: 78, side: 'west', block: 'minecraft:ice/0' }, blockBefore: 'minecraft:water/1', blockNow: 'minecraft:flowing_water/3', alsoInAir: 1, looking: { x: -484, y: 62, z: 79, side: 'west', block: 'minecraft:water/0' }, gained: [{ id: 'minecraft:water_bucket', meta: 0, name: 'Water Bucket', count: 1 }], lost: [{ id: 'minecraft:bucket', meta: 0, name: 'Bucket', count: 1 }], health: 20, food: 20, freeSlots: 34 }
    const stick = { used: 'Stick', clicks: 1, lookedAt: 'up', liquid: water, crosshair: { x: -481, y: 62, z: 84, side: 'east', block: 'minecraft:grass/0' }, fluidContainer: { none: true }, blockBefore: 'minecraft:water/0', blockNow: 'minecraft:water/0', alsoInAir: 1, looking: { x: -480, y: 62, z: 84, side: 'up', block: 'minecraft:water/0' }, gained: [], lost: [], health: 20, food: 20, freeSlots: 35 }
    const pour = { used: 'Water Bucket', clicks: 1, side: 'up', blockBefore: 'minecraft:grass/0', blockNow: 'minecraft:grass/0', placeCell: { x: -482, y: 63, z: 81, before: 'minecraft:air/0', now: 'minecraft:flowing_water/0' }, alsoInAir: 1, looking: { x: -482, y: 62, z: 81, side: 'up', block: 'minecraft:grass/0' }, gained: [{ id: 'minecraft:bucket', meta: 0, name: 'Bucket', count: 1 }], lost: [{ id: 'minecraft:water_bucket', meta: 0, name: 'Water Bucket', count: 1 }], health: 20, food: 20, freeSlots: 34 }
    const task = (id: string, at: number, item: string, result: Record<string, unknown>) => ({ id, type: 'use', state: 'done', finishedAt: at, params: { type: 'use', item: { id: item }, on: { x: 0, y: 62, z: 0 } }, result })
    s.game.handlers['task.list'] = () => ({
      active: null,
      queue: [],
      recent: [task('t5', 500, 'minecraft:water_bucket', pour), task('t4', 400, 'minecraft:stick', stick), task('t3', 300, 'minecraft:bucket', flowing), task('t2', 200, 'IC2:itemCellEmpty', cells), task('t1', 100, 'minecraft:bucket', bucket)],
    })
    const lines = (await s.run('task_status')).content.split('\n')
    const [l1, l2, l3, l4, l5] = [lines.at(-1)!, lines.at(-2)!, lines.at(-3)!, lines.at(-4)!, lines.at(-5)!]
    assert.ok(l1.includes('you looked at the west face of the Water (a source block) and right-clicked, as a player does (no click is aimed at a liquid); nothing solid was under the crosshair within reach, so the item was only used in the air; the item was used in the air (1 time(s)); its look met [minecraft:water/0] at (-484,62,79), its west face; the block there was [minecraft:water/0], now [minecraft:flowing_water/1]; gained: 1× minecraft:water_bucket'), l1)
    assert.ok(l2.includes('8 click(s); you looked at the up face of the Water (a source block)'), l2)
    assert.ok(l2.includes('the click went to the block under the crosshair, [minecraft:ice/0] at (-523,62,30), its west face'), l2)
    assert.ok(l2.includes('the click on the block came to nothing, so the item was also used in the air along your look, as a player\'s game does (7 time(s)); its look met [minecraft:ice/0] at (-523,62,30), its west face; the block there was [minecraft:water/0], now [minecraft:water/1]; gained: 1× IC2:itemCellEmpty/1'), l2)
    assert.ok(l3.includes('the Water (flowing, not a source block: buckets and cells take only source blocks (meta 0))'), l3)
    assert.ok(l3.includes('its look met [minecraft:water/0] at (-484,62,79), its west face'), l3)
    assert.ok(l4.includes("gained: nothing; lost: nothing; the fluid registry lists no filled form for this item and liquid; its own click behavior may differ"), l4)
    assert.ok(l5.includes('1 click(s) on the up face; the click on the block came to nothing, so the item was also used in the air along your look, as a player\'s game does (1 time(s)); its look met [minecraft:grass/0] at (-482,62,81), its up face; the block there is still [minecraft:grass/0]; the cell on that face, (-482,63,81), where a block from the hand goes, was [minecraft:air/0], now [minecraft:flowing_water/0]'), l5)
    // Once filled, the sentence about how fluids are registered isn't said
    assert.equal(l1.includes('filled form'), false)
    // No place was found from which that side is visible: says truthfully that the click went through something
    s.game.handlers['task.list'] = () => ({ active: null, queue: [], recent: [task('t6', 600, 'minecraft:water_bucket', { ...pour, faceUnseen: true })] })
    assert.ok((await s.run('task_status')).content.includes('1 click(s) on the up face; you found nowhere to stand with that face in sight, so you clicked it from within reach through what is in front of it'))
  })

  it('get_player_position: when the player is offline it says who is online', async (t) => {
    const s = setup(t)
    const there = await s.run('get_player_position', { player: 'steve' })
    assert.match(there.content, /Steve is in overworld \(dim 0\) at \(12,64,3\)/)
    const gone = await s.run('get_player_position', { player: 'Herobrine' })
    assert.equal(gone.isError, true)
    assert.match(gone.content, /Online now: Steve/)
  })

  it('When the bot is offline, tools that need a position give a clear error', async (t) => {
    const s = setup(t)
    s.game.online = false
    const res = await s.run('look_around')
    assert.equal(res.isError, true)
    assert.match(res.content, /Alu is offline/)
  })
})

describe('task tools', () => {
  it('Building, picking up and positioning hand the explicit choices on digging a way, scaffolding and drops to the body', async (t) => {
    const s = setup(t)
    const options = { dig: true, climb: true, maxDrop: 1 }
    const box = { x1: 0, y1: 64, z1: 0, x2: 1, y2: 65, z2: 1 }
    await s.run('go_to', { x: 1, z: 1, ...options })
    await s.run('collect_items', { x: 1, y: 64, z: 1, ...options })
    await s.run('dig_blocks', { blocks: [{ x: 1, y: 64, z: 1 }], ...options })
    await s.run('place_blocks', { blocks: [{ x: 1, y: 64, z: 1, item: 'minecraft:dirt' }], ...options })
    await s.run('fill_area', { ...box, item: 'minecraft:dirt', ...options })
    await s.run('clear_area', { ...box, ...options })
    await s.run('flatten_area', { x1: 0, z1: 0, x2: 1, z2: 1, y: 64, ...options })
    await s.run('build_blueprint', { name: 'hut', x: 0, y: 64, z: 0, ...options })
    const requests = s.game.callsOf('task.start')
    assert.equal(requests.length, 8)
    for (const { task } of requests) {
      const request = task as Record<string, unknown>
      assert.equal(request.dig, true)
      assert.equal(request.climb, true)
      assert.equal(request.maxDrop, 1)
    }
  })

  it("The choice to click a block from where it stands now isn't swallowed by the tool", async (t) => {
    const s = setup(t)
    await s.run('use_item', { on: { x: 1, y: 64, z: 1 }, side: 'south', approach: 'current' })
    assert.deepEqual(s.game.callsOf('task.start')[0]!.task, { type: 'use', on: { x: 1, y: 64, z: 1 }, side: 'south', approach: 'current', dig: false })
  })

  it('replace by default; with queue: true it is appended to the end of the queue', async (t) => {
    const s = setup(t)
    const a = await s.run('go_to', { x: 1, y: 64, z: 2 })
    const b = await s.run('deposit_items', { container: { x: 5, y: 64, z: 5 }, keep: ['minecraft:torch'], queue: true })
    // The body always reports queued in the response; the tool says it by "how it was started"
    assert.match(a.content, /Task t1 \(goto\) started\./)
    assert.match(b.content, /Task t2 \(deposit\) added to the end of your queue/)
    assert.deepEqual(s.game.callsOf('task.start'), [
      { bot: 'Alu', task: { type: 'goto', x: 1, y: 64, z: 2, yRange: 1, dig: false, climb: false, maxDrop: 3 }, mode: 'replace' },
      { bot: 'Alu', task: { type: 'deposit', container: { x: 5, y: 64, z: 5 }, keep: ['minecraft:torch'], dig: false }, mode: 'append' },
    ])
    assert.deepEqual(s.started, ['t1', 't2'])
    // Only replace cancels what is being done
    assert.equal(s.cancels.length, 1)
    assert.deepEqual(s.open(), { cancels: 0, commands: 0 })
  })

  it('go_to can take only x and z (walk to the ground there); place_blocks can come with supply chests', async (t) => {
    const s = setup(t)
    await s.run('go_to', { x: -60, z: -60 })
    await s.run('place_blocks', { blocks: [{ x: 1, y: 65, z: 1, item: 'minecraft:cobblestone' }], supply: [{ x: 5, y: 64, z: 5 }] })
    assert.deepEqual(
      s.game.callsOf('task.start').map((p) => p.task),
      [
        { type: 'goto', x: -60, z: -60, dig: false, climb: false, maxDrop: 3 },
        { type: 'place', blocks: [{ x: 1, y: 65, z: 1, item: 'minecraft:cobblestone', meta: 0 }], supply: [{ x: 5, y: 64, z: 5 }], dig: false, climb: false, maxDrop: 3 },
      ],
    )
  })

  it("Walking after a person doesn't place blocks or dig by default either (the same as go_to: what it leaves behind or digs away should be its own choice): the tasks go_to_player and follow_player hand to the body always state climb and dig, and only true makes one true", async (t) => {
    const s = setup(t)
    await s.run('go_to_player', { player: 'Steve' })
    await s.run('follow_player', { player: 'Steve', climb: true })
    await s.run('go_to_player', { player: 'Steve', dig: true })
    await s.run('follow_player', { player: 'Steve', dig: true })
    assert.deepEqual(
      s.game.callsOf('task.start').map((p) => p.task),
      [
        { type: 'goto_player', player: 'Steve', climb: false, dig: false },
        { type: 'follow', player: 'Steve', climb: true, dig: false },
        { type: 'goto_player', player: 'Steve', climb: false, dig: true },
        { type: 'follow', player: 'Steve', climb: false, dig: true },
      ],
    )
  })

  it('Feedback book f11 (a deposit dug dirt from under a house floor on its way to a drawer): every task that walks to where its work is tells the body not to dig on the way, since the body digs when a call does not say', async (t) => {
    const s = setup(t)
    const chest = { x: 5, y: 64, z: 5 }
    await s.run('deposit_items', { container: chest })
    await s.run('withdraw_items', { container: chest, items: [{ id: 'minecraft:coal', count: 1 }] })
    await s.run('haul_items', { from: chest, to: { x: 9, y: 64, z: 9 } })
    await s.run('give_items', { player: 'Steve', items: [{ id: 'minecraft:coal' }] })
    await s.run('use_item', { on: chest })
    await s.run('craft_item', { id: 'minecraft:stick' })
    await s.run('process_items', { machine: chest, inputs: [{ id: 'minecraft:coal', count: 1 }] })
    const tasks = s.game.callsOf('task.start').map((p) => p.task as Record<string, unknown>)
    assert.deepEqual(tasks.map((task) => [task.type, task.dig]), [['deposit', false], ['withdraw', false], ['haul', false], ['give', false], ['use', false], ['craft', false], ['process', false]])
  })

  it('With a height, go_to checks the height by range (feedback book f15: it wanted y73 with range 0, and the body still counted 2 blocks off as arrived and reported done at y71); by default no blocks are placed, only climb:true allows it; takeBack is passed on as it is', async (t) => {
    const s = setup(t)
    await s.run('go_to', { x: -622, y: 73, z: 134, range: 0 })
    await s.run('go_to', { x: -622, y: 73, z: 134 })
    await s.run('go_to', { x: -576, y: 89, z: 97, range: 2, climb: true, takeBack: true })
    assert.deepEqual(
      s.game.callsOf('task.start').map((p) => p.task),
      [
        { type: 'goto', x: -622, y: 73, z: 134, range: 0, yRange: 0, dig: false, climb: false, maxDrop: 3 },
        { type: 'goto', x: -622, y: 73, z: 134, yRange: 1, dig: false, climb: false, maxDrop: 3 },
        { type: 'goto', x: -576, y: 89, z: 97, range: 2, yRange: 2, dig: false, climb: true, maxDrop: 3, takeBack: true },
      ],
    )
  })

  it('The result of go_to says where it got to, how far that is from the height wanted, which blocks it placed on the way (and whether they are still there) and what it dug (feedback book f15/f17: it placed dirt without a word about it, and she only found it by scanning herself)', async (t) => {
    const s = setup(t)
    s.game.handlers['task.list'] = () => ({
      active: null,
      queue: [],
      recent: [
        {
          id: 't3', type: 'goto', state: 'done', finishedAt: 100,
          result: {
            block: { x: -622, y: 78, z: 132 }, dy: 0,
            climbingBlocks: [
              { x: -622, y: 69, z: 127, id: 'minecraft:dirt', standing: true },
              { x: -622, y: 70, z: 127, id: 'minecraft:dirt', standing: false },
            ],
            climbingBlocksStanding: 1,
            notTakenBack: 1,
            dugOnTheWay: [{ x: -625, y: 68, z: 128, id: 'minecraft:grass' }],
          },
        },
        {
          id: 't2', type: 'goto', state: 'failed', finishedAt: 90,
          error: { code: 'unreachable', message: 'no way to get there: the nearest a way gets is (-623,69,131); a way that stacks 2 blocks to climb on exists (climb: true allows it)', detail: { climbingBlocksWouldTake: 2 } },
          result: { block: { x: -623, y: 69, z: 131 }, dy: -4 },
        },
      ],
    })
    const text = (await s.run('task_status')).content
    assert.match(text, /t3 goto \[done\]; result: at \(-622,78,132\), feet at the height asked for; climbing blocks put down on the way: 2, still standing 1: \(-622,69,127\) minecraft:dirt, \(-622,70,127\) minecraft:dirt \(gone\); not taken back[^;]*: 1; dug out of the way: \(-625,68,128\) minecraft:grass/)
    assert.match(text, /t2 goto \[failed\] error=unreachable: no way to get there: the nearest a way gets is \(-623,69,131\); a way that stacks 2 blocks to climb on exists \(climb: true allows it\).*partial result: at \(-623,69,131\), feet 4 below the height asked for/)
  })

  it('Placing blocks without a meta means 0 (feedback book: the description said 0 by default while the body got "any kind will do", and steel pipe casings got mixed into the steel machine casings): every cell fill_area and place_blocks hand to the body has a meta, and a given one is used as it is', async (t) => {
    const s = setup(t)
    await s.run('fill_area', { x1: 0, y1: 64, z1: 0, x2: 8, y2: 65, z2: 0, item: 'gregtech:gt.blockcasings2' })
    await s.run('fill_area', { x1: 0, y1: 64, z1: 0, x2: 8, y2: 65, z2: 0, item: 'gregtech:gt.blockcasings2', meta: 13 })
    await s.run('place_blocks', { blocks: [{ x: 1, y: 65, z: 1, item: 'gregtech:gt.blockcasings2' }, { x: 2, y: 65, z: 1, item: 'gregtech:gt.blockcasings2', meta: 13 }] })
    const tasks = s.game.callsOf('task.start').map((p) => p.task as { meta?: number; blocks?: { meta?: number }[] })
    assert.deepEqual([tasks[0]!.meta, tasks[1]!.meta, tasks[2]!.blocks!.map((b) => b.meta)], [0, 13, [0, 13]])
  })

  it("In place_blocks each cell can say which meta it should have once placed (feedback book f16: the facing of stairs depends on where one stands, so the model couldn't set it): blockMeta is handed to the body as it is; with blockMeta and no meta it isn't filled in with 0 (the body picks the item), and with neither it is 0 as before", async (t) => {
    const s = setup(t)
    await s.run('place_blocks', {
      blocks: [
        { x: -623, y: 69, z: 130, item: 'minecraft:spruce_stairs', blockMeta: 2 },
        { x: -623, y: 70, z: 131, item: 'minecraft:log', meta: 1, blockMeta: 5 },
        { x: -623, y: 71, z: 132, item: 'minecraft:planks', meta: 1 },
        { x: -623, y: 72, z: 133, item: 'minecraft:planks' },
      ],
    })
    assert.deepEqual((s.game.callsOf('task.start')[0]!.task as { blocks: unknown[] }).blocks, [
      { x: -623, y: 69, z: 130, item: 'minecraft:spruce_stairs', blockMeta: 2 },
      { x: -623, y: 70, z: 131, item: 'minecraft:log', meta: 1, blockMeta: 5 },
      { x: -623, y: 71, z: 132, item: 'minecraft:planks', meta: 1 },
      { x: -623, y: 72, z: 133, item: 'minecraft:planks', meta: 0 },
    ])
    const bad = await s.run('place_blocks', { blocks: [{ x: 1, y: 65, z: 1, item: 'minecraft:spruce_stairs', blockMeta: 16 }] })
    assert.equal(bad.content, 'Invalid arguments for place_blocks: blocks[0].blockMeta must be <= 15')
  })

  it('place_blocks and fill_area can say which neighbour is clicked and which way the bot faces as it clicks (a machine takes its front from the look, a pipe its first connection from the block clicked): against and look reach the body as given, and the result says what each such block came out as', async (t) => {
    const s = setup(t)
    await s.run('place_blocks', { blocks: [{ x: 5, y: 65, z: 5, item: 'gregtech:gt.blockmachines', meta: 1000, look: 'south' }, { x: 6, y: 65, z: 5, item: 'gregtech:gt.blockmachines', meta: 5122, against: 'west' }] })
    await s.run('fill_area', { x1: 0, y1: 66, z1: 0, x2: 3, y2: 66, z2: 0, item: 'gregtech:gt.blockmachines', meta: 5122, against: 'below', look: 'east' })
    const tasks = s.game.callsOf('task.start').map((p) => p.task as Record<string, unknown>)
    assert.deepEqual(tasks[0]!.blocks, [
      { x: 5, y: 65, z: 5, item: 'gregtech:gt.blockmachines', meta: 1000, look: 'south' },
      { x: 6, y: 65, z: 5, item: 'gregtech:gt.blockmachines', meta: 5122, against: 'west' },
    ])
    assert.deepEqual([tasks[1]!.against, tasks[1]!.look], ['below', 'east'])
    const bad = await s.run('place_blocks', { blocks: [{ x: 1, y: 65, z: 1, item: 'minecraft:stone', look: 'sideways' }] })
    assert.match(bad.content, /^Invalid arguments for place_blocks: blocks\[0\]\.look /)

    s.game.handlers['task.list'] = () => ({
      active: null,
      queue: [],
      recent: [
        {
          id: 't3', type: 'place', state: 'done', finishedAt: 300,
          result: {
            removed: 0, placed: 2, freeSlots: 30,
            cameOutAs: [
              { x: 5, y: 65, z: 5, block: 'gregtech:gt.blockmachines/0', front: 'north' },
              { x: 6, y: 65, z: 5, block: 'gregtech:gt.blockmachines/1', connections: ['west'] },
            ],
            cameOutAsNotListed: 3,
          },
        },
      ],
    })
    const text = (await s.run('task_status')).content
    assert.ok(text.includes('cameOutAs (what the blocks placed with against/look are now): (5,65,5) gregtech:gt.blockmachines/0, front north; (6,65,5) gregtech:gt.blockmachines/1, connected west; 3 more not listed'), text)
  })

  it("fill_area can say which meta the blocks should have once placed too (a whole row of stairs facing the same way, logs lying down): blockMeta is handed to the body as it is, with it and no meta it isn't filled in with 0; with neither it is 0 as before", async (t) => {
    const s = setup(t)
    await s.run('fill_area', { x1: 0, y1: 70, z1: 0, x2: 8, y2: 70, z2: 0, item: 'minecraft:spruce_stairs', blockMeta: 6 })
    await s.run('fill_area', { x1: 0, y1: 64, z1: 2, x2: 4, y2: 64, z2: 2, item: 'minecraft:log', meta: 1, blockMeta: 5 })
    await s.run('fill_area', { x1: 0, y1: 64, z1: 4, x2: 4, y2: 64, z2: 4, item: 'minecraft:planks' })
    const tasks = s.game.callsOf('task.start').map((p) => p.task as Record<string, unknown>)
    assert.deepEqual(tasks.map((t) => [t.meta, t.blockMeta]), [[undefined, 6], [1, 5], [0, undefined]])
    assert.equal(Object.hasOwn(tasks[0]!, 'meta'), false)
    const bad = await s.run('fill_area', { x1: 0, y1: 64, z1: 4, x2: 4, y2: 64, z2: 4, item: 'minecraft:log', blockMeta: 16 })
    assert.equal(bad.content, 'Invalid arguments for fill_area: blockMeta must be <= 15')
  })

  it('The result of placing blocks: when the reason for skipping is a whole sentence, one line per kind, not cut off, saying how many cells and where; those placed but facing the wrong way are listed too; when not a single one was placed it says so in the same way', async (t) => {
    const s = setup(t)
    // Exactly what the body gave on the test server (one cell with nothing to click, one stair to be /9)
    const needs = 'to come out as /8 it has to be placed by clicking the upper half of the side of a block north, south, west or east of it; or the underside of the block above it; there is no such block there'
    const never = 'no variant of minecraft:spruce_stairs can come out as /9 in this cell (minecraft:spruce_stairs:0 comes out as /0, /1, /2, /3, /4, /5, /6, /7)'
    s.game.handlers['task.list'] = () => ({
      active: null,
      queue: [],
      recent: [
        {
          id: 't2', type: 'place', state: 'done', finishedAt: 200,
          result: {
            removed: 0, placed: 3,
            placedItems: [{ id: 'minecraft:stone_slab', meta: 0, name: 'Stone Slab', count: 3 }],
            skipped: { [needs]: 2, [never]: 1 },
            skippedExamples: [{ x: 22, y: 131, z: -114, reason: needs }, { x: 23, y: 131, z: -114, reason: needs }, { x: 20, y: 131, z: -112, reason: never }],
            cameOutDifferent: 1,
            cameOutExamples: [{ x: 20, y: 131, z: -110, want: 2, got: 3, why: 'which way it comes out is decided by its own placing code (BlockOddStairs), which the body cannot foresee' }],
            freeSlots: 30,
          },
        },
        { id: 't1', type: 'place', state: 'done', finishedAt: 100, result: { removed: 0, placed: 0, skipped: { [needs]: 1 }, skippedExamples: [{ x: 22, y: 131, z: -114, reason: needs }], freeSlots: 30 } },
      ],
    })
    const text = (await s.run('task_status')).content
    assert.ok(text.includes('- t2 place [done]; result: {"removed":0,"placed":3,"freeSlots":30}; placed from: 3× minecraft:stone_slab "Stone Slab"; skipped 3 cell(s), by reason:; '), text)
    assert.ok(text.includes(`- 2× ${needs} (at (22,131,-114), (23,131,-114))`), text)
    assert.ok(text.includes(`- 1× ${never} (at (20,131,-112))`), text)
    assert.ok(text.includes('cameOutDifferent 1 (placed, but not as the blockMeta asked): (20,131,-110) wanted /2, came out /3 (which way it comes out is decided by its own placing code (BlockOddStairs), which the body cannot foresee)'), text)
    // One that placed nothing (without placedItems) isn't cut off as JSON either
    assert.ok(text.includes(`- t1 place [done]; result: {"removed":0,"placed":0,"freeSlots":30}; skipped 1 cell(s), by reason:; - 1× ${needs} (at (22,131,-114))`), text)
    assert.equal(text.includes('…'), false, 'nothing was cut off')
  })

  it('When an old task is pushed out, the canceled tasks the body reports are told to the upper layer and to the model', async (t) => {
    const s = setup(t)
    s.game.handlers['task.start'] = () => ({ task: { id: 't9', type: 'goto', state: 'queued' }, replaced: ['t7', 't8'] })
    const res = await s.run('go_to', { x: 1, z: 2 })
    assert.match(res.content, /Task t9 \(goto\) started\. It replaced 2 earlier task\(s\): t7, t8\./)
    assert.deepEqual(s.cancels, [['t7', 't8']])
  })

  it('Every task tool maps its parameters unchanged to the task type in the protocol', async (t) => {
    const s = setup(t)
    await s.run('flatten_area', { x1: 0, z1: 0, x2: 15, z2: 15, y: 64, fill: false, maxFillDepth: 2, dropoff: [{ x: 1, y: 65, z: 1 }] })
    await s.run('fill_area', { x1: 0, y1: 64, z1: 0, x2: 4, y2: 66, z2: 4, item: 'minecraft:cobblestone', shape: 'walls' })
    await s.run('haul_items', { from: { x: 1, y: 64, z: 1 }, to: { x: 9, y: 64, z: 9 }, items: [{ id: 'minecraft:iron_ingot', count: 64 }] })
    await s.run('follow_player', { player: 'Steve', distance: 4 })
    await s.run('go_home', { name: 'base' })
    const tasks = s.game.callsOf('task.start').map((p) => p.task)
    assert.deepEqual(tasks, [
      { type: 'flatten', x1: 0, z1: 0, x2: 15, z2: 15, y: 64, fill: false, maxFillDepth: 2, dropoff: [{ x: 1, y: 65, z: 1 }], dig: false, climb: false, maxDrop: 3 },
      { type: 'fill', x1: 0, y1: 64, z1: 0, x2: 4, y2: 66, z2: 4, item: 'minecraft:cobblestone', shape: 'walls', meta: 0, dig: false, climb: false, maxDrop: 3 },
      { type: 'haul', from: { x: 1, y: 64, z: 1 }, to: { x: 9, y: 64, z: 9 }, items: [{ id: 'minecraft:iron_ingot', count: 64 }], dig: false },
      { type: 'follow', player: 'Steve', distance: 4, climb: false, dig: false },
      { type: 'home', name: 'base' },
    ])
  })

  it('A bag carried along as a container: when deposit_items / withdraw_items are given bag, the container handed to the body is "the screen this item opens"; putting into the bag without listing items, or giving both or neither of position and bag, starts no task', async (t) => {
    const s = setup(t)
    await s.run('deposit_items', { bag: { id: 'Backpack:backpack' }, items: [{ id: 'minecraft:coal', count: 16 }] })
    await s.run('withdraw_items', { bag: { id: 'Backpack:backpack', meta: 3 }, items: [{ id: 'minecraft:coal', count: 4 }], queue: true })
    assert.deepEqual(s.game.callsOf('task.start'), [
      { bot: 'Alu', task: { type: 'deposit', container: { item: { id: 'Backpack:backpack' } }, items: [{ id: 'minecraft:coal', count: 16 }], dig: false }, mode: 'replace' },
      { bot: 'Alu', task: { type: 'withdraw', container: { item: { id: 'Backpack:backpack', meta: 3 } }, items: [{ id: 'minecraft:coal', count: 4 }], dig: false }, mode: 'append' },
    ])
    const everything = await s.run('deposit_items', { bag: { id: 'Backpack:backpack' } })
    assert.deepEqual([everything.isError, everything.content], [true, 'Putting things into a bag needs "items": list what goes in.'])
    const both = await s.run('withdraw_items', { container: { x: 1, y: 64, z: 1 }, bag: { id: 'Backpack:backpack' }, items: [{ id: 'minecraft:coal' }] })
    const neither = await s.run('deposit_items', { items: [{ id: 'minecraft:coal' }] })
    for (const res of [both, neither]) assert.deepEqual([res.isError, res.content], [true, 'give exactly one of "container" (a position) or "bag" (a bag you carry)'])
    assert.equal(s.game.callsOf('task.start').length, 2)
  })

  it("Taking from a machine's input slots (molds and extruder shapes the owner left in there): withdraw_items with fromInputs is handed to the body as it is; without it the field is absent; it means nothing for a carried bag", async (t) => {
    const s = setup(t)
    const shape = { id: 'gregtech:gt.metaitem.01', meta: 32351, count: 1 }
    await s.run('withdraw_items', { container: { x: -525, y: 69, z: 38 }, items: [shape], fromInputs: true })
    await s.run('withdraw_items', { container: { x: -525, y: 69, z: 38 }, items: [shape] })
    assert.deepEqual(s.game.callsOf('task.start').map((c) => c.task), [
      { type: 'withdraw', container: { x: -525, y: 69, z: 38 }, items: [shape], fromInputs: true, dig: false },
      { type: 'withdraw', container: { x: -525, y: 69, z: 38 }, items: [shape], dig: false },
    ])
    const bag = await s.run('withdraw_items', { bag: { id: 'Backpack:backpack' }, items: [shape], fromInputs: true })
    assert.deepEqual([bag.isError, bag.content], [true, '"fromInputs" is for a machine: give its position as "container", not a bag.'])
    assert.equal(s.game.callsOf('task.start').length, 2)
  })

  it('In use_item it decides which face of the block, which point and how many clicks: double-clicking the front of a drawer with an item, pressing a button with an empty hand; saying neither what to hold nor where to click is reported truthfully', async (t) => {
    const s = setup(t)
    // The compartment's front / hit are given unchanged as side / hit (they are in list_drawers's data)
    await s.run('use_item', { id: 'minecraft:dirt', on: { x: 5, y: 64, z: 5 }, side: 'south', hit: { x: 0.25, y: 0.75, z: 1 }, times: 2, every: 3 })
    await s.run('use_item', { on: { x: 7, y: 65, z: 5 }, side: 'west' })
    assert.deepEqual(s.game.callsOf('task.start').map((p) => p.task), [
      { type: 'use', item: { id: 'minecraft:dirt' }, on: { x: 5, y: 64, z: 5 }, side: 'south', hit: { x: 0.25, y: 0.75, z: 1 }, times: 2, every: 3, dig: false },
      { type: 'use', on: { x: 7, y: 65, z: 5 }, side: 'west', dig: false },
    ])
    assert.deepEqual(await s.run('use_item', {}), { content: 'Give id (an item to use in air), on (a block), or entity:{uuid,dim}.', isError: true })
    assert.deepEqual(await s.run('use_item', { id: 'minecraft:dirt', side: 'south' }), { content: '"side" and "hit" say where on a block to click: give the block as "on".', isError: true })
    assert.equal((await s.run('use_item', { id: 'minecraft:dirt', on: { x: 5, y: 64, z: 5 }, hit: { x: 2, y: 0, z: 0 } })).content, 'Invalid arguments for use_item: hit.x must be <= 1')
    assert.equal(s.game.callsOf('task.start').length, 2)
  })

  it('use_item takes something from the inventory into the hand and right-clicks with it: into the air, on a block, sneaking; afterwards the model sees what the inventory gained and lost, health and food, and whether a screen was opened', async (t) => {
    const s = setup(t)
    await s.run('use_item', { id: 'minecraft:bread' })
    await s.run('use_item', { id: 'minecraft:flint_and_steel', meta: 0, on: { x: 3, y: 64, z: 5 }, sneak: true, queue: true })
    assert.deepEqual(s.game.callsOf('task.start'), [
      { bot: 'Alu', task: { type: 'use', item: { id: 'minecraft:bread' }, dig: false }, mode: 'replace' },
      { bot: 'Alu', task: { type: 'use', item: { id: 'minecraft:flint_and_steel', meta: 0 }, on: { x: 3, y: 64, z: 5 }, sneak: true, dig: false }, mode: 'append' },
    ])
    s.game.handlers['task.list'] = () => ({
      active: null,
      queue: [],
      recent: [
        { id: 't3', type: 'use', state: 'done', finishedAt: 300, params: { type: 'use', item: { id: 'Backpack:backpack' } }, result: { used: 'Backpack', gained: [], lost: [], openedScreen: true, health: 20, food: 20, freeSlots: 30 } },
        { id: 't2', type: 'use', state: 'done', finishedAt: 200, params: { type: 'use', item: { id: 'minecraft:stick' } }, result: { used: 'Stick', gained: [], lost: [], health: 20, food: 20, freeSlots: 30 } },
        { id: 't1', type: 'use', state: 'done', finishedAt: 100, params: { type: 'use', item: { id: 'minecraft:mushroom_stew' } }, result: { used: 'Mushroom Stew', gained: [{ id: 'minecraft:bowl', meta: 0, name: 'Bowl', count: 1 }], lost: [{ id: 'minecraft:mushroom_stew', meta: 0, name: 'Mushroom Stew', count: 1 }], health: 18.5, food: 16, freeSlots: 30 } },
      ],
    })
    const lines = (await s.run('task_status')).content.split('\n')
    assert.deepEqual(lines.slice(-3), [
      '- t3 use [done]; result: used "Backpack"; gained: nothing; lost: nothing; it opened a screen, which was closed again: open_screen with the same item, at (the clicked block), side/hit and sneak opens it for click_slot / use_control; bag opens an item by using it in air only; health 20; food 20; freeSlots 30',
      '- t2 use [done]; result: used "Stick"; gained: nothing; lost: nothing; nothing visible changed in your inventory; health 20; food 20; freeSlots 30',
      '- t1 use [done]; result: used "Mushroom Stew"; gained: 1× minecraft:bowl "Bowl"; lost: 1× minecraft:mushroom_stew "Mushroom Stew"; health 18.5; food 16; freeSlots 30',
    ])
  })

  it("use_item with a left click (the owner's case: left-clicking the door frame with a chisel carves the pattern in place): the body gets left; without a block it says so truthfully; the result says what the cell turned from and into, and says so when it didn't change", async (t) => {
    const s = setup(t)
    await s.run('use_item', { id: 'chisel:chisel', on: { x: -556, y: 66, z: 123 }, left: true })
    assert.deepEqual(s.game.callsOf('task.start').map((p) => p.task), [{ type: 'use', item: { id: 'chisel:chisel' }, on: { x: -556, y: 66, z: 123 }, left: true, dig: false }])
    assert.deepEqual(await s.run('use_item', { id: 'chisel:chisel', left: true }), { content: 'A left click needs on (a block) or entity (a stable identity from list_entities).', isError: true })
    assert.equal(s.game.callsOf('task.start').length, 1)
    s.game.handlers['task.list'] = () => ({
      active: null,
      queue: [],
      recent: [
        { id: 't3', type: 'use', state: 'done', finishedAt: 300, params: { type: 'use', item: { id: 'JABBA:mover' }, on: { x: 1, y: 64, z: 1 } }, result: { used: 'Dolly', clicks: 1, side: 'west', blockBefore: 'StorageDrawers:fullDrawers1/0', blockNow: 'minecraft:air/0', gained: [], lost: [], health: 20, food: 20, freeSlots: 30 } },
        { id: 't2', type: 'use', state: 'done', finishedAt: 200, params: { type: 'use', item: { id: 'chisel:chisel' }, on: { x: 2, y: 64, z: 2 }, left: true }, result: { used: 'Chisel', clicks: 1, side: 'up', left: true, blockBefore: 'minecraft:stone/0', blockNow: 'minecraft:stone/0', gained: [], lost: [], health: 20, food: 20, freeSlots: 30 } },
        { id: 't1', type: 'use', state: 'done', finishedAt: 100, params: { type: 'use', item: { id: 'chisel:chisel' }, on: { x: 3, y: 64, z: 3 }, left: true }, result: { used: 'Chisel', clicks: 1, side: 'north', left: true, blockBefore: 'chisel:concrete/0', blockNow: 'chisel:concrete/7', gained: [], lost: [], health: 20, food: 20, freeSlots: 30 } },
      ],
    })
    const older = (r: Record<string, unknown>) => ({ id: 't0', type: 'use', state: 'done', finishedAt: 50, params: { type: 'use', item: { id: 'chisel:chisel' }, on: { x: 3, y: 64, z: 3 }, left: true }, result: r })
    const recent = s.game.handlers['task.list']!({}) as { recent: unknown[] }
    s.game.handlers['task.list'] = () => ({ active: null, queue: [], recent: [...recent.recent, older({ used: 'Chisel', clicks: 1, side: 'up', gained: [], lost: [], health: 20, food: 20, freeSlots: 30 })] })
    const lines = (await s.run('task_status')).content.split('\n')
    // Missing button metadata is unknown, not evidence of an old server or a right click.
    assert.equal(lines.at(-1), '- t0 use [done]; result: used "Chisel"; the body did not report which mouse button was used; 1 click(s) on the up face; gained: nothing; lost: nothing; nothing visible changed in your inventory; health 20; food 20; freeSlots 30')
    assert.deepEqual(lines.slice(-4, -1), [
      '- t3 use [done]; result: used "Dolly"; 1 click(s) on the west face; the block there was [StorageDrawers:fullDrawers1/0], now [minecraft:air/0]; gained: nothing; lost: nothing; nothing changed in your inventory; health 20; food 20; freeSlots 30',
      '- t2 use [done]; result: left-clicked holding "Chisel"; 1 click(s) on the up face; the block there is still [minecraft:stone/0]; gained: nothing; lost: nothing; nothing visible changed in your inventory; health 20; food 20; freeSlots 30',
      '- t1 use [done]; result: left-clicked holding "Chisel"; 1 click(s) on the north face; the block there was [chisel:concrete/0], now [chisel:concrete/7]; gained: nothing; lost: nothing; nothing changed in your inventory; health 20; food 20; freeSlots 30',
    ])
  })

  it("After use_item clicked a block, the result says which values of the data the block stores changed (the owner's case: a wrench on the middle of the top of a bus turned its facing from down to up); when nothing changed it says so; values changing on their own were already removed by the body, and it says how many were", async (t) => {
    const s = setup(t)
    const done = (id: string, finishedAt: number, extra: Record<string, unknown>) => ({ id, type: 'use', state: 'done', finishedAt, params: { type: 'use', item: { id: 'gregtech:gt.metatool.01', meta: 16 }, on: { x: 1, y: 64, z: 1 }, side: 'up' }, result: { used: 'Wrench', clicks: 1, side: 'up', blockBefore: 'gregtech:gt.blockmachines/0', blockNow: 'gregtech:gt.blockmachines/0', gained: [], lost: [], health: 20, food: 20, freeSlots: 30, ...extra } })
    s.game.handlers['task.list'] = () => ({
      active: null,
      queue: [],
      recent: [
        done('t3', 300, { dataChanged: [{ key: 'gt.covers[0].d', was: '0', now: '1' }, { key: 'gt.covers[1].id', now: '2138447175' }], dataChangedMore: 2, dataMovingLeftOut: 3 }),
        done('t2', 200, { dataChanged: [] }),
        done('t1', 100, { dataChanged: [{ key: 'mFacing', was: '0', now: '1' }] }),
      ],
    })
    const lines = (await s.run('task_status')).content.split('\n')
    assert.deepEqual(lines.slice(-3), [
      '- t3 use [done]; result: used "Wrench"; 1 click(s) on the up face; the block there is still [gregtech:gt.blockmachines/0]; its saved data changed: gt.covers[0].d 0 → 1, gt.covers[1].id (none) → 2138447175, and 2 more (3 value(s) that were already changing by themselves are left out); gained: nothing; lost: nothing; nothing changed in your inventory; health 20; food 20; freeSlots 30',
      '- t2 use [done]; result: used "Wrench"; 1 click(s) on the up face; the block there is still [gregtech:gt.blockmachines/0]; its saved data did not change; gained: nothing; lost: nothing; nothing visible changed in your inventory; health 20; food 20; freeSlots 30',
      '- t1 use [done]; result: used "Wrench"; 1 click(s) on the up face; the block there is still [gregtech:gt.blockmachines/0]; its saved data changed: mFacing 0 → 1; gained: nothing; lost: nothing; nothing changed in your inventory; health 20; food 20; freeSlots 30',
    ])
  })

  it("Processing in a machine: the result says what the machine meant to make when it started; when that doesn't match what was asked for, it says so truthfully (the owner's case: the bending machine still had circuit 1 and first made foil from 9 obsidian plates; a pipe fed the extruder, which made something else)", async (t) => {
    const s = setup(t)
    const M = { x: -538, y: 69, z: 40 }
    const plates = [{ id: 'gregtech:gt.metaitem.01', meta: 17804, count: 9 }]
    const dense = [{ id: 'IC2:itemDensePlates', meta: 7, count: 1 }]
    const foil = { id: 'gregtech:gt.metaitem.01', meta: 29804, name: 'Obsidian Foil', count: 4 }
    const densePlate = { id: 'IC2:itemDensePlates', meta: 7, name: 'Dense Obsidian Plate', count: 1 }
    s.game.handlers['task.list'] = () => ({
      active: null,
      queue: [],
      recent: [
        { id: 't3', type: 'process', state: 'done', finishedAt: 300, params: { type: 'process', machine: M, inputs: plates, circuit: 9, expect: dense }, result: { put: 9, outputs: [densePlate], making: [densePlate], freeSlots: 20 } },
        { id: 't2', type: 'process', state: 'done', finishedAt: 200, params: { type: 'process', machine: M, inputs: plates, circuit: 9, expect: dense }, result: { put: 9, outputs: [foil], making: [foil], freeSlots: 20 } },
        { id: 't1', type: 'process', state: 'done', finishedAt: 100, params: { type: 'process', machine: M, inputs: plates, circuit: 9, expect: dense, leave: true }, result: { put: 9, left: true, making: [foil], freeSlots: 20 } },
      ],
    })
    const lines = (await s.run('task_status')).content.split('\n')
    const [t3, t2, t1] = lines.slice(-3)
    assert.match(t3!, /when it started it set out to make 1× IC2:itemDensePlates\/7 "Dense Obsidian Plate"(;|$)/)
    assert.equal(t3!.includes('NOT what'), false)
    assert.match(t2!, /when it started it set out to make 4× gregtech:gt\.metaitem\.01\/29804 "Obsidian Foil": NOT what this batch was for \(1× IC2:itemDensePlates\/7\)\. Something else was in the machine/)
    assert.match(t1!, /set out to make 4× gregtech:gt\.metaitem\.01\/29804 "Obsidian Foil": NOT what this batch was for/)
  })

  it("Put in and leave: after the batch the body sets the circuit back to its old value and the result says so; when not all materials went in, it says which didn't and what was in the input slots then (feedback book f1: someone else's extruder shape was in the extruder)", async (t) => {
    const s = setup(t)
    const M = { x: -538, y: 69, z: 40 }
    const plates = [{ id: 'gregtech:gt.metaitem.01', meta: 17804, count: 9 }]
    const machine = { x: -538, y: 69, z: 40, name: 'Advanced Bending Machine II', active: true, progress: 10, maxProgress: 112 }
    s.game.handlers['task.list'] = () => ({
      active: null,
      queue: [],
      recent: [
        { id: 't2', type: 'process', state: 'failed', finishedAt: 200, params: { type: 'process', machine: { x: -525, y: 69, z: 38 }, inputs: [{ id: 'gregtech:gt.metaitem.01', meta: 11305, count: 2 }, { id: 'gregtech:gt.metaitem.01', meta: 32350, count: 1, stays: true }] }, error: { code: 'invalid', message: 'the machine did not start: it may lack power, a programmed circuit or a fluid, or these inputs are not a recipe it runs. The inputs are back in the inventory.' }, result: { put: 2, outputs: [], notPut: [{ id: 'gregtech:gt.metaitem.01', meta: 32350, name: 'Extruder Shape (Plate)', count: 1, carried: 1 }], inputSlots: [{ id: 'gregtech:gt.metaitem.01', meta: 32351, name: 'Extruder Shape (Rod)', count: 1 }, { id: 'gregtech:gt.metaitem.01', meta: 11305, name: 'Steel Ingot', count: 2 }], freeSlots: 30 } },
        { id: 't1', type: 'process', state: 'done', finishedAt: 100, params: { type: 'process', machine: M, inputs: plates, circuit: 9, leave: true }, result: { put: 9, left: true, machine, circuit: { now: 9, was: 1, setBack: true }, freeSlots: 20 } },
      ],
    })
    const [t2, t1] = (await s.run('task_status')).content.split('\n').slice(-2)
    assert.match(t1!, /\. Programmed circuit: now 9, it was 1; it stays 9 for the rounds still to come, and the body sets it back to 1 once this batch is done \(the machine runs no recipe and nothing this batch uses up is left in its input slots\); you are told when it has, or why it could not/)
    assert.match(t2!, /partial result: put 2 item\(s\) into the machine — NOT everything went in: 1× gregtech:gt\.metaitem\.01\/32350 "Extruder Shape \(Plate\)" did not go in \(you carry 1\)\. Its input slots then held 1× gregtech:gt\.metaitem\.01\/32351 "Extruder Shape \(Rod\)", 2× gregtech:gt\.metaitem\.01\/11305 "Steel Ingot"; net inventory gain: none/)
  })

  it('The machine made something other than what was asked for (feedback book f5: the assembler had circuit 1 and made iron bars from iron rods and rings, pushed into a chest by its auto-output): the task failed, unused materials taken back aren\'t called "some more output", and it says where the iron bars are', async (t) => {
    const s = setup(t)
    const M = { x: -536, y: 69, z: 40 }
    const fence = { id: 'gregtech:gt.blockfencemetal', meta: 0, name: 'Iron Fence' }
    // What the body answered on the test server when it was tried (that entry of task.list)
    s.game.handlers['task.list'] = () => ({
      active: null,
      queue: [],
      recent: [
        {
          id: 't1',
          type: 'process',
          state: 'failed',
          finishedAt: 100,
          params: { type: 'process', machine: M, inputs: [{ id: 'gregtech:gt.metaitem.01', meta: 23032, count: 2 }, { id: 'gregtech:gt.metaitem.01', meta: 28032, count: 4 }], circuit: 1, expect: [{ id: 'gregtech:gt.metaitem.01', meta: 32100, count: 2 }] },
          error: { code: 'invalid', message: 'the machine ran another recipe than the one these inputs were for: it made (or was making) 1x Iron Fence [gregtech:gt.blockfencemetal:0], none of 2x Iron Minecart Wheels [gregtech:gt.metaitem.01:32100]; what was in it fits that recipe too; it ran with programmed circuit 1 as this task set it (set back to 1 now). What had not gone in was taken back out. The result says what it made, where that went and what came back' },
          result: {
            put: 6,
            outputs: [{ id: 'gregtech:gt.metaitem.01', meta: 28032, count: 4, name: 'Iron Ring' }, { id: 'gregtech:gt.metaitem.01', meta: 23032, count: 1, name: 'Iron Rod' }],
            making: [{ ...fence, count: 1 }],
            rounds: 1,
            made: [{ ...fence, count: 1 }],
            elsewhere: [{ x: -537, y: 69, z: 40, name: 'Diamond Chest', side: 'west', items: [{ ...fence, count: 1 }] }],
            autoOutput: { items: true, fluids: false, side: 'west', to: { x: -537, y: 69, z: 40, name: 'Diamond Chest' } },
            freeSlots: 34,
          },
        },
      ],
    })
    const line = (await s.run('task_status')).content.split('\n').at(-1)!
    assert.match(line, /t1 process \[failed\] error=invalid: the machine ran another recipe than the one these inputs were for: it made \(or was making\) 1x Iron Fence/)
    assert.match(line, /partial result: put 6 item\(s\) into the machine; it finished 1 round\(s\) of a recipe, making 1× gregtech:gt\.blockfencemetal "Iron Fence" in all; net inventory gain: 4× gregtech:gt\.metaitem\.01\/28032 "Iron Ring", 1× gregtech:gt\.metaitem\.01\/23032 "Iron Rod"/)
    assert.match(line, /; nearby containers gained matching items: 1× gregtech:gt\.blockfencemetal "Iron Fence" in "Diamond Chest" at \(-537,69,40\), against the west face/)
  })

  it('Area tasks that dig can say what to do when the inventory is full (overflow); other values are refused', async (t) => {
    const s = setup(t)
    await s.run('clear_area', { x1: 0, y1: 60, z1: 0, x2: 3, y2: 62, z2: 3, overflow: 'leave' })
    await s.run('flatten_area', { x1: 0, z1: 0, x2: 3, z2: 3, y: 64, overflow: 'fail' })
    assert.deepEqual(
      s.game.callsOf('task.start').map((p) => p.task),
      [
        { type: 'clear', x1: 0, y1: 60, z1: 0, x2: 3, y2: 62, z2: 3, overflow: 'leave', dig: false, climb: false, maxDrop: 3 },
        { type: 'flatten', x1: 0, z1: 0, x2: 3, z2: 3, y: 64, overflow: 'fail', dig: false, climb: false, maxDrop: 3 },
      ],
    )
    const bad = await s.run('clear_area', { x1: 0, y1: 60, z1: 0, x2: 3, y2: 62, z2: 3, overflow: 'void' })
    assert.equal(bad.isError, true)
    assert.match(bad.content, /overflow must be one of: fail, leave/)
    assert.equal(s.game.callsOf('task.start').length, 2)
  })

  it('give_items hands things to a player; when the task queue is full, the model learns that it has to wait or cancel first', async (t) => {
    const s = setup(t)
    const res = await s.run('give_items', { player: 'Steve', items: [{ id: 'minecraft:cobblestone', count: 64 }, { id: 'minecraft:torch' }] })
    assert.match(res.content, /Task t1 \(give\) started/)
    assert.deepEqual(s.game.callsOf('task.start')[0], {
      bot: 'Alu',
      task: { type: 'give', player: 'Steve', items: [{ id: 'minecraft:cobblestone', count: 64 }, { id: 'minecraft:torch' }], dig: false },
      mode: 'replace',
    })
    assert.equal((await s.run('give_items', { player: 'not a name', items: [{ id: 'minecraft:dirt' }] })).isError, true)

    s.game.handlers['task.start'] = () => {
      throw new BridgeError('too_large', 'at most 32 tasks may wait in the queue')
    }
    const full = await s.run('go_to', { x: 1, z: 2, queue: true })
    assert.equal(full.isError, true)
    assert.match(full.content, /^too_large: at most 32 tasks may wait in the queue \(Your task queue is full/)
  })

  it("Parameters over the protocol's limits are refused locally, and the model is told how to split them", async (t) => {
    const s = setup(t)
    const clear = await s.run('clear_area', { x1: 0, y1: 60, z1: 0, x2: 63, y2: 70, z2: 63 })
    const flatten = await s.run('flatten_area', { x1: 0, z1: 0, x2: 64, z2: 3, y: 64 })
    const dig = await s.run('dig_blocks', { blocks: Array.from({ length: 257 }, (_, i) => ({ x: i, y: 64, z: 0 })) })
    assert.match(clear.content, /box volume is 45056; at most 32768/)
    assert.match(flatten.content, /65×4; at most 64×64/)
    assert.match(dig.content, /257 items, at most 256 allowed/)
    assert.deepEqual([clear.isError, flatten.isError, dig.isError], [true, true, true])
    assert.equal(s.game.callsOf('task.start').length, 0)
  })

  it('collect_items without coordinates picks up around its feet and by default neither digs nor places; digging a way and placing blocks can be allowed explicitly', async (t) => {
    const s = setup(t)
    await s.run('collect_items', { radius: 6 })
    assert.deepEqual(s.game.callsOf('task.start')[0]!.task, { type: 'collect', x: 10, y: 64, z: -4, radius: 6, dig: false, climb: false, maxDrop: 3 })
    await s.run('collect_items', { x: -448, y: 61, z: 111, radius: 6, dig: true, climb: true })
    assert.deepEqual(s.game.callsOf('task.start')[1]!.task, { type: 'collect', x: -448, y: 61, z: 111, radius: 6, dig: true, climb: true, maxDrop: 3 })
  })

  it('When the game refuses a task, the model sees the error code', async (t) => {
    const s = setup(t)
    s.game.handlers['task.start'] = () => {
      throw new BridgeError('offline', 'Alu is offline')
    }
    const res = await s.run('go_to', { x: 1, y: 64, z: 2 })
    assert.equal(res.isError, true)
    assert.match(res.content, /^offline: Alu is offline/)
    assert.deepEqual(s.started, [])
  })

  it('task_status lists what is running, queued and recently ended (with the reasons of failures)', async (t) => {
    const s = setup(t)
    s.game.handlers['task.list'] = () => ({
      active: { id: 't3', type: 'clear', state: 'running', progress: { done: 10, total: 90, phase: 'digging' }, params: { x1: 0 } },
      queue: [{ id: 't4', type: 'deposit', state: 'queued' }],
      recent: [
        { id: 't1', type: 'goto', state: 'done', finishedAt: 100 },
        { id: 't2', type: 'fill', state: 'failed', finishedAt: 200, error: { code: 'no_material', message: 'need more', detail: { item: 'minecraft:dirt', missing: 40 } } },
      ],
    })
    const res = await s.run('task_status')
    assert.match(res.content, /Running: t3 clear \[running\] 10\/90 digging/)
    assert.match(res.content, /- t4 deposit \[queued\]/)
    assert.match(res.content, /- t2 fill \[failed\] error=no_material: need more detail=\{"item":"minecraft:dirt","missing":40\}/)
    assert.ok(res.content.indexOf('t2 fill') < res.content.indexOf('t1 goto'), 'newest first')
  })

  it('cancel_task can cancel a single task or all of them', async (t) => {
    const s = setup(t)
    s.game.handlers['task.cancel'] = (p) => (p.id ? { canceled: 1, ids: [p.id] } : { canceled: 2, ids: ['t5', 't6'] })
    const one = await s.run('cancel_task', { id: 't4' })
    const all = await s.run('cancel_task')
    assert.deepEqual(s.game.callsOf('task.cancel'), [{ bot: 'Alu', id: 't4' }, { bot: 'Alu' }])
    assert.equal(one.content, 'Canceled 1 task(s): t4.')
    assert.equal(all.content, 'Canceled 2 task(s): t5, t6.')
    assert.deepEqual(s.cancels, [['t4'], ['t5', 't6']])
  })

  it('After the game refused a task, the "canceling" state doesn\'t get stuck', async (t) => {
    const s = setup(t)
    s.game.handlers['task.start'] = () => {
      throw new BridgeError('bad_request', 'unknown task type: goto')
    }
    await s.run('go_to', { x: 1, z: 2 })
    assert.deepEqual(s.open(), { cancels: 0, commands: 0 })
    assert.deepEqual(s.cancels, [[]])
  })
})

/**
 * The example for blueprint.check in docs/PROTOCOL.md: a 32×27×32 workshop with its foundation in the ground and a
 * few machines next to it.
 */
const WORKSHOP_CHECK = {
  name: '02_Workshop_v3',
  origin: { x: -592, y: 63, z: 80 },
  box: { x1: -592, y1: 63, z1: 80, x2: -561, y2: 89, z2: 111 },
  cells: 5294,
  done: 10,
  toPlace: 3823,
  byHand: 2,
  blocked: 1461,
  extra: 2581,
  willRemove: 4019,
  materials: [
    { id: 'chisel:nucrete', meta: 7, name: 'Structural Concrete', need: 1874, have: 0 },
    { id: 'minecraft:stonebrick', meta: 0, name: 'Stone Bricks', need: 640, have: 128 },
    { id: 'TConstruct:GlassBlock', meta: 0, name: 'Clear Glass', need: 96, have: 96 },
  ],
  byHandBlocks: [{ id: 'minecraft:chest', meta: 3, name: 'Chest', count: 2, why: 'it holds contents or settings' }],
  blockedBy: [
    { id: 'minecraft:dirt', name: 'Dirt', count: 1196, removable: 1196, natural: true },
    { id: 'minecraft:stone', name: 'Stone', count: 265, removable: 0 },
  ],
  extraBlocks: [
    { id: 'minecraft:grass', name: 'Grass Block', count: 2567, removable: 2567, natural: true },
    // GregTech's machines have no translated name on the server
    { id: 'gregtech:gt.blockmachines', name: 'gt.blockmachines.name', count: 14, removable: 0, holdsData: 14 },
  ],
  // Each layer [y, blocks of the blueprint, done, toPlace, blocked, extra]
  layers: [
    [63, 1024, 0, 0, 1024, 0],
    [64, 124, 0, 0, 124, 2581],
    [65, 124, 0, 124, 0, 0],
    [66, 124, 0, 124, 0, 0],
    [67, 124, 0, 124, 0, 0],
    [68, 10, 10, 0, 0, 0],
    [69, 1024, 0, 1024, 0, 0],
  ],
}

describe('blueprints', () => {
  it('list_blueprints lists the name, size and block count of every blueprint; for unreadable ones it says why', async (t) => {
    const s = setup(t)
    s.game.handlers['blueprint.list'] = () => ({
      blueprints: [
        { name: '02_Workshop_v3', size: { x: 32, y: 27, z: 32 }, blocks: 5294 },
        { name: 'broken', error: 'not a .schematic file (it is not gzip-compressed NBT)' },
      ],
      folder: 'config/aiplayer/schematics',
    })
    const res = await s.run('list_blueprints')
    assert.equal(res.isError, undefined)
    assert.match(res.content, /^- 02_Workshop_v3: 32×27×32, 5294 blocks$/m)
    assert.match(res.content, /^- broken: cannot be used \(not a \.schematic file \(it is not gzip-compressed NBT\)\)$/m)

    s.game.handlers['blueprint.list'] = () => ({ blueprints: [], folder: 'config/aiplayer/schematics' })
    assert.match((await s.run('list_blueprints')).content, /no blueprints on the server yet.*upload/)
  })

  it('A blueprint name written like the file name "cabin.schematic": the suffix is dropped and it works as usual; when there is no such blueprint it points to list_designs', async (t) => {
    const s = setup(t)
    // The real mod's words
    s.game.handlers['blueprint.check'] = (p) => {
      if (p.name !== 'cabin') throw new BridgeError('bad_request', `there is no blueprint named "${String(p.name)}"; blueprint.list shows the ones there are`)
      return WORKSHOP_CHECK
    }
    assert.equal((await s.run('check_blueprint', { name: 'cabin.schematic', x: 0, y: 64, z: 0 })).isError, undefined)
    await s.run('build_blueprint', { name: 'cabin.schematic', x: 0, y: 64, z: 0 })
    assert.deepEqual(s.game.callsOf('task.start')[0]!.task, { type: 'blueprint', name: 'cabin', x: 0, y: 64, z: 0, dig: false, climb: false, maxDrop: 3 })
    const missing = await s.run('check_blueprint', { name: 'castle', x: 0, y: 64, z: 0 })
    assert.deepEqual([missing.isError, missing.content], [true, 'bad_request: there is no blueprint named "castle"; blueprint.list shows the ones there are (list_designs shows the blueprints on the server; a name is the file name without ".schematic".)'])
  })

  it('check_blueprint compares with the bot and puts the result in short text: counts, materials (how many needed, how many carried), what a person has to place, what is in the way', async (t) => {
    const s = setup(t)
    s.game.handlers['blueprint.check'] = () => WORKSHOP_CHECK
    const res = await s.run('check_blueprint', { name: '02_Workshop_v3', x: -592, y: 63, z: 80, clear: ['natural'] })
    assert.equal(res.isError, undefined)
    // With bot, so that the body gives in materials how many it carries
    assert.deepEqual(s.game.callsOf('blueprint.check'), [{ name: '02_Workshop_v3', x: -592, y: 63, z: 80, clear: ['natural'], bot: 'Alu' }])

    const text = res.content
    assert.match(text, /Blueprint "02_Workshop_v3" with its lowest corner at \(-592,63,80\)\. Compared x -592\.\.-561, y 63\.\.89, z 80\.\.111 \(32×27×32/)
    for (const line of ['cells): 5294', '- done: 10 ', '- toPlace: 3823 ', '- byHand: 2 ', '- blocked: 1461 ', '- extra: 2581 ']) {
      assert.ok(text.includes(line), `counts include "${line}"`)
    }
    assert.match(text, /With this clear list 4019 of those 4042 blocked\/extra blocks would be dug out/)
    // Materials: id, meta, name, how many are needed, how many are carried; and how many are missing in all
    assert.match(text, /^- 1874× chisel:nucrete\/7 "Structural Concrete" \(you carry 0\)$/m)
    assert.match(text, /^- 640× minecraft:stonebrick "Stone Bricks" \(you carry 128\)$/m)
    assert.match(text, /^- 96× TConstruct:GlassBlock "Clear Glass" \(you carry 96\)$/m)
    assert.match(text, /You are 2386 blocks short in total/)
    // Those a person has to place, with the reason
    assert.match(text, /A player has to place these.*\n- 2× minecraft:chest\/3 "Chest" \(it holds contents or settings\)$/m)
    // In the way and extra: how many of each, how many clear would dig, how many have data and aren't touched by
    // anyone, whether they are natural blocks
    assert.match(text, /^- 1196× minecraft:dirt "Dirt" \(natural terrain, clear digs 1196\)$/m)
    assert.match(text, /^- 265× minecraft:stone "Stone" \(not natural terrain, clear digs 0\)$/m)
    assert.match(text, /^- 2567× minecraft:grass "Grass Block" \(natural terrain, clear digs 2567\)$/m)
    assert.match(text, /^- 14× gregtech:gt\.blockmachines \(not natural terrain, clear digs 0, 14 of them hold data and are never dug\)$/m)
    // Layers: only those with something left to do, with adjacent equal ones merged into a line; y=68, which matches
    // already, isn't listed
    assert.match(text, /^- y 63: done 0\/1024, toPlace 0, blocked 1024, extra 0$/m)
    assert.match(text, /^- y 65\.\.67 \(each layer\): done 0\/124, toPlace 124, blocked 0, extra 0$/m)
    assert.equal(/^- y 68/m.test(text), false)
    // Not the raw JSON dumped on the model
    assert.equal(/"need"|"removable"|\[63,1024/.test(text), false)
    assert.equal(text.includes('INCOMPLETE'), false)
  })

  it("check_blueprint: when chunks of some cells aren't loaded, it warns that the result is incomplete and to go closer and check again", async (t) => {
    const s = setup(t)
    s.game.handlers['blueprint.check'] = () => ({ ...WORKSHOP_CHECK, unloaded: 1820 })
    const res = await s.run('check_blueprint', { name: '02_Workshop_v3', x: -592, y: 63, z: 80 })
    assert.match(res.content, /INCOMPLETE: 1820 cells are in chunks that are not loaded.*only be compared from near enough for the chunks to be loaded/)
  })

  it("check_blueprint: without clear it says that not a single block will be dug; when clear would dig blocks that aren't natural terrain, they are pointed out separately", async (t) => {
    const s = setup(t)
    s.game.handlers['blueprint.check'] = () => ({ ...WORKSHOP_CHECK, willRemove: 0 })
    const none = await s.run('check_blueprint', { name: '02_Workshop_v3', x: -592, y: 63, z: 80 })
    assert.match(none.content, /No clear list was given, so nothing would be dug out/)
    assert.equal(/Someone may have built them/.test(none.content), false)

    s.game.handlers['blueprint.check'] = () => ({
      ...WORKSHOP_CHECK,
      blockedBy: [{ id: 'minecraft:dirt', name: 'Dirt', count: 1196, removable: 1196, natural: true }, { id: 'minecraft:planks', name: 'Oak Wood Planks', count: 35, removable: 35 }],
    })
    const planks = await s.run('check_blueprint', { name: '02_Workshop_v3', x: -592, y: 63, z: 80, clear: ['natural', 'minecraft:planks'] })
    assert.match(planks.content, /this clear list would dig out blocks that are not natural terrain \(35× minecraft:planks "Oak Wood Planks"\)\. Someone may have built them\./)
  })

  it('build_blueprint starts a blueprint task: position, range of the part, block options, and supply and unloading containers are passed on unchanged; with queue it goes to the end of the queue', async (t) => {
    const s = setup(t)
    const res = await s.run('build_blueprint', {
      name: '02_Workshop_v3', x: -592, y: 63, z: 80,
      x1: -592, x2: -561, z1: 80, z2: 111, y1: 63, y2: 68,
      skip: ['minecraft:carpet'], clear: ['natural', 'plants'],
      supply: [{ x: -600, y: 64, z: 70 }, { x: -598, y: 64, z: 70 }], dropoff: [{ x: -600, y: 64, z: 72 }], overflow: 'leave',
      queue: true,
    })
    assert.match(res.content, /Task t1 \(blueprint\) added to the end of your queue/)
    assert.deepEqual(s.game.callsOf('task.start'), [
      {
        bot: 'Alu',
        task: {
          type: 'blueprint', name: '02_Workshop_v3', x: -592, y: 63, z: 80, dig: false, climb: false, maxDrop: 3,
          x1: -592, x2: -561, z1: 80, z2: 111, y1: 63, y2: 68,
          skip: ['minecraft:carpet'], clear: ['natural', 'plants'],
          supply: [{ x: -600, y: 64, z: 70 }, { x: -598, y: 64, z: 70 }], dropoff: [{ x: -600, y: 64, z: 72 }], overflow: 'leave',
        },
        mode: 'append',
      },
    ])
    // Without clear, clear isn't sent: the body then digs nothing at all
    await s.run('build_blueprint', { name: 'hut', x: 20, y: 65, z: 20 })
    assert.deepEqual(s.game.callsOf('task.start')[1], { bot: 'Alu', task: { type: 'blueprint', name: 'hut', x: 20, y: 65, z: 20, dig: false, climb: false, maxDrop: 3 }, mode: 'replace' })
    assert.deepEqual(s.started, ['t1', 't2'])
  })

  it('When the model writes "no limit" as an empty list it is taken as not given (for the body only: [] means that no kind of block counts)', async (t) => {
    const s = setup(t)
    s.game.handlers['blueprint.check'] = () => WORKSHOP_CHECK
    const check = await s.run('check_blueprint', { name: 'hut', x: 20, y: 65, z: 20, only: [], skip: [], clear: [] })
    assert.deepEqual(s.game.callsOf('blueprint.check'), [{ name: 'hut', x: 20, y: 65, z: 20, bot: 'Alu' }])
    assert.match(check.content, /No clear list was given/)
    await s.run('build_blueprint', { name: 'hut', x: 20, y: 65, z: 20, only: [], skip: [], clear: [] })
    assert.deepEqual(s.game.callsOf('task.start')[0]!.task, { type: 'blueprint', name: 'hut', x: 20, y: 65, z: 20, dig: false, climb: false, maxDrop: 3 })
  })

  it("A blueprint over 64×64 columns and a blueprint that doesn't exist: the body's own words are passed to the model", async (t) => {
    const s = setup(t)
    // The real mod's words
    const tooWide = 'one task works on at most 64x64 columns and this covers 160x160; give x1, x2, z1, z2 to take it a part at a time'
    const unknown = 'there is no blueprint named "castle"; blueprint.list shows the ones there are'
    s.game.handlers['task.start'] = () => {
      throw new BridgeError('bad_request', tooWide)
    }
    s.game.handlers['blueprint.check'] = () => {
      throw new BridgeError('bad_request', unknown)
    }
    const build = await s.run('build_blueprint', { name: '99_Campus_Reference_v2', x: 0, y: 64, z: 0 })
    assert.equal(build.isError, true)
    assert.ok(build.content.includes(tooWide), build.content)
    assert.deepEqual(s.started, [])
    const check = await s.run('check_blueprint', { name: 'castle', x: 0, y: 64, z: 0 })
    assert.equal(check.isError, true)
    assert.ok(check.content.includes(unknown), check.content)
  })

  it('A blueprint task in task_status: the missing materials and the current comparison are laid out as text, not JSON cut off halfway', async (t) => {
    const s = setup(t)
    s.game.handlers['task.list'] = () => ({
      active: null,
      queue: [],
      recent: [
        {
          id: 't7', type: 'blueprint', state: 'failed', finishedAt: 100,
          error: {
            code: 'no_material',
            message: '1874 blocks were left unplaced for want of material; no supply container was given',
            detail: { missing: [{ id: 'chisel:nucrete', meta: 7, name: 'Structural Concrete', count: 1874 }] },
          },
          result: {
            removed: 4019, placed: 1949, freeSlots: 3,
            now: { cells: 5294, done: 1959, toPlace: 1874, byHand: 2, blocked: 265, extra: 14 },
            materials: [{ id: 'chisel:nucrete', meta: 7, name: 'Structural Concrete', need: 1874, have: 0 }],
            byHandBlocks: [{ id: 'minecraft:chest', meta: 3, name: 'Chest', count: 2, why: 'it holds contents or settings' }],
            blockedBy: [{ id: 'minecraft:stone', name: 'Stone', count: 265, removable: 0 }],
            extraBlocks: [{ id: 'gregtech:gt.blockmachines', name: 'gt.blockmachines.name', count: 14, removable: 0, holdsData: 14 }],
          },
        },
      ],
    })
    const text = (await s.run('task_status')).content
    assert.match(text, /- t7 blueprint \[failed\] error=no_material: 1874 blocks were left unplaced for want of material; no supply container was given; missing \(left unplaced for want of material\): 1874× chisel:nucrete\/7 "Structural Concrete"/)
    assert.match(text, /partial result: removed 4019, placed 1949, freeSlots 3; now \(the world compared with the blueprint\): cells 5294, done 1959, toPlace 1874, byHand 2, blocked 265, extra 14/)
    // The table that comes last is complete too
    assert.match(text, /extraBlocks \(still where the blueprint is empty\): 14× gregtech:gt\.blockmachines \(not natural terrain, clear digs 0, 14 of them hold data and are never dug\)$/m)
  })

  it('The result of building from a blueprint: scaffold blocks not taken down are listed with coordinates, and what was unloaded is stated truthfully (feedback book f21: it only said "2 blocks" and she found 13 by scanning herself; most of the 327 dirt she had brought was probably unloaded into the chest, and she thought it was used up)', async (t) => {
    const s = setup(t)
    s.game.handlers['task.list'] = () => ({
      active: null,
      queue: [],
      recent: [
        {
          id: 't8', type: 'blueprint', state: 'done', finishedAt: 100,
          result: {
            removed: 26, placed: 20, freeSlots: 21,
            skipped: { unreachable: 3, 'not tried: no way was found to any of the 72 nearest and lowest cells before these': 45 },
            climbingBlocksLeftStanding: 2,
            climbingBlocksLeft: [{ x: -590, y: 75, z: 105 }, { x: -563, y: 87, z: 99 }],
            unloaded: [{ id: 'minecraft:dirt', meta: 0, name: 'Dirt', count: 287 }],
            now: { cells: 1704, done: 1656, toPlace: 48, byHand: 0, blocked: 0, extra: 12 },
          },
        },
      ],
    })
    const text = (await s.run('task_status')).content
    // Reasons for skipping have a line each (as written since the change for orientation), with those not tried
    // separate from those that really can't be reached
    assert.match(text, /skipped 48 cell\(s\), by reason:; - 3× unreachable; - 45× not tried: no way was found to any of the 72 nearest and lowest cells before these/)
    assert.match(text, /climbingBlocksLeftStanding 2 at \(-590,75,105\), \(-563,87,99\)/)
    assert.match(text, /left in the drop-off containers: 287× minecraft:dirt "Dirt"/)
    assert.doesNotMatch(text, /other:/)
  })

  it("Blocks placed and dug on the way to water, a chest or a machine are listed truthfully as with walking (test server: after fetching water with empty cells it had 10 dirt and 4 gravel more, and the result didn't say where they were dug, so they couldn't be put back)", async (t) => {
    const s = setup(t)
    s.game.handlers['task.list'] = () => ({
      active: null,
      queue: [],
      recent: [
        {
          id: 't9', type: 'use', state: 'done', finishedAt: 100,
          result: {
            used: 'Empty Cell', clicks: 1, gained: [{ id: 'IC2:itemCellEmpty', meta: 1, name: 'Water Cell', count: 1 }], lost: [{ id: 'IC2:itemCellEmpty', meta: 0, name: 'Empty Cell', count: 1 }],
            health: 20, food: 20, freeSlots: 14,
            dugOnTheWay: [{ x: -545, y: 30, z: 166, id: 'minecraft:dirt' }, { x: -545, y: 31, z: 166, id: 'minecraft:gravel' }],
          },
        },
        {
          id: 't10', type: 'deposit', state: 'failed', finishedAt: 90, error: { code: 'unreachable', message: 'cannot get there' },
          result: { climbingBlocks: [{ x: 1, y: 70, z: 2, id: 'minecraft:dirt', standing: true }], climbingBlocksStanding: 1 },
        },
      ],
    })
    const text = (await s.run('task_status')).content
    assert.match(text, /- t9 use \[done\]; result: .*gained: 1× IC2:itemCellEmpty\/1 .*; dug out of the way: \(-545,30,166\) minecraft:dirt, \(-545,31,166\) minecraft:gravel/)
    assert.match(text, /- t10 deposit \[failed\] error=unreachable: cannot get there; partial result: climbing blocks put down on the way: 1, still standing 1: \(1,70,2\) minecraft:dirt/)
    assert.doesNotMatch(text, /dugOnTheWay|"climbingBlocks"/)
  })

  it("The result of building from a blueprint lists every block placed as scaffolding this time: where, whether it is still there, whether it took it down itself, and for how many the drops didn't come back to it (feedback book f25: placing one iron bar only said removed 6 with 5 dirt fewer, and one couldn't tell which were scaffolding)", async (t) => {
    const s = setup(t)
    s.game.handlers['task.list'] = () => ({
      active: null,
      queue: [],
      recent: [
        {
          id: 't9', type: 'blueprint', state: 'done', finishedAt: 100,
          result: {
            removed: 0, placed: 1, freeSlots: 31,
            climbingBlocks: [
              { x: -610, y: 70, z: 157, id: 'minecraft:dirt', standing: false, takenDown: true },
              { x: -610, y: 71, z: 157, id: 'minecraft:dirt', standing: false },
              { x: -611, y: 76, z: 157, id: 'minecraft:dirt', standing: true },
            ],
            climbingBlocksStanding: 1,
            climbingBlockDropsNotPickedUp: 1,
            olderClimbingBlocksTakenDown: [{ x: -590, y: 77, z: 105, id: 'minecraft:dirt' }],
            now: { cells: 1, done: 1, toPlace: 0, byHand: 0, blocked: 0, extra: 0 },
          },
        },
      ],
    })
    const text = (await s.run('task_status')).content
    assert.match(text, /climbing blocks put down on the way: 3, still standing 1: \(-610,70,157\) minecraft:dirt \(taken down\), \(-610,71,157\) minecraft:dirt \(gone\), \(-611,76,157\) minecraft:dirt;/)
    assert.match(text, /climbing blocks taken down whose drops did not come back into your inventory: 1/)
    assert.match(text, /climbing blocks left by earlier work, taken down: \(-590,77,105\) minecraft:dirt/)
    assert.doesNotMatch(text, /other:/)
  })
})

const GT = 'gregtech:gt.metaitem.01'

/**
 * A result of recipe.find in the shape of docs/PROTOCOL.md: Copter Blades have only crafting recipes, one of which
 * has unreadable ingredients.
 */
const BLADES_RECIPES = {
  item: { id: 'adventurebackpack:backpackComponent', meta: 6, name: 'Copter Blades' },
  crafting: [
    {
      index: 0,
      gives: 1,
      grid: '3x3',
      ingredients: [
        { count: 4, name: 'Shaft (Refined Iron)', id: 'IC2:itemRecipePart', meta: 12, have: 0 },
        { count: 3, name: 'Steel Screw (any screwSteel)', ore: 'screwSteel', example: { id: GT, meta: 27305 }, have: 2 },
        { count: 1, name: 'Single Use Screwdriver (any craftingToolScrewdriver)', ore: 'craftingToolScrewdriver', example: { id: 'gregtech:gt.metatool.01', meta: 22 }, alternatives: 6, tool: true, have: 0 },
        // No meta: wool of any color will do
        { count: 2, name: 'Wool (any variant)', id: 'minecraft:wool', have: 5 },
      ],
    },
    { index: 1, gives: 2, unreadable: true },
  ],
  machines: [],
  total: { crafting: 2, machines: 0, smelting: 0 },
}

/**
 * Steel Screw has only machine recipes: one on the lathe and three on the fluid solidifier (by default at most two
 * are listed per machine).
 */
const SCREW_RECIPES = {
  item: { id: GT, meta: 27305, name: 'Steel Screw' },
  crafting: [],
  machines: [
    { machine: 'Lathe', tier: 'LV', eut: 16, seconds: 2.5, inputs: [{ id: GT, meta: 26305, name: 'Steel Bolt', count: 1 }], outputs: [{ id: GT, meta: 27305, name: 'Steel Screw', count: 1 }] },
    {
      machine: 'Fluid Solidifier',
      tier: 'ULV',
      eut: 8,
      seconds: 1.6,
      inputs: [{ id: GT, meta: 32307, name: 'Mold (Screw)', count: 0, notConsumed: true }],
      fluidInputs: [{ name: 'Molten Steel', mb: 18 }],
      outputs: [{ id: GT, meta: 27305, name: 'Steel Screw', count: 1 }],
    },
    {
      machine: 'Fluid Solidifier',
      tier: 'LV',
      eut: 24,
      seconds: 0.8,
      inputs: [{ id: GT, meta: 32307, name: 'Mold (Screw)', count: 0, notConsumed: true }],
      fluidInputs: [{ name: 'Molten Steel', mb: 18 }],
      outputs: [{ id: GT, meta: 27305, name: 'Steel Screw', count: 1 }],
      fluidOutputs: [{ name: 'Steam', mb: 40 }],
    },
  ],
  machineRecipeCounts: { Lathe: 1, 'Fluid Solidifier': 3 },
  smeltedFrom: [{ id: GT, meta: 2305, name: 'Steel Dust', count: 1 }],
  total: { crafting: 0, machines: 4, smelting: 1 },
}

describe('items, recipes, stock, crafting', () => {
  it('find_item finds items by name: it gives id/meta, the name, how many recipes of each kind and the ore dictionary names; when a Chinese name finds nothing it suggests the English one', async (t) => {
    const s = setup(t)
    s.game.handlers['item.search'] = (p) =>
      p.query === 'copter'
        ? {
            items: [
              { id: 'adventurebackpack:copterPack', meta: 0, name: 'Copter Pack', recipes: { crafting: 1, machine: 0, smelting: 0 } },
              { id: 'adventurebackpack:backpackComponent', meta: 6, name: 'Copter Blades', recipes: { crafting: 1, machine: 0, smelting: 0 } },
              { id: GT, meta: 27305, name: 'Steel Screw', recipes: { crafting: 0, machine: 4, smelting: 1 }, ores: ['screwSteel'] },
              { id: 'IC2:itemRecipePart', meta: 12, name: 'Shaft (Refined Iron)', recipes: { crafting: 0, machine: 0, smelting: 0 } },
            ],
          }
        : { items: [] }
    const found = await s.run('find_item', { query: ' copter ', limit: 20 })
    assert.equal(found.isError, undefined)
    assert.deepEqual(s.game.callsOf('item.search'), [{ query: 'copter', limit: 20 }])
    assert.match(found.content, /^- adventurebackpack:copterPack "Copter Pack": recipes: 1 crafting$/m)
    assert.match(found.content, /^- adventurebackpack:backpackComponent\/6 "Copter Blades": recipes: 1 crafting$/m)
    assert.match(found.content, /^- gregtech:gt\.metaitem\.01\/27305 "Steel Screw": recipes: 4 machine, 1 smelting; ore names: screwSteel$/m)
    assert.match(found.content, /^- IC2:itemRecipePart\/12 "Shaft \(Refined Iron\)": no known recipe$/m)

    const none = await s.run('find_item', { query: '直升机背包' })
    assert.match(none.content, /No item has all the words of "直升机背包"/)
    assert.match(none.content, /names on this server are in English: translate the name/)
    assert.equal(/in English/.test((await s.run('find_item', { query: 'helicopter' })).content), false)
  })

  it('find_recipes: for crafting recipes each ingredient states how many are needed, whether it is a certain item or "any xxx", that tools may wear out, and how many are carried', async (t) => {
    const s = setup(t)
    s.game.handlers['recipe.find'] = () => BLADES_RECIPES
    const res = await s.run('find_recipes', { id: 'adventurebackpack:backpackComponent', meta: 6 })
    assert.equal(res.isError, undefined)
    // With bot, so that the body gives how many it carries
    assert.deepEqual(s.game.callsOf('recipe.find'), [{ id: 'adventurebackpack:backpackComponent', meta: 6, bot: 'Alu' }])
    const text = res.content
    assert.match(text, /^Recipes for adventurebackpack:backpackComponent\/6 "Copter Blades": 2 crafting, 0 machine, 0 smelting\.$/m)
    assert.match(text, /^- recipe 0: gives 1, 3x3 grid \(needs a crafting table or crafting station\)\. Ingredients for one round:$/m)
    assert.match(text, /^  - 4× IC2:itemRecipePart\/12 "Shaft \(Refined Iron\)", you carry 0$/m)
    assert.match(text, /^  - 3× any screwSteel \(ore name; e\.g\. gregtech:gt\.metaitem\.01\/27305 "Steel Screw"\), you carry 2$/m)
    assert.match(
      text,
      /^  - 1× any craftingToolScrewdriver \(ore name, 6 kinds fit; e\.g\. gregtech:gt\.metatool\.01\/22 "Single Use Screwdriver"\) \[tool: must be carried; may wear out or be consumed\], you carry 0$/m,
    )
    assert.match(text, /^  - 2× minecraft:wool \(any meta\) "Wool \(any variant\)", you carry 5$/m)
    // A recipe with unreadable ingredients truthfully says that craft_item can't make it
    assert.match(text, /^- recipe 1: its ingredients cannot be read .* craft_item cannot make it$/m)
    assert.equal(/"ingredients"|"example"|\{"count"/.test(text), false)
  })

  it('find_recipes: machine recipes state the machine, tier, voltage, time, inputs (marking those not consumed), fluids and outputs; the count per machine fits on one line', async (t) => {
    const s = setup(t)
    s.game.handlers['recipe.find'] = () => SCREW_RECIPES
    const text = (await s.run('find_recipes', { id: GT, meta: 27305 })).content
    assert.match(text, /^Crafting by hand: no recipe\. craft_item cannot make it\.$/m)
    // It can run machine recipes itself: says which tool to use and what machine to choose
    assert.match(text, /^Machine recipes \(process_items uses a compatible machine with the required tier; fluids must already be available or supplied through supported containers\/controls, or its multiblock fluids input/m)
    assert.match(text, /^- Lathe, LV \(16 EU\/t\), 2\.5 s: 1× gregtech:gt\.metaitem\.01\/26305 "Steel Bolt" -> 1× gregtech:gt\.metaitem\.01\/27305 "Steel Screw"$/m)
    assert.match(
      text,
      /^- Fluid Solidifier, ULV \(8 EU\/t\), 1\.6 s: gregtech:gt\.metaitem\.01\/32307 "Mold \(Screw\)" \(stays in the machine, not used up\) \+ 18 mB Molten Steel -> 1× gregtech:gt\.metaitem\.01\/27305 "Steel Screw"$/m,
    )
    assert.match(text, /^- Fluid Solidifier, LV \(24 EU\/t\), 0\.8 s: .* -> 1× gregtech:gt\.metaitem\.01\/27305 "Steel Screw" \+ 40 mB Steam$/m)
    assert.match(text, /^Machine recipes per machine: Lathe 1, Fluid Solidifier 3\. 3 of 4 shown; give "way" \(a machine name\) to see the recipes of one machine\.$/m)
    assert.match(text, /^Furnace: smelted from 1× gregtech:gt\.metaitem\.01\/2305 "Steel Dust"\.$/m)

    // Only those of one machine
    await s.run('find_recipes', { id: GT, meta: 27305, way: 'Fluid Solidifier' })
    assert.deepEqual(s.game.callsOf('recipe.find')[1], { id: GT, meta: 27305, machine: 'Fluid Solidifier', bot: 'Alu' })
  })

  it("find_recipes: an item with no way of making it and an id the server doesn't know both say what to do next", async (t) => {
    const s = setup(t)
    s.game.handlers['recipe.find'] = () => ({ item: { id: 'IC2:itemRecipePart', meta: 12, name: 'Shaft (Refined Iron)' }, crafting: [], machines: [], total: { crafting: 0, machines: 0, smelting: 0 } })
    const raw = await s.run('find_recipes', { id: 'IC2:itemRecipePart', meta: 12 })
    assert.match(raw.content, /^No recipe is known for IC2:itemRecipePart\/12 "Shaft \(Refined Iron\)" in this index:.*this is not a check of whether you can obtain it\.$/)
    // The real mod's words mention item.search, the protocol method; the model only knows tool names
    s.game.handlers['recipe.find'] = () => {
      throw new BridgeError('not_found', 'no such item is known: gregtech:gt.metaitem.01/0; item.search finds ids')
    }
    const unknown = await s.run('find_recipes', { id: GT })
    assert.equal(unknown.isError, true)
    assert.match(unknown.content, /No item gregtech:gt\.metaitem\.01 is known on this server\. Use find_item to get the exact id and meta/)
  })

  it('find_in_containers: how many of each item in all and in which places (coordinates, container, whether it is a drawer, count, which item exactly); missing ones are stated too', async (t) => {
    const s = setup(t)
    // Like the body: only what is within radius blocks around the center is visible. These chests are all around
    // (-51..-45, 99, -87..-83)
    const sees = (p: Record<string, unknown>): boolean => Math.max(Math.abs(-48 - Number(p.x)), Math.abs(99 - Number(p.y)), Math.abs(-85 - Number(p.z))) <= Number(p.radius) - 3
    s.game.handlers['world.stock'] = (p) => !sees(p) ? { items: (p.items as unknown[]).map((q) => ({ ...(q as object), total: 0, places: [] })), containersLookedInto: 0 } : ({
      items: [
        { id: 'IC2:itemRecipePart', meta: 12, total: 9, places: [{ x: -51, y: 99, z: -87, container: 'Chest', count: 8 }, { x: -47, y: 99, z: -83, container: 'Iron Chest', count: 1 }], morePlaces: 2 },
        {
          ore: 'screwSteel',
          total: 12804,
          places: [
            { x: -45, y: 99, z: -83, container: 'Oak Drawers 1x2', kind: 'drawers', count: 12800, items: [{ id: GT, meta: 27305, count: 12800, name: 'Steel Screw' }] },
            { x: -51, y: 99, z: -87, container: 'Chest', count: 4, items: [{ id: GT, meta: 27305, count: 3, name: 'Steel Screw' }, { id: 'TConstruct:toughRod', meta: 16, count: 1, name: 'Steel Tough Tool Rod' }] },
          ],
        },
        { id: 'minecraft:wool', total: 0, places: [] },
      ],
      containersLookedInto: 37,
    })
    const res = await s.run('find_in_containers', { items: [{ id: 'IC2:itemRecipePart', meta: 12 }, { ore: 'screwSteel' }, { id: 'minecraft:wool' }] })
    assert.equal(res.isError, undefined)
    // Without where or how far: the whole base is looked at. It stands at (10,64,-4), with 160 blocks in each
    // direction. The body looks at no more than 64 blocks at a time, so it is cut into parts of 129 blocks:
    // 3 each in x and z (321 blocks made up to 387, with 33 more at both ends) and 2 for 0–224 vertically; one
    // request each. Without a meta, none is sent (any variant counts)
    // Each part comes with the whole area they cover together (areas): the container a storage bus faces may be in
    // another part, and the network doesn't count it again
    const wanted = [{ id: 'IC2:itemRecipePart', meta: 12 }, { ore: 'screwSteel' }, { id: 'minecraft:wool' }]
    const centers = [48, 177].flatMap((y) => [-119, 10, 139].flatMap((x) => [-133, -4, 125].map((z) => ({ x, y, z }))))
    assert.deepEqual(s.game.callsOf('world.stock'), centers.map((c) => ({ ...c, dim: 0, items: wanted, radius: 64, areas: [{ x1: -183, y1: 0, z1: -197, x2: 203, y2: 241, z2: 189 }] })))
    const lines = res.content.split('\n')
    // The parts are adjacent without overlapping: a container is in only one of them, and amounts are simply added
    assert.match(lines[0]!, /^Looked into 37 container\(s\) within 160 blocks of you \(looked in 18 piece\(s\) of 129×129×129 blocks covering x -183\.\.203, y 0\.\.241, z -197\.\.189\)\./)
    assert.deepEqual(lines.slice(1), [
      '- IC2:itemRecipePart/12: 9 in total',
      '  - (-51,99,-87) Chest: 8',
      '  - (-47,99,-83) Iron Chest: 1',
      '  - … and 2 more place(s) holding less',
      '- any screwSteel (ore name): 12804 in total',
      '  - (-45,99,-83) Oak Drawers 1x2 [drawers]: 12800 (12800× gregtech:gt.metaitem.01/27305 "Steel Screw")',
      '  - (-51,99,-87) Chest: 4 (3× gregtech:gt.metaitem.01/27305 "Steel Screw", 1× TConstruct:toughRod/16 "Steel Tough Tool Rod")',
      '- minecraft:wool (any meta): none in storage here',
    ])
  })

  it('find_in_containers with a radius larger than the body sees at once (100): it is cut into pieces of 64 blocks per direction and the counts are added up; the same item in two chests at the two ends is listed for both', async (t) => {
    const s = setup(t)
    // It stands at (10,64,-4). One chest is in the west (-60,64,-4), one in the east (80,70,0): 100 blocks in each
    // direction, with x cut into -118..10 and 11..139,
    // and 0–164 vertically made up to two parts (-46..82, 83..211)
    // In the west there is also a small chest with only 3: the body lists only the place with the most for each item
    // (pretending one place here), and the others count only in the total and are noted in morePlaces
    const boxes = [
      { x: -60, y: 64, z: -4, container: 'Chest', count: 27 },
      { x: -61, y: 64, z: -4, container: 'Chest', count: 3 },
      { x: 80, y: 70, z: 0, container: 'Iron Chest', count: 5 },
    ]
    s.game.handlers['world.stock'] = (p) => {
      const seen = boxes.filter((b) => Math.max(Math.abs(b.x - Number(p.x)), Math.abs(b.y - Number(p.y)), Math.abs(b.z - Number(p.z))) <= Number(p.radius))
      return { containersLookedInto: seen.length, items: [{ id: 'minecraft:dirt', total: seen.reduce((n, b) => n + b.count, 0), places: seen.slice(0, 1), ...(seen.length > 1 ? { morePlaces: seen.length - 1 } : {}) }] }
    }
    const res = await s.run('find_in_containers', { items: [{ id: 'minecraft:dirt' }], radius: 100 })
    assert.deepEqual(res.content.split('\n'), [
      'Looked into 3 container(s) within 100 blocks of you (looked in 8 piece(s) of 129×129×129 blocks covering x -118..139, y 0..211, z -132..125). withdraw_items takes things out (container = the position, items = the exact id/meta).',
      '- minecraft:dirt (any meta): 35 in total',
      '  - (-60,64,-4) Chest: 27',
      '  - (80,70,0) Iron Chest: 5',
      '  - … and 1 more place(s) holding less',
    ])
    assert.equal(s.game.callsOf('world.stock').length, 8)
  })

  it('find_in_containers: with no container nearby it suggests going to the storage first; each entry can only be one of an item id or an ore dictionary name', async (t) => {
    const s = setup(t)
    s.game.handlers['world.stock'] = () => ({ items: [{ ore: 'screwSteel', total: 0, places: [] }], containersLookedInto: 0 })
    const nothing = await s.run('find_in_containers', { items: [{ ore: 'screwSteel' }], radius: 48 })
    assert.match(nothing.content, /no container within 48 blocks of you.*Look around where the storage is instead: give "at"/)
    for (const bad of [{}, { id: 'minecraft:wool', ore: 'blockWool' }, { meta: 3 }]) {
      const res = await s.run('find_in_containers', { items: [{ ore: 'screwSteel' }, bad] })
      assert.equal(res.isError, true)
      assert.match(res.content, /items\[1\] needs exactly one of "id" .* or "ore"/)
    }
    assert.equal(s.game.callsOf('world.stock').length, 1)
  })

  it("craft_item starts a craft task: how many, which recipe and which crafting table are passed on; with only an id the body's defaults are used for the rest", async (t) => {
    const s = setup(t)
    const queued = await s.run('craft_item', { id: 'adventurebackpack:backpackComponent', meta: 6, count: 2, recipe: 1, table: { x: -49, y: 99, z: -85 }, queue: true })
    assert.match(queued.content, /Task t1 \(craft\) added to the end of your queue/)
    await s.run('craft_item', { id: 'minecraft:stick' })
    assert.deepEqual(s.game.callsOf('task.start'), [
      { bot: 'Alu', task: { type: 'craft', id: 'adventurebackpack:backpackComponent', meta: 6, count: 2, recipe: 1, table: { x: -49, y: 99, z: -85 }, dig: false }, mode: 'append' },
      { bot: 'Alu', task: { type: 'craft', id: 'minecraft:stick', dig: false }, mode: 'replace' },
    ])
    assert.deepEqual(s.started, ['t1', 't2'])
  })

  it("When the server just started and the recipe index isn't built yet (busy), the model learns that nothing is wrong and to try again in a few seconds", async (t) => {
    const s = setup(t)
    // The real mod's words
    const busy = () => {
      throw new BridgeError('busy', 'the recipe index is still being built; try again in a few seconds')
    }
    s.game.handlers['item.search'] = busy
    s.game.handlers['recipe.find'] = busy
    for (const res of [await s.run('find_item', { query: 'copter' }), await s.run('find_recipes', { id: GT, meta: 27305 })]) {
      assert.equal(res.isError, true)
      assert.match(res.content, /^busy: the recipe index is still being built; try again in a few seconds \(Nothing is wrong: .*again in a few seconds\.\)$/)
    }
  })

  it('find_machines: coordinates, name, recipes run, tier, whether it has power, whether it is busy or switched off, for each machine; can be filtered by name', async (t) => {
    const s = setup(t)
    // A result of world.machines in the shape of docs/PROTOCOL.md
    s.game.handlers['world.machines'] = (p) =>
      p.name === 'Centrifuge'
        ? { machines: [], total: 0 }
        : {
            machines: [
              { x: -40, y: 99, z: -80, name: 'Advanced Lathe', recipes: 'Lathe', tier: 'MV', inputSlots: 1, active: false, storedEU: 51200, inputVoltage: 128, dist: 5.4 },
              { x: -38, y: 99, z: -80, name: 'Basic Assembling Machine', recipes: 'Assembler', tier: 'LV', inputSlots: 6, active: false, storedEU: 0, inputVoltage: 0, dist: 7 },
              { x: -36, y: 99, z: -80, name: 'Basic Macerator', recipes: 'Macerator', tier: 'LV', inputSlots: 1, active: true, progress: 74, maxProgress: 200, storedEU: 900, inputVoltage: 32, dist: 9.2 },
              { x: -34, y: 99, z: -80, name: 'Basic Wiremill', recipes: 'Wiremill', tier: 'LV', inputSlots: 1, active: false, storedEU: 300, inputVoltage: 32, switchedOff: true, dist: 11 },
            ],
            total: 9,
          }
    const res = await s.run('find_machines')
    assert.equal(res.isError, undefined)
    // Around the bot
    assert.deepEqual(s.game.callsOf('world.machines'), [{ bot: 'Alu', radius: 32 }])
    const lines = res.content.split('\n')
    assert.match(lines[0]!, /^4 GregTech machine\(s\) within 32 blocks of you \(9 in range, the nearest 4 shown: give "name" or a smaller radius to see the others\), nearest first\./)
    assert.deepEqual(lines.slice(1), [
      '- (-40,99,-80) "Advanced Lathe": runs Lathe recipes, tier MV, 1 input slot(s), has power (51200 EU stored), idle, 5 blocks away',
      '- (-38,99,-80) "Basic Assembling Machine": runs Assembler recipes, tier LV, 6 input slot(s), NO POWER (0 EU stored), idle, 7 blocks away',
      '- (-36,99,-80) "Basic Macerator": runs Macerator recipes, tier LV, 1 input slot(s), has power (900 EU stored), BUSY (37% of the current item done), 9 blocks away',
      '- (-34,99,-80) "Basic Wiremill": runs Wiremill recipes, tier LV, 1 input slot(s), has power (300 EU stored), SWITCHED OFF, idle, 11 blocks away',
    ])

    const none = await s.run('find_machines', { name: ' Centrifuge ', radius: 48, limit: 5 })
    assert.deepEqual(s.game.callsOf('world.machines')[1], { bot: 'Alu', radius: 48, name: 'Centrifuge', limit: 5 })
    assert.match(none.content, /^No GregTech machine whose name or recipe type contains "Centrifuge" within 48 blocks of you/)
    // Not listed doesn't mean unusable: any block with a GUI can be used as a machine
    assert.match(none.content, /Any block with a screen can still be used as a machine: give its position to process_items, or open it with open_screen\./)
  })

  it("process_items starts a process task: which machine, what to put in (with programmed circuits that aren't consumed) and how long to wait at most; inputs without a count aren't sent", async (t) => {
    const s = setup(t)
    const machine = { x: -38, y: 99, z: -80 }
    const inputs = [
      { id: GT, meta: 32600, count: 2 },
      { id: GT, meta: 17305, count: 4 },
      // Programmed circuit: meta is its number; not consumed, count 1
      { id: 'gregtech:gt.integrated_circuit', meta: 2, count: 1 },
    ]
    const res = await s.run('process_items', { machine, inputs, wait: 600, queue: true })
    assert.match(res.content, /Task t1 \(process\) added to the end of your queue/)
    await s.run('process_items', { machine, inputs: [{ id: GT, meta: 11305, count: 2 }] })
    assert.deepEqual(s.game.callsOf('task.start'), [
      { bot: 'Alu', task: { type: 'process', machine, inputs, wait: 600, dig: false }, mode: 'append' },
      { bot: 'Alu', task: { type: 'process', machine, inputs: [{ id: GT, meta: 11305, count: 2 }], dig: false }, mode: 'replace' },
    ])
    const noCount = await s.run('process_items', { machine, inputs: [{ id: GT, meta: 11305 }] })
    assert.equal(noCount.isError, true)
    assert.match(noCount.content, /inputs\[0\]\.count is required/)
    assert.equal(s.game.callsOf('task.start').length, 2)
  })

  it('A failed crafting task in task_status: the missing ingredients are laid out as text (how many, what, whether it is a tool)', async (t) => {
    const s = setup(t)
    s.game.handlers['task.list'] = () => ({
      active: null,
      queue: [],
      recent: [
        {
          id: 't5', type: 'craft', state: 'failed', finishedAt: 100,
          error: {
            code: 'no_material',
            message: 'the inventory lacks ingredients for 2 round(s) of this recipe',
            detail: {
              missing: [
                { count: 8, name: 'Shaft (Refined Iron)', id: 'IC2:itemRecipePart', meta: 12 },
                { count: 1, name: 'Single Use Screwdriver (any craftingToolScrewdriver)', ore: 'craftingToolScrewdriver', example: { id: 'gregtech:gt.metatool.01', meta: 22 }, alternatives: 6, tool: true },
              ],
            },
          },
          result: { crafted: 0, item: { id: 'adventurebackpack:backpackComponent', meta: 6, name: 'Copter Blades' }, freeSlots: 20 },
        },
      ],
    })
    const text = (await s.run('task_status')).content
    assert.match(
      text,
      /- t5 craft \[failed\] error=no_material: the inventory lacks ingredients for 2 round\(s\) of this recipe; missing \(not in your inventory, per ingredient\): 8× IC2:itemRecipePart\/12 "Shaft \(Refined Iron\)"; 1× any craftingToolScrewdriver \(ore name, 6 kinds fit; e\.g\. gregtech:gt\.metatool\.01\/22 "Single Use Screwdriver"\) \[tool: [^\]]*\]; partial result: crafted 0× adventurebackpack:backpackComponent\/6 "Copter Blades", freeSlots 20$/m,
    )
  })
})

describe('manuals', () => {
  it('list_manuals lists the name and "when to read" of every manual, marking those written by the owner', async (t) => {
    const s = setup(t)
    s.manuals.save({ name: 'base-layout', summary: 'When you need to find the storage, machines or crafting tables in the base.', body: 'The storage is around (100,64,200), with the crafting table at its door.' })
    const res = await s.run('list_manuals')
    assert.equal(res.isError, undefined)
    const lines = res.content.split('\n')
    // Those released with the code, each with a sentence on when to read it
    for (const name of ['blueprint', 'crafting', 'containers', 'terrain', 'travel', 'quests']) {
      assert.ok(lines.some((l) => new RegExp(`^- ${name}: .{8,}`).test(l)), `lists ${name} with its one-line summary`)
    }
    assert.equal(lines.at(-1), '- base-layout (written by your owner): When you need to find the storage, machines or crafting tables in the base.')
  })

  it("It writes what the owner taught it into a manual of its own (write_manual): afterwards it is listed and readable, marked as written by it; it can't cover default ones or the owner's; there are limits on length and number", async (t) => {
    const s = setup(t)
    const saved = await s.run('write_manual', { name: 'mold-sources', when: 'When a mold or an extruder shape is missing', text: 'The owner says: look at the input slots of the extruder first.' })
    assert.equal(saved.content, 'Saved as your manual "mold-sources" (62 characters). It is in the list of manuals from now on, and your owner can see and edit it on the control panel.')
    assert.match((await s.run('list_manuals')).content, /\n- mold-sources \(written by you\): When a mold or an extruder shape is missing$/m)
    assert.match((await s.run('read_manual', { name: 'mold-sources' })).content, /^Manual "mold-sources" \(written by you, from what your owner taught you\): When a mold or an extruder shape is missing\n\nThe owner says: look at the input slots of the extruder first\.\n/)
    // Writing again under the name of its own one rewrites it
    await s.run('write_manual', { name: 'mold-sources', when: 'When a mold or an extruder shape is missing', text: 'The owner says: look at the input slots of the extruder first, and ask before taking anything.' })
    assert.match((await s.run('read_manual', { name: 'mold-sources' })).content, /ask before taking anything\./)
    // The name of a default manual or of one the owner wrote can't be overwritten
    const builtin = await s.run('write_manual', { name: 'crafting', when: 'x', text: 'y' })
    assert.deepEqual([builtin.isError, builtin.content], [true, 'there already is a manual named "crafting" (a built-in one): pick another name for yours'])
    s.manuals.save({ name: 'base', summary: 'When looking for things in the base', body: 'The storage is in the south.' })
    assert.match((await s.run('write_manual', { name: 'base', when: 'x', text: 'y' })).content, /^there already is a manual named "base" \(written by your owner\)/)
    // Too long, or too many
    assert.match((await s.run('write_manual', { name: '长', when: 'x', text: '字'.repeat(4001) })).content, /^Invalid arguments|at most 4000/)
    for (let n = 2; n <= 20; n++) await s.run('write_manual', { name: `note${n}`, when: 'Number n', text: 'Text' })
    const full = await s.run('write_manual', { name: 'twenty-first', when: 'x', text: 'y' })
    assert.match(full.content, /^you have written 20 manuals, the most you can keep \(20\): rewrite one of yours instead/)
  })

  it('read_manual gives the whole manual, not cut off even when longer than the "limit for a single tool result"; for a default manual the owner changed, the owner\'s is what is read', async (t) => {
    const s = setup(t)
    const whole = await s.run('read_manual', { name: 'blueprint' }, 300)
    assert.equal(whole.isError, undefined)
    assert.match(whole.content, /^Manual "blueprint": /)
    assert.match(whole.content, /check_blueprint/)
    assert.ok(whole.content.length > 1000, 'the whole manual, not the first 300 characters')
    assert.equal(whole.content.includes('[truncated'), false)
    assert.match(whole.content, /\[end of manual "blueprint", version [0-9a-f]{8}\]$/)

    s.manuals.save({ name: 'blueprint', summary: 'Before building a house (the rules of our server).', body: 'Always ask me first, no clearing on your own.' })
    const mine = await s.run('read_manual', { name: 'blueprint' })
    assert.match(mine.content, /^Manual "blueprint" \(written by your owner\): Before building a house \(the rules of our server\)\.\n\nAlways ask me first, no clearing on your own\.\n\n\[end of manual/)
  })

  it('read_manual: when there is no such manual it lists those there are', async (t) => {
    const s = setup(t)
    const res = await s.run('read_manual', { name: 'cooking' })
    assert.equal(res.isError, true)
    assert.match(res.content, /There is no manual named "cooking"\. The manuals are: .*blueprint.*quests/)
  })
})

// The fallback without local quest book data: everything is asked from the server (in English). The main way, with
// local data, is in packdata.test.ts.
describe('quest book (no local data, asks the server)', () => {
  it('list_quest_lines: the total of every chapter, how many the owner completed and how many can be done now', async (t) => {
    const s = setup(t)
    s.who.defaultPlayer = 'Steve'
    s.game.handlers['quest.lines'] = () => ({
      lines: [
        { name: 'Tier 0 - Stone Age', quests: 52, complete: 45, available: 3 },
        { name: 'Tier 0.5 - Steam', quests: 80, complete: 12, available: 8 },
      ],
      quests: 3814,
    })
    const res = await s.run('list_quest_lines')
    assert.equal(res.isError, undefined)
    // The model didn't say whose: the owner's is looked at
    assert.deepEqual(s.game.callsOf('quest.lines'), [{ player: 'Steve' }])
    assert.match(res.content, /The quest book has 3814 quests in 2 chapters.*Progress of Steve per chapter: done \/ can be done now \/ total\./)
    assert.match(res.content, /^- Tier 0 - Stone Age: 45 \/ 3 \/ 52$/m)
    assert.match(res.content, /^- Tier 0\.5 - Steam: 12 \/ 8 \/ 80$/m)
  })

  it('find_quests: can list by status alone (those the owner can do now), or filter by chapter and words; the result is id, title, chapter and status', async (t) => {
    const s = setup(t)
    s.who.defaultPlayer = 'Steve'
    s.game.handlers['quest.search'] = () => ({
      quests: [
        { id: '43', name: 'Wired, Weird?!', line: 'Tier 0.5 - Steam', state: 'available' },
        { id: 'a81f1f2c-3d7e-4a4c-9a55-1f2e3d4c5b6a', name: 'Night Watch', line: 'Tier 0 - Stone Age', state: 'available' },
      ],
      total: 57,
    })
    const available = await s.run('find_quests', { state: 'available' })
    assert.deepEqual(s.game.callsOf('quest.search')[0], { state: 'available', player: 'Steve' })
    assert.match(available.content, /^57 quests match \(state available\) for Steve; the first 2 are shown\./)
    assert.match(available.content, /^- 43 "Wired, Weird\?!" \[Tier 0\.5 - Steam\]: available$/m)
    assert.match(available.content, /^- a81f1f2c-3d7e-4a4c-9a55-1f2e3d4c5b6a "Night Watch" \[Tier 0 - Stone Age\]: available$/m)

    await s.run('find_quests', { query: ' electric motor ', line: 'Steam', state: 'complete', player: 'Alex', limit: 40 })
    assert.deepEqual(s.game.callsOf('quest.search')[1], { query: 'electric motor', line: 'Steam', state: 'complete', player: 'Alex', limit: 40 })

    // Nothing found, with a Chinese word at that: this fallback searches the server's quest book, which is in English
    s.game.handlers['quest.search'] = () => ({ quests: [], total: 0 })
    const none = await s.run('find_quests', { query: '电动马达' })
    assert.match(none.content, /No quest matches \(words "电动马达"\) for Steve\. The local quest book data is not loaded, so this search ran on the game server, whose quest book is in English: search with English words\./)
    // The server gives only the first few and has no paging
    const paged = await s.run('find_quests', { state: 'available', page: 2 })
    assert.equal(paged.isError, true)
    assert.match(paged.content, /Pages are not available: the local quest book data is not loaded/)
    assert.equal(s.game.callsOf('quest.search').length, 3)
    // The server can only filter by three states; "reward unclaimed" needs local packdata
    const unclaimed = await s.run('find_quests', { state: 'unclaimed' })
    assert.equal(unclaimed.isError, true)
    assert.match(unclaimed.content, /state "unclaimed" is not available: the local quest book data is not loaded/)
    assert.equal(s.game.callsOf('quest.search').length, 3)
  })

  it('get_quest: description, whether prerequisites are done, what every task wants (type, items, whether they are taken, whether it is done), rewards', async (t) => {
    const s = setup(t)
    s.who.defaultPlayer = 'Steve'
    // The example in docs/PROTOCOL.md with the omitted parts filled in
    s.game.handlers['quest.get'] = () => ({
      id: '47',
      name: 'Basic Crafting: Motors',
      line: 'Tier 0.5 - Steam',
      description: 'Motors are little devices that turn electricity\ninto motion.',
      state: 'complete, reward unclaimed',
      requires: [{ id: '43', name: 'Wired, Weird?!', complete: true }, { id: '44', name: 'Magnets', complete: false }],
      tasks: [
        { type: 'crafting', complete: true, items: [{ id: 'gregtech:gt.metaitem.01', meta: 32600, count: 2, name: 'Electric Motor (LV)' }] },
        { type: 'optional_retrieval', complete: false, consumed: false, items: [{ id: 'minecraft:log', count: 4, name: 'Oak Wood', ore: 'logWood' }] },
        { type: 'retrieval', complete: false, progress: [3], consumed: true, items: [{ id: 'minecraft:iron_ingot', meta: 0, count: 8, name: 'Iron Ingot' }] },
        { type: 'hunt', complete: false, progress: 4, target: 'Zombie', count: 10 },
        { type: 'location', complete: false, location: { x: 120, y: 70, z: -340, dim: 0 } },
        { type: 'fluid', complete: false, fluids: [{ fluid: 'water', mb: 1000 }] },
      ],
      rewards: [
        { type: 'item', items: [{ id: 'gregtech:gt.metaitem.01', meta: 32000, count: 15, name: 'Copper Coin' }] },
        { type: 'choice', chosen: 1, items: [{ id: 'minecraft:bread', meta: 0, count: 8, name: 'Bread' }, { id: 'minecraft:torch', meta: 0, count: 16, name: 'Torch' }] },
      ],
      buttons: { submit: false, claim: true },
    })
    const res = await s.run('get_quest', { id: ' 47 ' })
    assert.deepEqual(s.game.callsOf('quest.get'), [{ id: '47', player: 'Steve' }])
    const lines = res.content.split('\n')
    assert.deepEqual(lines, [
      'Quest 47 "Basic Crafting: Motors", chapter "Tier 0.5 - Steam". State for Steve: complete, reward unclaimed (done; the reward has not been collected).',
      'Description: Motors are little devices that turn electricity into motion.',
      'Requires these quests to be complete first:',
      '- 43 "Wired, Weird?!": done',
      '- 44 "Magnets": NOT done',
      "The quest's buttons in Steve's quest book now: Detect/Submit is greyed out, Claim can be pressed.",
      'Tasks (what the quest asks for):',
      '- task 1: crafting, done: 2× gregtech:gt.metaitem.01/32600 "Electric Motor (LV)"',
      '- task 2: optional_retrieval, not done, the items are kept: 4× minecraft:log (any meta) "Oak Wood" (or any logWood)',
      '- task 3: retrieval, not done, so far 3, the items are taken when handed in: 8× minecraft:iron_ingot "Iron Ingot"',
      '- task 4: hunt, not done, so far 4: kill 10× Zombie',
      '- task 5: location, not done: be at (120,70,-340) in overworld (dim 0)',
      '- task 6: fluid, not done: 1000 mB water',
      'Rewards:',
      '- reward 1: item: 15× gregtech:gt.metaitem.01/32000 "Copper Coin"',
      '- reward 2: choice (the player picks one): option 1: 8× minecraft:bread "Bread", option 2: 16× minecraft:torch "Torch"; chosen now: option 2',
    ])
  })

  it('Whose progress: without a default person no player is sent; filtering by status without knowing whose says that player is needed', async (t) => {
    const s = setup(t)
    s.game.handlers['quest.lines'] = () => ({ lines: [{ name: 'Tier 0 - Stone Age', quests: 52 }], quests: 3814 })
    s.game.handlers['quest.search'] = () => ({ quests: [], total: 0 })
    const lines = await s.run('list_quest_lines')
    assert.deepEqual(s.game.callsOf('quest.lines'), [{}])
    assert.match(lines.content, /no player given, so no progress/)
    assert.match(lines.content, /^- Tier 0 - Stone Age: 52$/m)
    const byState = await s.run('find_quests', { state: 'available' })
    assert.equal(byState.isError, true)
    assert.match(byState.content, /needs a player whose progress to look at: give "player"/)
    assert.equal(s.game.callsOf('quest.search').length, 0)
  })

  it("When the quest book doesn't know the default player (never joined the server), the result without progress is still given, with a note; when the server has no quest book it says so", async (t) => {
    const s = setup(t)
    s.who.defaultPlayer = 'Ghost'
    // The real mod's words
    s.game.handlers['quest.lines'] = (p) => {
      if (p.player !== undefined) throw new BridgeError('not_found', 'the quest book knows no player named Ghost')
      return { lines: [{ name: 'Tier 0 - Stone Age', quests: 52 }], quests: 3814 }
    }
    const res = await s.run('list_quest_lines')
    assert.equal(res.isError, undefined)
    assert.deepEqual(s.game.callsOf('quest.lines'), [{ player: 'Ghost' }, {}])
    assert.match(res.content, /^- Tier 0 - Stone Age: 52$/m)
    assert.match(res.content, /the quest book does not know a player named Ghost, so no progress is shown/)
    // The player the model named itself isn't known: the error is passed on and nobody else is substituted quietly
    const named = await s.run('list_quest_lines', { player: 'Ghost' })
    assert.equal(named.isError, true)
    assert.match(named.content, /knows no player named Ghost/)

    s.game.handlers['quest.get'] = () => {
      throw new BridgeError('not_found', 'this server has no quest book (BetterQuesting)')
    }
    const noBook = await s.run('get_quest', { id: '47' })
    assert.equal(noBook.isError, true)
    assert.match(noBook.content, /This server has no quest book/)
  })
})

describe('sending server commands (run_command)', () => {
  it("Setting homes, listing homes and joining teams are all this: the command is sent as it is (without the leading /), the server's echo is passed on as it is, and programs get data", async (t) => {
    const s = setup(t)
    const replies: Record<string, string[]> = { 'sethome base': ["Home 'base' set!"], 'home list': ['Alu: 2 / 99: base, mine'], 'team join steves_base': ["You joined team 'steves_base'"], 'team join nope': ["Team 'nope' not found!"] }
    s.game.handlers['bot.command'] = (p) => ({ output: replies[String(p.command)] ?? [] })
    assert.deepEqual(await s.run('run_command', { command: 'sethome base' }), { content: "Ran /sethome base. The server replied: Home 'base' set!", data: { command: 'sethome base', output: ["Home 'base' set!"] } })
    assert.equal((await s.run('run_command', { command: '/home list' })).content, 'Ran /home list. The server replied: Alu: 2 / 99: base, mine')
    assert.equal((await s.run('run_command', { command: 'team join steves_base' })).content, "Ran /team join steves_base. The server replied: You joined team 'steves_base'")
    // Only the echo knows whether it worked: it is given the original words without a judgment
    assert.deepEqual(await s.run('run_command', { command: 'team join nope' }), { content: "Ran /team join nope. The server replied: Team 'nope' not found!", data: { command: 'team join nope', output: ["Team 'nope' not found!"] } })
    assert.deepEqual(s.game.callsOf('bot.command').map((p) => p.command), ['sethome base', 'home list', 'team join steves_base', 'team join nope'])
    assert.equal((await s.run('run_command', { command: 'back' })).content, 'Ran /back. The server printed nothing (a late reply would show up as a system message).')
    assert.deepEqual(s.open(), { cancels: 0, commands: 0 })
  })

  it("A command not on the server's allow list: when refused, the result says why, what is allowed by default, and that trying again is no use", async (t) => {
    const s = setup(t)
    // The real mod's words
    s.game.handlers['bot.command'] = (p) => {
      throw new BridgeError('denied', `command is not on the bot allow list: ${String(p.command)}`)
    }
    const res = await s.run('run_command', { command: 'team leave' })
    assert.equal(res.isError, true)
    assert.equal(
      res.content,
      'The game server refused "/team leave": it is not on its allow list of commands for bots. Asking again gives the same answer. ' +
        "The list is in the mod's config (allowedCommands) and cannot be read from here; unless your owner changed it, it holds: home, sethome, delhome, homes, spawn, back, tell, msg, w, tpa, tpaccept, team join, chunks claim, chunks unclaim, chunks load, chunks unload, chunks info. A player can run the command, or your owner can add it to the list.",
    )
  })

  it("Commands that are empty, contain line breaks or are too long aren't sent", async (t) => {
    const s = setup(t)
    for (const command of ['/', 'sethome a\nop Steve', `tell Steve ${'x'.repeat(95)}`]) assert.equal((await s.run('run_command', { command })).isError, true, command)
    assert.equal(s.game.callsOf('bot.command').length, 0)
  })
})

// set_home, list_homes and join_team are the names from before they were merged into run_command: they aren't in the
// list sent to the model any more,
// and stored routines and notes that call them (or the model calling them directly out of old habit) still run.
describe('home, memory, reminders', () => {
  it('set_home runs the sethome command and puts the place and what it is for into memory', async (t) => {
    const s = setup(t)
    s.game.handlers['bot.command'] = () => ({ output: ["Home 'base' set!"] })
    const res = await s.run('set_home', { name: 'base', note: 'main storage' })
    assert.deepEqual(s.game.callsOf('bot.command'), [{ bot: 'Alu', command: 'sethome base' }])
    assert.match(res.content, /Server replied: Home 'base' set!/)
    assert.equal(s.memory.get('home:base')?.text, '(10,64,-4) dim 0 — main storage')
  })

  it('When the command has no echo at once and it arrives a moment later, list_homes gets it too', async (t) => {
    const tmp = tmpDir()
    t.onTestFinished(tmp.cleanup)
    const game = new FakeGame()
    game.handlers['bot.command'] = () => ({ output: [] })
    const asked: [number, number][] = []
    const ctx: ToolContext = {
      botName: 'Alu',
      bridge: new BridgeApi(game),
      memory: new MemoryStore(tmp.dir, () => 300),
      manuals: new ManualStore(DEFAULT_MANUALS_DIR, path.join(tmp.dir, 'manuals')),
      reminders: { add: (dueAt) => ({ id: 'r1', dueAt }) },
      hooks: {},
      now: () => NOW,
      laterMessages: async (since, waitMs) => {
        asked.push([since, waitMs])
        return ['Alu: 2 / 99: base, mine']
      },
    }
    const res = await runTool(ALL_TOOLS, ctx, 'list_homes', {})
    assert.equal(res.content, 'Server replied: Alu: 2 / 99: base, mine')
    assert.equal(asked.length, 1)
    assert.equal(asked[0]![0], NOW)
    assert.ok(asked[0]![1] > 0)
  })

  it("join_team runs team join; when the team doesn't exist the model learns that it didn't join", async (t) => {
    const s = setup(t)
    s.game.handlers['bot.command'] = (p) => ({ output: String(p.command).endsWith('steves_base') ? ["You joined team 'steves_base'"] : ["Team 'nope' not found!"] })
    const ok = await s.run('join_team', { team: 'steves_base' })
    assert.equal(ok.isError, undefined)
    assert.match(ok.content, /The server replied: You joined team 'steves_base'/)
    const missing = await s.run('join_team', { team: 'nope' })
    assert.equal(missing.isError, true)
    assert.match(missing.content, /Could not join\. The server replied: Team 'nope' not found!/)
    assert.deepEqual(s.game.callsOf('bot.command').map((p) => p.command), ['team join steves_base', 'team join nope'])
    // Only a team id, without other words along with it (the allow list only lets team join through)
    assert.equal((await s.run('join_team', { team: 'x leave' })).isError, true)
    assert.equal(s.game.callsOf('bot.command').length, 2)
  })

  it('A home name with spaces or the like is refused, and no command is run', async (t) => {
    const s = setup(t)
    const res = await s.run('set_home', { name: 'base; op Steve' })
    assert.equal(res.isError, true)
    assert.equal(s.game.callsOf('bot.command').length, 0)
  })

  it('remember / forget read and write memory; when memory is full the model is told why', async (t) => {
    const s = setup(t)
    await s.run('remember', { key: 'job', text: 'Flattening 0,0 to 31,31 for Steve' })
    assert.equal(s.memory.get('job')?.text, 'Flattening 0,0 to 31,31 for Steve')
    const full = await s.run('remember', { key: 'big', text: 'x'.repeat(400) })
    assert.equal(full.isError, true)
    assert.match(full.content, /memory is full/)
    assert.equal((await s.run('forget', { key: 'job' })).isError, undefined)
    assert.equal(s.memory.get('job'), undefined)
    assert.equal((await s.run('forget', { key: 'job' })).isError, true)
  })

  it('set_reminder registers a reminder for some minutes later', async (t) => {
    const s = setup(t)
    await s.run('set_reminder', { minutes: 30, note: 'Look at the furnace' })
    assert.deepEqual(s.reminders, [{ dueAt: NOW + 30 * 60_000, note: 'Look at the furnace' }])
  })
})

describe('tool results', () => {
  it('A result that is too long is cut off, stating how much was cut', async (t) => {
    const s = setup(t)
    s.game.handlers['bot.command'] = () => ({ output: ['h'.repeat(5000)] })
    const res = await s.run('list_homes', {}, 800)
    assert.ok(res.content.length < 900)
    assert.match(res.content, /\[truncated: \d+ more characters\]$/)
  })

  it('Numbers written as strings work too; when types are entirely wrong the problems are listed', async (t) => {
    const s = setup(t)
    const ok = await s.run('go_to', { x: '12', y: '64', z: '-3' })
    assert.equal(ok.isError, undefined)
    assert.deepEqual(s.game.callsOf('task.start')[0]!.task, { type: 'goto', x: 12, y: 64, z: -3, yRange: 1, dig: false, climb: false, maxDrop: 3 })
    const bad = await s.run('go_to', { x: 'north', y: 64.5, z: 1 })
    assert.equal(bad.isError, true)
    assert.match(bad.content, /x must be a number; y must be an integer/)
  })
})

describe('inspect_item', () => {
  const SWORD = { id: 'TConstruct:broadsword', meta: 0, count: 1, name: 'Bronze Broadsword', durability: 0.35 }
  const DATA = { InfiTool: { Attack: 7, MiningSpeed: 650, TotalDurability: 427 } }
  const at = { x: 5, y: 64, z: 5 }

  it('A whole container marks the stacks that carry data with their slots, and inspect_item reads those slots', async (t) => {
    const h = setup(t)
    h.game.handlers['world.containers'] = () => ({ containers: [{ ...at, id: 'minecraft:chest', name: 'Chest', slots: 27, usedSlots: 2, items: [{ ...SWORD, count: 2, dataSlots: [9, 12] }] }], total: 1, offset: 0 })
    h.game.handlers['world.stacks'] = (p) =>
      Array.isArray(p.slots)
        ? { where: 'container', slots: 27, stacks: [{ ...SWORD, slot: 9, data: DATA }, { ...SWORD, name: 'Steel Broadsword', slot: 12, data: { InfiTool: { Attack: 9 } } }, { slot: 3, empty: true }] }
        : { where: 'container', slots: 27, stacks: [{ ...SWORD, slot: 9, dataChars: 61 }] }
    const listed = await h.run('list_containers', { at, radius: 0 })
    assert.match(listed.content, /2× TConstruct:broadsword "Bronze Broadsword" \(35% durability\) <data: slot 9, 12>/)
    assert.match(listed.content, /inspect_item with "at" this container and those slots reads it/)
    const index = await h.run('inspect_item', { at })
    assert.match(index.content, /- slot 9: 1× TConstruct:broadsword "Bronze Broadsword" \(35% durability\), 61 characters of data/)
    assert.doesNotMatch(index.content, /Attack/)
    const read = await h.run('inspect_item', { at, slots: [9, 12, 3] })
    assert.deepEqual(h.game.calls.at(-1), { method: 'world.stacks', params: { ...at, dim: 0, slots: [9, 12, 3] } })
    assert.match(read.content, /slot 9: 1× TConstruct:broadsword "Bronze Broadsword" \(35% durability\):\n {2}InfiTool: \{"Attack":7,"MiningSpeed":650,"TotalDurability":427\}/)
    assert.match(read.content, /slot 12: 1× TConstruct:broadsword "Steel Broadsword"[^\n]*:\n {2}InfiTool: \{"Attack":9\}/)
    assert.match(read.content, /slot 3: empty/)
  })

  it('A renamed, enchanted stack shows its given name, what it adds to a hit, and its enchantments by name', async (t) => {
    const h = setup(t)
    h.game.handlers['world.stacks'] = () => ({ where: 'container', slots: 27, stacks: [{ id: 'minecraft:iron_sword', meta: 0, count: 1, name: 'Iron Sword', slot: 3, customName: '§dKusanagi-no-Tsurugi', attackDamage: 6, enchantDamage: 6.25, data: { display: { Name: '§dKusanagi-no-Tsurugi' }, ench: [{ id: 16, lvl: 5, name: 'Sharpness V' }] } }] })
    const read = await h.run('inspect_item', { at, slots: [3] })
    assert.match(read.content, /slot 3: 1× minecraft:iron_sword "Iron Sword" named "Kusanagi-no-Tsurugi" \[\+6 attack damage, \+6\.25 from enchantments\]:/)
    assert.match(read.content, /ench: \[\{"id":16,"lvl":5,"name":"Sharpness V"\}\]/)
  })

  it('Reads its own inventory and what a player holds; an old body says so', async (t) => {
    const h = setup(t)
    const old = await h.run('inspect_item', {})
    assert.equal(old.isError, true)
    assert.match(old.content, /too old to read the data of single stacks/)
    h.game.handlers['world.stacks'] = (p) => {
      if (p.player === 'Nobody') throw new BridgeError('not_found', 'no player named Nobody is online')
      if (p.player) return { where: 'held', stacks: [{ ...SWORD, slot: 0, data: DATA }] }
      return Array.isArray(p.slots) ? { where: 'inventory', slots: 36, stacks: [{ ...SWORD, slot: 4, data: DATA }] } : { where: 'inventory', slots: 36, stacks: [{ ...SWORD, slot: 4, dataChars: 61 }] }
    }
    assert.match((await h.run('inspect_item', {})).content, /Stacks in your inventory that carry data of their own \(give "slots" to read it\):\n- slot 4:/)
    assert.match((await h.run('inspect_item', { slots: [4] })).content, /In your inventory:\nslot 4: [^\n]*:\n {2}InfiTool: /)
    assert.deepEqual(h.game.calls.at(-1), { method: 'world.stacks', params: { bot: 'Alu', slots: [4] } })
    assert.match((await h.run('inspect_item', { player: 'Steve' })).content, /In Steve's hand:\nslot 0: [^\n]*:\n {2}InfiTool: /)
    const none = await h.run('inspect_item', { player: 'Nobody' })
    assert.equal(none.isError, true)
    assert.match(none.content, /no player named Nobody is online/)
  })
})

describe('inspect_entity', () => {
  const STANDING = { dim: 0, pos: { x: 12.5, y: 64, z: 3.5 }, block: { x: 12, y: 64, z: 3 }, facing: 'north' }
  const HELD = { id: 'minecraft:iron_sword', meta: 0, count: 1, name: 'Iron Sword', customName: '§dKusanagi-no-Tsurugi', attackDamage: 6, enchantDamage: 3.75, data: true }
  const HELMET = { id: 'minecraft:iron_helmet', meta: 0, count: 1, name: 'Iron Helmet', place: 'head', armorPoints: 2 }

  it('For a player it adds what they hold and wear to where they stand and what they point at; a body too old to say gives neither line', async (t) => {
    const h = setup(t)
    let view: Record<string, unknown> = { ...STANDING, held: HELD, armor: [HELMET] }
    h.game.handlers['world.player'] = () => ({ name: 'Steve', isBot: false, ...view })
    assert.deepEqual((await h.run('inspect_entity', { player: 'Steve' })).content.split('\n'), [
      'Steve is in overworld (dim 0) at (12,64,3), facing north.',
      'Crosshair on nothing within reach of sight.',
      'Holding: minecraft:iron_sword "Iron Sword" named "Kusanagi-no-Tsurugi" (+6 attack damage, +3.75 from enchantments, carries data).',
      'Wearing: head: minecraft:iron_helmet "Iron Helmet" (2 armor).',
    ])
    assert.deepEqual(h.game.calls.at(-1), { method: 'world.player', params: { name: 'Steve' } })
    // Empty hands and no armor are said, not left out
    view = { ...STANDING, held: null, armor: [] }
    assert.deepEqual((await h.run('inspect_entity', { player: 'Steve' })).content.split('\n').slice(2), ['Holding: nothing.', 'Wearing no armor.'])
    // An old body reports neither field: nothing is said about either
    view = { ...STANDING }
    const old = (await h.run('inspect_entity', { player: 'Steve' })).content
    assert.deepEqual(old.split('\n'), ['Steve is in overworld (dim 0) at (12,64,3), facing north.', 'Crosshair on nothing within reach of sight.'])
    assert.doesNotMatch(old, /Holding|Wearing/)
  })

  it('Armor a player wears that others do not see as it is: a hidden piece says so, one drawn as a cosmetic piece says which, and a cosmetic piece where nothing is worn is not counted as worn', async (t) => {
    const h = setup(t)
    const CAP = { id: 'minecraft:leather_helmet', meta: 0, count: 1, name: 'Leather Cap' }
    const PLATE = { id: 'minecraft:iron_chestplate', meta: 0, count: 1, name: 'Iron Chestplate', place: 'chest', armorPoints: 6 }
    let view: Record<string, unknown> = { ...STANDING, held: null, armor: [{ ...PLATE, hidden: true }, { ...HELMET, shownAs: CAP }] }
    h.game.handlers['world.player'] = () => ({ name: 'Steve', isBot: false, ...view })
    assert.equal(
      (await h.run('inspect_entity', { player: 'Steve' })).content.split('\n').at(-1),
      'Wearing: chest: minecraft:iron_chestplate "Iron Chestplate" (6 armor, hidden); head: minecraft:iron_helmet "Iron Helmet" (2 armor, shown as "Leather Cap").',
    )
    // Nothing worn on the head, a cosmetic piece drawn there; one without a name goes by its id
    view = { ...STANDING, held: null, armor: [], armorShown: [{ ...CAP, place: 'head' }, { id: 'mod:boots', meta: 2, count: 1, place: 'feet' }] }
    assert.equal((await h.run('inspect_entity', { player: 'Steve' })).content.split('\n').at(-1), 'Wearing: head: nothing, shown as "Leather Cap"; feet: nothing, shown as mod:boots/2.')
    // The same for a player among the entities, who is listed with only what is there
    h.game.handlers['world.entity'] = () => ({ uuid: 'u2', dim: 0, type: 'player', kind: 'Player', name: 'Steve', pos: { x: 4.5, y: 64, z: -2.5 }, armorShown: [{ ...CAP, place: 'head' }] })
    assert.deepEqual((await h.run('inspect_entity', { entity: { uuid: 'u2', dim: 0 } })).content.split('\n').slice(1), ['Holding: nothing.', 'Wearing: head: nothing, shown as "Leather Cap".'])
  })

  it('For a creature from list_entities it tells what it is, where, and what it holds; one of player and entity is given; get_player_position is still its name for a player', async (t) => {
    const h = setup(t)
    h.game.handlers['world.entity'] = () => ({ uuid: 'u1', dim: 0, type: 'mob', kind: 'Zombie', name: 'Zombie', pos: { x: 4.5, y: 64, z: -2.5 }, held: HELD })
    const zombie = await h.run('inspect_entity', { entity: { uuid: 'u1', dim: 0 } })
    assert.notEqual(zombie.isError, true)
    assert.deepEqual(zombie.content.split('\n'), [
      'mob Zombie in overworld (dim 0) at (4,64,-3).',
      'Holding: minecraft:iron_sword "Iron Sword" named "Kusanagi-no-Tsurugi" (+6 attack damage, +3.75 from enchantments, carries data).',
      'Wearing no armor.',
    ])
    assert.deepEqual(h.game.calls.at(-1), { method: 'world.entity', params: { uuid: 'u1', dim: 0 } })
    // Both, or neither: it asks for one of them and the body isn't asked
    const asked = h.game.calls.length
    for (const input of [{}, { player: 'Steve', entity: { uuid: 'u1', dim: 0 } }]) {
      const res = await h.run('inspect_entity', input)
      assert.deepEqual([res.isError, res.content], [true, 'Give "player" (a name) or "entity" (uuid and dim from list_entities), one of them.'])
    }
    assert.equal(h.game.calls.length, asked)
    // The old name gives the same text for a player
    h.game.handlers['world.player'] = () => ({ name: 'Steve', isBot: false, ...STANDING, held: HELD, armor: [HELMET] })
    const now = await h.run('inspect_entity', { player: 'Steve' })
    const former = await h.run('get_player_position', { player: 'Steve' })
    assert.match(now.content, /^Steve is in overworld \(dim 0\) at \(12,64,3\), facing north\.\n[\s\S]*\nWearing: head: /)
    assert.deepEqual([former.isError, former.content], [now.isError, now.content])
  })
})

describe('trace_network: a cable, pipe or conduit followed along its real joins', () => {
  it('says how large the network is, what it is joined to and where two pieces side by side are not joined; inspect_block names the joined sides of one piece', async (t) => {
    const s = await setup(t)
    s.game.handlers['world.wiring'] = (p) => ({
      x: p.x, y: p.y, z: p.z, piece: true,
      networks: [{
        kind: 'GregTech cable', pieces: 12, whole: true, names: [{ name: '1x Tin Cable', count: 12 }],
        min: { x: 0, y: 64, z: 0 }, max: { x: 11, y: 64, z: 0 }, branches: 0,
        ends: [{ x: -1, y: 64, z: 0, name: 'Basic Steam Turbine', face: 'east' }],
        notJoined: [{ a: { x: 11, y: 64, z: 0 }, b: { x: 12, y: 64, z: 0 }, side: 'east', reachedAnotherWay: false }],
        loose: [{ x: 5, y: 64, z: 0, side: 'up' }, { x: 6, y: 64, z: 0, side: 'down', next: 'Dirt' }],
        deadEnds: [{ x: 11, y: 64, z: 0 }],
      }],
    })
    const traced = await s.run('trace_network', { x: 3, y: 64, z: 0 })
    assert.deepEqual(s.game.callsOf('world.wiring').at(-1), { bot: 'Alu', x: 3, y: 64, z: 0 })
    assert.match(traced.content, /^GregTech cable: 12 piece\(s\) joined together \(12× 1x Tin Cable\), from \(0,64,0\) to \(11,64,0\), 0 branch point\(s\)\.\nJoined to: Basic Steam Turbine at \(-1,64,0\) \(entered on its east face\)\nSide by side but NOT joined \(a = the first, b = the second\): \(11,64,0\) and \(12,64,0\) \(east of the first\)\nOpened toward nothing that takes a join \(a loose end left on that side\): \(5,64,0\) up; \(6,64,0\) down \(onto Dirt\)\nEnds joined to nothing: \(11,64,0\)$/)

    s.game.handlers['world.wiring'] = (p) => ({ x: p.x, y: p.y, z: p.z, piece: false })
    const not = await s.run('trace_network', { x: 3, y: 70, z: 0 })
    assert.equal(not.isError, true)
    assert.match(not.content, /is not a cable, pipe or conduit of a kind this reads/)

    s.game.handlers['world.block'] = () => ({
      id: 'EnderIO:blockConduitBundle', meta: 0, name: 'Conduit Bundle', air: false, solid: true, hardness: 1.5, tileEntity: true, inventory: false,
      wiring: [{ kind: 'EnderIO item conduit', name: 'Item Conduit', joined: ['west', 'up'], notes: { up: 'mode input' } }],
    })
    const block = await s.run('inspect_block', { x: 3, y: 64, z: 0 })
    assert.match(block.content, /\nItem Conduit \(EnderIO item conduit\): joined west, up \(mode input\)$/)
  })
})

describe('what the body says about itself and about being stopped', () => {
  it('get_status lists the effects on the bot and how fast it walks when that is not the usual speed', async (t) => {
    const s = await setup(t)
    s.game.handlers['bot.status'] = () => ({
      name: 'Alu', online: true, dim: 0, pos: { x: 0.5, y: 64, z: 0.5 }, block: { x: 0, y: 64, z: 0 }, onGround: true, health: 2, maxHealth: 20, food: 20,
      effects: [{ name: 'Slowness', level: 2, seconds: 45 }], walkSpeed: 0.7, inventory: [], task: null, queue: [],
    })
    const status = await s.run('get_status', {})
    assert.match(status.content, /\nEffects: Slowness 2 \(45 s left\); you walk at 70% of a player's usual speed\n/)
  })

  it('get_status says how fast the bot walks at the usual speed too', async (t) => {
    const s = await setup(t)
    s.game.handlers['bot.status'] = () => ({
      name: 'Alu', online: true, dim: 0, pos: { x: 0.5, y: 64, z: 0.5 }, block: { x: 0, y: 64, z: 0 }, onGround: true, health: 20, maxHealth: 20, food: 20,
      walkSpeed: 1, inventory: [], task: null, queue: [],
    })
    const status = await s.run('get_status', {})
    assert.match(status.content, /\nEffects: none; you walk at 100% of a player's usual speed\n/)
  })

  it('a hold says what the body ended against: a block beside it, one above its head, the edge of the floor while sneaking', () => {
    const base = { held: 40, stopped: 'ticks', pos: { x: 3.7, y: 64, z: 0.5 }, onGround: true, motion: { x: 0, y: 0, z: 0 } }
    const where = (more: Record<string, unknown>): string => holdResultLines({ ...base, ...more }, { sneak: true, toward: { x: 9, z: 0 } })[1]!
    assert.match(where({ atEdge: true }), /^now at \(3\.7, 64, 0\.5\): on the ground.*, stopped where the floor ends ahead \(the game keeps a sneaking player from stepping off\)$/)
    assert.match(where({ headAgainst: { x: 3, y: 66, z: 0, id: 'minecraft:stone' } }), /, head against minecraft:stone at \(3,66,0\)$/)
    assert.match(
      where({ pushing: { x: 4, y: 64, z: 0, id: 'minecraft:fence' }, headAgainst: { x: 3, y: 66, z: 0, id: 'minecraft:stone' } }),
      /, pressed against minecraft:fence at \(4,64,0\), head against minecraft:stone at \(3,66,0\)$/,
    )
    assert.doesNotMatch(where({}), /head against|floor ends/)
  })
})
