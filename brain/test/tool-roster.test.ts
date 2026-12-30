// The roster (src/tools/roster.ts): which tools a line always has, how it finds the rest, and that a found tool runs as
// if it had been called by name.

import assert from 'node:assert/strict'
import { describe, it as base } from 'vitest'
import type { GenerateRequest, ToolResultPart } from '../src/llm/index.ts'
import { FIND_TOOLS, HELPER_TOOLS, LEGACY_TOOLS, LIBRARY_TOOLS, LINE_TOOLS, LOADED, TOOL_GROUPS, USE_TOOL, groupOf, lineToolSpecs, modelToolSpecs, squadTools, unwrapCall } from '../src/tools/index.ts'
import type { ToolLine } from '../src/tools/index.ts'
import { foundText, searchRoster } from '../src/tools/roster.ts'
import type { RosterEntry } from '../src/tools/roster.ts'
import { chat, helperCalls, lineCalls, makeAgent, modelCalls, reply, told } from './agent-harness.ts'
import { reachable } from './helpers.ts'
import { fails, hears, ok, without } from './tool-harness.ts'

const it = base.extend('h', () => makeAgent({ helper: true }))

const LISTS = { work: LINE_TOOLS.work, talk: LINE_TOOLS.talk, helper: HELPER_TOOLS } as const
const LINES = ['work', 'talk', 'helper'] as const satisfies readonly ToolLine[]
const size = (specs: readonly object[]): number => specs.reduce((n: number, spec) => n + JSON.stringify(spec).length, 0)

describe('the roster: what is always in the list', () => {
  it('Every loaded name is a tool of that line, every tool is in exactly one group, and every name in a group is a tool', () => {
    const squad = squadTools('leader', 'talk')
    for (const line of LINES) {
      const names = [...LISTS[line], ...(line === 'talk' ? squad : [])].map((tool) => tool.name)
      for (const name of LOADED[line]) assert.ok(names.includes(name), `${line}: ${name} is loaded but not a tool of the line`)
    }
    const every = new Set([...LINE_TOOLS.work, ...LINE_TOOLS.talk, ...HELPER_TOOLS, ...LIBRARY_TOOLS, ...squad].map((tool) => tool.name))
    const grouped = Object.values(TOOL_GROUPS).flat()
    assert.deepEqual(grouped.filter((name, n) => grouped.indexOf(name) !== n), [], 'a tool is in two groups')
    // The planner is a library function known under more than one name; an old name has no group of its own
    const old = new Set(LEGACY_TOOLS.map((tool) => tool.name))
    assert.deepEqual([...every].filter((name) => groupOf(name) === 'other' && !old.has(name)), [])
    assert.deepEqual(grouped.filter((name) => !every.has(name)), [])
  })

  it('A line is sent its loaded tools, then find_tools and use_tool; the rest are deferred, and find_tools names them all under their groups', () => {
    for (const line of LINES) {
      const all = modelToolSpecs(LISTS[line], { canSee: false, line })
      const specs = lineToolSpecs(LISTS[line], { canSee: false, line })
      const loaded = all.filter((spec) => LOADED[line].includes(spec.name))
      assert.deepEqual(specs.tools.map((spec) => spec.name), [...loaded.map((spec) => spec.name), FIND_TOOLS, USE_TOOL], line)
      // A loaded tool is sent exactly as before
      assert.deepEqual(specs.tools.slice(0, -2), loaded)
      assert.deepEqual([...specs.tools.slice(0, -2), ...specs.deferred].map((spec) => spec.name).sort(), all.map((spec) => spec.name).sort())
      assert.deepEqual(reachable(specs.tools).sort(), all.map((spec) => spec.name).sort(), `${line}: every deferred tool is named in find_tools`)
    }
    // What stops and what reports is in the list whatever it is called for
    for (const name of ['report', 'stop_routine', 'cancel_task', 'task_status']) assert.ok(LOADED.work.includes(name), name)
    for (const name of ['say', 'whisper', 'stop_work', 'work_line_status', 'tell_work_line']) assert.ok(LOADED.talk.includes(name), name)
    // Without a line there is no roster
    assert.deepEqual(lineToolSpecs(LINE_TOOLS.work, { canSee: false }).deferred, [])
  })

  // What a line is sent every turn (for a model that cannot see pictures), in characters of JSON. Before the roster it
  // was every tool: work 69,196, talk 22,653, helpers 23,513 (the ceilings in tool-list.test.ts, which stay on the
  // whole). With it: work 19,302 (19 loaded tools 17,256 + find_tools 1,461 + use_tool 585), talk 8,580, helpers
  // 13,383. A tool moved into LOADED costs its whole definition here every turn; one that stays deferred costs its
  // name in find_tools' description.
  // Worlds: base_methods joins the loaded tools of the work and talk lines (1,467 characters: it is now where a bot
  // looks up where things are), and remember says that its notes are this world's and the bot's own and that places go
  // to the base's locations (+61). work 19,302 → 20,830 (ceiling 19,350 → 20,850), talk 8,580 → 10,108 (ceiling
  // 8,600 → 10,150); helpers load neither and are unchanged.
  // The talk line chooses what it listens to: tell_work_line gains reports, say and whisper gain listen (+934 together),
  // and report says that whether a plain note wakes the talk line is the talk line's choice for the job (+202).
  // work 20,830 → 21,032 (ceiling 20,850 → 21,050), talk 10,108 → 11,042 (ceiling 10,150 → 11,050).
  // trace_network (following a cable, pipe or conduit along its joins) is a found tool of the work and helper lines:
  // its name in find_tools' description is +15 on each. helper 13,399 → 13,414 (ceiling 13,400 → 13,450).
  // Block queue and routine report-to-work: shared failIfBusy on loaded block/screen tools, turn/feed mentions on
  // find_machines/inspect_block/open_screen, and report's "to" parameter (+507 work, +90 helper).
  // work 21,539 (ceiling 21,050 → 21,600), helper 13,504 (ceiling 13,450 → 13,550).
  // go_to (loaded on the work line) gains maxWalk from terrainTravel (+75 work).
  // work 21,614 (ceiling 21,600 → 21,650).
  // go_to (loaded on the work line) gains ignoreThreats (+96 work).
  // work 21,685 (ceiling 21,650 → 21,720).
  for (const [line, ceiling] of [['work', 21_720], ['talk', 11_050], ['helper', 13_550]] as const) {
    it(`Against growing back: what the ${line} line is sent every turn is at most ${ceiling.toLocaleString('en-US')} characters`, () => {
      const specs = lineToolSpecs(LISTS[line], { canSee: false, line })
      const sizes = specs.tools.map((spec) => ({ name: spec.name, chars: JSON.stringify(spec).length })).sort((a, b) => b.chars - a.chars)
      assert.ok(
        size(specs.tools) <= ceiling,
        `The ${line} line's list is now ${size(specs.tools)} characters (${specs.tools.length} tools), over the limit of ${ceiling}.\n` +
          'These characters are sent every turn. A tool belongs in LOADED (src/tools/roster.ts) when it is among the most called or is needed to stop or report; otherwise leave it deferred.\n' +
          sizes.map((s) => `  ${String(s.chars).padStart(5)}  ${s.name}`).join('\n'),
      )
    })
  }

  it('find_tools says how a found tool is reached: through use_tool, or by its own name where the model API loads it', () => {
    const call = lineToolSpecs(LINE_TOOLS.work, { canSee: false, line: 'work' }).tools.find((spec) => spec.name === FIND_TOOLS)!
    const reference = lineToolSpecs(LINE_TOOLS.work, { canSee: false, line: 'work', foundBy: 'reference' }).tools.find((spec) => spec.name === FIND_TOOLS)!
    assert.match(call.description, /^Find a tool that is not in your tool list; .* and you get each matching tool's description and input schema\. Then run the tool with use_tool \{name, input\}\.\nTools by group:\nworld: get_status, look_around, scan_area, trace_network, find_blocks, inspect_entity\n/)
    assert.match(reference.description, /and the matching tools join your tool list: call them by name from then on/)
    assert.match(call.description, /\nterrain: flatten_area, clear_area, fill_area, dig_blocks, place_blocks\n/)
    assert.match(call.description, /\ncomputers: computer_shell, computer_edit, computer_screen\n/)
    assert.deepEqual(call.inputSchema, { type: 'object', properties: { query: { type: 'string', description: 'Tool names ("flatten_area fill_area"), one group name ("terrain"), or words for what you want to do ("place blocks in a row").', maxLength: 200 } }, required: ['query'] })
  })
})

describe('the roster: searching', () => {
  const entry = (name: string, description: string, properties: Record<string, object> = {}, reach: RosterEntry['reach'] = 'call'): RosterEntry => ({ name, description, inputSchema: { type: 'object', properties }, reach })
  const ENTRIES = [
    entry('dig_blocks', 'Dig specific blocks, nearest first.', { blocks: { type: 'array', description: 'Positions to dig.' } }),
    entry('place_blocks', 'Place blocks from your inventory.', { item: { type: 'string', description: 'Item id.' } }),
    entry('fill_area', 'Fill a box with one kind of block.', { item: { type: 'string' }, shape: { type: 'string' } }),
    entry('computer_shell', 'Run a command line on an OpenComputers computer.', { command: { type: 'string' } }),
    entry('give_items', 'Walk up to a player and toss items to them.', { player: { type: 'string' } }),
    entry('list_stock', 'Everything stored around you as one table.', { radius: { type: 'integer' } }, 'program'),
    entry('haul_items', 'Carry items from one container to another.', {}, 'routine'),
  ]
  const names = (query: string) => {
    const m = searchRoster(ENTRIES, ['go_to', 'withdraw_items'], query)
    return { by: m.by, found: m.found.map((e) => e.name), more: m.more.map((e) => e.name), loaded: m.loaded }
  }

  it('Tool names give exactly those tools; a group name gives the group; words are matched in names first, then descriptions, then parameters', () => {
    assert.deepEqual(names('fill_area dig_blocks'), { by: 'names', found: ['fill_area', 'dig_blocks'], more: [], loaded: [] })
    assert.deepEqual(names('terrain'), { by: 'group', found: ['dig_blocks', 'place_blocks', 'fill_area'], more: [], loaded: [] })
    // The group in the singular, or a word of the name
    assert.deepEqual(names('computer').found, ['computer_shell'])
    assert.deepEqual(names('computers'), { by: 'group', found: ['computer_shell'], more: [], loaded: [] })
    assert.deepEqual(names('digging a hole').found, ['dig_blocks'])
    // "blocks" is in two names and one description; the name counts more, and what is far behind is only named
    assert.deepEqual(names('place blocks in a row'), { by: 'words', found: ['place_blocks', 'dig_blocks'], more: ['fill_area'], loaded: [] })
    // A parameter's name finds its tools
    assert.deepEqual(names('shape').found, ['fill_area'])
    assert.deepEqual(names('toss to a player').found, ['give_items'])
  })

  it('A library function is shown whole when it is asked for by name or nothing else matches, and otherwise only named; a tool already in the list is said to be; nothing found says how to search', () => {
    assert.deepEqual(names('list_stock'), { by: 'names', found: ['list_stock'], more: [], loaded: [] })
    assert.deepEqual(names('stored table').found, ['list_stock'])
    assert.deepEqual(names('items'), { by: 'group', found: ['give_items'], more: ['haul_items'], loaded: ['withdraw_items'] })
    assert.deepEqual(names('go_to'), { by: 'names', found: [], more: [], loaded: ['go_to'] })
    const text = (query: string) => foundText(searchRoster(ENTRIES, ['go_to'], query), query, ['terrain', 'items'])
    assert.deepEqual(text('go_to'), { content: 'Already in your tool list: go_to. Search by a tool\'s name, by a group (terrain, items), or by words for what the tool does.', references: [] })
    assert.deepEqual(text('teleport'), { content: 'No tool matches "teleport". Search by a tool\'s name, by a group (terrain, items), or by words for what the tool does.', references: [] })
    // What the model reads of a found tool: how to call it, what it does, what it takes
    assert.deepEqual(text('computer_shell'), {
      content: 'Found 1 tool.\n\n## computer_shell (computers)\nCall: use_tool {"name": "computer_shell", "input": {…}}\nRun a command line on an OpenComputers computer.\ninput: {"type":"object","properties":{"command":{"type":"string"}}}',
      references: ['computer_shell'],
    })
    // One that is reached only from programs has no definition the model API could load: no references
    const lib = text('list_stock')
    assert.match(lib.content, /\nCall: in a program: await tool\("list_stock", \{…\}\); or use_tool \{"name": "list_stock", "input": \{…\}\}\n/)
    assert.deepEqual(lib.references, [])
    assert.match(text('haul_items').content, /\nCall: in a routine only: await tool\("haul_items", \{…\}\)\n/)
    assert.match(text('terrain').content, /^The terrain group: 3 tools\./)
  })

  it('use_tool stands for the call it names: a string of JSON as its input is read, and a call without a name says what is needed', () => {
    assert.deepEqual(unwrapCall('go_to', { x: 1 }), { name: 'go_to', input: { x: 1 } })
    assert.deepEqual(unwrapCall(USE_TOOL, { name: 'dig_blocks', input: { blocks: [] } }), { name: 'dig_blocks', input: { blocks: [] }, via: USE_TOOL })
    assert.deepEqual(unwrapCall(USE_TOOL, { name: 'get_status' }), { name: 'get_status', input: {}, via: USE_TOOL })
    assert.deepEqual(unwrapCall(USE_TOOL, { name: 'dig_blocks', input: '{"blocks":[]}' }), { name: 'dig_blocks', input: { blocks: [] }, via: USE_TOOL })
    assert.match(unwrapCall(USE_TOOL, { input: {} }).problem!, /^use_tool needs "name"/)
    assert.match(unwrapCall(USE_TOOL, { name: USE_TOOL, input: {} }).problem!, /give that tool's name/)
    assert.match(unwrapCall(USE_TOOL, { name: 'dig_blocks', input: 'not json' }).problem!, /must be a JSON object/)
    assert.match(unwrapCall(USE_TOOL, { name: 'dig_blocks', input: '[1]' }).problem!, /must be a JSON object/)
    // The whole of use_tool's input written as a string
    assert.deepEqual(unwrapCall(USE_TOOL, '{"name":"dig_blocks","input":"{\\"blocks\\":[]}"}'), { name: 'dig_blocks', input: { blocks: [] }, via: USE_TOOL })
  })
})

describe('the roster: in a turn', () => {
  it('The work line searches, gets the tool with its parameters, and runs it through use_tool: the log and the result are the tool\'s own, and the list it is sent never changes', async ({ h }) => {
    h.llm.enqueue(
      reply('', [{ id: 'f1', name: FIND_TOOLS, input: { query: 'dig_blocks' } }]),
      reply('', [{ id: 'u1', name: USE_TOOL, input: { name: 'dig_blocks', input: { blocks: [{ x: 1, y: 64, z: 1 }] } } }]),
      reply('Digging.'),
    )
    await hears(h, told('Dig the block at 1,64,1'))
    const [first, second, third] = h.llm.requests as [GenerateRequest, GenerateRequest, GenerateRequest]
    const result = (req: GenerateRequest, id: string) => req.messages.at(-1)!.content.find((p): p is ToolResultPart => p.type === 'tool_result' && p.toolCallId === id)!
    const found = result(second, 'f1')
    assert.match(found.content, /^Found 1 tool\.\n\n## dig_blocks \(terrain\)\nCall: use_tool \{"name": "dig_blocks", "input": \{…\}\}\nDig specific blocks, nearest first/)
    assert.match(found.content, /\ninput: \{"type":"object","properties":\{"blocks":/)
    assert.deepEqual(found.toolReferences, ['dig_blocks'])
    // The task was started as by a call of dig_blocks itself
    assert.match(result(third, 'u1').content, /^Task t1 \(dig\) started\./)
    assert.deepEqual(h.game.callsOf('task.start').map((c) => (c.task as { type: string }).type), ['dig'])
    // The same list in every step, and no deferred definitions for a model API that does not load them
    assert.deepEqual([second.tools, third.tools], [first.tools, first.tools])
    assert.deepEqual([first.deferredTools, third.deferredTools], [undefined, undefined])
    // The search's result is still in the conversation in the last step: what was found is not looked up again
    assert.equal(third.messages.some((m) => m.role === 'user' && m.content.some((p) => p.type === 'tool_result' && p.toolCallId === 'f1')), true)
    // The log names the tool that ran, with its own input
    const calls = h.log.recent(0, 200).filter((e) => e.kind === 'tool_call').map((e) => [e.who, e.text])
    assert.deepEqual(calls, [[FIND_TOOLS, '{"query":"dig_blocks"}'], ['dig_blocks', '{"blocks":[{"x":1,"y":64,"z":1}]}']])
    // In the history the model's own call stays as it made it
    const stored = h.history.get().turns.at(-1)!.messages
    assert.deepEqual(stored.flatMap((m) => (m.role === 'assistant' ? m.content.flatMap((p) => (p.type === 'tool_call' ? [p.name] : [])) : [])), [FIND_TOOLS, USE_TOOL])
  })

  it('What was found lasts with the history: a brain started again on the same data sends the search\'s result along, references and all', async ({ h }) => {
    h.llm.enqueue(reply('', [{ id: 'f1', name: FIND_TOOLS, input: { query: 'computers' } }]), reply('Found them.'))
    await hears(h, told('Look at the computer tools'))
    await h.agent.stop()
    const again = makeAgent({ dir: h.dir })
    again.llm.enqueue(reply('Still here.'))
    await hears(again, told('Go on'))
    const parts = again.llm.requests[0]!.messages.flatMap((m) => (m.role === 'user' ? m.content.filter((p): p is ToolResultPart => p.type === 'tool_result') : []))
    assert.deepEqual(parts.map((p) => p.toolReferences), [['computer_shell', 'computer_edit', 'computer_screen']])
    assert.match(parts[0]!.content, /^The computers group: 3 tools\./)
    assert.deepEqual(again.llm.requests[0]!.tools, h.llm.requests[0]!.tools)
  })

  it('A model API that loads found tools itself gets the deferred definitions with every request, and find_tools tells the model to call what it found by name', async ({ h }) => {
    h.llm.loadsFoundTools = true
    h.llm.enqueue(reply('', [{ id: 'f1', name: FIND_TOOLS, input: { query: 'terrain' } }]), reply('', [{ id: 'd1', name: 'fill_area', input: { x1: 0, y1: 64, z1: 0, x2: 1, y2: 64, z2: 1, item: 'minecraft:dirt' } }]), reply('Filling.'))
    await hears(h, told('Fill it'))
    const [first, second, third] = h.llm.requests as [GenerateRequest, GenerateRequest, GenerateRequest]
    const specs = lineToolSpecs(LINE_TOOLS.work, { canSee: false, line: 'work', foundBy: 'reference' })
    assert.deepEqual([first.tools, first.deferredTools], [specs.tools, specs.deferred])
    assert.deepEqual([second.tools, second.deferredTools, third.deferredTools], [first.tools, first.deferredTools, first.deferredTools])
    assert.deepEqual((second.messages.at(-1)!.content[0] as ToolResultPart).toolReferences, ['flatten_area', 'clear_area', 'fill_area', 'dig_blocks', 'place_blocks'])
    assert.match((third.messages.at(-1)!.content[0] as ToolResultPart).content, /^Task t1 \(fill\) started\./)
  })

  it('A deferred tool called by name without a search runs all the same; with wrong arguments the error shows what it takes; the other line\'s business stays the other line\'s through use_tool too', async ({ h }) => {
    const direct = await ok(modelCalls(h, 'get_status'), /^Alu: online/)
    assert.equal(await ok(modelCalls(h, USE_TOOL, { name: 'get_status' })), direct)
    await fails(modelCalls(h, USE_TOOL, { name: 'dig_blocks', input: {} }), /^Invalid arguments for dig_blocks: blocks is required\ndig_blocks's input schema: \{"type":"object","properties":\{"blocks":/)
    // A loaded tool's parameters are in the list already
    await fails(modelCalls(h, 'go_to', {}), without(/input schema/))
    assert.equal(await fails(modelCalls(h, USE_TOOL, { input: {} })), 'use_tool needs "name": the name of the tool to run, and "input": that tool\'s input.')
    await fails(modelCalls(h, USE_TOOL, { name: 'say', input: { text: 'hi' } }), /^Not done: "say" is not yours: /)
    await fails(lineCalls(h, 'talk', USE_TOOL, { name: 'dig_blocks', input: { blocks: [{ x: 1, y: 64, z: 1 }] } }, 'Alu dig that'), /^Not done: "dig_blocks" acts with the body/)
    assert.equal(h.game.callsOf('task.start').length, 0)
    await fails(modelCalls(h, USE_TOOL, { name: 'fly_to_the_moon', input: {} }), /^There is no tool named "fly_to_the_moon"\. Your tools: report, .*find_tools, use_tool\. By find_tools and use_tool: get_status, /)
  })

  it('The talk line and a helper search their own rosters: each finds what its line has and nothing of another\'s', async ({ h }) => {
    const talk = await lineCalls(h, 'talk', FIND_TOOLS, { query: 'share_waypoint dig_blocks' }, 'Alu where is it')
    // dig_blocks is the work line's: the talk line's search does not know it
    assert.match(talk.content, /^Found 1 tool\.\n\n## share_waypoint \(chat\)/)
    assert.doesNotMatch(talk.content, /dig_blocks/)
    assert.match((await lineCalls(h, 'talk', FIND_TOOLS, { query: 'computer_shell' }, 'Alu where is it')).content, /^No tool matches "computer_shell"\. On the work line \(hand over with tell_work_line\): computer_shell\./)
    assert.match((await lineCalls(h, 'talk', FIND_TOOLS, { query: 'travel' }, 'Alu come here')).content, /^No tool matches "travel"\. On the work line \(hand over with tell_work_line\): go_to, go_to_player, follow_player, go_home\./)
    assert.match((await lineCalls(h, 'talk', FIND_TOOLS, { query: 'travel move walk to player follow player' }, 'Alu come here')).content, /On the work line \(hand over with tell_work_line\): .*go_to_player/)
    assert.match((await lineCalls(h, 'talk', FIND_TOOLS, { query: 'find_recipes' }, 'Alu how do I craft it')).content, /^No tool matches "find_recipes"\. Helper tools \(put the question to ask\): find_recipes\./)
    assert.match((await lineCalls(h, 'talk', FIND_TOOLS, { query: 'probe_block' }, 'Alu can you dig that')).content, /^No tool matches "probe_block"\. Helper tools \(put the question to ask\): probe_block\./)
    assert.match((await modelCalls(h, FIND_TOOLS, { query: 'whisper' })).content, /^No tool matches "whisper"\. On the talk line \(it speaks to players; tell it with report or in the text that ends your turn\): whisper\./)
    await ok(lineCalls(h, 'talk', FIND_TOOLS, { query: 'waypoint' }, 'Alu where is it'), /^Found 1 tool\.\n\n## share_waypoint \(chat\)/)
    await ok(lineCalls(h, 'talk', USE_TOOL, { name: 'get_status' }, 'Alu how are you'), /^Alu: online/)
    // One word finds both tools that look into containers
    const containers = await modelCalls(h, FIND_TOOLS, { query: 'container' })
    for (const name of ['find_in_containers', 'list_containers']) assert.ok(containers.content.includes(`## ${name} (storage)`), `${name}: ${containers.content.slice(0, 200)}`)
    assert.equal(groupOf('find_in_containers'), groupOf('list_containers'))
    await ok(helperCalls(h, FIND_TOOLS, { query: 'quests' }), /^The quests group: 2 tools. Already in your tool list: read_guide\.\n\n## find_quests \(quests\)/)
    // A helper's programs can call the library: a library function is found too, with how it is reached
    await ok(helperCalls(h, FIND_TOOLS, { query: 'list_stock' }), /## list_stock \(storage\)\nCall: in a program: await tool\("list_stock", \{…\}\)/)
    await fails(helperCalls(h, USE_TOOL, { name: 'remember', input: { key: 'a', text: 'b' } }), /^Not done: "remember" records something/)
  })

  it('In the wrap-up step after the step limit, a speaking tool run through use_tool still runs and anything else is refused', async () => {
    const h = makeAgent({ helper: true, talkSettings: { maxSteps: 1 } })
    h.talk.enqueue(
      reply('', [{ id: 'a', name: 'work_line_status', input: {} }]),
      reply('', [{ id: 'b', name: USE_TOOL, input: { name: 'say', input: { text: 'The base is at 1,64,2' } } }, { id: 'c', name: USE_TOOL, input: { name: 'get_status' } }]),
    )
    await hears(h, chat('Steve', 'Alu where is the base'))
    const results = h.log.recent(0, 200).filter((e) => e.agent === 'talk' && e.kind === 'tool_result').map((e) => [e.who, e.isError === true])
    assert.deepEqual(results, [['work_line_status', false], ['say', false], ['get_status', true]])
  })
})
