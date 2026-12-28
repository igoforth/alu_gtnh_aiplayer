// Which tools the model of each line gets, whether those not in the list (library functions, old names that were
// merged, the picture tools when it can't see images) can still be used,
// and what is said when something of the other line is called by name.
// The entry is the agent: the talk line is woken by what people say, the work line by a job handed over → it receives
// the tool list → calls tools (or writes a program that does) → sees the results.
// The game is a fake server that answers by method name, the model a fake one that answers by script, and the sandbox
// for programs is real.
//
// The principle: moving something out of the list doesn't take the ability away. The model still has to know that it
// exists (the index after run_program's description),
// can still use it in one step (await tool(name, arguments) in a program), and calling it directly out of old habit
// still runs. That holds for the work line. The talk line has no programs and only the lookups it answers with in one
// call: everything else that looks things up is a helper's, which it reaches with ask, and calling one of those by
// name tells it so.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it as base } from 'vitest'
import type { AgentSettings } from '../src/agent/agent.ts'
import { DesignWorkspace } from '../src/design/index.ts'
import { ALL_TOOLS, FIND_TOOLS, LIBRARY_INDEX_HEAD, LIBRARY_TOOLS, LINE_TOOLS, USE_TOOL, modelToolSpecs } from '../src/tools/index.ts'
import type { LineName } from '../src/tools/index.ts'
import { arr, bool, int, must, obj, pos, str, validate } from '../src/tools/schema.ts'
import { DEFAULT_MANUALS_DIR, chat, lineCalls, makeAgent, modelCalls, taskEnded, told } from './agent-harness.ts'
import type { AgentHarness } from './agent-harness.ts'
import { writeRecipeFixture } from './fixture-recipes.ts'
import { encodePng, openPackData, tmpDir, waitFor, worldBlocksAnswer } from './helpers.ts'
import { readBlueprintAnswer } from './mock-bridge.ts'
import type { MockBlueprint } from './mock-bridge.ts'
import { fails, ok } from './tool-harness.ts'

const it = base.extend('h', () => setup())

const PLATE = { id: 'gregtech:gt.metaitem.01', meta: 17305 }
const CHEST = { x: 5, y: 64, z: 5 }
const BARREL = { x: 9, y: 64, z: 9 }

function setup(opts: { vision?: boolean; settings?: Partial<AgentSettings> } = {}): AgentHarness & { design: DesignWorkspace } {
  const tmp = tmpDir()
  // Local packdata: a small recipe book (needed for looking up uses); no quest book, so the server is asked
  const packdataDir = path.join(tmp.dir, 'packdata')
  writeRecipeFixture(packdataDir)
  const packdata = openPackData(packdataDir, () => {})
  const design = new DesignWorkspace({ dataDir: tmp.dir, packdata })
  const h = makeAgent({ dir: tmp.dir, design, packdata, ...(opts.vision !== undefined ? { vision: opts.vision } : {}), ...(opts.settings ? { settings: opts.settings } : {}) })
  // A chest with 64 steel ingots
  h.game.handlers['world.containers'] = () => ({ containers: [{ ...CHEST, id: 'minecraft:chest', name: 'Chest', slots: 27, usedSlots: 1, items: [{ id: 'gregtech:gt.metaitem.01', meta: 11305, count: 64, name: 'Steel Ingot' }] }], total: 1, offset: 0 })
  // A drawer controller that manages two compartments
  h.game.handlers['world.drawers'] = () => ({
    controller: { x: 1, y: 64, z: 1 },
    drawers: 2,
    slotsTotal: 4,
    slotsUsed: 2,
    slots: [
      { x: 2, y: 64, z: 1, slot: 0, id: 'minecraft:coal', meta: 0, name: 'Coal', count: 40, room: 2008 },
      { x: 3, y: 64, z: 1, slot: 1, id: 'gregtech:gt.metaitem.01', meta: 11305, name: 'Steel Ingot', count: 7, room: 2041 },
    ],
    total: 2,
    offset: 0,
  })
  h.game.handlers['bot.probe'] = () => ({ id: 'minecraft:stone', meta: 0, name: 'Stone', solid: true, hardness: 1.5, canDig: true, digTicks: 12, toolSlot: 0, inReach: true, candidates: [{ slot: 0, item: 'TConstruct:pickaxe', harvest: true, ticks: 12 }] })
  h.game.handlers['blueprint.check'] = (p) => ({ name: p.name, origin: { x: p.x, y: p.y, z: p.z }, cells: 10, done: 4, toPlace: 6, byHand: 0, blocked: 0, extra: 0, materials: [{ id: 'minecraft:planks', meta: 0, name: 'Oak Wood Planks', need: 6, have: 2 }] })
  h.game.handlers['quest.lines'] = () => ({ quests: 9, lines: [{ name: 'Steam', quests: 9, complete: 3, available: 2 }] })
  h.game.handlers['blueprint.list'] = () => ({ folder: 'config/aiplayer/schematics', blueprints: [{ name: 'cabin', size: { x: 4, y: 3, z: 4 }, blocks: 41 }] })
  return Object.assign(h, { design })
}

/**
 * The model runs a program with run_program; returns the value it returned (JSON). When the program fails, the test
 * fails with its error.
 */
async function program(h: AgentHarness, code: string): Promise<any> {
  const res = await ok(modelCalls(h, 'run_program', { code }))
  const returned = /^Returned: (.*)$/ms.exec(res)
  assert.ok(returned, res)
  return JSON.parse(returned[1]!)
}

/** The tool list sent to this line's model this time. */
async function offered(h: AgentHarness, line: LineName = 'work'): Promise<{ name: string; description: string; inputSchema: { properties: Record<string, unknown> } }[]> {
  const llm = line === 'talk' ? h.talk : h.llm
  const before = llm.requests.length
  // As for a model API that is sent the deferred definitions too, so that they can be read here
  llm.loadsFoundTools = true
  h.agent.handleEvent(line === 'talk' ? chat('Steve', 'Alu are you there') : told('Take a look'))
  await waitFor('the model was asked', () => llm.requests.length > before)
  await h.agent.whenIdle()
  // Everything the line has: the tools in its list (without find_tools and use_tool) and the ones it finds by searching
  const req = llm.requests[before]!
  return [...req.tools.filter((tool) => tool.name !== FIND_TOOLS && tool.name !== USE_TOOL), ...(req.deferredTools ?? [])] as never
}

// Tools that only look things up: the work line has them all. view_area and view_image only for models that can see
// images.
const LOOKUPS = [
  'get_status', 'look_around', 'scan_area', 'view_area', 'inspect_block', 'trace_network', 'inspect_item', 'find_blocks', 'list_containers', 'inspect_entity',
  'list_designs', 'view_image', 'view_draft',
  'find_item', 'find_recipes', 'find_in_containers', 'list_offers', 'list_orders', 'find_machines', 'find_quests', 'get_quest', 'read_guide', 'task_status',
]
// The lookups the talk line keeps: where the body is and what is around it, where a player is, what an item is called
// and where the stock of it lies, the body's tasks, the chat and the log. The rest it puts to ask.
const TALK_LOOKUPS = ['get_status', 'look_around', 'inspect_entity', 'find_item', 'find_in_containers', 'task_status', 'recent_chat', 'read_log']
// Those that record: memory, reminders, base methods, manuals, feedback book. Both lines have them (a reminder wakes
// the line that set it; base methods the owner teaches in chat can be recorded by the talk line directly).
const NOTES = ['remember', 'forget', 'set_reminder', 'watch', 'base_methods', 'set_base_method', 'todo', 'list_manuals', 'read_manual', 'write_manual', 'report_problem']
// Those that move the body or change things in the game: only the work line has them.
const ACTING = [
  'go_to', 'go_to_player', 'follow_player', 'go_home', 'run_command',
  'flatten_area', 'clear_area', 'fill_area', 'dig_blocks', 'place_blocks', 'build_blueprint',
  'start_routine', 'routine_status', 'stop_routine', 'publish_draft', 'delete_draft',
  'deposit_items', 'withdraw_items', 'order_items', 'cancel_order', 'collect_items', 'give_items', 'use_item', 'attack', 'open_screen', 'click_slot', 'use_control', 'close_screen',
  'press_key', 'hold_keys', 'computer_shell', 'computer_edit', 'computer_screen', 'quest_book',
  'craft_item', 'process_items', 'cancel_task',
]
// All tools a model that can see images gets. One that can't has two fewer: view_area and view_image.
const WORK_TOOLS_WITH_VISION = ['report', ...LOOKUPS, 'run_program', 'start_helper', 'helper_status', ...ACTING, ...NOTES]
// The talk line's list is the same whether or not its model can see images: none of its tools gives a picture.
const TALK_TOOLS_LISTED = ['say', 'whisper', 'share_waypoint', 'tell_work_line', 'work_line_status', 'stop_work', 'ask', 'helper_status', ...TALK_LOOKUPS, ...NOTES]
const LIBRARY = ['recent_chat', 'read_log', 'list_stock', 'list_drawers', 'list_entities', 'list_quest_lines', 'probe_block', 'check_blueprint', 'read_blueprint', 'haul_items', 'read_blocks', 'find_structure', 'check_structure', 'total_materials', 'planner']
const OLD_NAMES = ['get_player_position', 'list_blueprints', 'list_drafts', 'list_images', 'set_home', 'list_homes', 'join_team']

describe('the list of tools the model gets', () => {
  it("The talk line directly calls a name that moves the body (tool, library function, old name): it isn't run, and it is told truthfully that this belongs to the work line and to pass it on with tell_work_line", async ({ h }) => {
    const haul = { from: CHEST, to: BARREL, items: [{ id: 'minecraft:coal', count: 64 }] }
    const tried: [string, unknown][] = [
      ['go_to', { x: 1, y: 64, z: 1 }],
      ['dig_blocks', { blocks: [{ x: 1, y: 64, z: 1 }] }],
      ['craft_item', { recipe: 'r1' }],
      ['run_command', { command: 'sethome base' }],
      ['start_routine', { code: `await tool('go_to', { x: 1, y: 64, z: 1 })` }],
      ['click_slot', { slot: 0 }],
      ['publish_draft', { name: 'hut' }],
      ['cancel_task', {}],
      ['haul_items', haul],
      ['set_home', { name: 'base' }],
    ]
    for (const [name, input] of tried) {
      const res = await lineCalls(h, 'talk', name, input)
      assert.deepEqual([res.isError, res.content], [true, `Not done: "${name}" acts with the body, and only the work line does that: hand it over with tell_work_line (the work line has ${name}).`], name)
    }
    // The body did nothing at all: no task, no command, no GUI action
    for (const method of ['task.start', 'task.cancel', 'bot.command', 'screen.click', 'blueprint.put']) assert.deepEqual(h.game.callsOf(method), [], method)
    // The work line calling those of the talk line is told in the same way that they aren't its own
    assert.equal(await fails(lineCalls(h, 'work', 'tell_work_line', { text: 'Dig some dirt' })), `Not done: "tell_work_line" is the talk line's tool; to tell the talk line something, use report.`)
  })

  it("The talk line directly calls a lookup it does not have, a program or start_helper (tool, library function, old name): it isn't run, and it is told truthfully that this is a helper's and to put the question to ask; the lookups in its own list run as usual", async ({ h }) => {
    const tried: [string, unknown][] = [
      ['find_recipes', { query: `${PLATE.id}/${PLATE.meta}` }],
      ['get_quest', { id: 'q1' }],
      ['read_guide', { query: 'steam' }],
      ['scan_area', { x1: 0, y1: 64, z1: 0, x2: 2, y2: 64, z2: 2 }],
      ['list_containers', {}],
      ['list_designs', {}],
      ['view_draft', { name: 'hut' }],
      ['run_program', { code: `return (await tool('get_status', {})).ok` }],
      ['list_stock', {}],
      ['total_materials', { items: [{ id: 'minecraft:coal', count: 1 }] }],
      ['list_blueprints', {}],
    ]
    for (const [name, input] of tried) {
      assert.equal(await fails(lineCalls(h, 'talk', name, input)), `Not done: "${name}" is a helper's tool, not the talk line's. Put what you want to know to ask: a helper looks it up with ${name}.`)
    }
    const sending = await lineCalls(h, 'talk', 'start_helper', { task: 'Look up how steel plates are made' })
    assert.deepEqual([sending.isError, sending.content], [true, "Not done: the talk line's way to a helper is ask."])
    // Nothing was looked up, no program ran and nobody was sent
    for (const method of ['world.containers', 'world.scan', 'blueprint.list']) assert.deepEqual(h.game.callsOf(method), [], method)
    assert.deepEqual([h.runLogs.list().length, h.agent.helperOverview().running.length, h.helperStore.state().nextId], [0, 0, 1])
    // Its own lookups run
    for (const [name, input] of [['get_status', {}], ['find_item', { query: 'steel' }], ['recent_chat', {}], ['read_log', { minutes: 10 }]] as const) {
      assert.equal((await lineCalls(h, 'talk', name, input)).isError, false, name)
    }
    // The work line calling ask is told which way to a helper is its own
    const mine = await lineCalls(h, 'work', 'ask', { question: 'How are steel plates made?' })
    assert.deepEqual([mine.isError, mine.content], [true, `Not done: "ask" is the talk line's; start_helper sends a helper.`])
  })

  it("A work-line model that can see pictures has all three tools for pictures; one that can't has neither view_area nor view_image, and view_draft stays with only the parameters that give text; the talk line has none of the three either way", async () => {
    const seeing = await offered(setup({ vision: true }), 'work')
    assert.deepEqual(seeing.map((tool) => tool.name).sort(), [...WORK_TOOLS_WITH_VISION].sort())
    assert.deepEqual(Object.keys(seeing.find((tool) => tool.name === 'view_draft')!.inputSchema.properties), ['name', 'blueprint', 'along', 'x1', 'x2', 'y1', 'y2', 'z1', 'z2', 'program', 'picture', 'from', 'layer'])

    const blind = await offered(setup({ vision: false }), 'work')
    assert.deepEqual(blind.map((tool) => tool.name).sort(), WORK_TOOLS_WITH_VISION.filter((name) => name !== 'view_area' && name !== 'view_image').sort())
    const draft = blind.find((tool) => tool.name === 'view_draft')!
    assert.deepEqual(Object.keys(draft.inputSchema.properties), ['name', 'blueprint', 'along', 'x1', 'x2', 'y1', 'y2', 'z1', 'z2', 'program'])
    assert.doesNotMatch(draft.description, /picture/i)

    for (const vision of [true, false]) {
      const talk = (await offered(setup({ vision }), 'talk')).map((tool) => tool.name)
      assert.deepEqual([...talk].sort(), [...TALK_TOOLS_LISTED].sort())
      for (const name of ['view_area', 'view_image', 'view_draft']) assert.equal(talk.includes(name), false, name)
    }
  })

  it("Library functions and the old names that were merged aren't in the work line's list; the description of run_program ends with the index of library functions, one line each, no longer than 2550 characters in all; the description of start_routine points there. The talk line has no run_program and no index: of the library it lists recent_chat and read_log as tools of its own", async () => {
    for (const vision of [true, false]) {
      const tools = await offered(setup({ vision }), 'work')
      const names = tools.map((tool) => tool.name)
      for (const name of [...LIBRARY, ...OLD_NAMES]) assert.equal(names.includes(name), false, name)
      const run = tools.find((tool) => tool.name === 'run_program')!.description
      const start = run.indexOf(`\n${LIBRARY_INDEX_HEAD}`)
      assert.ok(start >= 0, 'run_program must include the library index')
      const index = run.slice(start + 1)
      // The limit went from 2000 to 2200: one more line for read_log (about 200 characters), which is how it gets
      // back to the original records once history compaction has replaced earlier turns with a summary
      // The limit went from 2200 to 2400: the line for total_materials grew by about 120 characters, as it now
      // expands the whole tree by the base methods and subtracts stock, and its result also has what isn't decided,
      // what is missing and the list of jobs
      // f30 list_entities adds 140 characters; work without images is really 2483, with the full identity and the
      // way to look closely kept in the library index.
      assert.ok(index.length <= 2550, `the index is ${index.length} characters`)
      const lines = index.split('\n')
      assert.equal(lines[0], LIBRARY_INDEX_HEAD)
      // When it can't see images, view_area and view_image, which aren't in the list, are in the index as well: the
      // text they give can still be had
      const listed = vision ? LIBRARY : [...LIBRARY, 'view_area', 'view_image']
      assert.deepEqual(lines.slice(1).map((entry) => /^- (\w+) \{[^}]*\}: .+ -> .+$/.exec(entry)?.[1]), listed)
      assert.match(tools.find((tool) => tool.name === 'start_routine')!.description, /The library functions listed under run_program can be called here too\./)

      const talk = await offered(setup({ vision }), 'talk')
      const talkNames = talk.map((tool) => tool.name)
      assert.deepEqual([...LIBRARY, ...OLD_NAMES, 'run_program'].filter((name) => talkNames.includes(name)), ['recent_chat', 'read_log'])
      assert.ok(talk.every((tool) => !tool.description.includes(LIBRARY_INDEX_HEAD)))
    }
  })

  it("The parameter schema sent to it has no keys that don't help in calling it right (additionalProperties, minLength:1, an empty required), and the checks are as before: empty strings and missing required fields are still caught and explained", async ({ h }) => {
    const sent = JSON.stringify(await offered(h))
    for (const key of ['"additionalProperties"', '"minLength"', '"required":[]']) assert.equal(sent.includes(key), false, key)
    // Ranges, required fields and enums, "needed to call it correctly", are still there
    const fill = (await offered(h)).find((tool) => tool.name === 'fill_area')!.inputSchema as unknown as { required: string[]; properties: Record<string, Record<string, unknown>> }
    assert.deepEqual(fill.required, ['x1', 'y1', 'z1', 'x2', 'y2', 'z2', 'item'])
    assert.deepEqual([fill.properties.y1, fill.properties.shape!.enum], [{ type: 'integer', minimum: 0, maximum: 255 }, ['solid', 'hollow', 'walls']])
    // fill_area is found by searching, so its error comes with what it takes; withdraw_items is in the list
    await fails(modelCalls(h, 'fill_area', { x1: 0, y1: 64, z1: 0, x2: 1, y2: 64, z2: 1, item: '' }), /^Invalid arguments for fill_area: item must not be empty\nfill_area's input schema: \{"type":"object","properties":\{"x1":/)
    assert.equal(await fails(modelCalls(h, 'withdraw_items', { container: { x: 1, y: 64 }, items: [{ count: 3 }] })), 'Invalid arguments for withdraw_items: container.z is required; items[0].id is required')
    assert.equal(h.game.callsOf('task.start').length, 0)
  })

  it('An object, array, number or boolean written as a string where the schema takes no string is read as what it stands for, at any depth; the tool runs with that and the log shows it; a string where a string is taken stays one, and one that does not parse gets the ordinary error', async ({ h }) => {
    h.game.handlers['world.stock'] = (p) => ({ containersLookedInto: 1, items: (p.items as { id: string }[]).map((q) => ({ ...q, total: 0, places: [] })) })
    // The two calls seen on the live server
    const found = await modelCalls(h, 'find_in_containers', { items: '["IC2:itemCellEmpty"]', radius: '32' })
    const plain = await modelCalls(h, 'find_in_containers', { items: ['IC2:itemCellEmpty'], radius: 32 })
    assert.deepEqual([found.isError, found.content], [false, plain.content])
    const [asString, asArray] = h.game.callsOf('world.stock')
    assert.deepEqual(asString, asArray)
    assert.deepEqual((asString as { items: unknown }).items, [{ id: 'IC2:itemCellEmpty', meta: 0 }])
    const listed = await modelCalls(h, 'list_containers', { at: '{"x":190,"y":58,"z":-619}', radius: '0' })
    assert.doesNotMatch(listed.content, /^Invalid arguments/)
    // What the log and the panel show is the call that ran
    const logged = h.log.recent().filter((e) => e.kind === 'tool_call').map((e) => [e.who, e.text])
    assert.deepEqual(logged[0], ['find_in_containers', '{"items":["IC2:itemCellEmpty"],"radius":32}'])
    assert.deepEqual(logged[2], ['list_containers', '{"at":{"x":190,"y":58,"z":-619},"radius":0}'])
    // Through use_tool: the inner input as a string, and strings inside it
    const through = await modelCalls(h, USE_TOOL, { name: 'find_in_containers', input: '{"items":"[\\"IC2:itemCellEmpty\\"]","radius":32}' })
    assert.deepEqual([through.isError, through.content], [false, plain.content])
    assert.deepEqual(h.log.recent().filter((e) => e.kind === 'tool_call').at(-1)!.text, '{"items":["IC2:itemCellEmpty"],"radius":32}')
    // A string that does not stand for an array: the ordinary error
    const bad = await modelCalls(h, 'find_in_containers', { items: 'IC2:itemCellEmpty' })
    assert.deepEqual([bad.isError, bad.content.split('\n')[0]], [true, 'Invalid arguments for find_in_containers: items must be an array'])
    const wrongKind = await modelCalls(h, 'find_in_containers', { items: '{"id":"IC2:itemCellEmpty"}' })
    assert.equal(wrongKind.content.split('\n')[0], 'Invalid arguments for find_in_containers: items must be an array')

    const schema = obj({
      where: obj({ at: must(pos()), sides: arr(undefined, str()), deep: bool() }),
      rows: arr(undefined, obj({ id: must(str()), count: int(), spots: arr(undefined, pos()) })),
      note: str(),
      payload: { type: 'object', properties: {}, additionalProperties: true },
    })
    const nested = validate(schema, {
      where: '{"at":"{\\"x\\":\\"1\\",\\"y\\":2,\\"z\\":3}","sides":"[\\"up\\"]","deep":"true"}',
      rows: ['{"id":"a","count":"4","spots":"[{\\"x\\":1,\\"y\\":2,\\"z\\":3}]"}', { id: 'b', spots: ['{"x":4,"y":5,"z":6}'] }],
      // Strings where a string is taken: JSON text, a number and a boolean stay as written
      note: '{"x":1}',
      payload: '{"note":"[1,2]","n":"7"}',
    })
    assert.deepEqual(nested, {
      ok: true,
      value: {
        where: { at: { x: 1, y: 2, z: 3 }, sides: ['up'], deep: true },
        rows: [{ id: 'a', count: 4, spots: [{ x: 1, y: 2, z: 3 }] }, { id: 'b', spots: [{ x: 4, y: 5, z: 6 }] }],
        note: '{"x":1}',
        payload: { note: '[1,2]', n: '7' },
      },
    })
    assert.deepEqual(validate(obj({ name: str(), tags: arr(undefined, str()) }), { name: '12', tags: ['[1]', 'true', '3'] }), { ok: true, value: { name: '12', tags: ['[1]', 'true', '3'] } })
    // The whole input as a string
    assert.deepEqual(validate(pos(), '{"x":1,"y":"2","z":3}'), { ok: true, value: { x: 1, y: 2, z: 3 } })
    assert.deepEqual(validate(schema, { where: '{"at":{"x":1,"y":2}', rows: '[1,' }), { ok: false, errors: ['where must be an object', 'rows must be an array'] })
    assert.deepEqual(validate(schema, { where: '[1]', rows: '{}' }), { ok: false, errors: ['where must be an object', 'rows must be an array'] })
    assert.deepEqual(validate(pos(), { x: '1.5', y: 'two', z: '' }), { ok: false, errors: ['x must be an integer', 'y must be a number', 'z must be a number'] })
    assert.deepEqual(validate(obj({ on: bool() }), { on: 'yes' }), { ok: false, errors: ['on must be true or false'] })
  })

  it('Every name the manuals teach it to call in a program can really be called', () => {
    const callable = new Set([...WORK_TOOLS_WITH_VISION, ...LIBRARY, ...OLD_NAMES])
    for (const file of fs.readdirSync(DEFAULT_MANUALS_DIR)) {
      const text = fs.readFileSync(path.join(DEFAULT_MANUALS_DIR, file), 'utf8')
      for (const call of text.matchAll(/\btool\(\s*["']([a-z_]+)["']/g)) assert.ok(callable.has(call[1]!), `${file} calls tool("${call[1]}"), which does not exist`)
    }
  })

  // Every tool's description and parameter schema is sent to the model each turn. Before adding a tool, think: what
  // general abilities (walking, digging and placing, using items, opening GUIs and clicking slots,
  // storing and retrieving, writing programs) plus the model's own mind can do isn't made into a dedicated tool;
  // "look something up, work something out" becomes a library function (which takes only a line in the index).
  // When one really is needed, raise the limit deliberately. What is measured is what is sent to the model
  // (modelToolSpecs): descriptions plus slimmed parameter schemas.
  // Each line has a list and a limit of its own:
  //   Work line: the limit of the single agent before there were two lines was 46,600 (46,085 in fact after the
  //   fourth batch: covers, fluids, all data of a block). With two lines it was 45,753 in fact:
  //           say, whisper and set_reminder gone (-1,233), report (+763) and a line for recent_chat in the library
  //           index (+138) added. The limit stayed.
  //           After the fifth batch (controls a GUI has besides slots) about 46,900 in fact (report's description had
  //           grown by 109 since), and the limit went from 46,600 to 47,200 (+600): use_control added (+1,005,
  //           pressing and setting a GUI's own switches, options, tabs and fluid slots, without which a machine's
  //           auto output can't be turned on), and one more sentence in open_screen's description (+25).
  //           After the sixth batch 48,420 in fact, limit from 47,200 to 48,700 (+1,500): read_guide added (+1,328:
  //           the in-game guide that comes with the modpack, with its contents,
  //           search by words, the pages on an item, reading a page, four ways of asking in one tool), and a line for
  //           read_log in the library index (+190: looking through its own activity log).
  //   Talk line: 20,951 in fact (28 tools), less than half of the work line's; the limit leaves about 2%. It carries
  //   this list with every sentence it answers, so how fast it answers depends on it.
  //           The largest are those it uses to answer questions itself: run_program with the library index (2,7xx),
  //           find_in_containers, report_problem, find_recipes.
  //           After the sixth batch 22,479 in fact (29 tools), limit from 21,400 to 22,800 (+1,400): the same two,
  //           read_guide and the line for read_log.
  //   After item tooltips: work line 48,710 in fact, limit 48,700 → 49,000; talk line 22,769 in fact, limit 22,800 →
  //   23,000. Added to find_item (+290):
  //           with few items in the result it includes their tooltips (the lines a player sees when pointing at them)
  //           and guide pages, and the new parameter tip (finding items by words in their tooltips);
  //           the descriptions of name in find_machines and find_structure say that Chinese and English both work
  //           (some ten characters each).
  //   After "leave after loading" in processing: work line 49,032 in fact, limit 49,000 → 49,400 (+400). Added to
  //   process_items (+322): the description says that without leave
  //           the task keeps the body busy from putting materials in until the products are out and that with it it
  //           leaves after loading, plus the parameter leave. The talk line is unchanged.
  //   After the work line could set reminders too: work line 49,572 in fact, limit 49,400 → 50,000 (+600). Added: the
  //   one tool set_reminder (+540). After leaving a machine loaded,
  //           nothing calls it back to collect once this turn ends without other work, so it has to be able to set
  //           itself a time to be woken. Talk line 22,812 in fact, just half a sentence more in a description.
  //   After "base methods": each line has two more tools, base_methods (looking, about 750) and set_base_method
  //   (recording, changing, deleting, about 2,260: the parameters for all four kinds of entry are in this one),
  //           and the line for total_materials in the library index grew by about 120. Work line 52,580 in fact,
  //           limit 50,000 → 53,000; talk line 25,820 in fact, limit 23,000 → 26,200.
  //           The talk line has to be able to record directly what the owner teaches in chat, so both lines have
  //           them; as library functions the model couldn't see the parameters and would record wrongly.
  //   After "taken ready-made", "which way when the material is the same" and looking at as much as a whole base:
  //   work line 53,133 in fact, limit 53,000 → 53,600; talk line 26,373 in fact, limit 26,200 → 26,800.
  //           Added: set_base_method (about +500: the parameters ready, use, over and noTools and two sentences in
  //           the description), and the radius
  //           descriptions of find_in_containers and list_containers say that the maximum is 160 (a few dozen each).
  //   After the todo list: work line 54,386 in fact, limit 53,600 → 54,800; talk line 27,259 in fact, limit 26,800 →
  //   27,600.
  //           Added: todo (about 890, in both lines, since both have to be able to write and change the list); about
  //           another 370 are use_item's left,
  //           use_control's circuit and total_materials's automated, added after the previous batch (the limit wasn't
  //           raised then, and they used up the margin).
  //   After speaking in public chat and the text the talk line writes were separated: talk line 27,717 in fact, limit
  //   27,600 → 28,200. Added: say (about 460: the tool with which it speaks in public chat,
  //           whose description says that text written without calling a tool is only seen by the owner on the
  //           panel); the work line's description of report was rewritten (ordinary reports don't wake the talk
  //           line), 54,392, within the limit.
  //   After helpers: talk line 28,852 in fact, limit 28,200 → 29,000 (+800). Added: the two tools for sending off
  //   helpers, start_helper (722) and helper_status (413):
  //           the talk line sends off part of its mind to look things up or design something, in a context of its own
  //           that wakes the talk line when done; the description says that it takes only memory and base methods
  //           along (the background has to go into the task),
  //           that at most 3 think at the same time, and how the result comes back. They can't be library functions:
  //           sending off and stopping are the talk line's own decisions, and it has to see the parameters. The work
  //           line is unchanged.
  //           The helper's own list is the part of the talk line's that only looks things up (HELPER_TOOLS, 19,695
  //           without images) and doesn't count in these two numbers.
  //   After the player's keyboard (feedback entry f22, the copter pack): work line 56,260 in fact, limit 54,800 →
  //   56,400 (+1,600). Added: press_key (534: pressing a key added by a mod,
  //           opening the GUI of what is worn on the back, switching it) and hold_keys (1,334: holding jump, sneak or
  //           forward toward a point for a while and letting go at a certain height, height above ground or distance
  //           from that point; taking off, hovering and landing depend on it). This is the player's keyboard
  //           and not a dedicated tool for one item, and what a key does is up to the mod; as library functions the
  //           model couldn't see their parameters or know about them. The talk line is unchanged.
  //   After blueprints on the server could be looked at as pictures: work line 56,501 in fact, limit 56,400 → 56,600;
  //   talk line 29,012 in fact, limit 29,000 → 29,200 (+160 each).
  //           Added: view_draft's parameter blueprint and half a sentence in the description (861 → 1,021): before,
  //           it only knew drafts, and blueprints on the server could only be read with read_blueprint
  //           as text and cells without seeing what they look like. There is no separate view_blueprint (the same set
  //           of parameters would take over a thousand more), and it isn't in the library function read_blueprint
  //           (whose parameters the model can't see, and whose result in a program can't show it an image).
  //   After the quest book's buttons (feedback entry f23, the quest book's GUI can't be opened): work line 57,239 in
  //   fact, limit 56,400 → 57,400 (+1,000; together with looking at blueprints above: 57,399 in fact, limit 57,600).
  //   Added: quest_book (898):
  //           pressing detect/submit, checkboxes and claim in the quest book for itself (with choice for a reward to
  //           choose). The quest book's GUI is drawn only in the client and doesn't exist on the server, so
  //           open_screen
  //           can't open it; without this tool it can't hand in tasks that take items, tick checkboxes or claim
  //           rewards. The three buttons are in one tool instead of one each. The talk line is unchanged.
  //   After blocks could be placed with an orientation (feedback entry f16, stairs): work line 56,532 in fact, limit
  //   56,400 → 56,600 (+200; together with blueprints and the quest book above: 57,590 in fact, limit 57,800). Added:
  //   blockMeta for each cell of place_blocks
  //           (+245: what meta the block should have once placed; the body finds by itself where to stand and which
  //           side to click so that it comes out like that), and the line for probe_block in the library index
  //           mentions needs (+27: which class of tool this cell needs and at which level). Why something can't be
  //           done is in the result and takes nothing in the description. The talk line is unchanged.
  //   After fill_area could set the orientation too: work line 56,663 in fact, limit 56,600 → 56,800 (+131,
  //   fill_area's blockMeta, whose description points to place_blocks). The talk line is unchanged.
  //   After walking and heights (feedback entries f15/f17: it reported having arrived without being able to get
  //   upstairs, and quietly put dirt below itself): work line 56,626 in fact, limit 56,400 → 56,700 (+300). Added to
  //   go_to (643 → 928):
  //           the parameters climb (whether to place blocks to climb; by default not, since leaving blocks in the
  //           world is for her to choose) and takeBack (after arriving, remove the scaffolding within reach),
  //           and range says that with y it applies to the height as well and that y is the height of the feet. It
  //           can't be a library function: these two are decided each time she walks. The talk line is unchanged.
  //           After merging into main (together with pictures of blueprints, the quest book, waiting, orientation,
  //           and fill_area's orientation): work line 58,057 in fact, limit 58,400; talk line 29,039 in fact, limit
  //           29,200.
  // f31 pathfinding when picking things up: collect_items's dig/climb +161; by default it neither digs nor builds,
  // the model can explicitly allow it, and old calls of the body keep their original default.
  // f30 entities: list_entities in the library index +140 (both lines); use_item's stable entity target and attack
  // parameters net +138.
  // f27/f29: find_recipes's optional machine/tier query for native overclocking +340 (both lines); process's
  // observation without putting anything in and the explanation of expect's limit +32.
  // This batch together: work 59,110 in fact (58,299 before, +811), talk 29,519 (29,039 before, +480). No new tool in
  // the list; the parameters are part of existing actions.
  // After dfece7e clarified the descriptions of abilities, work is 59,151. The third batch of general gaps: building,
  // moving and picking up share dig/climb/maxDrop, and use.approach, +2,924;
  // open_screen's explanation of the native context for clicking items net -22; merged, work is 62,053 (+2,902) and
  // talk still 29,519. No new tool in the model's list.
  // These parameters are choices made for each action and can't just be written in a manual or decided by the body
  // for the model; facts about slots, data and units are in results and don't enlarge the schemas in the list.
  // ME terminals (AE2): list_containers's description says in addition that [ME terminal] and the amounts of an ME
  // network are real (+40 for each line),
  // and the descriptions of deposit_items / withdraw_items each have ", an ME terminal" (work line +32). work 62,125,
  // talk 29,559, limits unchanged.
  // No new tools: terminals go through the existing viewing, storing and retrieving like containers, and how to use
  // them is in the containers manual.
  // Watchers (`watch`): adds one read-only background watcher management tool to both lines (+1,684 chars, flat slim
  // schema).
  // work 63,809 (ceiling 62,200 → 63,900), talk 31,243 (ceiling 29,600 → 31,350; 49.0% of work).
  // Map waypoints (`share_waypoint`): one more way for the talk line to speak to players, which no other tool can
  // do (+795 chars). talk 32,038 (ceiling 31,350 → 32,100); the work line is unchanged.
  // `share_waypoint` says that the chat line carries the coordinates and when to give the dimension (+186 chars).
  // talk 32,224 (ceiling 32,100 → 32,250).
  // Stack data (`inspect_item`): one read-only tool for the data single stacks carry, so that one stack's data is
  // read by slot and the whole of a chest never has to be (+562 chars; inspect_block's detail leaves stack data
  // out). work 64,486 (ceiling 63,900 → 64,500).
  // Helpers by line: the work line gains start_helper (+738) and helper_status (+413) to send helpers of its own;
  // work 65,619 (ceiling 64,500 → 65,650). The talk line trades start_helper for ask, lists recent_chat and read_log,
  // and leaves run_program and the lookups that take working out (inspect_item among them) to helpers; talk 22,417
  // (ceiling 32,250 → 22,500).
  // Digging on the way to a player (feedback book f11): go_to_player and follow_player gain dig, off unless given, so
  // that no walk digs without being told to (+110 chars each). work 65,839 (ceiling 65,650 → 65,850).
  // One player or creature (`inspect_entity`): takes the place of get_player_position (432 chars, now an old name
  // outside the list) as one tool for a player or a creature from list_entities, with what they hold and wear and a
  // creature's saved data, and says that chat lines carry only the speaker's position and dimension (746 chars,
  // +314 on each line). work 66,153 (ceiling 65,850 → 66,200), talk 22,697 (22,383 before; ceiling 22,500 → 22,750).
  // OpenComputers computers: three tools for the work line, shaped like the shell, text editor and screen tools a
  // coding model already knows, so that their parameters need little telling (computer_shell 870, computer_edit
  // 1,261, computer_screen 825; +2,956). How OpenOS differs from bash is in the computers manual, not here.
  // work 69,109 (ceiling 66,200 → 69,150); the talk line has none of them and is unchanged.
  // computer_shell gains background, for a command that takes long (+87 chars, the parameter and its few words).
  // work 69,196 (ceiling 69,150 → 69,200).
  // The tool search (tools/roster.ts): what a line is sent every turn is now its loaded tools with find_tools and
  // use_tool, and the rest is found by searching. Those lists have ceilings of their own in tool-roster.test.ts
  // (work 69,196 → 19,302 characters, talk 22,653 → 8,580). The two ceilings here stay on the whole of a line's tools:
  // a model API that loads definitions on demand is still sent every one, a found tool's definition enters the
  // conversation at this size, and the advice in the message below holds for a deferred tool as it did before.
  // Worlds: the base methods gain locations and setups, and each of the three stores says its scope. base_methods
  // (query by name, text or near a position), set_base_method (seven more parameters), write_manual and remember grew
  // by 2,366 characters together, the same on both lines. work 71,562 (ceiling 69,200 → 71,600), talk 25,019 (ceiling
  // 22,750 → 25,050).
  // The talk line chooses what it listens to: reports on tell_work_line, listen on say and whisper (+934 on the talk
  // line), and report's description of what a plain note does under either choice (+196 on the work line).
  // work 71,758 (ceiling 71,600 → 71,800), talk 25,953 (ceiling 25,050 → 26,000).
  // The neighbour clicked and the way faced, per block, on place_blocks and fill_area (against, look): what a
  // machine's front and a pipe's first connection come from, which before only use_item could choose (+313).
  // work 72,071 (ceiling 71,800 → 72,100).
  // trace_network: a new lookup that follows a cable, pipe or conduit along its real joins and names the places
  // where two pieces side by side are not joined (+776: the tool and its name in find_tools).
  // work 72,847 (ceiling 72,100 → 72,850).
  // hold_keys heads for an exact point as well as a column's middle (+17: the two numbers and the few words).
  // work 72,867 (ceiling 72,850 → 72,900).
  // Ordering from a network that makes or delivers on request (an ME terminal, a Logistics Pipes request pipe):
  // list_offers, list_orders and order_items, all three found by searching (+332: their names in find_tools).
  // work 73,199 (ceiling 72,900 → 73,200).
  // cancel_order, which stops the job on one ME crafting CPU, with the other three's descriptions shortened (+346).
  // work 73,545 (ceiling 73,200 → 73,550).
  // order_items names a fluid in place of an item (+147: the parameter).
  // work 73,692 (ceiling 73,550 → 73,700).
  // deposit_items names slots of the screen to put into and waits while they empty (+214: the parameter and a sentence).
  // work 73,906 (ceiling 73,700 → 73,910).
  // attack, which names creatures for the body's reflex to kill (+706: the tool, found by searching).
  // work 74,612 (ceiling 73,910 → 74,620).
  // find_recipes takes one "query" and looks up uses too, with filters for the product, the tier, what is runnable
  // and what is carried, an order and a page size (+768; the library function find_uses is gone from the index).
  // work 75,380 (ceiling 74,620 → 75,380).
  // use_control and click_slot open a block's screen for themselves with open_screen's "at", "side" and "sneak"
  // (+215 each), process_items takes "collect" in place of "leave" and says where a collecting batch looks for the
  // products, with a fluid named in "expect" (+200), and close_screen says a screen left open closes the same way
  // by itself (+110).
  // work 76,123 (ceiling 75,380 → 76,150).
  // Block queue, process_items override and routine report-to-work: shared failIfBusy on block-using tools, override
  // on process_items, turn/feed notes on find_machines/inspect_block/open_screen, and report's "to" parameter.
  // work 78,362 (ceiling 76,150 → 78,400).
  for (const [line, ceiling] of [['work', 78_400], ['talk', 26_000]] as const) {
    it(`Against growing back: all the tools ${line === 'work' ? 'the work line' : 'the talk line'} has, those in its list and those it finds (for a model that cannot see pictures), are at most ${ceiling.toLocaleString('en-US')} characters`, () => {
      const sizes = modelToolSpecs(LINE_TOOLS[line], { canSee: false, line })
        .map((spec) => ({ name: spec.name, chars: JSON.stringify(spec).length }))
        .sort((a, b) => b.chars - a.chars)
      const total = sizes.reduce((n, s) => n + s.chars, 0)
      assert.ok(
        total <= ceiling,
        `The list of tools sent to ${line === 'work' ? 'the work line' : 'the talk line'} is now ${total} characters (${sizes.length} tools), over the limit of ${ceiling}.\n` +
          'A loaded tool (LOADED in src/tools/roster.ts) is sent every turn, and a deferred one enters the conversation whole when it is found. First see whether what was added can be a library function (LIBRARY_TOOLS in src/tools/index.ts, only one line in the index), ' +
          'whether it can be merged into an existing tool, and whether the description can keep only "what is needed to call it right" (how to use it well goes into a manual, what matters only after a wrong call into the error); when it really has to be added, raise the limit in this test.\n' +
          `Size of each tool (largest first):\n${sizes.map((s) => `  ${String(s.chars).padStart(5)}  ${s.name}`).join('\n')}`,
      )
    })
  }

})

describe('library functions: not in the list, called in programs', () => {
  it('Library functions that only look can all be called in run_program, and the program takes its numbers directly from data', async ({ h }) => {
    const got = await program(
      h,
      `
      const data = async (name, input) => {
        const r = await tool(name, input)
        if (!r.ok) throw new Error(name + ': ' + r.text)
        return r.data
      }
      const probe = await data('probe_block', { x: 0, y: 60, z: 0 })
      const check = await data('check_blueprint', { name: 'hut', x: 0, y: 64, z: 0 })
      return {
        stock: (await data('list_stock', {})).items.map((i) => [i.id, i.count, i.places.length]),
        drawers: (await data('list_drawers', { x: 1, y: 64, z: 1 })).slots.map((s) => [s.x, s.id, s.count]),
        uses: (await data('find_recipes', { query: '${PLATE.id}/${PLATE.meta}', uses: true })).ways.find((w) => w.way === '研磨机'),
        ground: (await data('find_recipes', { query: '${PLATE.id}/${PLATE.meta}', uses: true, way: '研磨机' })).recipes.map((r) => [r.recipe, r.in.map((s) => s.name), r.out.map((o) => o.name)]),
        chapters: (await data('list_quest_lines', {})).lines,
        probe: [probe.canDig, probe.digTicks, probe.candidates[0].item],
        check: [check.done, check.toPlace, check.materials[0].need, check.materials[0].have],
      }`,
    )
    assert.deepEqual(got, {
      stock: [['gregtech:gt.metaitem.01/11305', 64, 1]],
      drawers: [[2, 'minecraft:coal', 40], [3, 'gregtech:gt.metaitem.01/11305', 7]],
      uses: { way: '研磨机', name: '研磨机', recipes: 1 },
      ground: [[27, ['Steel Plate'], ['Steel Dust', 'Tiny Pile of Steel Dust']]],
      chapters: [{ name: 'Steam', quests: 9, complete: 3, available: 2 }],
      probe: [true, 12, 'TConstruct:pickaxe'],
      check: [4, 6, 6, 2],
    })
  })

  it('The model calls a library function by name out of habit: it runs as usual, and what it sees is the same text a program gets', async ({ h }) => {
    const calls: [string, unknown][] = [
      ['list_stock', {}],
      ['list_drawers', { x: 1, y: 64, z: 1 }],
      ['list_quest_lines', {}],
      ['probe_block', { x: 0, y: 60, z: 0 }],
      ['check_blueprint', { name: 'hut', x: 0, y: 64, z: 0 }],
    ]
    const inProgram = (await program(h, `const out = {}\nfor (const [name, input] of ${JSON.stringify(calls)}) out[name] = (await tool(name, input)).text\nreturn out`)) as Record<string, string>
    for (const [name, input] of calls) {
      const direct = await modelCalls(h, name, input)
      assert.equal(direct.isError, false, `${name}: ${direct.content}`)
      assert.equal(direct.content, inProgram[name], name)
    }
    // It is the real result and not a "please write a program"
    assert.match(inProgram.list_drawers!, /^The drawer controller at \(1,64,1\) manages 2 drawer block\(s\): 2 of 4 slots hold something\. 2 slots:\n- \(2,64,1\) slot 0: 40× Coal /)
    assert.match(inProgram.check_blueprint!, /^Blueprint "hut" with its lowest corner at \(0,64,0\)\.\nBlueprint blocks in this range \(cells\): 10\n- done: 4 already in place\n- toPlace: 6 empty spots you can fill\n/)
    // Wrong arguments go through the same validation
    // With what it takes, since its parameters are not in the list the model has
    await fails(modelCalls(h, 'list_drawers', { x: 1 }), /^Invalid arguments for list_drawers: y is required; z is required\nlist_drawers's input schema: \{"type":"object","properties":\{"x":/)
  })

  it("haul_items starts a task: called in a routine it waits until the task is done and gets its outcome; in run_program it can't be called and points to start_routine; called by the model directly it starts the task as usual", async ({ h }) => {
    const haul = { from: CHEST, to: BARREL, items: [{ id: 'minecraft:coal', count: 64 }] }
    const refused = await program(h, `const r = await tool('haul_items', ${JSON.stringify(haul)}); return [r.ok, r.text]`)
    assert.equal(refused[0], false)
    assert.match(refused[1], /^haul_items cannot be called from run_program: a program there can only look things up \(get_status, .*\)\. To act, start the program with start_routine\.$/)
    assert.equal(h.game.callsOf('task.start').length, 0)

    await modelCalls(h, 'start_routine', { code: `const r = await tool('haul_items', ${JSON.stringify(haul)}); return [r.ok, r.data]`, name: 'Haul coal' })
    await waitFor('the routine started the task', () => h.game.callsOf('task.start').length >= 1)
    assert.equal(h.game.callsOf('task.start').length, 1)
    assert.deepEqual(h.game.callsOf('task.start')[0], { bot: 'Alu', task: { type: 'haul', ...haul, items: [{ id: 'minecraft:coal', meta: 0, count: 64 }], dig: false }, mode: 'replace' })
    h.agent.handleEvent(taskEnded('t1', 'done', { type: 'haul', result: { moved: 64 } }))
    await waitFor('the routine finished', () => h.agent.status().routine?.status === 'done')
    assert.equal(h.agent.status().routine!.value, '[true,{"task":"t1","state":"done","result":{"moved":64}}]')
    await h.agent.whenIdle()

    const direct = await modelCalls(h, 'haul_items', haul)
    assert.deepEqual([direct.isError, direct.content], [false, 'Task t2 (haul) started. Its outcome comes to you by itself when it ends.'])
    assert.deepEqual(h.agent.status().trackedTasks, ['t2'])
  })

  it("Calling a name that doesn't exist: the work line's error lists what can be called in two groups, its tools and the library functions, with the two for pictures grouped by whether it can see pictures; the talk line's lists its tools alone", async () => {
    const blind = (await modelCalls(setup({ vision: false }), 'fly_to_the_moon')).content
    assert.match(blind, /^There is no tool named "fly_to_the_moon"\. Your tools: report, inspect_block, .*, find_tools, use_tool\. By find_tools and use_tool: get_status, .*, report_problem\. Library functions \(in a program: await tool\(name, input\)\): recent_chat, read_log, list_stock, list_drawers, list_entities, list_quest_lines, probe_block, check_blueprint, read_blueprint, haul_items, read_blocks, find_structure, check_structure, total_materials, planner, view_area, view_image\.$/)
    assert.doesNotMatch(/Your tools: (.*)\. Library functions/.exec(blind)![1]!, /view_area|view_image|\bsay\b|whisper/)
    // The names it finds by searching are a group of their own: +58 characters
    // Include the new calculator's name in this one-off diagnostic; per-turn tool/index budgets are unchanged.
    // start_helper and helper_status are among the work line's tools: 1181 characters
    // The three computer tools are too: 1238 characters
    // The four for ordering from a network are too: 1359 characters
    // attack is too: 1367 characters
    assert.ok(blind.length < 1368, `${blind.length} characters`)
    for (const old of OLD_NAMES) assert.equal(blind.includes(old), false, old)

    await fails(modelCalls(setup({ vision: true }), 'fly_to_the_moon'), /Your tools: .*\bview_area\b.*\bview_image\b.*\. Library functions \(in a program: await tool\(name, input\)\): recent_chat, read_log, list_stock, .*, total_materials, planner\.$/)

    // Talk line: what is listed are its own tools; it runs no programs, so no library functions follow
    const inList = ['say', 'whisper', 'tell_work_line', 'work_line_status', 'stop_work', 'ask', 'find_item', 'remember', 'set_reminder', 'base_methods', 'todo', 'read_manual', 'find_tools', 'use_tool']
    assert.equal(await fails(lineCalls(setup({ vision: false }), 'talk', 'fly_to_the_moon')), `There is no tool named "fly_to_the_moon". Your tools: ${inList.join(', ')}. By find_tools and use_tool: ${TALK_TOOLS_LISTED.filter((name) => !inList.includes(name)).join(', ')}.`)
  })

  it("For a model that can't see pictures, the text and data of view_area and view_image can be had in a program: the range, how many of each block, what is on each layer; the size and main colors of an image", async () => {
    const h = setup({ vision: false })
    // A small pile in the world: 8 stone in the lower layer, 2 planks in the upper
    const blocks: Record<string, string> = {}
    for (let x = 0; x < 4; x++) for (let z = 0; z < 2; z++) blocks[`${x},60,${z}`] = 'minecraft:stone'
    blocks['0,61,0'] = blocks['1,61,0'] = 'minecraft:planks'
    h.game.handlers['world.blocks'] = (p) => worldBlocksAnswer(p, blocks)
    const red = [151, 52, 49, 255]
    h.design.images.save('flag', encodePng({ width: 2, height: 1, rgba: Buffer.from([...red, 0, 0, 0, 0]) }))

    const got = await program(h, `
      const area = await tool('view_area', { x1: 0, y1: 60, z1: 0, x2: 3, y2: 61, z2: 1 })
      const image = await tool('view_image', { name: 'flag' })
      return { area: area.text.split('\\n'), kinds: area.data.kinds.map((k) => [k.id, k.count]), box: [area.data.sx, area.data.sy, area.data.sz], image: image.text.split('\\n'), size: [image.data.width, image.data.height, image.data.transparent] }`)
    assert.equal(got.area[1], 'Area x 0..3, y 60..61, z 0..1 (4×2×2 blocks).')
    assert.deepEqual(got.area.slice(-3), ['Layer by layer, from the bottom up:', 'y=60: 8 of 8 cells filled: 8 stone', 'y=61: 2 of 8 cells filled: 2 planks'])
    assert.deepEqual([got.kinds, got.box], [[['minecraft:stone', 8], ['minecraft:planks', 2]], [4, 2, 2]])
    assert.deepEqual(got.image.slice(1, 3), ['Image "flag": 2×1 pixels.', '50% of it is transparent.'])
    assert.match(got.image[3], /^Main colours: \w+ 100%\.$/)
    assert.deepEqual(got.size, [2, 1, 0.5])
  })
})

describe('the merged tools', () => {
  it('list_designs: the blueprints on the server, the drafts it saved and the images the owner uploaded are listed together, or only one kind; the three old names still work in programs with the same content', async ({ h }) => {
    await modelCalls(h, 'run_program', { code: `blueprint(2, 1, 1).fill(0, 0, 0, 1, 0, 0, 'minecraft:planks').save('step')` })
    h.design.images.save('flag', encodePng({ width: 2, height: 1, rgba: Buffer.from([151, 52, 49, 255, 0, 0, 0, 0]) }))

    const all = (await modelCalls(h, 'list_designs')).content.split('\n')
    assert.deepEqual(all, [
      '1 blueprint(s) on the server. Sizes are x × y (height) × z, counted from the lowest corner:',
      '- cabin: 4×3×4, 41 blocks',
      'What is in one (its materials, its cells): the library function read_blueprint.',
      '1 draft(s), newest first:',
      '- step: 2×1×1 (x east-west × y up × z north-south), 2 block(s) of 1 kind(s), saved 0 min ago',
      '1 image(s) (name: width×height in pixels):',
      '- flag: 2×1',
    ])
    assert.equal((await modelCalls(h, 'list_designs', { kind: 'images' })).content, all.slice(5).join('\n'))

    const got = await program(h, `
      const all = await tool('list_designs', {})
      const old = {}
      for (const name of ['list_blueprints', 'list_drafts', 'list_images']) old[name] = (await tool(name, {})).text
      return { data: [all.data.blueprints.map((b) => b.name), all.data.drafts.map((d) => [d.name, d.blocks]), all.data.images], old }`)
    assert.deepEqual(got.data, [['cabin'], [['step', 2]], [{ name: 'flag', width: 2, height: 1 }]])
    assert.deepEqual(got.old, { list_blueprints: all.slice(0, 3).join('\n'), list_drafts: all.slice(3, 5).join('\n'), list_images: all.slice(5).join('\n') })

    // Without a connection to the game, blueprints can't be listed: says so truthfully and lists drafts and images as
    // usual
    h.game.refuse('blueprint.list', 'disconnected', 'bridge is not connected to the game server')
    assert.deepEqual((await modelCalls(h, 'list_designs')).content.split('\n').slice(0, 2), ['The blueprints on the game server could not be listed (disconnected: bridge is not connected to the game server).', '1 draft(s), newest first:'])
  })

  it('find_in_storage, the name find_in_containers had, still runs: called by the work line, by the talk line, through use_tool and in a run_program program; it is in no list and no index', async ({ h }) => {
    h.game.handlers['world.stock'] = (p) => ({ containersLookedInto: 1, items: (p.items as { id: string }[]).map((q) => ({ ...q, total: 0, places: [] })) })
    const input = { items: ['minecraft:dirt'], radius: 32 }
    const now = await modelCalls(h, 'find_in_containers', input)
    assert.deepEqual([now.isError, /^Looked into 1 container\(s\) within 32 blocks of you/.test(now.content)], [false, true])
    for (const old of [await modelCalls(h, 'find_in_storage', input), await modelCalls(h, USE_TOOL, { name: 'find_in_storage', input }), await lineCalls(h, 'talk', 'find_in_storage', input, 'Alu where is the dirt')]) {
      assert.deepEqual([old.isError, old.content], [false, now.content])
    }
    assert.deepEqual(await program(h, `return [(await tool('find_in_storage', ${JSON.stringify(input)})).data.items.length, (await tool('find_in_containers', ${JSON.stringify(input)})).data.items.length]`), [1, 1])
    for (const line of ['work', 'talk'] as const) assert.equal(JSON.stringify(modelToolSpecs(LINE_TOOLS[line], { canSee: true, line })).includes('find_in_storage'), false, line)
  })

  it('The old names set_home, list_homes and join_team still work in programs: listing homes only looks, so run_program will do; setting a home and joining a team go in a routine', async ({ h }) => {
    const replies: Record<string, string[]> = { 'home list': ['Alu: 1 / 99: base'], 'sethome mine': ["Home 'mine' set!"], 'team join steves_base': ["You joined team 'steves_base'"] }
    h.game.handlers['bot.command'] = (p) => ({ output: replies[String(p.command)] ?? [] })
    const looked = await program(h, `const homes = await tool('list_homes', {}); const set = await tool('set_home', { name: 'mine' }); return [homes.ok, homes.text, set.ok]`)
    assert.deepEqual(looked, [true, 'Server replied: Alu: 1 / 99: base', false])

    await modelCalls(h, 'start_routine', { code: `const set = await tool('set_home', { name: 'mine', note: 'mine entrance' }); const joined = await tool('join_team', { team: 'steves_base' }); return [set.ok, joined.ok, joined.text]` })
    await waitFor('the routine finished', () => h.agent.status().routine?.status === 'done')
    assert.equal(h.agent.status().routine!.value, `[true,true,"Ran /team join steves_base. The server replied: You joined team 'steves_base'"]`)
    assert.deepEqual(h.game.callsOf('bot.command').map((p) => p.command), ['home list', 'sethome mine', 'team join steves_base'])
    assert.equal(h.memory.get('home:mine')?.text, '(10,64,-4) dim 0 — mine entrance')
  })
})

describe('what is in a blueprint (read_blueprint)', () => {
  /**
   * A 4×3×4 stone brick hut (a floor and two layers of wall) with a chest inside: just like the blueprint the owner
   * uploaded.
   */
  const CABIN = blueprintOf('cabin', { x: 4, y: 3, z: 4 }, (x, y, z) => (x === 1 && y === 1 && z === 1 ? 2 : y === 0 || x === 0 || x === 3 || z === 0 || z === 3 ? 1 : 0))
  /** A large one: 128×40×128, more than one read returns. */
  const HALL = blueprintOf('hall', { x: 128, y: 40, z: 128 }, (_x, y) => (y === 0 ? 1 : 0))
  function blueprintOf(name: string, size: { x: number; y: number; z: number }, at: (x: number, y: number, z: number) => number): MockBlueprint {
    const cells = new Uint16Array(size.x * size.y * size.z)
    for (let y = 0; y < size.y; y++) for (let z = 0; z < size.z; z++) for (let x = 0; x < size.x; x++) cells[x + (y * size.z + z) * size.x] = at(x, y, z)
    return { name, size, kinds: [{ id: 'minecraft:air', meta: 0, name: 'Air' }, { id: 'minecraft:stonebrick', meta: 0, name: 'Stone Bricks' }, { id: 'minecraft:chest', meta: 3, name: 'Chest', byHand: 'it holds contents or settings' }], cells }
  }
  function withBlueprints() {
    const h = setup()
    h.game.handlers['blueprint.read'] = (p) => readBlueprintAnswer(p.name === 'hall' ? HALL : CABIN, p)
    return h
  }
  /** Runs a program that returns text with run_program (an example from a manual) and returns that text. */
  async function returned(h: AgentHarness, code: string): Promise<string> {
    const res = await ok(modelCalls(h, 'run_program', { code }))
    return /^Returned: ([\s\S]*)$/m.exec(res)![1]!
  }
  /** An example from the blueprint manual, in English or in the Chinese half of the pair. */
  const example = (title: string, file = 'blueprint.en.md'): string => {
    const manual = fs.readFileSync(path.join(DEFAULT_MANUALS_DIR, file), 'utf8')
    const code = new RegExp(`## (?:Example: |例子：)${title}[^\\n]*\\n(?:[^\\n]*\\n)*?\`\`\`js\\n([\\s\\S]*?)\`\`\``).exec(manual)?.[1]
    assert.ok(code, `the blueprint manual has the example "${title}"`)
    return code
  }

  it('The owner asks "which materials does this blueprint need": without knowing where it goes, it gets the list of materials for the whole (and which a person has to place); a program gets every cell; its own drafts are read the same way', async () => {
    const h = withBlueprints()
    const text = (await modelCalls(h, 'read_blueprint', { name: 'cabin.schematic' })).content.split('\n')
    assert.deepEqual(text, [
      'Blueprint "cabin" (on the server): 4×3×4 (x × y × z), 41 block(s) of 2 kind(s), 1 of them for a player to place by hand.',
      'Materials, for the whole of it:',
      '- 40× Stone Bricks [minecraft:stonebrick]',
      '- 1× Chest [minecraft:chest/3] — a player has to place it: it holds contents or settings',
      'Its cells are in the result data, for a program (data.palette, data.cells).',
    ])
    // In a program: the cell (1,1,1) is the chest, and the floor is all stone bricks
    const got = await program(h, `
      const bp = (await tool('read_blueprint', { name: 'cabin' })).data
      const at = (x, y, z) => bp.palette[bp.cells[(y * bp.sz + z) * bp.sx + x]].id
      return [bp.source, bp.size, bp.materials.map((m) => [m.id, m.count, m.byHand ?? null]), at(1, 1, 1), at(2, 0, 2), at(1, 2, 1)]`)
    assert.deepEqual(got, ['server', { x: 4, y: 3, z: 4 }, [['minecraft:stonebrick', 40, null], ['minecraft:chest/3', 1, 'it holds contents or settings']], 'minecraft:chest', 'minecraft:stonebrick', 'minecraft:air'])

    // A draft of its own: the same function, the same kind of data
    await modelCalls(h, 'run_program', { code: `blueprint(2, 1, 1).fill(0, 0, 0, 1, 0, 0, 'minecraft:planks').save('step')` })
    const draft = await program(h, `const d = (await tool('read_blueprint', { name: 'step', draft: true })).data; return [d.source, d.size, d.materials, d.palette.map((p) => p.id), d.cells]`)
    assert.deepEqual(draft, ['draft', { x: 2, y: 1, z: 1 }, [{ id: 'minecraft:planks', count: 2 }], ['minecraft:air', 'minecraft:planks'], [1, 1]])
    assert.equal((await modelCalls(h, 'read_blueprint', { name: 'nope', draft: true })).content, 'There is no draft named "nope". list_designs shows the ones there are.')
  })

  it("A large blueprint whose cells can't be read at once: the list of materials is still given, stating how to read it part by part; with from and to only that part is read", async () => {
    const h = withBlueprints()
    const whole = (await modelCalls(h, 'read_blueprint', { name: 'hall' })).content.split('\n')
    assert.deepEqual(whole, [
      'Blueprint "hall" (on the server): 128×40×128 (x × y × z), 16384 block(s) of 1 kind(s).',
      'Materials, for the whole of it:',
      '- 16384× Stone Bricks [minecraft:stonebrick]',
      'It has 655360 cells, more than one read gives (262144), so no cells came with this: give "from" and "to" (corners inside the blueprint, counted from 0) to read them a part at a time, for instance a few layers.',
    ])
    const floor = await program(h, `const d = (await tool('read_blueprint', { name: 'hall', from: { x: 0, y: 0, z: 0 }, to: { x: 127, y: 1, z: 127 } })).data; return [d.sx, d.sy, d.sz, d.cells.length, d.cells[0], d.cells[128 * 128]]`)
    assert.deepEqual(floor, [128, 2, 128, 32768, 1, 0])
  })

  it("The manual's example of adding up a blueprint's materials and comparing with the inventory and storage runs as copied: how many of each are needed, how many are in the inventory and the storage, how many are missing, and those a person has to place listed separately", async () => {
    const h = withBlueprints()
    const status = h.game.handlers['bot.status']!
    h.game.handlers['bot.status'] = (p) => ({ ...(status(p) as object), inventory: [{ slot: 0, id: 'minecraft:stonebrick', meta: 0, count: 10, name: 'Stone Bricks' }] })
    // Like the body, sees only what is within radius blocks around the center: the chest is at (12,64,-4)
    const sees = (p: Record<string, unknown>): boolean => typeof p.x !== 'number' || Math.max(Math.abs(12 - Number(p.x)), Math.abs(64 - Number(p.y)), Math.abs(-4 - Number(p.z))) <= Number(p.radius)
    h.game.handlers['world.stock'] = (p) => !sees(p) ? { containersLookedInto: 0, items: (p.items as object[]).map((q) => ({ ...q, total: 0, places: [] })) } : ({ containersLookedInto: 1, items: (p.items as { id: string }[]).map((q) => (q.id === 'minecraft:stonebrick' ? { ...q, total: 25, places: [{ x: 12, y: 64, z: -4, container: 'Chest', count: 25 }] } : { ...q, total: 0, places: [] })) })
    assert.deepEqual((await returned(h, example("work out a blueprint's materials"))).split('\n'), ['40× Stone Bricks: carried 10, in storage 25, short 5', '1× Chest: the owner has to place these (it holds contents or settings)'])
    assert.deepEqual((await returned(h, example('算一张图纸的材料', 'blueprint.md'))).split('\n'), ['40× Stone Bricks：身上 10，仓库 25，还差 5', '1× Chest：得主人自己放（it holds contents or settings）'])
  })

  it("The manual's example for comparing a blueprint with the site without knowing the origin runs as copied: the hut stands at (30,65,30), and knowing only roughly where it is, its lowest corner is found", async () => {
    const h = withBlueprints()
    const blocks: Record<string, string> = {}
    for (let y = 0; y < 3; y++) for (let z = 0; z < 4; z++) for (let x = 0; x < 4; x++) {
      const kind = CABIN.kinds[CABIN.cells[x + (y * 4 + z) * 4]!]!
      if (kind.id !== 'minecraft:air') blocks[`${30 + x},${65 + y},${30 + z}`] = `${kind.id}/${kind.meta}`
    }
    h.game.handlers['world.blocks'] = (p) => worldBlocksAnswer(p, blocks)
    // Only roughly known where: some ten blocks from the real origin
    const near = (code: string): string => code.replace(/const near = \{[^}]*\}/, 'const near = { x: 41, y: 70, z: 22 }')
    assert.equal(await returned(h, near(example('when the origin is unknown'))), 'Best match: lowest corner at (30, 65, 30); of 41 sample cells, 41 match')
    assert.equal(await returned(h, near(example('不知道原点时', 'blueprint.md'))), '对得最上的位置：最低角在 (30, 65, 30)，样本 41 格里对上 41 格')
  })
})

describe('whispering with run_command', () => {
  it("The work line has no whisper, but a tell / msg / w it sent with run_command and that was delivered is noted in the log and the chat record as said by it; when the other is offline and it wasn't delivered, it isn't noted", async ({ h }) => {
    h.game.handlers['bot.command'] = (p) => ({ output: String(p.command).includes('Herobrine') ? ['That player cannot be found'] : [`You whisper to Steve: ${String(p.command).slice('tell Steve '.length)}`] })
    await modelCalls(h, 'run_command', { command: 'tell Steve Put it in your chest' })
    await modelCalls(h, 'run_command', { command: 'msg Herobrine are you there' })
    assert.deepEqual(h.game.callsOf('bot.command').map((p) => p.command), ['tell Steve Put it in your chest', 'msg Herobrine are you there'])
    assert.deepEqual(h.game.said, [])
    // In the panel's conversation log this sentence is recorded as said by it and marked as the work line's
    assert.deepEqual(h.log.recent(0, 80).filter((e) => e.kind === 'say').map((e) => [e.agent, e.channel, e.to, e.text]), [['work', 'whisper', 'Steve', 'Put it in your chest']])
    assert.deepEqual(h.chatLog.recent().lines.filter((l) => l.kind === 'whispered').map((l) => [l.to, l.text]), [['Steve', 'Put it in your chest']])
  })
})

describe('the value a program returns can be as long as a tool result', () => {
  it('A result of five thousand characters is given whole; once the owner lowers the "limit for a single tool result" it is cut at the new limit, stating how much there is, how much was given and how to get the rest', async () => {
    const code = `return 'x'.repeat(5000)`
    await ok(modelCalls(setup(), 'run_program', { code }), /^The program finished in [\d.]+ s\.\nReturned: x{5000}$/)

    const h = setup({ settings: { toolResultMaxChars: 1000 } })
    const cut = await modelCalls(h, 'run_program', { code })
    const shown = /^The program finished in [\d.]+ s\.\nReturned \(CUT: this is only the first (\d+) of 5000 characters; one result holds at most 1000 characters\. To get the rest, return less at a time: pick the fields you need from r\.data, narrow the tool call with its own filters or its page argument, or return a later slice of the text\): (x+)$/.exec(cut.content)
    assert.ok(shown, cut.content)
    assert.equal(shown[2]!.length, Number(shown[1]))
    assert.ok(Number(shown[1]) > 500 && cut.content.length <= 1000, `${shown[1]} shown, ${cut.content.length} in all`)
    // Settings are asked for each time: changed back, it takes effect at once without a restart
    h.settings.toolResultMaxChars = 6000
    assert.match((await modelCalls(h, 'run_program', { code })).content, /\nReturned: x{5000}$/)
  })
})

describe('how a thing is written in the parameters', () => {
  type Schema = { type?: string; properties?: Record<string, Schema>; items?: Schema; required?: string[] }
  /** The schema at a path of a tool's parameters: "" is the parameters themselves, "items[]" an entry of that list. */
  function schemaAt(tool: string, where: string): Schema {
    const found = [...ALL_TOOLS, ...LIBRARY_TOOLS].find((t) => t.name === tool)
    assert.ok(found, `there is a tool ${tool}`)
    let at = found.inputSchema as Schema
    for (const step of where.split('.').filter((part) => part.length > 0)) {
      const list = step.endsWith('[]')
      const next = at.properties?.[list ? step.slice(0, -2) : step]
      assert.ok(next, `${tool} has ${where}`)
      at = list ? next.items! : next
    }
    return at
  }
  /** Parameters that named a thing piece by piece: where one of them stood, there is one string. */
  const PIECES = ['meta', 'fluid', 'ore', 'contains', 'match']
  /** tool, where in its parameters, what is there (name: type), and what is not there beside PIECES. */
  const WRITTEN: [tool: string, where: string, has: Record<string, string>, without?: string[]][] = [
    // One query for the thing asked about
    ['find_recipes', '', { query: 'string' }, ['id']],
    ['total_materials', '', { query: 'string' }, ['id']],
    ['total_materials', 'chisel[]', { id: 'string', from: 'string' }],
    ['find_structure', '', { query: 'string' }, ['id', 'name']],
    ['check_structure', '', { at: 'object', tier: 'integer', query: 'string' }, ['id']],
    ['read_guide', '', { query: 'string', path: 'string', book: 'string' }, ['id']],
    ['order_items', '', { query: 'string', count: 'integer' }, ['item']],
    ['set_base_method', '', { query: 'string', recipe: 'integer' }, ['id']],
    ['watch', 'trigger', { query: 'string' }, ['id']],
    ['find_machines', '', { query: 'string', limit: 'integer' }, ['name']],
    // A list of queries
    ['find_in_containers', '', { items: 'array' }],
    ['find_in_containers', 'items[]', {}],
    // A filter, and how many a page holds
    ['list_stock', '', { query: 'string', limit: 'integer', page: 'integer' }],
    ['list_offers', '', { query: 'string', limit: 'integer', page: 'integer' }],
    ['list_drawers', '', { limit: 'integer', page: 'integer' }],
    ['list_containers', '', { limit: 'integer', page: 'integer' }],
    ['list_entities', '', { limit: 'integer', page: 'integer' }],
    // The tools that act: the exact id in one string
    ['withdraw_items', '', { bag: 'string' }],
    ['withdraw_items', 'items[]', { id: 'string', count: 'integer' }],
    ['deposit_items', '', { bag: 'string' }],
    ['deposit_items', 'items[]', { id: 'string', count: 'integer' }],
    ['give_items', 'items[]', { id: 'string', count: 'integer' }],
    ['haul_items', 'items[]', { id: 'string', count: 'integer' }],
    ['use_item', '', { id: 'string' }],
    ['open_screen', '', { item: 'string' }],
    ['craft_item', '', { id: 'string', recipe: 'integer' }],
    ['process_items', 'inputs[]', { id: 'string', count: 'integer' }],
    ['process_items', 'fluids[]', { id: 'string', count: 'integer' }],
    ['process_items', 'expect[]', { id: 'string', count: 'integer' }],
    // What a placed block is in the world is the block's own number, beside the item that places it
    ['fill_area', '', { item: 'string', blockMeta: 'integer' }],
    ['place_blocks', 'blocks[]', { item: 'string', blockMeta: 'integer' }],
  ]

  it('Every tool that takes a thing takes it in one string: a query where it looks things up, the id with its meta where it acts; none has a separate meta, fluid, ore, contains or match, and find_machines and find_structure have no name', () => {
    for (const [tool, where, has, without = []] of WRITTEN) {
      const schema = schemaAt(tool, where)
      const at = `${tool}${where ? ` ${where}` : ''}`
      // An entry that is a string itself has no fields at all
      if (schema.properties === undefined) {
        assert.deepEqual([schema.type, has], ['string', {}], at)
        continue
      }
      const types = Object.fromEntries(Object.entries(schema.properties).map(([name, value]) => [name, value.type]))
      for (const [name, type] of Object.entries(has)) assert.equal(types[name], type, `${at}: ${name}`)
      for (const name of [...PIECES, ...without]) assert.equal(name in types, false, `${at} has no ${name}`)
    }
    // What has to be given
    const required = (tool: string): string[] => schemaAt(tool, '').required ?? []
    assert.deepEqual([required('find_structure'), required('total_materials'), required('order_items'), required('check_structure')], [['query'], ['query'], ['at', 'query', 'count'], ['at', 'tier']])
  })
})
