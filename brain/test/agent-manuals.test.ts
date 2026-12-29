import assert from 'node:assert/strict'
import path from 'node:path'
import { describe, it as base } from 'vitest'
import { truncateOldToolResults } from '../src/agent/compaction.ts'
import { manualsInContext } from '../src/agent/context.ts'
import { commonPrompt, corePrompt, defaultPersona } from '../src/agent/prompt.ts'
import { setFallbackLanguage } from '../src/i18n/index.ts'
import type { Message } from '../src/llm/index.ts'
import { ManualStore, manualText } from '../src/store/manuals.ts'
import { DEFAULT_MANUALS_DIR, chat, makeAgent, reply, told } from './agent-harness.ts'
import { hears } from './tool-harness.ts'

const it = base.extend('h', () => makeAgent())

/** The line for the model that says "which manuals' contents are still in this conversation". */
function manualLine(userText: string): string {
  return userText.split('\n').find((l) => l.startsWith('Manuals in this conversation:')) ?? ''
}

describe('manuals: the prompt lists only a table, and they are read when needed', () => {
  it("Both lines' system prompts have the table of manuals (the default ones and the owner's, each with a sentence on when to read it), and the details of each kind of job aren't in the prompt; the work line's says to read before acting, the talk line's only that it can read them too", async ({ h }) => {
    h.manuals.save({ name: 'base-layout', summary: 'When you need to find the storage, machines or crafting tables in the base.', body: 'The storage is around (100,64,200).' })
    await hears(h, chat('Steve', 'Alu are you there'), told('Go to the storage'))
    const work = h.llm.requests[0]!.system ?? ''
    const talk = h.talk.requests[0]!.system ?? ''
    for (const system of [work, talk]) {
      assert.match(system, /^# Manuals$/m)
      for (const name of ['blueprint', 'crafting', 'containers', 'terrain', 'travel', 'quests']) {
        assert.match(system, new RegExp(`^- ${name}: .{8,}$`, 'm'), `the catalogue lists ${name}`)
      }
      assert.match(system, /^- base-layout \(written by the owner\): When you need to find the storage, machines or crafting tables in the base\.$/m)
      // The body of the manual isn't in the prompt: it only appears when the model goes and reads it
      assert.equal(system.includes('The storage is around (100,64,200)'), false)
      assert.equal(/needsClimbingBlocks|maxFillDepth|craftingTool|Tinkers/.test(system), false)
    }
    assert.match(work, /Before one of the kinds of job below, read its manual with read_manual, unless "Current state" says its text is still in this conversation\./)
    assert.match(talk, /How each kind of job is done is written in the manuals; read one with read_manual\./)
    assert.equal(talk.includes('read its manual with read_manual'), false)
  })

  it('How long the Chinese system prompts may get: the core of each line, and the whole prompt with the table of manuals', async () => {
    // The limits below are in Chinese characters
    setFallbackLanguage('zho')
    const h = makeAgent()
    h.manuals.save({ name: '基地布局', summary: '要在基地里找仓库、机器、工作台时看。', body: '仓库在 (100,64,200) 一带。' })
    await hears(h, chat('Steve', 'Alu 在吗'), told('去仓库'))
    const work = h.llm.requests[0]!.system ?? ''
    const talk = h.talk.requests[0]!.system ?? ''
    assert.match(work, /先用 read_manual 看完再动手/)
    assert.match(talk, /各类活具体怎么做写在手册里；用 read_manual 读。/)
    // The user asked for preparing the inventory, checking for its own mistakes and basic game units to be included;
    // the work line's core is now 2,450 characters, details stay in the manuals, and no whole manual goes into every
    // turn.
    // The talk line's says that a place a person has to find goes out as a map waypoint.
    // Both → 2,550: the sentence on planner now says when to start from it and that a saved plan is read
    // before a new one is solved (about 25 characters more on the talk line, 30 on the work line), now 2,542 and 2,533
    // Talk line → 3,000: what it reads itself and what goes to ask, how ask waits and what to do while an answer is
    // still out (about 450 characters more, now 2,987); its tool list is some 9,800 characters shorter for it.
    // Work line → 2,750: the sentence on sending a helper off with start_helper
    // Talk line → 3,100: chat lines carry only the speaker's position and dimension, and what a player points at,
    // holds and wears is asked with inspect_entity, which took the place of get_player_position (about 90 characters
    // more, 2,987 → 3,077); the work line's core went from 2,700 to 2,725 within its limit
    // Both: the sentence on the tools that are found with find_tools (about 135 characters each); the tool lists
    // are 14,000 (talk) and 50,000 (work) characters shorter for it. Talk 3,077 → 3,239 (ceiling 3,100 → 3,250), work 2,725 → 2,883
    // (ceiling 2,750 → 2,900)
    // Worlds: what is recorded where (base methods with locations and setups, manuals, memory), and on the talk line
    // where the owner writes lasting rules. Talk 3,239 → 3,436 (ceiling 3,250 → 3,450), work 2,883 → 2,991 (ceiling 2,900 → 3,000)
    // The talk line chooses what it listens to: when chat wakes it and when to add listen (about 175 characters), and
    // that reports: "all" makes each report of a job wake it (about 80); the work line is told that the job's message
    // says which reports are heard (about 75). Talk 3,436 → 3,693 (ceiling 3,450 → 3,700), work 2,991 → 3,061 (ceiling 3,000 → 3,075)
    // Talk line: full 3D coordinates and ranges in say/whisper highlight in-world and link in chat (+104 chars, 3,693 → 3,797; ceiling 3,700 → 3,825)
    const ceilings = { talk: 3825, work: 3075 } as const
    for (const line of ['talk', 'work'] as const) assert.ok(corePrompt(line, 'Alu').length <= ceilings[line], `the ${line} core prompt is ${corePrompt(line, 'Alu').length} chars`)
    // The table of manuals has one limit of its own, here and nowhere else: a manual added to brain/manuals/ adds its
    // line (name and "when to read it") to every prompt, and this is the number to raise for it. The limits on the
    // whole prompts below, and those on a request's tokens in agent-history.test.ts and panel.test.ts, don't count it
    // again. The work line's table with the owner's manual of this test: 1,376 characters for 19 shipped manuals
    const table = (system: string): string => /^# 手册\n[\s\S]*?(?=\n# |(?![\s\S]))/m.exec(system)?.[0] ?? assert.fail('the prompt has a table of manuals')
    assert.ok(table(work).length < 1450, `the work line's table of manuals is ${table(work).length} chars`)
    assert.ok(table(talk).length <= table(work).length + 20, `the talk line's table of manuals is ${table(talk).length} chars`)
    // The rest of each prompt (the core, the base methods' section, memory, the current state), without the table:
    // work 3,365, talk 4,101
    const rest = { work: work.length - table(work).length, talk: talk.length - table(talk).length }
    assert.ok(rest.work < 3400, `the work system prompt without its table of manuals is ${rest.work} chars`)
    assert.ok(rest.talk < 4175, `the talk system prompt without its table of manuals is ${rest.talk} chars`)
  })

  it("The talk line's prompt has two facts: only writing without calling a tool ends the turn; what takes many steps to look up can be given to the work line, with the steps per turn of each line taken from the settings. The work line's prompt has neither", async () => {
    const h = makeAgent({ settings: { lineSteps: { talk: 12, work: 80 } } })
    await hears(h, chat('Steve', 'Alu are you there'), told('Go to the storage'))
    const talk = h.talk.requests[0]!.system ?? ''
    const facts =
      '- A step that only writes text ends the turn: a promise without a tool call or a handoff is followed up by nobody.'
    const steps =
      "- Your step limit per turn is 12 (then one more step, talking only); the work line's is 80."
    assert.ok(talk.includes(facts), talk.slice(0, 1800))
    assert.ok(talk.includes(steps), talk.slice(0, 3600))
    assert.equal((h.llm.requests[0]!.system ?? '').includes('ends the turn'), false)
    // When nobody gives these two numbers the defaults are used: 20 and 60
    assert.match(corePrompt('talk', 'Alu'), /Your step limit per turn is 20 \(then one more step, talking only\); the work line's is 60\./)
  })

  it("The owner wrote in the settings what this world is called and its rules: both lines' system prompts have this section every turn, with the original words and stating that these are the owner's for this world and not its memory; when the owner changes it, the next turn has the new one; with neither written there is no such section", async () => {
    const h = makeAgent({ settings: { environment: { name: 'Test server', rules: 'Use materials freely, no need to ask me about each one.\nLeave the row of chests at (100,64,200) alone.' } } })
    h.memory.set('note', 'Steel ingots are in the main storage')
    await hears(h, chat('Steve', 'Alu are you there'), told('Go to the storage'))
    const section = '# This world\nYou are in the world "Test server". What follows was written by the owner for this world; it is theirs, not your memory, and other worlds have their own.\nThe owner\'s rules for this world, in their own words:\nUse materials freely, no need to ask me about each one.\nLeave the row of chests at (100,64,200) alone.\n\n# Base methods\n'
    for (const system of [h.llm.requests[0]!.system ?? '', h.talk.requests[0]!.system ?? '']) assert.ok(system.includes(section), system.slice(-600))

    // Moved to production: the owner wrote only the name and no rules
    h.settings.environment = { name: 'Main server', rules: '' }
    await hears(h, told('Go once more'))
    const moved = h.llm.requests.at(-1)!.system ?? ''
    assert.ok(moved.includes('# This world\nYou are in the world "Main server". The owner has written no rules for this world.\n\n# Base methods\n'), moved.slice(-400))
    assert.equal(moved.includes('Use materials freely'), false)
    // Only rules, no name
    h.settings.environment = { name: '', rules: 'Mine in the mining world.' }
    await hears(h, told('Go once more'))
    assert.ok((h.llm.requests.at(-1)!.system ?? '').includes('# This world\nWhat follows was written by the owner for this world; it is theirs, not your memory, and other worlds have their own.\nThe owner\'s rules for this world, in their own words:\nMine in the mining world.\n\n# Base methods\n'))
    // Both empty: the section isn't there
    h.settings.environment = { name: ' ', rules: '' }
    await hears(h, told('Go once more'))
    assert.equal((h.llm.requests.at(-1)!.system ?? '').includes('# This world'), false)
  })

  it("Both lines' prompts: the common part is the same; the talk line's begins with who sees what it writes and what to use for speaking in the game, the work line's says that it operates the body and how it reports; neither has the other's part", async ({ h }) => {
    await hears(h, chat('Steve', 'Alu are you there'), told('Go to the storage'))
    const work = h.llm.requests[0]!.system ?? ''
    const talk = h.talk.requests[0]!.system ?? ''
    const common = commonPrompt('Alu')
    assert.ok(work.startsWith(common) && talk.startsWith(common))
    assert.match(common, /The talk line: talks to people, orchestrates, does quick lookups\.\n- The work line: operates the body, designs, solves problems\./)
    // This fact is the first item in the talk line's own part
    assert.ok(
      talk.slice(common.length).startsWith(
        '\n\n# You are the talk line\n- **Your text reaches only the owner, outside the game**, and is how you answer their direct messages. Players hear you through say (public), whisper (one person) and share_waypoint (a place people save to their map, named as they would look for it). A place meant for one person goes by whisper, with the coordinates. Squad mates have no waypoints: whisper them coordinates and dimension. The work line hears you through tell_work_line.\n',
      ),
    )
    // Not a sentence of the kind "what you write is what you say" is left
    assert.equal(/text you write is what you say|what you write is said|writing nothing (means|is) (saying|not speaking)/i.test(talk), false)
    assert.match(talk, /You are the voice, the work line is the hands: answer read-only world, recipe and network lookups yourself/)
    assert.match(talk, /stop_work halts everything at once/)
    assert.equal(talk.includes('# Work is done through tasks'), false)
    assert.ok(work.slice(common.length).startsWith('\n\n# You are the work line\n- You operate the body. Jobs come from the talk line, marked "From the talk line"'))
    assert.match(work, /Your text reaches only the talk line, which passes it on to people/)
    // Both lines are told the same fact (not an order): when a task or routine the work line started ends, it goes on
    // by itself; what it leaves while still working is only background, and only what it leaves once it has stopped
    // wakes the talk line
    assert.match(talk, /The work line wakes itself when its tasks and routines end\. Its questions and what it leaves when it stops arrive under "For you to handle"; its other reports are background, unless you handed the job over with reports: "all"\./)
    // When public chat wakes it, and that listening for a reply is its own choice
    assert.match(talk, /\n- Chat wakes you when it carries your name; whispers and direct messages from your owners always do\. Add listen to a say or whisper that expects a reply: it covers one reply, so add it each time you ask\.\n/)
    assert.match(work, /That text wakes the talk line once you have stopped \(no task on the body, no routine running\)\. Use report, /)
    assert.match(work, /# Work is done through tasks/)
    assert.equal(work.includes('# Speaking style'), false)
    // The prompt doesn't present tools only the other line has as "yours": the work line's doesn't mention
    // tell_work_line, and the talk line isn't taught to start tasks
    assert.equal(work.includes('tell_work_line'), false)
    assert.equal(/queue: true/.test(talk), false)
  })

  it("What the owner changes on the panel is the talk line's speaking style: it becomes his version with everything else as before; the work line's prompt doesn't have it", async () => {
    const h = makeAgent({ settings: { persona: '- Speak only like a pirate, and call yourself {{name}}.' } })
    await hears(h, chat('Steve', 'Alu are you there'), told('Go to the storage'))
    const talk = h.talk.requests[0]!.system ?? ''
    assert.match(talk, /# Speaking style\n- Speak only like a pirate, and call yourself Alu\.\n\n# Remembering/)
    assert.equal(talk.includes(defaultPersona().split('\n')[1]!), false, 'the default style is not mixed in')
    assert.match(talk, /\*\*Your text reaches only the owner, outside the game\*\*/)
    assert.match(talk, /^# Manuals$/m)
    assert.equal((h.llm.requests[0]!.system ?? '').includes('pirate'), false)
  })

  it('A manual that was read: the "Current state" of every later turn says that its text is still in the conversation; once the owner changes that manual it no longer counts as read', async ({ h }) => {
    h.llm.enqueue(reply('', [{ name: 'read_manual', input: { name: 'blueprint' } }]), reply(''))
    await hears(h, told('Build a house by the blueprint'))
    assert.equal(manualLine(h.llm.lastUserText(0)), 'Manuals in this conversation: none; read_manual before you start a kind of job.')
    // The tool result is the whole manual
    assert.match(h.llm.lastUserText(1), /^Manual "blueprint": /)

    await hears(h, told('Put it at 100 64 200'))
    assert.equal(manualLine(h.llm.lastUserText(2)), 'Manuals in this conversation: blueprint; read_manual the others before you start that kind of job.')

    // The owner changed this manual on the panel: the copy the model has is the old one
    h.manuals.save({ name: 'blueprint', summary: 'Before building a house (the rules of our server).', body: 'Always ask me first, no clearing on your own.' })
    await hears(h, told('Go ahead'))
    assert.equal(manualLine(h.llm.lastUserText(3)), 'Manuals in this conversation: none; read_manual before you start a kind of job.')
  })

  it('The talk line can read manuals too; it doesn\'t act, so its state doesn\'t have the sentence "read before you start", and only mentions the ones it read that are still there', async ({ h }) => {
    h.talk.enqueue(reply('', [{ name: 'read_manual', input: { name: 'crafting' } }]), reply('Look up the recipe first, then the stock'))
    await hears(h, chat('Steve', 'Alu how do you usually make things'))
    assert.equal(manualLine(h.talk.lastUserText(0)), '')
    assert.match(h.talk.lastUserText(1), /^Manual "crafting": /)
    await hears(h, chat('Steve', 'Alu in more detail'))
    assert.equal(manualLine(h.talk.lastUserText(2)), 'Manuals in this conversation: crafting.')
    // Each line has a context of its own: the talk line having read it doesn't mean the work line has
    await hears(h, told('Make a blade'))
    assert.equal(manualLine(h.llm.lastUserText(0)), 'Manuals in this conversation: none; read_manual before you start a kind of job.')
  })

  it("Once history compaction has folded an earlier manual's text into the summary, it no longer counts as read, while the one read most recently is still there", async () => {
    // The history limit is lowered so that two large manuals don't fit; in auto mode the first step isn't saved on
    // its own any more, and the summary is written right away
    const h = makeAgent({ settings: { historyTokenThreshold: 3000, backgroundCompaction: false } })
    h.manuals.save({ name: 'base-layout', summary: 'When you need to find something in the base.', body: `The storage is in the east. ${'Rows and rows of chests. '.repeat(210)}` })
    h.manuals.save({ name: 'machine-list', summary: 'When you need to know which machines the base has.', body: `The lathe is on the second floor. ${'One machine after another. '.repeat(210)}` })
    h.llm.auto = (_seen, req) => (req.tools.length === 0 ? reply('<summary>The base-layout manual was read before.</summary>') : reply(''))
    h.llm.enqueue(reply('', [{ name: 'read_manual', input: { name: 'base-layout' } }]), reply(''))
    await hears(h, told('Alu where is the storage'))
    await hears(h, told('Alu got it?'))
    assert.match(manualLine(h.llm.lastUserText(2)), /^Manuals in this conversation: base-layout/)
    h.llm.enqueue(reply('', [{ name: 'read_manual', input: { name: 'machine-list' } }]), reply(''))
    await hears(h, told('Alu where is the lathe'))

    // Now the history is over the limit: the turn with the earlier one (the base layout) was replaced by the handoff
    // note, and the machine list just read is still there
    await hears(h, told('Alu tell me again where the storage is'))
    const lastTurn = h.llm.requests.findLast((r) => r.tools.length > 0)!
    const lastIndex = h.llm.requests.indexOf(lastTurn)
    assert.equal(manualLine(h.llm.lastUserText(lastIndex)), 'Manuals in this conversation: machine-list; read_manual the others before you start that kind of job.')
    const sent = JSON.stringify(lastTurn.messages)
    assert.equal(sent.includes('Rows and rows of chests'), false, 'the old manual text is gone from what the model sees')
    assert.ok(sent.includes('The base-layout manual was read before.'))
    assert.ok(sent.includes('The lathe is on the second floor'))
  })

  it('When old tool results are cut, no half manual is left: all of it is replaced with a sentence, and it no longer counts as "text still in the conversation"', () => {
    // Only the default manuals shipped with the code, none by the owner
    const manuals = new ManualStore(DEFAULT_MANUALS_DIR, path.join(DEFAULT_MANUALS_DIR, 'no-user-manuals-here'))
    const blueprint = manuals.get('blueprint')!
    const turn = (id: number, text: string): { id: number; startedAt: number; messages: Message[] } => ({
      id,
      startedAt: id,
      messages: [
        { role: 'user', content: [{ type: 'text', text: `Turn ${id}` }] },
        { role: 'assistant', content: [{ type: 'tool_call', id: `c${id}`, name: 'read_manual', input: { name: 'blueprint' } }] },
        { role: 'user', content: [{ type: 'tool_result', toolCallId: `c${id}`, content: text }] },
      ],
    })
    const turns = [turn(1, manualText(blueprint)), turn(2, 'ok'), turn(3, 'ok')]
    const flat = (ts: typeof turns) => ts.flatMap((x) => x.messages)
    assert.deepEqual(manualsInContext(flat(turns), manuals.list()), ['blueprint'])

    const { turns: shortened, changed } = truncateOldToolResults(turns)
    assert.equal(changed, true)
    const result = shortened[0]!.messages[2]!.content[0]!
    assert.equal(result.type === 'tool_result' && result.content, '[the text of manual "blueprint" was dropped from the history to save space; read_manual it again when you need it]')
    assert.deepEqual(manualsInContext(flat(shortened), manuals.list()), [])
  })
})

describe('quest book: whose progress is looked at by default', () => {
  const lines = () => ({ lines: [{ name: 'Tier 0 - Stone Age', quests: 52, complete: 1, available: 2 }], quests: 3814 })

  it('With an owner list it is that of the first person on it, even when someone else on the list said this', async () => {
    const h = makeAgent({ helper: true, settings: { owners: ['Steve', 'Alex'] } })
    h.game.handlers['quest.lines'] = lines
    // The talk line asks, and the helper that looks it up goes by the same rule
    h.helper!.enqueue(reply('', [{ name: 'list_quest_lines' }]), reply('One quest of 52 done.'))
    h.talk.enqueue(reply('', [{ name: 'ask', input: { question: 'How far along is the quest book?' } }]), reply(''))
    await hears(h, chat('Alex', 'Alu how far along is the quest book'))
    assert.deepEqual(h.game.callsOf('quest.lines'), [{ player: 'Steve' }])
    h.llm.enqueue(reply('', [{ name: 'list_quest_lines' }]), reply(''))
    await hears(h, told('See how far along the quest book is', [chat('Alex', 'Alu how far along is the quest book')]))
    assert.deepEqual(h.game.callsOf('quest.lines')[1], { player: 'Steve' })
  })

  it('Without an owner list it is that of the player who just spoke with it (the same person for the work line and for a helper the talk line asks); a command on the panel has no player, so none is given', async () => {
    const h = makeAgent({ helper: true })
    h.game.handlers['quest.lines'] = lines
    const asks = (): void => {
      h.helper!.enqueue(reply('', [{ name: 'list_quest_lines' }]), reply('One quest of 52 done.'))
      h.talk.enqueue(reply('', [{ name: 'ask', input: { question: 'How far along is the quest book?' } }]), reply(''))
    }
    asks()
    await hears(h, { type: 'panel_command', time: Date.now(), text: 'Look at the quest book' })
    assert.deepEqual(h.game.callsOf('quest.lines'), [{}])

    asks()
    await hears(h, chat('Alex', 'Alu how far along is my quest book'))
    assert.deepEqual(h.game.callsOf('quest.lines')[1], { player: 'Alex' })

    // The work line didn't hear Alex directly, but "whoever just spoke with it" concerns the same player, so it looks
    // up Alex's progress too
    h.llm.enqueue(reply('', [{ name: 'list_quest_lines' }]), reply(''))
    await hears(h, told('See how far along the quest book is', []))
    assert.deepEqual(h.game.callsOf('quest.lines')[2], { player: 'Alex' })
  })
})
