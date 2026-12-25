// A model whose settings say how many tokens its context holds (a locally hosted model): the limits a line runs with
// are the configured ones held to what fits (src/agent/window.ts).

import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import { HARD_LIMIT_SHARE, SEGMENT_MAX_CHARS, SUMMARY_OUTPUT_TOKENS, summaryCap } from '../src/agent/compaction.ts'
import { replyReserve, requestTokens, windowLimits } from '../src/agent/window.ts'
import type { GenerateRequest } from '../src/llm/index.ts'
import { DEFAULT_LIMITS, sanitizeProvider } from '../src/store/config.ts'
import { HELPER_TOOLS, LINE_TOOLS, lineToolSpecs } from '../src/tools/index.ts'
import { chat, makeAgent, reply, told } from './agent-harness.ts'

const CONFIGURED = { historyTokenThreshold: DEFAULT_LIMITS.historyTokenThreshold, toolResultMaxChars: DEFAULT_LIMITS.toolResultMaxChars }
const TALK = { historyTokenThreshold: DEFAULT_LIMITS.talkHistoryTokenThreshold, toolResultMaxChars: DEFAULT_LIMITS.toolResultMaxChars }

describe('limits from the context window', () => {
  it('Without a window the configured limits stand as they are, and compaction keeps its own sizes', () => {
    assert.deepEqual(windowLimits(undefined, CONFIGURED), { historyTokenThreshold: 240_000, toolResultMaxChars: 20_000, segmentChars: SEGMENT_MAX_CHARS, summaryOutputTokens: SUMMARY_OUTPUT_TOKENS })
    // A window larger than the limits assume changes nothing but saying what a request may be
    assert.deepEqual(windowLimits(1_000_000, CONFIGURED), { historyTokenThreshold: 240_000, toolResultMaxChars: 20_000, segmentChars: SEGMENT_MAX_CHARS, summaryOutputTokens: SUMMARY_OUTPUT_TOKENS, requestMax: 1_000_000 - 4096 })
  })

  it('64k and 32k: the threshold leaves room for the reply even at the hard limit, a tool result is at most an eighth of the window, and the call that writes the note reads half a window and writes a quarter at most', () => {
    const k64 = windowLimits(64_000, CONFIGURED)
    assert.deepEqual(k64, { historyTokenThreshold: 39_936, toolResultMaxChars: 20_000, segmentChars: 96_000, summaryOutputTokens: 16_000, requestMax: 59_904 })
    const k32 = windowLimits(32_000, CONFIGURED)
    assert.deepEqual(k32, { historyTokenThreshold: 18_602, toolResultMaxChars: 12_000, segmentChars: 48_000, summaryOutputTokens: 8000, requestMax: 27_904 })
    for (const [window, limits] of [[64_000, k64], [32_000, k32]] as const) {
      assert.ok(limits.historyTokenThreshold * HARD_LIMIT_SHARE + replyReserve(window, undefined) <= window)
      // The transcript the note is written from, the note it merges into and its reply fit one request (characters ÷ 3)
      assert.ok(limits.segmentChars / 3 + summaryCap(limits.historyTokenThreshold, false) / 3 + limits.summaryOutputTokens <= window)
    }
    // The handoff note shrinks with the threshold: 20,000 characters at the default, less in a small window
    assert.deepEqual([summaryCap(240_000, false), summaryCap(k64.historyTokenThreshold, false), summaryCap(k32.historyTokenThreshold, false)], [20_000, 17_971, 8370])
    // A configured limit below what the window allows is kept; the model's own output limit is the room for the reply
    assert.equal(windowLimits(64_000, { historyTokenThreshold: 20_000, toolResultMaxChars: 5000 }).historyTokenThreshold, 20_000)
    assert.equal(windowLimits(64_000, { historyTokenThreshold: 20_000, toolResultMaxChars: 5000 }).toolResultMaxChars, 5000)
    assert.deepEqual([replyReserve(64_000, 8000), replyReserve(64_000, 30_000), replyReserve(32_000, undefined)], [8000, 16_000, 4096])
    assert.equal(windowLimits(64_000, CONFIGURED, 8000).historyTokenThreshold, 37_333)
    assert.equal(windowLimits(16_000, CONFIGURED).toolResultMaxChars, 6000)
    assert.equal(windowLimits(64_000, TALK).historyTokenThreshold, 39_936)
  })

  // "Usable under 64k" in numbers: what every request carries before any history (the system prompt of the reference
  // scenario, 13,500 characters with the shipped manuals' table, the tool list and a state block of about 1,500), at
  // 3.5 characters a token. Before the tool search: work 84,200 characters (24,000 tokens), talk 37,900 (10,800). With
  // it: work 34,300 (9,800), talk 23,900 (6,800), helpers about 20,000 (5,700).
  it('What every request carries leaves most of a 64k window, and a working share of a 32k one, to the history', () => {
    const chars = (specs: readonly object[]): number => JSON.stringify(specs).length
    const PROMPT_AND_STATE = 15_500
    const fixed = (line: 'work' | 'talk') => Math.round((PROMPT_AND_STATE + chars(lineToolSpecs(LINE_TOOLS[line], { canSee: false, line }).tools)) / 3.5)
    assert.ok(fixed('work') <= 12_000, `work ${fixed('work')}`)
    assert.ok(fixed('talk') <= 8000, `talk ${fixed('talk')}`)
    assert.ok(Math.round((8000 + chars(lineToolSpecs(HELPER_TOOLS, { canSee: false, line: 'helper' }).tools)) / 3.5) <= 8000)
    // The history a line has before it is compacted: the threshold less what every request carries
    assert.ok(windowLimits(64_000, CONFIGURED).historyTokenThreshold - fixed('work') >= 28_000)
    assert.ok(windowLimits(32_000, CONFIGURED).historyTokenThreshold - fixed('work') >= 7000)
    assert.ok(windowLimits(32_000, TALK).historyTokenThreshold - fixed('talk') >= 10_000)
  })

  it('A request is measured as characters ÷ 3 over prompt, tools and messages, at the ratio the model API last reported', () => {
    const req: Pick<GenerateRequest, 'system' | 'tools' | 'messages'> = { system: 'x'.repeat(3000), tools: [], messages: [{ role: 'user', content: [{ type: 'text', text: 'y'.repeat(2950) }] }] }
    const estimate = requestTokens(req)
    assert.ok(estimate > 1990 && estimate < 2010, String(estimate))
    assert.equal(requestTokens(req, { inputTokens: 3000, requestEstimate: 2000, overheadEstimate: 1000 }), Math.round(estimate * 1.5))
  })

  it("A model's contextWindow is kept from 16,000 up, and an empty or zero one means none", () => {
    const model = (contextWindow: unknown) => sanitizeProvider({ id: 'p', label: 'Local', kind: 'openai-chat', baseUrl: 'http://127.0.0.1:11434/v1', apiKey: 'x', models: [{ id: 'm', name: 'qwen', contextWindow }] }).models[0]!
    assert.equal(model(32768).contextWindow, 32768)
    assert.equal(model('65536').contextWindow, 65536)
    assert.equal(model(4096).contextWindow, 16_000)
    for (const none of [undefined, null, '', 0]) assert.equal('contextWindow' in model(none), false, String(none))
  })
})

describe('a line whose model has a small window', () => {
  it('compacts at the threshold the window allows, far below the configured one, and the panel is told that threshold', async (t) => {
    const h = makeAgent({ settings: { historyTokenThreshold: 240_000, contextWindow: 32_000 } })
    t.onTestFinished(h.cleanup)
    assert.equal(h.agent.historyThreshold('work'), 18_602)
    let notes = 0
    const noteRequests: GenerateRequest[] = []
    const respond = (req: GenerateRequest) => {
      if (req.tools.length === 0) {
        notes++
        noteRequests.push(req)
        return reply('<summary>Note</summary>')
      }
      return reply(`Done.${'word '.repeat(2400)}`)
    }
    for (let i = 1; i <= 12 && notes === 0; i++) {
      h.llm.enqueue(respond, respond)
      h.agent.handleEvent(told(`Job ${i}`))
      await h.agent.whenIdle()
    }
    assert.equal(notes, 1)
    // The history was a few turns of 4,000 tokens each: under a tenth of the configured threshold
    assert.ok(h.agent.contextTokens('work') < 18_602)
    // The call that writes the note asks for a quarter of the window of output, not the 30,000 tokens of a large model
    assert.equal(noteRequests[0]!.minOutputTokens, 8000)
    // The note may be 8,370 characters here, and the prompt says so
    assert.match(noteRequests[0]!.system, /8370/)
  })

  it('measures each request of a turn, and compacts the history once before one that would not fit with room for the reply', async (t) => {
    const h = makeAgent({ settings: { historyTokenThreshold: 240_000, contextWindow: 32_000, toolResultMaxChars: 100_000 } })
    t.onTestFinished(h.cleanup)
    // A history under the threshold
    for (let i = 1; i <= 3; i++) {
      h.llm.enqueue(reply(`Done.${'word '.repeat(2400)}`))
      h.agent.handleEvent(told(`Job ${i}`))
      await h.agent.whenIdle()
    }
    const turnsBefore = h.history.get().turns.length
    assert.equal(turnsBefore, 3)
    // A turn whose steps bring a lot in: the third request of it would be past what fits
    const big = 'chest '.repeat(1900)
    h.manuals.save({ name: 'long-one', summary: 'A long manual.', body: big })
    const steps = [reply('', [{ id: 'a', name: 'read_manual', input: { name: 'long-one' } }]), reply('', [{ id: 'b', name: 'read_manual', input: { name: 'long-one' } }]), reply('Read them.')]
    // Whenever the note is asked for in between, it is written
    const next = (req: GenerateRequest) => (req.tools.length === 0 ? reply('<summary>Note</summary>') : steps.shift()!)
    h.llm.enqueue(next, next, next, next)
    h.agent.handleEvent(told('Read it twice'))
    await h.agent.whenIdle()
    const line = h.log.recent(0, 300).find((e) => e.text.startsWith('The next request would be about'))
    assert.ok(line, 'the request was measured and found too large')
    assert.match(line.text, /more than fits the model's context window with room for its reply \(27904\); compacting the history first\.$/)
    // The oldest turn was folded into a note, the recent stretch stays, and this turn itself is whole
    const after = h.history.get()
    assert.equal(after.summary, 'Note')
    assert.deepEqual(after.turns.map((turn) => turn.messages.filter((m) => m.role === 'assistant').length), [1, 1, 3])
  })

  it('cuts a tool result to an eighth of the window', async (t) => {
    const h = makeAgent({ settings: { contextWindow: 16_000, toolResultMaxChars: 20_000 } })
    t.onTestFinished(h.cleanup)
    // The configured cut is 20,000 characters; an eighth of 16,000 tokens is 6,000
    for (let i = 0; i < 100; i++) h.chatLog.add({ time: Date.now(), kind: 'chat', who: 'Steve', text: `line ${i} ${'chest '.repeat(40)}` })
    h.llm.enqueue(reply('', [{ id: 'a', name: 'recent_chat', input: { limit: 100 } }]), reply('ok'))
    h.agent.handleEvent(told('What does it say?'))
    await h.agent.whenIdle()
    const part = h.llm.requests[1]!.messages.at(-1)!.content.find((p) => p.type === 'tool_result')
    assert.ok(part && part.type === 'tool_result')
    assert.ok(part.content.length > 5000 && part.content.length <= 6200, `${part.content.length} characters: ${part.content.slice(0, 200)}`)
  })
})

describe('a helper whose model has a small window', () => {
  it('writes up what it has when the next request would not fit, as at the step limit, and says why', async (t) => {
    const h = makeAgent({ helper: true, helperWindow: { contextWindow: 16_000 } })
    t.onTestFinished(async () => {
      await h.agent.stop()
      h.cleanup()
    })
    h.manuals.save({ name: 'long-one', summary: 'A long manual.', body: 'chest '.repeat(3000) })
    h.helper!.enqueue(reply('', [{ id: 'a', name: 'read_manual', input: { name: 'long-one' } }]), reply('What I have so far.', [{ id: 'c', name: 'get_status', input: {} }]))
    h.talk.enqueue(reply('', [{ id: 'q', name: 'ask', input: { question: 'Read the long manual twice' } }]), reply(''))
    h.agent.handleEvent(chat('Steve', 'Alu read it'))
    await h.agent.whenIdle()
    const last = h.helper!.requests.at(-1)!
    const note = last.messages.at(-1)!.content.at(-1)!
    assert.ok(note.type === 'text' && note.text.startsWith('[System] Your context is nearly full. Tools cannot be called in this step'))
    const answer = h.talk.requests.at(-1)!.messages.at(-1)!.content.find((p) => p.type === 'tool_result')
    assert.ok(answer && answer.type === 'tool_result')
    assert.match(answer.content, /Its context was nearly full \(\d steps in\), so it wrote this without calling more tools\./)
    assert.match(answer.content, /What I have so far\./)
    assert.match(answer.content, /^Helper h1 ran out of context after 2 step\(s\)/)
    assert.match(answer.content, /It also wanted to call 1 tool in this step; that call was not run\./)
  })
})
