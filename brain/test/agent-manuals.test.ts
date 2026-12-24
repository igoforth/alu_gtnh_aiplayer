import assert from 'node:assert/strict'
import path from 'node:path'
import { describe, it } from 'vitest'
import { truncateOldToolResults } from '../src/agent/compaction.ts'
import { manualsInContext } from '../src/agent/context.ts'
import { commonPrompt, corePrompt, defaultPersona } from '../src/agent/prompt.ts'
import { setFallbackLanguage } from '../src/i18n/index.ts'
import type { Message } from '../src/llm/index.ts'
import { ManualStore, manualText } from '../src/store/manuals.ts'
import { DEFAULT_MANUALS_DIR, chat, makeAgent, reply, told } from './agent-harness.ts'

/** The line for the model that says "which manuals' contents are still in this conversation". */
function manualLine(userText: string): string {
  return userText.split('\n').find((l) => l.startsWith('Manuals:')) ?? ''
}

describe('manuals: the prompt lists only a table, and they are read when needed', () => {
  it("Both lines' system prompts have the table of manuals (the default ones and the owner's, each with a sentence on when to read it), and the details of each kind of job aren't in the prompt; the work line's says to read before acting, the talk line's only that it can read them too", async (t) => {
    const h = makeAgent()
    t.onTestFinished(h.cleanup)
    h.manuals.save({ name: 'base-layout', summary: 'When you need to find the storage, machines or crafting tables in the base.', body: 'The storage is around (100,64,200).' })
    h.agent.handleEvent(chat('Steve', 'Alu are you there'))
    h.agent.handleEvent(told('Go to the storage'))
    await h.agent.whenIdle()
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
    assert.match(work, /read it with read_manual first, then act/)
    assert.match(talk, /the work line reads them itself before it acts\. When you need to answer questions about such things, or want to give the work line clearer instructions, you can read them with read_manual\./)
    assert.equal(talk.includes('read it with read_manual first, then act'), false)
  })

  it('How long the Chinese system prompts may get: the core of each line, and the whole prompt with the table of manuals', async (t) => {
    // The limits below are in Chinese characters
    setFallbackLanguage('zho')
    t.onTestFinished(() => setFallbackLanguage('eng'))
    const h = makeAgent()
    t.onTestFinished(h.cleanup)
    h.manuals.save({ name: '基地布局', summary: '要在基地里找仓库、机器、工作台时看。', body: '仓库在 (100,64,200) 一带。' })
    h.agent.handleEvent(chat('Steve', 'Alu 在吗'))
    h.agent.handleEvent(told('去仓库'))
    await h.agent.whenIdle()
    const work = h.llm.requests[0]!.system ?? ''
    const talk = h.talk.requests[0]!.system ?? ''
    assert.match(work, /先用 read_manual 看完再动手/)
    assert.match(talk, /干活线动手之前会自己看。你要回答这类问题、或者想把事交代得更清楚时，可以用 read_manual 读。/)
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
    const ceilings = { talk: 3700, work: 3075 } as const
    for (const line of ['talk', 'work'] as const) assert.ok(corePrompt(line, 'Alu').length <= ceilings[line], `the ${line} core prompt is ${corePrompt(line, 'Alu').length} chars`)
    // Each limit went up by 300: there is the "Base methods" section (three lines when empty, about 130 characters),
    // and the talk line has two more facts (only writing without calling a tool ends the turn; what takes many steps
    // to look up can be given to the work line, about 130 characters)
    // Work line 3,600 → 3,700: the table of manuals has another line for wear (putting things on the back, refueling,
    // pressing mod keys, flying, about 55 characters), now 3,640; the talk line has it too, 3,340
    // After the general self-check the work line is now 3,848; no separate hint was added for each incident.
    // 3,900 → 4,000: a sentence that production lines are planned from planner's numbers (about 50
    // characters; the talk line has it too), now 3,952
    // That sentence now says when to start from planner (30 characters more), now 3,985
    // 4,000 → 4,200: the sentence on sending a helper off with start_helper (about 165 characters), now 4,152
    // inspect_entity in place of get_player_position, and chat lines with only position and dimension: now 4,177
    // 4,200 → 4,300: the table of manuals has another line for computers (OpenComputers computers and OpenOS, about
    // 75 characters; the talk line has it too), now 4,253
    // 4,300 → 4,450: the sentence on find_tools (about 160 characters), now 4,422
    // 4,450 → 4,600: worlds. What is recorded where, and the base methods' section says it holds locations and setups
    // (about 140 characters), now 4,563
    // 4,600 → 4,650: the job's message says which reports the talk line hears (about 70 characters), now 4,633
    // 4,650 → 4,700: the table of manuals has another line for power (GregTech cables, transformers and what
    // destroys them, about 50 characters; the talk line has it too), now 4,686
    assert.ok(work.length < 4700, `the work system prompt is ${work.length} chars`)
    // Talk line 3,200 → 3,300: the facts "only the owner sees what you write, on the panel", "speak in the game with
    // say and whisper" and "the work line doesn't see what you write either" were added (about 80 characters), now
    // about 3,210
    // 3,300 → 3,400: a sentence that helpers can be sent off to look things up or design drafts, and that what they
    // hand back wakes it (about 70 characters)
    // 3,400 → 3,700: a sentence on the & format codes that work in chat (to highlight important words, about 250
    // characters)
    // 3,700 → 3,800: the sentence on planner (about 60 characters), now 3,758
    // 3,950 → 3,980: that sentence says when to start from planner (22 characters more), now 3,961
    // 3,980 → 4,450: what the talk line reads itself and what goes to ask (about 445 characters), now 4,406
    // 4,450 → 4,550: chat lines carry only the speaker's position and dimension, and inspect_entity (in place of
    // get_player_position) tells what a player points at, holds and wears (about 90 characters), now 4,496
    // 4,550 → 4,600: the line for the computers manual (about 75 characters), now 4,572
    // 4,600 → 4,750: the sentence on find_tools (about 165 characters), now 4,745
    // 4,750 → 5,000: worlds. The three places to record things with their reach, where the owner writes rules that
    // last, and the base methods' section (about 230 characters), now 4,975
    // 5,000 → 5,250: when chat wakes it and when to add listen, and reports: "all" (about 255 characters), now 5,232
    // 5,250 → 5,300: the table of manuals has another line for power (about 50 characters), now 5,285
    assert.ok(talk.length < 5300, `the talk system prompt is ${talk.length} chars`)
  })

  it("The talk line's prompt has two facts: only writing without calling a tool ends the turn; what takes many steps to look up can be given to the work line, with the steps per turn of each line taken from the settings. The work line's prompt has neither", async (t) => {
    const h = makeAgent({ settings: { lineSteps: { talk: 12, work: 80 } } })
    t.onTestFinished(h.cleanup)
    h.agent.handleEvent(chat('Steve', 'Alu are you there'))
    h.agent.handleEvent(told('Go to the storage'))
    await h.agent.whenIdle()
    const talk = h.talk.requests[0]!.system ?? ''
    const facts =
      "- If a step only writes text and calls no tool, the turn ends there. If you said \"I'll check\" but called no tool in that step and handed nothing to the work line, nobody will follow up afterwards."
    const steps =
      "- When an answer takes longer than the wait, ask returns saying so; the helper goes on, and what it hands back wakes you. Until then you do not have the answer: tell whoever is waiting that you are finding out, say only what you hold, and let that helper finish (helper_status shows how far it is or stops it). Work that needs hands goes to the work line with tell_worker, and so does a lookup that is part of a job it already has. Your step limit per turn is 12 (at the limit you get one more step to wrap up, talking only), and the work line's is 80."
    assert.ok(talk.includes(facts), talk.slice(0, 1800))
    assert.ok(talk.includes(steps), talk.slice(0, 3600))
    assert.equal((h.llm.requests[0]!.system ?? '').includes('the turn ends there'), false)
    // When nobody gives these two numbers the defaults are used: 20 and 60
    assert.match(corePrompt('talk', 'Alu'), /Your step limit per turn is 20 \(at the limit you get one more step to wrap up, talking only\), and the work line's is 60\./)
  })

  it("The owner wrote in the settings what this world is called and its rules: both lines' system prompts have this section every turn, with the original words and stating that these are the owner's for this world and not its memory; when the owner changes it, the next turn has the new one; with neither written there is no such section", async (t) => {
    const h = makeAgent({ settings: { environment: { name: 'Test server', rules: 'Use materials freely, no need to ask me about each one.\nLeave the row of chests at (100,64,200) alone.' } } })
    t.onTestFinished(h.cleanup)
    h.memory.set('note', 'Steel ingots are in the main storage')
    h.agent.handleEvent(chat('Steve', 'Alu are you there'))
    h.agent.handleEvent(told('Go to the storage'))
    await h.agent.whenIdle()
    const section = '# This world\nYou are in the world "Test server". What follows was written by the owner for this world on the control panel; it is theirs, not your memory, and other worlds have their own.\nThe owner\'s rules for this world, in their own words:\nUse materials freely, no need to ask me about each one.\nLeave the row of chests at (100,64,200) alone.\n\n# Base methods\n'
    for (const system of [h.llm.requests[0]!.system ?? '', h.talk.requests[0]!.system ?? '']) assert.ok(system.includes(section), system.slice(-600))

    // Moved to production: the owner wrote only the name and no rules
    h.settings.environment = { name: 'Main server', rules: '' }
    h.agent.handleEvent(told('Go once more'))
    await h.agent.whenIdle()
    const moved = h.llm.requests.at(-1)!.system ?? ''
    assert.ok(moved.includes('# This world\nYou are in the world "Main server". The owner has written no rules for this world.\n\n# Base methods\n'), moved.slice(-400))
    assert.equal(moved.includes('Use materials freely'), false)
    // Only rules, no name
    h.settings.environment = { name: '', rules: 'Mine in the mining world.' }
    h.agent.handleEvent(told('Go once more'))
    await h.agent.whenIdle()
    assert.ok((h.llm.requests.at(-1)!.system ?? '').includes('# This world\nWhat follows was written by the owner for this world on the control panel; it is theirs, not your memory, and other worlds have their own.\nThe owner\'s rules for this world, in their own words:\nMine in the mining world.\n\n# Base methods\n'))
    // Both empty: the section isn't there
    h.settings.environment = { name: ' ', rules: '' }
    h.agent.handleEvent(told('Go once more'))
    await h.agent.whenIdle()
    assert.equal((h.llm.requests.at(-1)!.system ?? '').includes('# This world'), false)
  })

  it("Both lines' prompts: the common part is the same; the talk line's begins with who sees what it writes and what to use for speaking in the game, the work line's says that it operates the body and how it reports; neither has the other's part", async (t) => {
    const h = makeAgent()
    t.onTestFinished(h.cleanup)
    h.agent.handleEvent(chat('Steve', 'Alu are you there'))
    h.agent.handleEvent(told('Go to the storage'))
    await h.agent.whenIdle()
    const work = h.llm.requests[0]!.system ?? ''
    const talk = h.talk.requests[0]!.system ?? ''
    const common = commonPrompt('Alu')
    assert.ok(work.startsWith(common) && talk.startsWith(common))
    assert.match(common, /The talk line: listens to people, replies, looks things up\. It does not operate the body\.\n- The work line: the only one that operates the body\. It does not talk to players\./)
    // This fact is the first item in the talk line's own part
    assert.ok(
      talk.slice(common.length).startsWith(
        '\n\n# You are the talk line\n- **The text you write is seen only by the owner, on the panel**; nobody in the game sees it. When the owner talks to you from the panel, writing text is how you reply to them.\n' +
          '- To speak in the game, use say (public chat, everyone sees it), whisper (only that person sees it) or share_waypoint (a place, posted in public chat, which people save to their map with one click). When a person needs to find a place (where you are, where you built or left something, a place the work line reported to you), share it once with share_waypoint, named as they would look for it; its note can be your whole answer, and afterwards you call the place by its name. A place meant for one person only goes by whisper, with the coordinates. Other bots have no map: whisper them the coordinates and the dimension.\n' +
          "- The work line can't see the text you write either: to reply to it, hand it a job or answer its questions, use tell_worker.\n",
      ),
    )
    // Not a sentence of the kind "what you write is what you say" is left
    assert.equal(/text you write is what you say|what you write is said|writing nothing (means|is) (saying|not speaking)/i.test(talk), false)
    assert.match(talk, /You have no tools that move the body/)
    assert.match(talk, /stop_work stops everything at once/)
    assert.equal(talk.includes('# Work is done through tasks'), false)
    assert.ok(work.slice(common.length).startsWith('\n\n# You are the work line\n- You operate the body with tools. The talk line is the one that talks to players'))
    assert.match(work, /The text you leave at the end of a turn goes to the talk line automatically/)
    // Both lines are told the same fact (not an order): when a task or routine the work line started ends, it goes on
    // by itself; what it leaves while still working is only background, and only what it leaves once it has stopped
    // wakes the talk line
    assert.match(talk, /When a task or routine the work line started ends, the work line is woken automatically to carry on; nobody needs to remind it\. Messages it leaves while it is still working reach you only as background, and so do its plain reports, unless you handed the job over with reports: "all" \(tell_worker\): then each report wakes you, for a job where you act on what it finds as it goes\. When it stops or asks a question, that shows up under "For you to handle" either way\./)
    // When public chat wakes it, and that listening for a reply is its own choice
    assert.match(talk, /\n- Chat wakes you when it has your name in it\. When a say or whisper of yours asks a player something, or you expect them to continue, add listen to it: then their reply wakes you without your name\. A listen covers one reply: it ends with the turn that reply wakes, or when the wait your owner set runs out, so add it again each time you ask\. "Current state" shows who you are listening for\. Whispers from your owners and panel messages always wake you\.\n/)
    assert.match(work, /A message you leave while a task or routine you started is still running reaches the talk line only as background and does not wake it; only a message you leave once you have stopped \(no task of yours on the body and no routine running\) wakes it\./)
    assert.match(work, /# Work is done through tasks/)
    assert.equal(work.includes('# Speaking style'), false)
    // The prompt doesn't present tools only the other line has as "yours": the work line's doesn't mention
    // tell_worker, and the talk line isn't taught to start tasks
    assert.equal(work.includes('tell_worker'), false)
    assert.equal(/queue: true/.test(talk), false)
  })

  it("What the owner changes on the panel is the talk line's speaking style: it becomes his version with everything else as before; the work line's prompt doesn't have it", async (t) => {
    const h = makeAgent({ settings: { persona: '- Speak only like a pirate, and call yourself {{name}}.' } })
    t.onTestFinished(h.cleanup)
    h.agent.handleEvent(chat('Steve', 'Alu are you there'))
    h.agent.handleEvent(told('Go to the storage'))
    await h.agent.whenIdle()
    const talk = h.talk.requests[0]!.system ?? ''
    assert.match(talk, /# Speaking style\n- Speak only like a pirate, and call yourself Alu\.\n\n# Remembering/)
    assert.equal(talk.includes(defaultPersona().split('\n')[0]!), false, 'the default style is not mixed in')
    assert.match(talk, /\*\*The text you write is seen only by the owner, on the panel\*\*/)
    assert.match(talk, /^# Manuals$/m)
    assert.equal((h.llm.requests[0]!.system ?? '').includes('pirate'), false)
  })

  it('A manual that was read: the "Current state" of every later turn says that its text is still in the conversation; once the owner changes that manual it no longer counts as read', async (t) => {
    const h = makeAgent()
    t.onTestFinished(h.cleanup)
    h.llm.enqueue(reply('', [{ name: 'read_manual', input: { name: 'blueprint' } }]), reply(''))
    h.agent.handleEvent(told('Build a house by the blueprint'))
    await h.agent.whenIdle()
    assert.equal(manualLine(h.llm.lastUserText(0)), "Manuals: no manual's text is in this conversation right now; read_manual before you start a kind of job.")
    // The tool result is the whole manual
    assert.match(h.llm.lastUserText(1), /^Manual "blueprint": /)

    h.agent.handleEvent(told('Put it at 100 64 200'))
    await h.agent.whenIdle()
    assert.equal(manualLine(h.llm.lastUserText(2)), 'Manuals: the text of blueprint is still in this conversation, so no need to read it again; read_manual the others before you use them.')

    // The owner changed this manual on the panel: the copy the model has is the old one
    h.manuals.save({ name: 'blueprint', summary: 'Before building a house (the rules of our server).', body: 'Always ask me first, no clearing on your own.' })
    h.agent.handleEvent(told('Go ahead'))
    await h.agent.whenIdle()
    assert.equal(manualLine(h.llm.lastUserText(3)), "Manuals: no manual's text is in this conversation right now; read_manual before you start a kind of job.")
  })

  it('The talk line can read manuals too; it doesn\'t act, so its state doesn\'t have the sentence "read before you start", and only mentions the ones it read that are still there', async (t) => {
    const h = makeAgent()
    t.onTestFinished(h.cleanup)
    h.talk.enqueue(reply('', [{ name: 'read_manual', input: { name: 'crafting' } }]), reply('Look up the recipe first, then the stock'))
    h.agent.handleEvent(chat('Steve', 'Alu how do you usually make things'))
    await h.agent.whenIdle()
    assert.equal(manualLine(h.talk.lastUserText(0)), '')
    assert.match(h.talk.lastUserText(1), /^Manual "crafting": /)
    h.agent.handleEvent(chat('Steve', 'Alu in more detail'))
    await h.agent.whenIdle()
    assert.equal(manualLine(h.talk.lastUserText(2)), 'Manuals: the text of crafting is still in this conversation.')
    // Each line has a context of its own: the talk line having read it doesn't mean the work line has
    h.agent.handleEvent(told('Make a blade'))
    await h.agent.whenIdle()
    assert.equal(manualLine(h.llm.lastUserText(0)), "Manuals: no manual's text is in this conversation right now; read_manual before you start a kind of job.")
  })

  it("Once history compaction has folded an earlier manual's text into the handoff note, it no longer counts as read, while the one read most recently is still there", async (t) => {
    // The history limit is lowered so that two large manuals don't fit; in auto mode the first step isn't saved on
    // its own any more, and the handoff note is written right away
    const h = makeAgent({ settings: { historyTokenThreshold: 3000, backgroundCompaction: false } })
    t.onTestFinished(h.cleanup)
    h.manuals.save({ name: 'base-layout', summary: 'When you need to find something in the base.', body: `The storage is in the east. ${'Rows and rows of chests. '.repeat(210)}` })
    h.manuals.save({ name: 'machine-list', summary: 'When you need to know which machines the base has.', body: `The lathe is on the second floor. ${'One machine after another. '.repeat(210)}` })
    h.llm.auto = (_seen, req) => (req.tools.length === 0 ? reply('<summary>The base-layout manual was read before.</summary>') : reply(''))
    const say = async (text: string) => {
      h.agent.handleEvent(told(text))
      await h.agent.whenIdle()
    }
    h.llm.enqueue(reply('', [{ name: 'read_manual', input: { name: 'base-layout' } }]), reply(''))
    await say('Alu where is the storage')
    await say('Alu got it?')
    assert.match(manualLine(h.llm.lastUserText(2)), /^Manuals: the text of base-layout is still in this conversation/)
    h.llm.enqueue(reply('', [{ name: 'read_manual', input: { name: 'machine-list' } }]), reply(''))
    await say('Alu where is the lathe')

    // Now the history is over the limit: the turn with the earlier one (the base layout) was replaced by the handoff
    // note, and the machine list just read is still there
    await say('Alu tell me again where the storage is')
    const lastTurn = h.llm.requests.findLast((r) => r.tools.length > 0)!
    const lastIndex = h.llm.requests.indexOf(lastTurn)
    assert.equal(manualLine(h.llm.lastUserText(lastIndex)), 'Manuals: the text of machine-list is still in this conversation, so no need to read it again; read_manual the others before you use them.')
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

  it('With an owner list it is that of the first person on it, even when someone else on the list said this', async (t) => {
    const h = makeAgent({ helper: true, settings: { owners: ['Steve', 'Alex'] } })
    t.onTestFinished(h.cleanup)
    h.game.handlers['quest.lines'] = lines
    // The talk line asks, and the helper that looks it up goes by the same rule
    h.helper!.enqueue(reply('', [{ name: 'list_quest_lines' }]), reply('One quest of 52 done.'))
    h.talk.enqueue(reply('', [{ name: 'ask', input: { question: 'How far along is the quest book?' } }]), reply(''))
    h.agent.handleEvent(chat('Alex', 'Alu how far along is the quest book'))
    await h.agent.whenIdle()
    assert.deepEqual(h.game.callsOf('quest.lines'), [{ player: 'Steve' }])
    h.llm.enqueue(reply('', [{ name: 'list_quest_lines' }]), reply(''))
    h.agent.handleEvent(told('See how far along the quest book is', [chat('Alex', 'Alu how far along is the quest book')]))
    await h.agent.whenIdle()
    assert.deepEqual(h.game.callsOf('quest.lines')[1], { player: 'Steve' })
  })

  it('Without an owner list it is that of the player who just spoke with it (the same person for the work line and for a helper the talk line asks); a command on the panel has no player, so none is given', async (t) => {
    const h = makeAgent({ helper: true })
    t.onTestFinished(h.cleanup)
    h.game.handlers['quest.lines'] = lines
    const asks = (): void => {
      h.helper!.enqueue(reply('', [{ name: 'list_quest_lines' }]), reply('One quest of 52 done.'))
      h.talk.enqueue(reply('', [{ name: 'ask', input: { question: 'How far along is the quest book?' } }]), reply(''))
    }
    asks()
    h.agent.handleEvent({ type: 'panel_command', time: Date.now(), text: 'Look at the quest book' })
    await h.agent.whenIdle()
    assert.deepEqual(h.game.callsOf('quest.lines'), [{}])

    asks()
    h.agent.handleEvent(chat('Alex', 'Alu how far along is my quest book'))
    await h.agent.whenIdle()
    assert.deepEqual(h.game.callsOf('quest.lines')[1], { player: 'Alex' })

    // The work line didn't hear Alex directly, but "whoever just spoke with it" concerns the same player, so it looks
    // up Alex's progress too
    h.llm.enqueue(reply('', [{ name: 'list_quest_lines' }]), reply(''))
    h.agent.handleEvent(told('See how far along the quest book is', []))
    await h.agent.whenIdle()
    assert.deepEqual(h.game.callsOf('quest.lines')[2], { player: 'Alex' })
  })
})
