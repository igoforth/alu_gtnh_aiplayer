// The prompts in English: the prompt files load in the bot's language with their placeholders filled, the short
// sections built each turn are English, and compaction reads histories written in either language.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, it } from 'vitest'
import { compactHistory, dropOldStates, stateDroppedNote, summaryMessage, summarySystem, transcriptSegments } from '../src/agent/compaction.ts'
import { buildHelperPrompt, buildSystemPrompt, commonPrompt, corePrompt, defaultPersona } from '../src/agent/prompt.ts'
import { PROMPTS_DIR, PROMPT_NAMES, fillPlaceholders, promptFiles, promptText } from '../src/agent/prompt-text.ts'
import { LANGUAGES, setFallbackLanguage } from '../src/i18n/index.ts'
import type { LlmClient } from '../src/llm/index.ts'
import type { Method } from '../src/store/methods.ts'
import type { Turn } from '../src/store/history.ts'
import { tmpDir } from './helpers.ts'

/** Chinese characters and full-width punctuation: none may be left in English-mode text built from English data. */
const CJK = /[　-〿㐀-鿿＀-￯]/
const placeholdersOf = (text: string): string[] => [...new Set([...text.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]!))].sort()

const NOW = Date.UTC(2026, 11, 20, 10, 0, 0)
const METHODS: Method[] = [
  { kind: 'part', key: 'part:plate', prefix: 'plate', way: 'Bending Machine', from: 'ingot', by: 'owner', at: NOW, why: 'one ingot per plate' },
  { kind: 'part', key: 'part:stick:Steel', prefix: 'stick', material: 'Steel', way: 'Extruder', by: 'self', at: NOW, why: '' },
  { kind: 'order', key: 'order', ways: ['Crafting Table', 'Assembler'], by: 'owner', at: NOW, why: 'crafting by hand uses no power' },
  { kind: 'ready', key: 'ready:ingot', match: 'prefix', text: 'ingot', by: 'owner', at: NOW, why: 'stop at ingots' },
  { kind: 'ready', key: 'ready:minecraft:stone', match: 'item', text: 'minecraft:stone', name: 'Stone', by: 'self', at: NOW, why: '' },
  { kind: 'same', key: 'same:Crafting Table>Assembler', use: 'Crafting Table', over: 'Assembler', noTools: true, by: 'owner', at: NOW, why: 'the assembler needs power' },
  { kind: 'thing', key: 'thing:demo:pin/0', thing: 'demo:pin/0', name: 'Steel Pin', recipe: { ref: 51, way: 'k', wayName: 'Kiln', in: [], out: [], fin: [], fout: [], text: '1× Steel Ingot → 8× Steel Pin' }, by: 'self', at: NOW, why: '' },
  { kind: 'machine', key: 'machine:16,64,-8', x: 16, y: 64, z: -8, does: 'presses plates', by: 'owner', at: NOW, why: '' },
]

function stateTurn(id: number, opening: string): Turn {
  return {
    id,
    startedAt: id * 1000,
    messages: [
      { role: 'user', content: [{ type: 'text', text: opening }] },
      { role: 'assistant', content: [{ type: 'tool_call', id: `c${id}`, name: 'scan_area', input: { x1: 0 } }] },
      { role: 'user', content: [{ type: 'tool_result', toolCallId: `c${id}`, content: 'Nothing unusual.', isError: true }] },
      { role: 'assistant', content: [{ type: 'text', text: `done with ${id}` }] },
    ],
  }
}

describe('prompts in English', () => {
  beforeEach(() => setFallbackLanguage('zho'))
  afterEach(() => setFallbackLanguage('eng'))

  it('every prompt has an English and a Chinese file, with the same placeholders', () => {
    for (const name of PROMPT_NAMES) {
      const texts = LANGUAGES.map((lang) => fs.readFileSync(path.join(PROMPTS_DIR, lang, `${name}.md`), 'utf8'))
      assert.deepEqual(placeholdersOf(texts[1]!), placeholdersOf(texts[0]!), name)
      assert.equal(CJK.test(texts[0]!), false, `${name}: the English file has Chinese in it`)
    }
  })

  it('a prompt file is read once per language; a language without the file gets the English one', (t) => {
    const tmp = tmpDir()
    t.onTestFinished(() => tmp.cleanup())
    fs.mkdirSync(path.join(tmp.dir, 'eng'), { recursive: true })
    fs.mkdirSync(path.join(tmp.dir, 'zho'), { recursive: true })
    fs.writeFileSync(path.join(tmp.dir, 'eng', 'common.md'), 'Hello {{name}}.\r\n\r\n')
    fs.writeFileSync(path.join(tmp.dir, 'zho', 'talk.md'), '你好 {{name}}。\n')
    const files = promptFiles(tmp.dir)
    assert.equal(files('common', 'zho'), 'Hello {{name}}.')
    assert.equal(files('talk', 'zho'), '你好 {{name}}。')
    fs.writeFileSync(path.join(tmp.dir, 'zho', 'talk.md'), 'changed')
    assert.equal(files('talk', 'zho'), '你好 {{name}}。')
    assert.throws(() => files('work', 'eng'), /the prompt work is missing/)
    // A placeholder without a value stays for a later pass; a value is not expanded again
    assert.equal(fillPlaceholders('{{a}} and {{b}}', { a: '{{b}}' }), '{{b}} and {{b}}')
  })

  it('the core prompts are English, with the name, the steps and the speaking style filled in', () => {
    setFallbackLanguage('eng')
    const talk = corePrompt('talk', 'Alu', '', { talk: 12, work: 80 })
    assert.ok(talk.startsWith(commonPrompt('Alu')))
    assert.match(talk, /^You are Alu, a player on a GTNH server/)
    assert.match(talk, /Your step limit per turn is 12 \(at the limit you get one more step to wrap up, talking only\), and the work line's is 80\./)
    assert.match(talk, /\n# Speaking style\n- Speak English: casual and short, like a friend typing in game\./)
    assert.match(talk, /use its name exactly as the tool results give it/)
    assert.equal(/\{\{\w+\}\}/.test(talk), false)
    assert.equal(CJK.test(talk), false)
    const work = corePrompt('work', 'Alu')
    assert.ok(work.startsWith(`${commonPrompt('Alu')}\n\n# You are the work line\n`))
    assert.match(work, /To the people in the game there is only one Alu\./)
    assert.equal(work.includes('# Speaking style'), false)
    assert.equal(CJK.test(work), false)
    // A custom speaking style replaces the default one, and its {{name}} is filled too
    const custom = corePrompt('talk', 'Alu', '- Speak only in rhyme, and call yourself {{name}}.')
    assert.match(custom, /# Speaking style\n- Speak only in rhyme, and call yourself Alu\.\n\n# Remembering/)
  })

  it('the default persona follows the bot language: the English one says to speak English', () => {
    assert.match(defaultPersona('eng'), /^- Speak English: casual and short/)
    assert.match(defaultPersona('zho'), /^- 说中文，口语，简短/)
    assert.equal(defaultPersona(), defaultPersona('zho'))
    setFallbackLanguage('eng')
    assert.equal(defaultPersona(), defaultPersona('eng'))
    assert.equal(promptText('persona', {}, 'zho'), defaultPersona('zho'))
  })

  it('the sections built each turn are English', () => {
    setFallbackLanguage('eng')
    const system = buildSystemPrompt({
      line: 'work',
      persona: '',
      botName: 'Alu',
      aliases: ['Lulu', 'Al'],
      owners: ['Steve', 'Alex'],
      memory: [],
      manuals: [
        { name: 'crafting', summary: 'Read before making things.', source: 'default' },
        { name: 'base-layout', summary: 'Read to find things in the base.', source: 'user' },
        { name: 'my-notes', summary: 'What I learned about the furnace row.', source: 'user', self: true },
      ],
      guide: { pages: 7 },
      environment: { name: 'Test server', rules: 'Use any materials you like.' },
      methods: METHODS,
    })
    assert.equal(CJK.test(system), false, system)
    assert.equal(/\{\{\w+\}\}/.test(system), false)
    for (const part of [
      '# Manuals\nHow each kind of job is done is written in the manuals, not here.',
      '\n- crafting: Read before making things.\n- base-layout (written by the owner): Read to find things in the base.\n- my-notes (written by you): What I learned about the furnace row.\n',
      "the owner's manuals win.",
      '# In-game guide\nThis modpack comes with an in-game guide (the book players open with G in the game, 7 pages)',
      '# Your name\nYour in-game name is Alu. Other names people may use for you: Lulu, Al.',
      '# Owners\nOnly these players can direct you: Steve, Alex.',
      '# This world\nYou are in the world "Test server". What follows was written by the owner for this world on the control panel',
      "\nThe owner's rules for this world, in their own words:\nUse any materials you like.\n",
      [
        '# Base methods',
        "The squad's shared record of this base in this world: how it makes things (what the owner taught, and what you decided yourself), where things are (locations) and how its parts are arranged and run (setups). total_materials follows the ways of making things when breaking an item down into its materials; base_methods shows all of it, and set_base_method records, changes or deletes one entry.",
        'How each kind of part is made (2 entries, by ore dictionary prefix):',
        '- plate ← Bending Machine, from ingot (set by the owner: one ingot per plate)',
        '- stick (Steel only) ← Extruder (set by you)',
        'Treated as ready-made, not broken down further: ingot (this whole kind) (set by the owner: stop at ingots); Stone (minecraft:stone) (set by you)',
        'When two ways use the same materials (tools don\'t count as materials): use Crafting Table, not Assembler, but only when the Crafting Table recipe needs no tools (set by the owner: the assembler needs power)',
        'When nothing more specific is recorded, the ways in order of preference: Crafting Table > Assembler (set by the owner: crafting by hand uses no power)',
        'Also recorded: the recipe chosen for 1 specific item, what 1 machine is for. base_methods has the details.',
      ].join('\n'),
      '# Your memory\n(Nothing remembered yet)',
    ]) {
      assert.ok(system.includes(part), part)
    }
    const alone = buildSystemPrompt({ line: 'talk', persona: '', botName: 'Alu', aliases: [], owners: [], memory: [{ key: 'base', line: '- base: at (0,64,0)' }], guide: { pages: 1 }, environment: { name: '', rules: '' }, methods: [] })
    assert.match(alone, /\n# Your name\nYour in-game name is Alu\.\n/)
    assert.match(alone, /\n# Owners\nNo owner list is set: any player on the server can ask you for help\./)
    assert.match(alone, /open with G in the game, 1 page\)/)
    assert.match(alone, /\n# Base methods\n.*\n\(Nothing recorded yet\.\)\n/)
    assert.equal(alone.includes('# This world'), false)
    assert.equal(CJK.test(alone), false)
  })

  it('the helper prompt is English, with its name and steps filled in and its base methods read-only', () => {
    setFallbackLanguage('eng')
    const system = buildHelperPrompt({ botName: 'Alu', steps: 40, memory: [], manuals: [{ name: 'design', summary: 'Read before drawing a schematic.', source: 'default' }], methods: [METHODS[0]!] })
    assert.match(system, /^You are the part of Alu's mind that she sent out to think about one thing\. Alu is a player/)
    assert.match(system, /Your step limit is 40 \(each model call is one step\)\./)
    assert.match(system, /For drawing drafts, see the design manual; for what a program can use and how it calls tools, see the programs manual\./)
    assert.match(system, /what she decided herself\), .*You can only read it here; put anything that should be recorded or changed into the text you hand back\./)
    assert.match(system, /- plate ← Bending Machine, from ingot \(set by the owner: one ingot per plate\)/)
    assert.match(system, /# Her memory \(read-only: this is the same one both lines see every turn\)\n\(Nothing remembered yet\)$/)
    assert.equal(CJK.test(system), false)
  })

  it('the handoff prompts are English, with the limit filled in', () => {
    setFallbackLanguage('eng')
    const work = summarySystem(false, 20_000)
    assert.match(work, /^You are writing a "handoff note" on behalf of an AI player/)
    assert.match(work, /The limit is 20000 characters;/)
    assert.match(work, /\n## What it changed and has not restored\n/)
    assert.equal(CJK.test(work), false)
    const talk = summarySystem(true, 10_000)
    assert.match(talk, /^You are writing a "handoff note" for the "talk line"/)
    assert.match(talk, /The limit is 10000 characters;/)
    assert.match(talk, /\n## Jobs handed to the work line\n/)
    assert.equal(CJK.test(talk), false)
    // The language is the bot's at the time of the call
    setFallbackLanguage('zho')
    assert.match(summarySystem(false, 300), /^你在替一个 Minecraft（GTNH 整合包）服务器里的 AI 玩家写“交接记录”。.*上限 300 字/s)
  })

  it("compaction takes out a turn's state section whichever language it was written in, and leaves an English note", () => {
    setFallbackLanguage('eng')
    const turns = [
      stateTurn(1, '[For you to handle]\n[10:00:01] Task t1 finished.\n\n[Current state]\nAlu: online at (10,64,-4)'),
      stateTurn(2, '[需要你处理的事]\n[10:00:02] 任务 t2 完成了。\n\n[当前状态]\nAlu: online at (10,64,-4)'),
      stateTurn(3, '[Current state]\nAlu: online at (10,64,-4)'),
      stateTurn(4, '[For you to handle]\n[10:00:04] Task t4 finished.\n\n[Current state]\nAlu: online at (10,64,-4)'),
    ]
    const { turns: out, dropped } = dropOldStates(turns, 1)
    assert.equal(dropped, 3)
    const opening = (t: Turn): string => (t.messages[0]!.content[0]!.type === 'text' ? t.messages[0]!.content[0]!.text : '')
    const note = stateDroppedNote()
    assert.match(note, /^\[The state snapshot from the start of this turn was taken out of the history/)
    assert.deepEqual(out.map(opening), [`[For you to handle]\n[10:00:01] Task t1 finished.\n\n${note}`, `[需要你处理的事]\n[10:00:02] 任务 t2 完成了。\n\n${note}`, note, opening(turns[3]!)])

    // The model that writes the handoff note sees English labels, without the note about the dropped state
    const [segment] = transcriptSegments(out.slice(0, 1))
    assert.equal(
      segment!.text,
      '=== Turn 1 ===\n[What it saw] [For you to handle]\n[10:00:01] Task t1 finished.\n[It called a tool] scan_area {"x1":0}\n[Tool result scan_area (error)] Nothing unusual.\n[Its thoughts] done with 1',
    )
    // A note left by the other language is taken out too
    setFallbackLanguage('zho')
    const chinese = dropOldStates(turns.slice(2), 1).turns
    setFallbackLanguage('eng')
    assert.equal(transcriptSegments(chinese.slice(0, 1))[0]!.text, '=== Turn 3 ===\n[What it saw] \n[It called a tool] scan_area {"x1":0}\n[Tool result scan_area (error)] Nothing unusual.\n[Its thoughts] done with 3')
  })

  it('the handoff note at the head of the history, and the record sent to write it, are English', async () => {
    setFallbackLanguage('eng')
    const head = (range?: Parameters<typeof summaryMessage>[1]): string => {
      const part = summaryMessage('the note', range).content[0]!
      return part.type === 'text' ? part.text : ''
    }
    assert.match(head({ from: 3, to: 9, turns: 7 }), /^\[Handoff note for earlier history: what happened in turns 3 to 9 \(7 turns\) was replaced by the note below, .* history\. This note covers events up to the end of turn 9, and every turn that follows the note is newer\. What you looked up .* keeping the last 14 days that have entries\), .*they are always there\.\]\nthe note$/)
    assert.match(head({ from: 5, to: 5, turns: 1 }), /what happened in turn 5 \(a single turn\) was replaced/)
    assert.match(head({ from: 3, to: 9, turns: 7, unknownBefore: true }), /what happened in some earlier turns \(exactly which was not recorded at the time\), plus turns 3 to 9 \(7 turns\) was replaced/)
    assert.match(head(), /what happened in some earlier turns \(exactly which was not recorded at the time\) was replaced .* history\. Every turn that follows the note is newer\. What you/)
    assert.equal(CJK.test(head({ from: 3, to: 9, turns: 7, unknownBefore: true })), false)

    // The record sent to the model that writes the note, and the note left when turns had to be dropped
    const seen: string[] = []
    const systems: string[] = []
    const llm: LlmClient = {
      generate: async (req) => {
        systems.push(req.system ?? '')
        const part = req.messages[0]!.content[0]!
        seen.push(part.type === 'text' ? part.text : '')
        throw new Error('the model is down')
      },
    }
    const turns = Array.from({ length: 6 }, (_, i) => stateTurn(i + 1, `[For you to handle]\n[10:00:0${i + 1}] Task t${i + 1} finished.`))
    const res = await compactHistory('The owner wants a wheat farm.', turns, { threshold: 1, llm, mode: 'overflow' })
    assert.match(systems[0]!, /^You are writing a "handoff note" on behalf of an AI player/)
    assert.match(seen[0]!, /^\[Existing handoff note\]\nThe owner wants a wheat farm\.\n\n\[What happened next\]\n=== Turn 1 ===\n\[What it saw\] \[For you to handle\]\n/)
    assert.match(seen[0]!, /\n\nWrite <analysis> first, then the complete merged handoff note in <summary>\.$/)
    assert.equal(res.action, 'dropped')
    assert.match(res.summary, /^The owner wants a wheat farm\.\n\(Turns 1 to 4, 4 turns in all, were discarded because the history had grown too long; no handoff note could be written for them at the time\. The original records are still in the activity log\.\)$/)
  })
})
