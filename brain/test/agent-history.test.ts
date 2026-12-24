import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { chooseCut, compactHistory, historyTokens, stateDroppedNote, summaryCap, truncateOldToolResults } from '../src/agent/compaction.ts'
import { LlmError } from '../src/llm/index.ts'
import type { GenerateRequest, GenerateResult, LlmClient, Message } from '../src/llm/index.ts'
import { DEFAULT_LIMITS } from '../src/store/config.ts'
import type { Turn } from '../src/store/history.ts'
import { assertToolPairs, makeAgent, reply, sentToTalk, taskEnded, told } from './agent-harness.ts'
import { tmpDir, waitFor } from './helpers.ts'

/**
 * A turn: event → the model calls two tools → results → the model finishes. resultSize sets how long the tool results
 * are.
 */
function turn(id: number, resultSize = 100): Turn {
  const messages: Message[] = [
    { role: 'user', content: [{ type: 'text', text: `event of turn ${id}` }] },
    {
      role: 'assistant',
      content: [
        { type: 'tool_call', id: `a${id}`, name: 'scan_area', input: { x1: 0, z1: 0, x2: 9, z2: 9 } },
        { type: 'tool_call', id: `b${id}`, name: 'say', input: { message: 'ok' } },
      ],
    },
    {
      role: 'user',
      content: [
        { type: 'tool_result', toolCallId: `a${id}`, content: 'h'.repeat(resultSize) },
        { type: 'tool_result', toolCallId: `b${id}`, content: 'Said.' },
      ],
    },
    { role: 'assistant', content: [{ type: 'text', text: `wrap up ${id}` }] },
  ]
  return { id, startedAt: id * 1000, messages }
}

/** A text answered by the model (the kind of call that writes a handoff note). */
function wrote(text: string, more: Partial<GenerateResult> = {}): GenerateResult {
  return { message: { role: 'assistant', content: [{ type: 'text', text }] }, stopReason: 'end', usage: { inputTokens: 1, outputTokens: 1 }, model: 'm', ...more }
}

/** The text the request shows to the model. */
function shownTo(req: GenerateRequest): string {
  return req.messages[0]!.content.map((p) => (p.type === 'text' ? p.text : '')).join('')
}

/**
 * A fake model that writes handoff notes: answers with the same text every time and records the requests it received.
 */
function summarizer(text = 'The owner wants (0,0)-(9,9) flattened to y=64.'): LlmClient & { requests: GenerateRequest[] } {
  const requests: GenerateRequest[] = []
  return {
    requests,
    async generate(req) {
      requests.push(req)
      return wrote(text)
    },
  }
}

/**
 * A fake model that writes handoff notes: the n-th time it answers with "version n", and records the text it was
 * shown each time.
 */
function versions(): LlmClient & { seen: string[] } {
  const seen: string[] = []
  return {
    seen,
    async generate(req) {
      seen.push(shownTo(req))
      return wrote(`Version ${seen.length}`)
    },
  }
}

/** A turn that starts with a large "Current state" (laid out like the start of a real turn). */
function stateTurn(id: number): Turn {
  const opening = `[For you to handle]\n[10:00:0${id}] Task t${id} finished.\n\n[Recent events (background only; no response needed)]\n[09:59:00] Steve came online.\n\n[Current state]\nAlu: online at (10,64,-4)\n${'Inventory: 64× dirt\n'.repeat(40)}Game time: 07:00`
  return { id, startedAt: id, messages: [{ role: 'user', content: [{ type: 'text', text: opening }] }, { role: 'assistant', content: [{ type: 'text', text: `ok ${id}` }] }] }
}

describe('history compaction', () => {
  it("Below the threshold nothing is touched and the model isn't called", async () => {
    const llm = summarizer()
    const turns = [turn(1), turn(2)]
    const res = await compactHistory('', turns, { threshold: 100_000, llm })
    assert.equal(res.action, 'nothing')
    assert.deepEqual(res.turns, turns)
    assert.equal(llm.requests.length, 0)
  })

  it('The default thresholds: work line 240,000, talk line 120,000; the limit of the handoff note: twenty thousand characters for the work line, ten thousand for the talk line, and smaller with a smaller threshold (15% of the threshold in characters)', () => {
    assert.deepEqual([DEFAULT_LIMITS.historyTokenThreshold, DEFAULT_LIMITS.talkHistoryTokenThreshold], [240_000, 120_000])
    assert.deepEqual([summaryCap(240_000, false), summaryCap(120_000, true)], [20_000, 10_000])
    // A threshold of 24,000 is 72,000 characters, 15% of which is 10,800; the talk line also has its own cap of ten
    // thousand
    assert.deepEqual([summaryCap(24_000, false), summaryCap(24_000, true), summaryCap(6000, true)], [10_800, 10_000, 2700])
  })

  it("In auto mode the first step isn't stored by itself (rewriting old turns in place would break the cache): even when tidying alone would get below 70%, a handoff note is written in one go and the old turns are tidied along with it", async () => {
    // A turn is a little over 3,100 tokens, six turns 18,900; the threshold is 16,000. The most recent stretch is two
    // turns.
    const turns = Array.from({ length: 6 }, (_, i) => turn(i + 1, 9000))
    const llm = summarizer()
    const res = await compactHistory('', turns, { threshold: 16_000, llm })
    assert.deepEqual([res.action, res.recentTurns, llm.requests.length], ['summarized', 2, 1])
    assert.deepEqual(res.turns.map((t) => t.id), [5, 6])
    assert.deepEqual(res.folded, { from: 1, to: 4, turns: 4 })
    assert.equal(res.tidied!.results, 4)
    assert.ok(res.tokensAfter < 16_000 * 0.5)
    assertToolPairs(res.turns.flatMap((t) => t.messages))
    // The original array wasn't changed
    const original = turns[0]!.messages[2]!.content[0]!
    assert.ok(original.type === 'tool_result' && original.content.length === 9000)
    // What was cut isn't cut again
    const again = await compactHistory('', turns.slice(0, 4).map((t) => ({ ...t })), { threshold: 5000, llm: { generate: async () => wrote('x') }, mode: 'all' })
    assert.equal(again.tidied?.results ?? 0, 2)
    const onceMore = await compactHistory('', [again.turns[0]!], { threshold: 5000, llm: { generate: async () => wrote('x') } })
    assert.equal(onceMore.tidied?.results ?? 0, 0)
  })

  it("In auto mode, when writing the handoff note fails (within twice the threshold), the history is returned unchanged and the first step isn't stored by itself", async () => {
    const turns = Array.from({ length: 8 }, (_, i) => stateTurn(i + 1))
    const before = structuredClone(turns)
    const failing: LlmClient = { generate: async () => Promise.reject(new Error('model is down')) }
    const res = await compactHistory('', turns, { threshold: Math.floor(historyTokens('', turns) * 0.8), llm: failing })
    assert.deepEqual([res.action, res.tidied], ['nothing', undefined])
    assert.deepEqual(res.turns, before)
    assert.match(res.error ?? '', /model is down/)
  })

  it('In all / overflow mode the first step still removes the "Current state" part at the start of old turns and puts a sentence there; "For you to handle" and "Recent events" stay; the most recent stretch isn\'t touched', async () => {
    // A turn is about 370 tokens, most of it state; with eight turns, all mode tidies the first six and writes them
    // up as a handoff note
    const turns = Array.from({ length: 8 }, (_, i) => stateTurn(i + 1))
    const llm = summarizer()
    const res = await compactHistory('', turns, { threshold: Math.floor(historyTokens('', turns) * 0.8), llm, mode: 'all' })
    assert.deepEqual([res.action, res.recentTurns, llm.requests.length], ['summarized', 2, 1])
    assert.deepEqual(res.turns.map((t) => t.id), [7, 8])
    for (const t of res.turns) {
      const p = t.messages[0]!.content[0]!
      assert.match(p.type === 'text' ? p.text : '', /\n\n\[Current state\]\nAlu: online at \(10,64,-4\)\n/)
    }
    assert.equal(res.tidied!.results, 0)
    assert.equal(res.tidied!.states, 6)
    assert.ok(res.tidied!.charsAfter < res.tidied!.charsBefore * 0.6, JSON.stringify(res.tidied))
    // The old turns given to the model that writes the note no longer have the old state
    const shown = shownTo(llm.requests[0]!)
    assert.equal(shown.includes('[Current state]'), false)
    assert.equal(shown.includes(stateDroppedNote()), false)
  })

  it('How long the most recent stretch is: counted back from the newest up to a quarter of the threshold', async () => {
    // A turn is about 390 tokens, twenty turns 7,800; the threshold is 6,600, and a quarter of it, 1,650, holds four
    // turns
    const turns = Array.from({ length: 20 }, (_, i) => stateTurn(i + 1))
    const res = await compactHistory('', turns, { threshold: 6600, llm: summarizer(), mode: 'all' })
    assert.equal(res.recentTurns, 4)
    assert.deepEqual(res.turns.map((t) => t.id), [17, 18, 19, 20])
  })

  it('Second step: when it is still over 70% of the threshold after tidying, the earlier turns are replaced with a handoff note, ending up around half the threshold; the turns that stay are complete, with tool calls and results in pairs', async () => {
    // Twelve turns of 257 tokens each, 3,090 in all; the threshold is 2,400. The most recent stretch is two turns;
    // the note's limit is 1,080 characters (15% of the threshold in characters);
    // half is 1,200, and without the 360 reserved for the note it holds three turns: the first nine are replaced
    const turns = Array.from({ length: 12 }, (_, i) => turn(i + 1, 300))
    const llm = summarizer('<analysis>\nGoing through it first: the owner wants the ground flattened.\n</analysis>\n<summary>\n## What the owner asked for and requires\nFlatten (0,0)-(9,9) to y=64.\n</summary>')
    const res = await compactHistory('Old note: it is called Alu.', turns, { threshold: 2400, llm })

    assert.deepEqual([res.action, res.removedTurns, res.recentTurns, res.calls], ['summarized', 9, 2, 1])
    // Only what is inside <summary> is stored; the draft is handed back separately and doesn't go into the history
    assert.equal(res.summary, '## What the owner asked for and requires\nFlatten (0,0)-(9,9) to y=64.')
    assert.deepEqual(res.analysis, ['Going through it first: the owner wants the ground flattened.'])
    assert.deepEqual(res.folded, { from: 1, to: 9, turns: 9 })
    // What is left are the newest turns, none of them split
    assert.deepEqual(res.turns, turns.slice(9))
    assertToolPairs(res.turns.flatMap((t) => t.messages))
    // Before 3,099 tokens (twelve turns plus the old note), after 800 (three turns plus the new note): a third of the
    // threshold, less than half
    assert.deepEqual([res.tokensBefore, res.tokensAfter, res.capChars], [3099, 800, 1080])
    // The call that writes the note: without tools; at least 30,000 tokens of output; the prompt has this line's
    // limit; it is shown the existing note and the turns being replaced
    const req = llm.requests[0]!
    assert.deepEqual([req.tools, req.minOutputTokens], [[], 30_000])
    // It takes long to write: this call waits at least twenty minutes and isn't retried unchanged after a timeout
    assert.deepEqual([req.minTimeoutMs, req.noRetryOnTimeout], [1_200_000, true])
    assert.match(req.system, /^You are writing a "handoff note" on behalf of an AI player on a Minecraft server \(the GTNH modpack\)\./)
    // The note goes up to where this stretch ended (followed by the original text of what wasn't replaced), so that
    // section is called "what it was doing when this stretch ended" and not "now"
    assert.ok(req.system.includes('The original text of its most recent history (the turns not being replaced) follows this note, so the note covers events up to the end of this stretch: how things stood when this stretch ended is not necessarily how they stand now.\n'))
    assert.ok(req.system.includes('\n## What it was doing when this stretch ended\nWhich job it was doing at the moment this stretch ended, how far it had got, and what the very next step was;'))
    assert.equal(req.system.includes('What it is doing now'), false)
    assert.match(req.system, /The limit is 1080 characters;/)
    const text = shownTo(req)
    assert.match(text, /^\[Existing handoff note\]\nOld note: it is called Alu\.\n\n\[What happened next\]\n=== Turn 1 ===\n\[What it saw\] event of turn 1\n/)
    assert.match(text, /=== Turn 9 ===/)
    assert.equal(text.includes('=== Turn 10 ==='), false)
    assert.match(text, /\n\nWrite <analysis> first, then the complete merged handoff note in <summary>\.$/)
  })

  it("The model didn't use the tags: all of it is stored as the handoff note; with only the draft tag, what is outside the draft is the note", async () => {
    const turns = Array.from({ length: 12 }, (_, i) => turn(i + 1, 300))
    const plain = await compactHistory('', turns, { threshold: 2400, llm: summarizer('The owner wants the ground flattened; half done.') })
    assert.deepEqual([plain.summary, plain.analysis], ['The owner wants the ground flattened; half done.', undefined])
    const half = await compactHistory('', turns, { threshold: 2400, llm: summarizer('<analysis>Thought about it</analysis>\nThe owner wants the ground flattened; half done.') })
    assert.deepEqual([half.summary, half.analysis], ['The owner wants the ground flattened; half done.', ['Thought about it']])
  })

  it("The call that writes the note stopped at the output limit: half a note isn't stored, it counts as not written, and the history stays as it is", async () => {
    const turns = Array.from({ length: 12 }, (_, i) => turn(i + 1, 300))
    const cut: LlmClient = { generate: async () => wrote('<analysis>Thought for a long time</analysis><summary>## What the owner asked for and requires\nFlatten (0,0)-(9', { stopReason: 'max_tokens' }) }
    const res = await compactHistory('Old note', turns, { threshold: 2400, llm: cut })
    assert.deepEqual([res.action, res.summary, res.turns.length, res.calls], ['nothing', 'Old note', 12, 1])
    assert.match(res.error ?? '', /cut off by the output limit of the model \(max_tokens\)/)
  })

  it('The call that writes the note timed out: it is tried only this once, and this part counts as not written; the reason says that it was a timeout and how long it waited', async () => {
    const turns = Array.from({ length: 12 }, (_, i) => turn(i + 1, 300))
    let calls = 0
    const slow: LlmClient = {
      async generate() {
        calls++
        await new Promise((r) => setTimeout(r, 30))
        throw new LlmError('timeout', 'no response within 1200000 ms')
      },
    }
    const res = await compactHistory('Old note', turns, { threshold: 2400, llm: slow })
    assert.deepEqual([res.action, res.summary, res.turns.length, res.calls, calls], ['nothing', 'Old note', 12, 1, 1])
    assert.match(res.error ?? '', /^timed out: the model did not finish writing the record after \d+ s \(no response within 1200000 ms\); it was not tried again$/)
    // How long it waited is handed back too (also when it failed)
    assert.ok(res.ms !== undefined && res.ms >= 25 && res.ms < 5000, `ms ${res.ms}`)
    assert.deepEqual(res.usage, { inputTokens: 0, outputTokens: 0 })
  })

  it('The record shown to the model that writes the note: what it wrote itself and what woke it in full; two thousand characters of tool call arguments; tool results as after the first step (two thousand characters plus the sentence saying so)', async () => {
    const long: Turn = {
      id: 1,
      startedAt: 1,
      messages: [
        { role: 'user', content: [{ type: 'text', text: `The owner says: ${'事'.repeat(5000)}.` }] },
        { role: 'assistant', content: [{ type: 'text', text: `I think: ${'想'.repeat(3000)}.` }, { type: 'tool_call', id: 'c1', name: 'run_program', input: { code: 'x'.repeat(3000) } }] },
        { role: 'user', content: [{ type: 'tool_result', toolCallId: 'c1', content: 'r'.repeat(2500) }] },
        { role: 'assistant', content: [{ type: 'text', text: 'Done' }] },
      ],
    }
    const llm = summarizer()
    const res = await compactHistory('', [long, turn(2), turn(3)], { threshold: 1000, llm })
    assert.equal(res.action, 'summarized')
    const text = shownTo(llm.requests[0]!)
    assert.ok(text.includes(`[What it saw] The owner says: ${'事'.repeat(5000)}.\n`))
    assert.ok(text.includes(`[Its thoughts] I think: ${'想'.repeat(3000)}.\n`))
    assert.ok(text.includes(`[It called a tool] run_program {"code":"${'x'.repeat(1991)}… (originally 3011 characters; these are the first 2000)\n`))
    assert.ok(text.includes(`[Tool result run_program] ${'r'.repeat(2000)} …[older result shortened: it was 2500 chars, the first 2000 are kept; call the tool again if you need the rest]\n`))
  })

  it("The record to be replaced can't be read in one go: folded in part by part in order, with a call per part and the note of the previous part carried into the next; every replaced turn was read, and none is lost", async () => {
    const turns = Array.from({ length: 12 }, (_, i) => turn(i + 1, 300))
    const llm = versions()
    // The record of a turn is a little over 490 characters and a part holds at most 1,700, so three turns. The first
    // nine turns are to be replaced: three parts
    const res = await compactHistory('Old note: it is called Alu.', turns, { threshold: 2400, llm, segmentChars: 1700 })
    assert.deepEqual([res.action, res.removedTurns, res.calls, llm.seen.length], ['summarized', 9, 3, 3])
    // Each part says how many there are and which one it is; the first has the original note, and each later one what
    // the previous one wrote
    llm.seen.forEach((text, n) => {
      assert.ok(text.includes(`[What happened next (part ${n + 1} of 3)]\n=== Turn ${n * 3 + 1} ===\n`), text.slice(0, 120))
      assert.ok(text.startsWith(n === 0 ? '[Existing handoff note]\nOld note: it is called Alu.\n\n' : `[Existing handoff note]\nVersion ${n}\n\n`), text.slice(0, 60))
    })
    // Every replaced turn is in exactly one part; those that weren't replaced are in none
    for (const t of turns) {
      const seen = llm.seen.filter((text) => text.includes(`[What it saw] event of turn ${t.id}\n`)).length
      assert.equal(seen, t.id <= 9 ? 1 : 0, `turn ${t.id} was read ${seen} time(s)`)
    }
    assert.equal(res.summary, 'Version 3')
    assert.deepEqual(res.folded, { from: 1, to: 9, turns: 9 })
    assert.deepEqual(res.turns, turns.slice(9))
    // It is accounted for how many characters it was shown in all
    assert.equal(res.inputChars, llm.seen.reduce((n, text) => n + text.length, 0))
  })

  it('A single turn is longer than a part (many tool calls in one turn): split into several parts, the later ones marked as continued; the turn counts as replaced only once all of it was read', async () => {
    // A turn of 40 steps, each with one tool call and one result
    const big: Turn = {
      id: 7,
      startedAt: 7000,
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'event of the big turn' }] },
        ...Array.from({ length: 40 }, (_, n): Message[] => [
          { role: 'assistant', content: [{ type: 'tool_call', id: `c${n}`, name: 'inspect_block', input: { x: n, y: 64, z: 0 } }] },
          { role: 'user', content: [{ type: 'tool_result', toolCallId: `c${n}`, content: `block number ${n}.` }] },
        ]).flat(),
        { role: 'assistant', content: [{ type: 'text', text: 'done with the big turn' }] },
      ],
    }
    const turns = [big, turn(8), turn(9), turn(10)]
    const llm = versions()
    const res = await compactHistory('', turns, { threshold: 400, llm, segmentChars: 1200 })
    assert.equal(res.action, 'summarized')
    assert.ok(llm.seen.length >= 3, `${llm.seen.length} calls`)
    assert.ok(llm.seen[0]!.includes(']\n=== Turn 7 ===\n[What it saw] event of the big turn\n'))
    assert.ok(llm.seen[1]!.includes(']\n=== Turn 7 (continued) ===\n'))
    // None of the forty results is missing, and each appears once
    for (let n = 0; n < 40; n++) assert.equal(llm.seen.filter((text) => text.includes(`block number ${n}.`)).length, 1, `result ${n}`)
    assert.deepEqual(res.turns.map((t) => t.id), [9, 10])
  })

  it('The API says that the part shown to the model writing the note is too long: halved and tried again until it works; every turn is still read', async () => {
    // The record of a turn is a little over 2,100 characters; the first nine turns are to be replaced, 19,500 in all
    const turns = Array.from({ length: 12 }, (_, i) => turn(i + 1, 2000))
    const seen: string[] = []
    let refused = 0
    // This model can't take more than nine thousand characters at a time
    const small: LlmClient = {
      async generate(req) {
        const text = shownTo(req)
        if (text.length > 9000) {
          refused++
          throw new LlmError('context_length', 'prompt is too long', { status: 400 })
        }
        seen.push(text)
        return wrote(`Version ${seen.length}`)
      },
    }
    // A part of 64000: everything in one, refused; halved to 32000 still one, refused; 16000 holds seven turns,
    // refused; 8000 holds three turns and works: three parts
    const res = await compactHistory('', turns, { threshold: 8000, llm: small, segmentChars: 64_000 })
    assert.deepEqual([res.action, res.removedTurns, res.error], ['summarized', 9, undefined])
    assert.deepEqual([refused, seen.length, res.calls], [3, 3, 6])
    for (const t of turns) assert.equal(seen.filter((text) => text.includes(`[What it saw] event of turn ${t.id}\n`)).length, t.id <= 9 ? 1 : 0, `turn ${t.id}`)
    assert.equal(res.summary, `Version ${seen.length}`)
  })

  it('This model doesn\'t accept "at least thirty thousand tokens of output" (the API answers bad_request): tried once more without that number, with its own configured limit', async () => {
    const turns = Array.from({ length: 12 }, (_, i) => turn(i + 1, 300))
    const asked: (number | undefined)[] = []
    const strict: LlmClient = {
      async generate(req) {
        asked.push(req.minOutputTokens)
        if (req.minOutputTokens !== undefined) throw new LlmError('bad_request', 'max_tokens: 30000 > 8192, which is the maximum allowed', { status: 400 })
        return wrote('Written')
      },
    }
    const res = await compactHistory('', turns, { threshold: 2400, llm: strict })
    assert.deepEqual([res.action, res.summary, res.calls, asked], ['summarized', 'Written', 2, [30_000, undefined]])
  })

  it("One part isn't written halfway through: the turns already folded in are removed and the note is kept, and the others stay for next time instead of everything being void", async () => {
    const turns = Array.from({ length: 12 }, (_, i) => turn(i + 1, 300))
    let calls = 0
    const flaky: LlmClient = {
      async generate() {
        calls++
        if (calls === 2) throw new Error('model is down')
        return wrote(`Version ${calls}`)
      },
    }
    // Three parts, the second of which fails: the first three turns are folded in. The remaining nine are less than
    // twice the threshold, so none are dropped
    const res = await compactHistory('', turns, { threshold: 2400, llm: flaky, segmentChars: 1700 })
    assert.deepEqual([res.action, res.removedTurns, res.summary, res.calls], ['summarized', 3, 'Version 1', 2])
    assert.deepEqual(res.folded, { from: 1, to: 3, turns: 3 })
    assert.match(res.error ?? '', /model is down/)
    assert.deepEqual(res.turns.map((t) => t.id), [4, 5, 6, 7, 8, 9, 10, 11, 12])
    assertToolPairs(res.turns.flatMap((t) => t.messages))
  })

  it("One part isn't written halfway through and what is left is over twice the threshold: what was folded in stays in the note, the turns that weren't are dropped, and the note truthfully says which turns were dropped", async () => {
    const turns = Array.from({ length: 12 }, (_, i) => turn(i + 1, 300))
    let calls = 0
    const flaky: LlmClient = {
      async generate() {
        calls++
        if (calls >= 2) throw new Error('model is down')
        return wrote('A note on the first three turns')
      },
    }
    // Threshold 900: the first ten turns are to be replaced (keeping the last two), in four parts; the first works
    // and the rest fail, leaving nine turns of a little over 2,300 tokens
    const res = await compactHistory('', turns, { threshold: 900, llm: flaky, segmentChars: 1700 })
    assert.equal(res.action, 'dropped')
    assert.deepEqual([res.folded, res.discarded], [{ from: 1, to: 3, turns: 3 }, { from: 4, to: 10, turns: 7 }])
    assert.deepEqual(res.turns.map((t) => t.id), [11, 12])
    assert.equal(res.summary, 'A note on the first three turns\n(Turns 4 to 10, 7 turns in all, were discarded because the history had grown too long; no handoff note could be written for them at the time. The original records are still in the activity log.)')
  })

  it("No part of the note was written: when it isn't far over the limit the history stays as it is for the next try, and only over twice the threshold are old turns dropped", async () => {
    const failing: LlmClient = {
      async generate() {
        throw new Error('model is down')
      },
    }
    const turns = Array.from({ length: 10 }, (_, i) => turn(i + 1, 300))
    const total = historyTokens('', turns)

    const kept = await compactHistory('', turns, { threshold: Math.floor(total * 0.8), llm: failing })
    assert.equal(kept.action, 'nothing')
    assert.equal(kept.turns.length, 10)
    assert.match(kept.error ?? '', /model is down/)

    const dropped = await compactHistory('', turns, { threshold: Math.floor(total / 4), llm: failing })
    assert.equal(dropped.action, 'dropped')
    assert.deepEqual(dropped.turns.map((t) => t.id), [9, 10])
    assert.match(dropped.summary, /^\(Turns 1 to 8, 8 turns in all, were discarded because the history had grown too long/)
    assertToolPairs(dropped.turns.flatMap((t) => t.messages))
  })

  it('Written in the background (noDrop): with no part written and over twice the threshold, everything still stays and nothing is dropped; before the model is called to write, it is told which turns are written; when only tidying without writing, nothing is said', async () => {
    const failing: LlmClient = { generate: async () => Promise.reject(new Error('model is down')) }
    const turns = Array.from({ length: 10 }, (_, i) => turn(i + 1, 300))
    const told: unknown[] = []
    const res = await compactHistory('', turns, { threshold: Math.floor(historyTokens('', turns) / 4), llm: failing, noDrop: true, onSummarize: (range) => told.push(range) })
    assert.deepEqual([res.action, res.turns.map((t) => t.id), res.summary, res.discarded], ['nothing', turns.map((t) => t.id), '', undefined])
    assert.match(res.error ?? '', /model is down/)
    assert.deepEqual(told, [{ from: 1, to: 8, turns: 8 }])
    // In auto mode the note is no longer skipped because tidying up in the first step was enough: the handoff note is
    // written right away (no turns are dropped, as with noDrop)
    const calls: unknown[] = []
    const states = Array.from({ length: 8 }, (_, i) => stateTurn(i + 1))
    const autoSum = await compactHistory('', states, { threshold: Math.floor(historyTokens('', states) * 0.8), llm: failing, noDrop: true, onSummarize: (range) => calls.push(range) })
    assert.deepEqual([autoSum.action, autoSum.tidied, calls.length], ['nothing', undefined, 1])
    assert.deepEqual(autoSum.turns, states)
    assert.match(autoSum.error ?? '', /model is down/)
  })

  it('Too little would be replaced (less than a tenth of the threshold): it waits for more instead of writing a note for that', async () => {
    // The last two turns are a little over 3,000 tokens each, and earlier there is only one of 190; the threshold is
    // 6,000
    const turns = [turn(1, 100), turn(2, 9000), turn(3, 9000)]
    const llm = summarizer()
    const res = await compactHistory('', turns, { threshold: 6000, llm })
    assert.deepEqual([res.action, llm.requests.length, res.turns.length], ['nothing', 0, 3])
  })

  it('What is compared with the threshold is the real context: with the input tokens the API reported for the last call, it is scaled by them (including the prompt and tool list); an absurd number counts as not reported', async () => {
    // Twelve turns are 3,090 by "characters ÷ 3". The most recent call: prompt plus tool list estimated at 1,410 and
    // the whole request at 4,500, while the API reported 9,000 (twice the estimate)
    const turns = Array.from({ length: 12 }, (_, i) => turn(i + 1, 300))
    const llm = summarizer('记录')
    const res = await compactHistory('', turns, { threshold: 8000, llm, gauge: { inputTokens: 9000, requestEstimate: 4500, overheadEstimate: 1410 } })
    // 9,000 is more than 8,000: compact. The most recent stretch is 2,000 tokens, 1,000 in the estimate, three turns;
    // prompt and tool list alone take 2,800, so the nine earlier turns are all replaced
    assert.deepEqual([res.tokensBefore, res.action, res.recentTurns, res.removedTurns], [9000, 'summarized', 3, 9])
    // After: prompt and tool list 1,410, the three turns kept 777, the new note 1, doubled to the real number
    assert.equal(res.tokensAfter, 4376)
    // By characters alone it would be 3,090, less than 8,000
    const plain = await compactHistory('', turns, { threshold: 8000, llm })
    assert.deepEqual([plain.tokensBefore, plain.action], [3090, 'nothing'])
    // The API reported an absurd number (some relays report none or nonsense): don't believe it
    const odd = await compactHistory('', turns, { threshold: 8000, llm, gauge: { inputTokens: 100, requestEstimate: 4500, overheadEstimate: 1410 } })
    assert.deepEqual([odd.tokensBefore, odd.action], [3090, 'nothing'])
  })

  it('"Compact now" (regardless of the threshold): everything outside the most recent stretch is replaced with a handoff note', async () => {
    const turns = Array.from({ length: 12 }, (_, i) => turn(i + 1, 300))
    const llm = summarizer('记录')
    // 3,090 is below the threshold of 4,000 and is normally left alone
    assert.equal((await compactHistory('', turns, { threshold: 4000, llm })).action, 'nothing')
    // The most recent stretch is a quarter of the threshold (1,000): three turns. The other nine are replaced
    const res = await compactHistory('', turns, { threshold: 4000, llm, mode: 'all' })
    assert.deepEqual([res.action, res.removedTurns, res.recentTurns, res.turns.map((t) => t.id)], ['summarized', 9, 3, [10, 11, 12]])
  })

  it("When the model says the context is too long (regardless of the threshold): the most recent stretch stays and everything earlier is replaced with a note; when the note can't be written, those turns are dropped with a truthful sentence", async () => {
    const turns = Array.from({ length: 12 }, (_, i) => turn(i + 1, 300))
    // The threshold is set higher than the model can hold: by the current size (3,090) the most recent stretch is a
    // quarter of it, which holds two turns
    const res = await compactHistory('', turns, { threshold: 1_000_000, llm: summarizer('记录'), mode: 'overflow' })
    assert.deepEqual([res.action, res.removedTurns, res.turns.map((t) => t.id)], ['summarized', 10, [11, 12]])
    const failing: LlmClient = { generate: async () => Promise.reject(new Error('model is down')) }
    const lost = await compactHistory('', turns, { threshold: 1_000_000, llm: failing, mode: 'overflow' })
    assert.deepEqual([lost.action, lost.discarded, lost.turns.map((t) => t.id)], ['dropped', { from: 1, to: 10, turns: 10 }, [11, 12]])
    assert.equal(lost.summary, '(Turns 1 to 10, 10 turns in all, were discarded because the history had grown too long; no handoff note could be written for them at the time. The original records are still in the activity log.)')
    // The history has only the most recent stretch: tidy inside it as well (leaving the latest turn alone at first)
    const two = await compactHistory('', [stateTurn(1), stateTurn(2)], { threshold: 1_000_000, llm: failing, mode: 'overflow' })
    assert.deepEqual([two.action, two.tidied?.states, two.turns.length], ['truncated', 1, 2])
    const first = two.turns[1]!.messages[0]!.content[0]!
    assert.ok(first.type === 'text' && first.text.includes('[Current state]'))
  })

  it('It only ever cuts between turns, and at least the newest turn stays', () => {
    const turns = [turn(1, 3000), turn(2, 3000), turn(3, 3000)]
    assert.equal(chooseCut(turns, 0), 2)
    assert.equal(chooseCut(turns, 1_000_000), 0)
    assert.equal(chooseCut([turn(1, 50_000)], 10), 0)
  })

  it("Cutting old results doesn't affect which call a result belongs to", () => {
    const { turns, changed } = truncateOldToolResults([turn(1, 5000), turn(2, 5000), turn(3, 5000)], 1, 200)
    assert.equal(changed, true)
    assertToolPairs(turns.flatMap((t) => t.messages))
    const ids = turns.flatMap((t) => t.messages).flatMap((m) => (m.role === 'user' ? m.content.filter((p) => p.type === 'tool_result').map((p) => p.toolCallId) : []))
    assert.deepEqual(ids, ['a1', 'b1', 'a2', 'b2', 'a3', 'b3'])
  })

  it('After the first step tidied old turns, Anthropic thinking blocks after the first change are dropped; the unchanged part before it keeps them', async () => {
    const thinkingTurn = (id: number, resultSize: number, withState: boolean): Turn => ({
      id,
      startedAt: id * 1000,
      messages: [
        { role: 'user', content: [{ type: 'text', text: withState ? `[For you to handle]\nEvent ${id}\n\n[Current state]\nState ${id}` : `event ${id}` }] },
        {
          role: 'assistant',
          content: [
            { type: 'opaque', provider: 'anthropic-messages', data: { type: 'thinking', thinking: `early ${id}`, signature: `s-early-${id}` } },
            { type: 'tool_call', id: `c${id}`, name: 'scan_area', input: {} },
          ],
        },
        { role: 'user', content: [{ type: 'tool_result', toolCallId: `c${id}`, content: 'x'.repeat(resultSize) }] },
        {
          role: 'assistant',
          content: [
            { type: 'opaque', provider: 'anthropic-messages', data: { type: 'thinking', thinking: `late ${id}`, signature: `s-late-${id}` } },
            { type: 'text', text: `done ${id}` },
          ],
        },
      ],
    })
    const countThinking = (t: Turn) =>
      t.messages.flatMap((m) => (m.role === 'assistant' ? m.content.filter((p) => p.type === 'opaque') : [])).length
    // The overflow fallback only tidies turn 1 (which has no state to remove, so only its tool result is cut): early
    // 1 is kept, late 1 and those of turn 2 are dropped
    const t1 = thinkingTurn(1, 9000, false)
    const t2 = thinkingTurn(2, 100, true)
    const res = await compactHistory('', [t1, t2], { threshold: 1_000_000, llm: summarizer(), mode: 'overflow' })
    assert.equal(res.action, 'truncated')
    assert.deepEqual(res.turns.map(countThinking), [1, 0])
    assert.deepEqual(
      res.turns[0]!.messages[1]!.role === 'assistant' ? res.turns[0]!.messages[1]!.content.map((p) => p.type) : [],
      ['opaque', 'tool_call'],
    )
    assertToolPairs(res.turns.flatMap((t) => t.messages))
  })

  it('After the second step wrote a summary, Anthropic thinking blocks in all remaining turns are dropped', async () => {
    const withThinking = (id: number): Turn => ({
      id,
      startedAt: id * 1000,
      messages: [
        { role: 'user', content: [{ type: 'text', text: `event ${id} ${'a'.repeat(3000)}` }] },
        {
          role: 'assistant',
          content: [
            { type: 'opaque', provider: 'anthropic-messages', data: { type: 'thinking', thinking: `t${id}`, signature: `sig-${id}` } },
            { type: 'text', text: `ok ${id}` },
          ],
        },
      ],
    })
    const res = await compactHistory('', [withThinking(1), withThinking(2), withThinking(3), withThinking(4)], { threshold: 2500, llm: summarizer() })
    assert.equal(res.action, 'summarized')
    const leftThinking = res.turns.flatMap((t) => t.messages).flatMap((m) => (m.role === 'assistant' ? m.content.filter((p) => p.type === 'opaque') : []))
    assert.equal(leftThinking.length, 0)
  })
})

/**
 * How the first message of the history begins (which: from which turn to which, and how many; to: up to which turn it
 * was written, absent in old data where it wasn't recorded).
 */
function headLine(which: string, to?: number): string {
  return `[Handoff note for earlier history: what happened in ${which} was replaced by the note below, and the original text of those turns is no longer in your conversation history. ${to !== undefined ? `This note covers events up to the end of turn ${to}, and every turn that follows the note is newer.` : 'Every turn that follows the note is newer.'} What you looked up or saw then is not here unless this note mentions it; the original records are still in the activity log (stored by day, keeping the last 14 days that have entries), and read_log can page back through them by turn number, time or keyword. Your notes and manuals are not part of this note; they are always there.]`
}

/**
 * The work line's entries about compaction in the activity log (numbers replaced by N, which makes them easier to
 * compare).
 */
function compactionLog(h: ReturnType<typeof makeAgent>): string[] {
  return h.log
    .recent(0, 500)
    .filter((e) => e.agent === 'work' && (e.kind === 'info' || e.kind === 'error') && /history|handoff note|context/i.test(e.text))
    .map((e) => e.text.replace(/(?<=from (?:about )?)\d+(?= to )|\d+(?= (?:characters|tokens|s)\b)/g, 'N'))
}

describe('the history after the agent has run for a long time', () => {
  it('The context is over the threshold: the earlier turns are replaced with a handoff note and the last two stay unchanged; messages sent to the model after that begin with the note, whose first sentence states the facts in full; the log explains each step', async (t) => {
    // This is about what compacting gives and how the log words it: the switch is off, so it compacts in place at the
    // end of a turn (for the background see "Writing the handoff note in the background" below)
    const h = makeAgent({ settings: { historyTokenThreshold: 6000, backgroundCompaction: false } })
    t.onTestFinished(h.cleanup)
    // Each turn: scan the terrain once (a result of about 800 tokens), then end. The call that writes the note
    // (without tools) answers with a draft and the text in their tags.
    h.game.handlers['world.scan'] = (p) => ({ x1: p.x1, z1: p.z1, x2: p.x2, z2: p.z2, heights: Array.from({ length: 20 }, () => Array.from({ length: 20 }, () => 64)) })
    const written: GenerateRequest[] = []
    const respond = (req: GenerateRequest) => {
      if (req.tools.length === 0) {
        written.push(req)
        return reply('<analysis>\nThe owner wants the ground flattened; the terrain was scanned eight times.\n</analysis>\n<summary>\n## What the owner asked for and requires\n[10:00:00] Steve: flatten 0,0 to 19,19 to 64\n</summary>')
      }
      const last = req.messages[req.messages.length - 1]!
      const afterTool = last.role === 'user' && last.content.some((p) => p.type === 'tool_result')
      return afterTool ? reply('') : reply('', [{ name: 'scan_area', input: { x1: 0, z1: 0, x2: 19, z2: 19 } }])
    }
    h.llm.enqueue(...Array.from({ length: 60 }, () => respond))
    for (let i = 1; i <= 7; i++) {
      h.agent.handleEvent(i === 1 ? told('Flatten 0,0 to 19,19 to 64') : taskEnded(`t${i}`, 'done'))
      await h.agent.whenIdle()
    }
    // Seven turns are a little over 5,600 tokens, below 6,000: nothing was compacted
    assert.deepEqual([written.length, h.history.get().turns.length], [0, 7])
    const ids = h.history.get().turns.map((turn) => turn.id)
    h.agent.handleEvent(taskEnded('t8', 'done'))
    await h.agent.whenIdle()

    // The end of the eighth turn crossed the line: the first six turns are replaced by the note, the last two kept
    const state = h.history.get()
    assert.equal(written.length, 1)
    assert.equal(state.summary, '## What the owner asked for and requires\n[10:00:00] Steve: flatten 0,0 to 19,19 to 64')
    assert.equal(state.turns.length, 2)
    assert.deepEqual(state.summaryOf, { from: ids[0], to: ids[5], turns: 6 })
    // What the model that writes the note is shown: the course of the first six turns, with the state snapshots of
    // the old ones already removed
    const shown = shownTo(written[0]!)
    assert.ok(shown.startsWith(`[What happened next]\n=== Turn ${ids[0]} ===\n[What it saw] [For you to handle]\n`))
    assert.equal(shown.includes('[Current state]'), false)
    // The sentence "the state snapshot was removed" is for itself to read and isn't shown to the model that writes
    // the note
    assert.equal(shown.includes('was taken out of the history'), false)
    assert.match(shown, new RegExp(`\\n=== Turn ${ids[1]} ===\\n\\[What it saw\\] \\[For you to handle\\]\\n\\[[\\d:]+\\] Task t2 \\(flatten\\) finished\\.\\n\\[It called a tool\\] scan_area `))
    assert.match(written[0]!.system, /The limit is 2700 characters;/)
    // Activity log: first why something was done and what was tidied (the history from how much to how much), then
    // which turns were replaced, how long the note is, how many model calls it took and the context before and after;
    // the draft is an entry of its own
    const log = h.log.recent(0, 500).filter((e) => e.agent === 'work' && e.kind === 'info' && /history|handoff note/i.test(e.text))
    assert.deepEqual(
      log.map((e) => e.text.replace(/(?<=from (?:about )?)\d+(?= to )|\d+(?= (?:characters|tokens|s)\b)/g, 'N')),
      [
        'The history is over the threshold (the context is about N tokens), so first tidied up everything outside the last 2 turns: removed 6 old state snapshots (the "Current state" section at the start of each turn). The history went from N to N characters.',
        `After tidying up it was still too long; replaced 6 earlier turns (turns ${ids[0]}–${ids[5]}) with a handoff note (N characters, limit 2700), writing it took 1 model call, showing it N characters, waiting N s. The context went from about N to about N tokens.`,
        'The draft it made before writing the handoff note (not kept in the history).',
      ],
    )
    assert.deepEqual([log[1]!.detail, log[2]!.detail], [state.summary, 'The owner wants the ground flattened; the terrain was scanned eight times.'])

    // One more turn, to see the messages really sent to the model
    h.agent.handleEvent(taskEnded('t99', 'done'))
    await h.agent.whenIdle()
    const sent = h.llm.requests.filter((r) => r.tools.length > 0).at(-1)!.messages
    const head = sent[0]!.content[0]!
    assert.equal(head.type === 'text' ? head.text : '', `${headLine(`turns ${ids[0]} to ${ids[5]} (6 turns)`, ids[5])}\n${state.summary}`)
    assertToolPairs(sent)
  })

  it("When taking out the state snapshots of old turns would be enough: auto mode still doesn't store the first step by itself and writes the handoff note directly, tidying old turns along with it (instead of only rewriting messages[0] and breaking the cache)", async (t) => {
    // A turn (one that ends with a sentence) is a little under 190 tokens with its state, which is most of it: a
    // threshold of 1500 is crossed at turn 8
    const h = makeAgent({ settings: { historyTokenThreshold: 1500, backgroundCompaction: false } })
    t.onTestFinished(h.cleanup)
    let summaries = 0
    h.llm.auto = (_seen, req) => {
      if (req.tools.length === 0) {
        summaries++
        return reply('A note')
      }
      return reply('One job done')
    }
    for (let i = 1; i <= 8; i++) {
      h.agent.handleEvent(i === 1 ? told('Get to work') : taskEnded(`t${i}`, 'done'))
      await h.agent.whenIdle()
    }
    assert.equal(summaries, 1)
    assert.equal(h.history.get().summary, 'A note')
    assert.equal(h.history.get().turns.length, 2)
    assert.deepEqual(compactionLog(h).map((line) => line.replace(/turns \d+–\d+/g, 'turns N–N')), [
      'The history is over the threshold (the context is about N tokens), so first tidied up everything outside the last 2 turns: removed 6 old state snapshots (the "Current state" section at the start of each turn). The history went from N to N characters.',
      'After tidying up it was still too long; replaced 6 earlier turns (turns N–N) with a handoff note (N characters, limit 675), writing it took 1 model call, showing it N characters, waiting N s. The context went from about N to about N tokens.',
    ])
  })

  it("Many turns piled up before compacting (the threshold was lowered): what can't be read in one go is written in several, and the log says which turns were replaced and how many calls it took; every turn was in one of them", async (t) => {
    const h = makeAgent({ settings: { historyTokenThreshold: 1_000_000_000 } })
    t.onTestFinished(h.cleanup)
    const seen: string[] = []
    // Each turn leaves a text of 15,000 characters
    const respond = (i: number) => (req: GenerateRequest) => {
      if (req.tools.length > 0) return reply(`Turn ${i} is done.${'话'.repeat(15_000)}`)
      seen.push(shownTo(req))
      return reply(`Version ${seen.length}`)
    }
    for (let i = 1; i <= 18; i++) {
      h.llm.enqueue(respond(i))
      h.agent.handleEvent(i === 1 ? told('Start') : taskEnded(`t${i}`, 'done'))
      await h.agent.whenIdle()
    }
    assert.equal(seen.length, 0)
    const ids = h.history.get().turns.map((turn) => turn.id)
    assert.equal(ids.length, 18)
    // The owner lowers the threshold: at the end of the next turn seventeen turns are to be replaced (keeping the
    // last two), a record of over 260,000 characters, of which it is shown only 240,000 at a time
    h.settings.historyTokenThreshold = 20_000
    h.llm.enqueue(respond(19), respond(19), respond(19))
    h.agent.handleEvent(taskEnded('t19', 'done'))
    await h.agent.whenIdle()
    assert.equal(seen.length, 2)
    assert.ok(seen[0]!.startsWith(`[What happened next (part 1 of 2)]\n=== Turn ${ids[0]} ===\n`))
    assert.ok(seen[1]!.startsWith('[Existing handoff note]\nVersion 1\n\n[What happened next (part 2 of 2)]\n=== Turn '))
    assert.ok(seen[0]!.length <= 240_100 && seen[0]!.length > 200_000, `first segment ${seen[0]!.length} chars`)
    const state = h.history.get()
    assert.equal(state.summary, 'Version 2')
    // Every replaced turn is in exactly one part, and the two that were kept are in none
    assert.equal(state.turns.length, 2)
    for (let i = 1; i <= 19; i++) {
      const times = seen.filter((text) => text.includes(`Turn ${i} is done.`)).length
      assert.equal(times, i >= 18 ? 0 : 1, `my turn ${i}`)
    }
    assert.deepEqual(state.summaryOf, { from: ids[0], to: ids[16], turns: 17 })
    // Past 1.5 times the threshold at once with nothing being written in the background: compact in place, and take
    // up the next turn only once it is written
    assert.deepEqual(compactionLog(h), [
      'The context is about N tokens, more than 1.5 times the threshold (N tokens), and no handoff note is being written in the background: compacting in place, and taking the next turn once that is done.',
      'The history is over the threshold (the context is about N tokens), so first tidied up everything outside the last 2 turns: removed 17 old state snapshots (the "Current state" section at the start of each turn). The history went from N to N characters.',
      `After tidying up it was still too long; replaced 17 earlier turns (turns ${ids[0]}–${ids[16]}) with a handoff note (N characters, limit 9000), writing it took 2 model calls, showing it N characters, waiting N s. The context went from about N to about N tokens.`,
    ])
  })

  it('What is compared with the threshold is the real size the API reports: the prompt and tool list are included, and what the estimate by characters misses is made up for', async (t) => {
    // This model's tokens are half as many again as the "characters ÷ 3" estimate (two characters per token), and
    // each time it truthfully reports the input tokens of the whole request
    const real = (req: GenerateRequest): number => Math.round((req.system.length + JSON.stringify(req.tools).length + JSON.stringify(req.messages).length) / 2)
    // The threshold was 60,000 while the prompt and the tool list were 44,000 of it; with the tool search they are
    // 20,000, and the same dozen turns reach 40,000
    const h = makeAgent({ settings: { historyTokenThreshold: 40_000 } })
    t.onTestFinished(h.cleanup)
    let summaries = 0
    const respond = (i: number) => (req: GenerateRequest) => {
      if (req.tools.length === 0) {
        summaries++
        return reply('Note')
      }
      return reply(`Turn ${i}.${'话'.repeat(6000)}`, [], { usage: { inputTokens: real(req), outputTokens: 3000 } })
    }
    // No model call yet: only the character estimate of the history (which is empty)
    assert.equal(h.agent.contextTokens('work'), 0)
    h.llm.enqueue(respond(1))
    h.agent.handleEvent(told('Start'))
    await h.agent.whenIdle()
    // After one call: prompt and tool list alone are over 15,000 tokens, while the history itself is only a little
    // over 2,000 by characters
    const one = h.history.get()
    assert.ok(historyTokens(one.summary, one.turns) < 2500)
    // Upper bound 32,000 → 34,000: the tool list and the prompts have kept growing (the to-do list's todo, the base
    // methods, …), about 32,400;
    // 34,000 → 35,000: the parameters for viewing blueprints, the quest book, facing and walking grew by over a
    // thousand characters more (the guard against growth in tool-list.test.ts records each item), now about 34,100
    // About 36,222 after the third batch of general movement choices and the self-check before starting; the check
    // against real token calibration stays, and the old size of the tool list isn't treated as a requirement.
    // 37,000 → 38,000: the watch tool, now about 37,050
    // All of those are the Chinese text's; the English text is longer, about 41,600, with an upper bound of 42,500
    // → 42,900: the work line sends helpers too (start_helper, helper_status and a sentence on them), now 42,826 with inspect_item
    // → 43,000: dig on go_to_player and follow_player, now 42,927
    // → 43,200: get_player_position became inspect_entity (one tool for a player or a creature, with what they hold
    // and wear), and the prompt says that chat lines carry only the speaker's position and dimension, now 43,092
    // → 44,700: the three tools for OpenComputers computers and the line for their manual, now 44,657
    // → 44,750: computer_shell's background parameter, now 44,701
    // → 20,000: the tool search. The list holds the 19 loaded tools, find_tools and use_tool (19,300 characters; 69,200
    // with all 67 in it), and the prompt has one sentence on finding the rest; now 19,940. The lower bound goes from
    // 25,000 to 15,000 with it: the prompt and the tool list are still what the number is made of
    // → 20,950: worlds. base_methods joins the loaded tools (it finds the base's locations and setups), remember and
    // the prompt say what goes where; now 20,878
    // → 21,150: report and the prompt say what a plain report does when the talk line listens to every report of a
    // job and when it listens for questions only; now 21,096
    // → 21,200: the table of manuals has a line for power (GregTech electricity); now 21,165
    assert.ok(h.agent.contextTokens('work') > 15_000 && h.agent.contextTokens('work') < 21_200, `context ${h.agent.contextTokens('work')}`)
    for (let i = 2; i <= 12; i++) {
      h.llm.enqueue(respond(i), respond(i))
      h.agent.handleEvent(taskEnded(`t${i}`, 'done'))
      await h.agent.whenIdle()
      if (summaries > 0) break
    }
    // When it compacts, the history by characters is less than half the threshold (by that alone it wouldn't); by
    // what the API reports it is already past 40,000
    assert.equal(summaries, 1)
    const line = h.log.recent(0, 500).find((e) => e.agent === 'work' && e.text.startsWith('The history is over the threshold'))!
    const reported = Number(/the context is about (\d+) tokens/.exec(line.text)![1])
    assert.ok(reported > 40_000 && reported < 46_000, line.text)
    const state = h.history.get()
    assert.ok(state.summary === 'Note' && state.turns.length >= 2 && state.turns.length < 8, `${state.turns.length} turns left`)
  })

  it("Old data: the history has a summary without saying which turns it was compacted from: read as usual; the first sentence truthfully says that it wasn't recorded; compacted again after that, the range is recorded from then on", async (t) => {
    const tmp = tmpDir()
    t.onTestFinished(tmp.cleanup)
    // A history.json from before this was recorded: a summary and two turns
    const old: Turn[] = [41, 42].map((id) => ({ id, startedAt: id, messages: [{ role: 'user', content: [{ type: 'text', text: `[For you to handle]\nOld turn ${id}` }] }, { role: 'assistant', content: [{ type: 'text', text: `Old answer ${id}` }] }] }))
    fs.writeFileSync(path.join(tmp.dir, 'history.json'), JSON.stringify({ summary: 'Long ago: the owner asked me to guard the base.', turns: old, nextTurnId: 43 }))
    const h = makeAgent({ dir: tmp.dir, settings: { historyTokenThreshold: 1_000_000 } })
    t.onTestFinished(h.cleanup)
    h.llm.enqueue(reply('Here'))
    h.agent.handleEvent(told('Still there?'))
    await h.agent.whenIdle()
    const head = h.llm.requests[0]!.messages[0]!.content[0]!
    assert.equal(head.type === 'text' ? head.text : '', `${headLine('some earlier turns (exactly which was not recorded at the time)')}\nLong ago: the owner asked me to guard the base.`)
    // With a smaller threshold it compacts again: the two turns replaced now are recorded, and it says truthfully
    // that the earlier ones weren't
    h.settings.historyTokenThreshold = 60
    h.llm.enqueue(reply('OK'), (req) => (req.tools.length === 0 ? reply('A new note') : reply("It shouldn't get here")))
    h.agent.handleEvent(told('Carry on'))
    await h.agent.whenIdle()
    const state = h.history.get()
    assert.equal(state.summary, 'A new note')
    assert.deepEqual(state.summaryOf, { from: 41, to: 42, turns: 2, unknownBefore: true })
    h.settings.historyTokenThreshold = 1_000_000
    h.llm.enqueue(reply('Mm'))
    h.agent.handleEvent(told('One more thing'))
    await h.agent.whenIdle()
    const later = h.llm.requests.at(-1)!.messages[0]!.content[0]!
    assert.equal(later.type === 'text' ? later.text.split('\n')[0] : '', headLine('some earlier turns (exactly which was not recorded at the time), plus turns 41 to 42 (2 turns)', 42))
  })

  it('When the model says the context is too long, the history is compacted first and the same turn is tried again: the most recent stretch stays, and everything earlier is replaced with a handoff note', async (t) => {
    // The threshold is very high, so it normally doesn't compact
    const h = makeAgent({ settings: { historyTokenThreshold: 1_000_000 } })
    t.onTestFinished(h.cleanup)
    for (let i = 1; i <= 8; i++) {
      h.llm.enqueue(reply(`Turn ${i} is done`))
      h.agent.handleEvent(told(`Alu do job ${i}`))
      await h.agent.whenIdle()
    }
    const ids = h.history.get().turns.map((turn) => turn.id)
    assert.equal(ids.length, 8)

    h.llm.enqueue(
      new LlmError('context_length', 'prompt is too long', { status: 400 }),
      (req) => (req.tools.length === 0 ? reply('The note from compacting') : reply("It shouldn't get here first")),
      reply('', [{ name: 'get_status' }]),
      reply('OK'),
    )
    h.agent.handleEvent(told('Alu do job 9'))
    await h.agent.whenIdle()

    assert.deepEqual(sentToTalk(h).at(-1), 'OK')
    assert.equal(h.agent.status().outage, undefined)
    // Of the eight turns the last two (what fits into a quarter of the current size) are kept and the first six
    // replaced by the note; this turn itself is recorded in the history as usual
    const state = h.history.get()
    assert.equal(state.summary, 'The note from compacting')
    assert.deepEqual(state.turns.map((turn) => turn.id).slice(0, 2), [ids[6], ids[7]])
    assert.deepEqual(state.summaryOf, { from: ids[0], to: ids[5], turns: 6 })
    // The retried request: the old turns are replaced by the note, and the last two turns and this turn's event are
    // still there
    const retried = JSON.stringify(h.llm.requests.filter((r) => r.tools.length > 0).at(-2)!.messages)
    assert.ok(retried.includes('The note from compacting'))
    assert.equal(retried.includes('Alu do job 6'), false)
    assert.ok(retried.includes('Alu do job 7') && retried.includes('Alu do job 8') && retried.includes('Alu do job 9'))
    assert.deepEqual(compactionLog(h).slice(0, 3), [
      'The model says the context is too long; compacting the history first, then trying again.',
      'The model says the context is too long, so first tidied up everything outside the last 2 turns: removed 6 old state snapshots (the "Current state" section at the start of each turn). The history went from N to N characters.',
      `After tidying up it was still too long; replaced 6 earlier turns (turns ${ids[0]}–${ids[5]}) with a handoff note (N characters, limit 20000), writing it took 1 model call, showing it N characters, waiting N s. The context went from about N to about N tokens.`,
    ])
  })

  it("The model says the context is too long and nothing in the history can be tidied: the history's turns are dropped, and both the note and the log truthfully say which turns were dropped", async (t) => {
    const tmp = tmpDir()
    t.onTestFinished(tmp.cleanup)
    // The history has only two turns (both in "the most recent stretch"), with no state snapshot to remove at the
    // start and no long tool results
    const old: Turn[] = [5, 6].map((id) => ({ id, startedAt: id, messages: [{ role: 'user', content: [{ type: 'text', text: `[For you to handle]\nJob ${id}` }] }, { role: 'assistant', content: [{ type: 'text', text: `Answer ${id}` }] }] }))
    fs.writeFileSync(path.join(tmp.dir, 'history.json'), JSON.stringify({ summary: '', turns: old, nextTurnId: 7 }))
    const h = makeAgent({ dir: tmp.dir })
    t.onTestFinished(h.cleanup)
    h.llm.enqueue(new LlmError('context_length', 'prompt is too long', { status: 400 }), reply('OK'))
    h.agent.handleEvent(told('Alu are you there'))
    await h.agent.whenIdle()
    assert.deepEqual(sentToTalk(h).at(-1), 'OK')
    const state = h.history.get()
    assert.equal(state.summary, '(Turns 5 to 6, 2 in all, were dropped because the context was too long, and could not be written into a handoff note. The original record is still in the activity log.)')
    assert.equal(state.turns.length, 1)
    assert.ok(h.log.recent(0, 100).some((e) => e.kind === 'error' && e.text === 'The model says the context is too long, and the history (turns 5–6, 2 in all) cannot be compacted any further, so it was dropped (the activity log still has it).'))
  })

  it('"Compact now" on the panel: first a trial (written but not stored) to see what it would write, with the history unchanged; then for real, and the history is replaced; while this line is in a turn it refuses to do it for real and says so, and a trial isn\'t affected', async (t) => {
    const h = makeAgent({ settings: { historyTokenThreshold: 5000 } })
    t.onTestFinished(h.cleanup)
    for (let i = 1; i <= 8; i++) {
      h.llm.enqueue(reply(`Turn ${i} is done.${'话'.repeat(600)}`))
      h.agent.handleEvent(told(`Alu do job ${i}`))
      await h.agent.whenIdle()
    }
    const before = structuredClone(h.history.get())
    const ids = before.turns.map((turn) => turn.id)
    assert.deepEqual([before.turns.length, before.summary], [8, ''])

    // A trial: the most recent stretch is a quarter of the threshold (1,250 tokens, two turns), and the other six are
    // written up; the history isn't changed at all
    h.llm.enqueue(async () => {
      await new Promise((r) => setTimeout(r, 40))
      return reply('<analysis>Draft</analysis><summary>## What was being done at the end of this part\n(nothing)</summary>', [], { usage: { inputTokens: 5000, outputTokens: 300 } })
    })
    const tried = await h.agent.compactNow('work', { dryRun: true })
    assert.ok(tried.ok)
    // How long this trial waited (the model answers after forty milliseconds)
    assert.ok(tried.ms >= 35 && tried.ms < 5000, `ms ${tried.ms}`)
    assert.deepEqual(
      [tried.applied, tried.action, tried.summary, tried.analysis, tried.turns, tried.kept, tried.calls, tried.usage, tried.summaryChars, tried.capChars],
      [false, 'summarized', '## What was being done at the end of this part\n(nothing)', 'Draft', { from: ids[0], to: ids[5], count: 6 }, 2, 1, { inputTokens: 5000, outputTokens: 300 }, 56, 2250],
    )
    assert.equal(tried.inputChars, shownTo(h.llm.requests.at(-1)!).length)
    assert.deepEqual(h.history.get(), before)

    // This line is in the middle of a turn: a real compaction isn't done and it says so truthfully; a trial still
    // works
    let release: (r: GenerateResult) => void = () => {}
    h.llm.enqueue(() => new Promise<GenerateResult>((resolve) => (release = resolve)))
    h.agent.handleEvent(told('Alu do job 9'))
    await waitFor('the worker to be in a turn', () => h.agent.statusOf('work').busy)
    assert.deepEqual(await h.agent.compactNow('work', {}), { ok: false, reason: 'busy', message: 'The work line is in the middle of a turn; wait for it to stop before compacting (or pass dryRun to only try it without saving)' })
    h.llm.enqueue(reply('A trial'))
    const meanwhile = await h.agent.compactNow('work', { dryRun: true })
    assert.ok(meanwhile.ok && meanwhile.summary === 'A trial' && !meanwhile.applied)
    release(reply('Turn 9 is done'))
    await h.agent.whenIdle()

    // A real compaction once it has stopped (turn nine is short, so the most recent stretch now holds three turns):
    // the first six are replaced, and the history records which ones
    h.llm.enqueue(reply('<summary>The note from really compacting</summary>'))
    const done = await h.agent.compactNow('work', {})
    assert.ok(done.ok && done.applied)
    const state = h.history.get()
    assert.deepEqual([state.summary, state.turns.length, state.summaryOf], ['The note from really compacting', 3, { from: ids[0], to: ids[5], turns: 6 }])
    assert.deepEqual(compactionLog(h).slice(-2), [
      'The panel asked for compaction now, so first tidied up everything outside the last 3 turns: removed 6 old state snapshots (the "Current state" section at the start of each turn). The history went from N to N characters.',
      `Tidied up; replaced 6 earlier turns (turns ${ids[0]}–${ids[5]}) with a handoff note (N characters, limit 2250), writing it took 1 model call, showing it N characters, waiting N s. The context went from about N to about N tokens.`,
    ])
    // The two trials have an entry each as well, stating that the history wasn't changed
    assert.equal(compactionLog(h).filter((text) => text.startsWith('Trial-wrote a handoff note from the panel (the history is untouched): ')).length, 2)
  })

  it('When a model response has input_transformations (such as the server dropping thinking blocks that are no longer valid), it is noted in the activity log', async (t) => {
    const h = makeAgent()
    t.onTestFinished(h.cleanup)
    h.llm.enqueue({
      ...reply('ok'),
      inputTransformations: [{ type: 'thinking_dropped', path: 'messages.3.content.0', reason: 'prefix_binding_mismatch' }],
    })
    h.agent.handleEvent(told('Test the transformation log'))
    await h.agent.whenIdle()
    const entry = h.log.recent(0, 100).find((e) => e.agent === 'work' && e.kind === 'info' && e.text.includes('input transformation'))
    assert.ok(entry, 'expected an activity log entry for input_transformations')
    assert.equal(entry.text, 'The model endpoint applied 1 input transformation: thinking_dropped at messages.3.content.0 (prefix_binding_mismatch)')
    assert.ok(entry.detail?.includes('prefix_binding_mismatch'))
  })
})
