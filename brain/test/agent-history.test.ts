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
function summarizer(text = '主人要在 (0,0)-(9,9) 平地到 y=64。'): LlmClient & { requests: GenerateRequest[] } {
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
      return wrote(`第 ${seen.length} 版`)
    },
  }
}

/** A turn that starts with a large "Current state" (laid out like the start of a real turn). */
function stateTurn(id: number): Turn {
  const opening = `[需要你处理的事]\n[10:00:0${id}] 任务 t${id} 完成了。\n\n[最近发生的事（只是背景，不需要回应）]\n[09:59:00] Steve 上线了。\n\n[当前状态]\nAlu: online at (10,64,-4)\n${'Inventory: 64× dirt\n'.repeat(40)}Game time: 07:00`
  return { id, startedAt: id, messages: [{ role: 'user', content: [{ type: 'text', text: opening }] }, { role: 'assistant', content: [{ type: 'text', text: `ok ${id}` }] }] }
}

describe('历史压缩', () => {
  it('没超阈值时什么都不动，也不调模型', async () => {
    const llm = summarizer()
    const turns = [turn(1), turn(2)]
    const res = await compactHistory('', turns, { threshold: 100_000, llm })
    assert.equal(res.action, 'nothing')
    assert.deepEqual(res.turns, turns)
    assert.equal(llm.requests.length, 0)
  })

  it('默认的阈值：干活线 240,000，对话线 120,000；交接记录的上限：干活线两万字符、对话线一万，阈值调小了的跟着小（阈值折合字符的 15%）', () => {
    assert.deepEqual([DEFAULT_LIMITS.historyTokenThreshold, DEFAULT_LIMITS.talkHistoryTokenThreshold], [240_000, 120_000])
    assert.deepEqual([summaryCap(240_000, false), summaryCap(120_000, true)], [20_000, 10_000])
    // A threshold of 24,000 is 72,000 characters, 15% of which is 10,800; the talk line also has its own cap of ten
    // thousand
    assert.deepEqual([summaryCap(24_000, false), summaryCap(24_000, true), summaryCap(6000, true)], [10_800, 10_000, 2700])
  })

  it('auto 模式下不单独落盘第一步（避免就地改写旧轮打断缓存）：即使收拾完能降到七成以下，也直接一次写成交接记录，并一并收拾旧轮', async () => {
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

  it('auto 模式下写交接记录失败（且没超过两倍阈值）：返回原样未改动历史，不单独落盘第一步', async () => {
    const turns = Array.from({ length: 8 }, (_, i) => stateTurn(i + 1))
    const before = structuredClone(turns)
    const failing: LlmClient = { generate: async () => Promise.reject(new Error('model is down')) }
    const res = await compactHistory('', turns, { threshold: Math.floor(historyTokens('', turns) * 0.8), llm: failing })
    assert.deepEqual([res.action, res.tidied], ['nothing', undefined])
    assert.deepEqual(res.turns, before)
    assert.match(res.error ?? '', /model is down/)
  })

  it('all / overflow 模式下第一步仍拿掉旧轮开头那段“当前状态”，换成一句说明；“需要你处理的事”“最近发生的事”留着；最近那一段的不动', async () => {
    // A turn is about 370 tokens, most of it state; with eight turns, all mode tidies the first six and writes them
    // up as a handoff note
    const turns = Array.from({ length: 8 }, (_, i) => stateTurn(i + 1))
    const llm = summarizer()
    const res = await compactHistory('', turns, { threshold: Math.floor(historyTokens('', turns) * 0.8), llm, mode: 'all' })
    assert.deepEqual([res.action, res.recentTurns, llm.requests.length], ['summarized', 2, 1])
    assert.deepEqual(res.turns.map((t) => t.id), [7, 8])
    for (const t of res.turns) {
      const p = t.messages[0]!.content[0]!
      assert.match(p.type === 'text' ? p.text : '', /\n\n\[当前状态\]\nAlu: online at \(10,64,-4\)\n/)
    }
    assert.equal(res.tidied!.results, 0)
    assert.equal(res.tidied!.states, 6)
    assert.ok(res.tidied!.charsAfter < res.tidied!.charsBefore * 0.6, JSON.stringify(res.tidied))
    // The old turns given to the model that writes the note no longer have the old state
    const shown = shownTo(llm.requests[0]!)
    assert.equal(shown.includes('[当前状态]'), false)
    assert.equal(shown.includes(stateDroppedNote()), false)
  })

  it('最近的一段有多长：从最新往回数到阈值的四分之一', async () => {
    // A turn is about 370 tokens, twenty turns 7,400; the threshold is 6,000, and a quarter of it, 1,500, holds four
    // turns
    const turns = Array.from({ length: 20 }, (_, i) => stateTurn(i + 1))
    const res = await compactHistory('', turns, { threshold: 6000, llm: summarizer(), mode: 'all' })
    assert.equal(res.recentTurns, 4)
    assert.deepEqual(res.turns.map((t) => t.id), [17, 18, 19, 20])
  })

  it('第二步：收拾完还超过阈值的七成，把较早的轮换成一份交接记录，换完在阈值的一半上下；留下的轮完整，工具调用和结果成对', async () => {
    // Twelve turns of 257 tokens each, 3,090 in all; the threshold is 2,400. The most recent stretch is two turns;
    // the note's limit is 1,080 characters (15% of the threshold in characters);
    // half is 1,200, and without the 360 reserved for the note it holds three turns: the first nine are replaced
    const turns = Array.from({ length: 12 }, (_, i) => turn(i + 1, 300))
    const llm = summarizer('<analysis>\n先过一遍：主人让平地。\n</analysis>\n<summary>\n## 主人交代的事和要求\n在 (0,0)-(9,9) 平地到 y=64。\n</summary>')
    const res = await compactHistory('旧记录：它叫 Alu。', turns, { threshold: 2400, llm })

    assert.deepEqual([res.action, res.removedTurns, res.recentTurns, res.calls], ['summarized', 9, 2, 1])
    // Only what is inside <summary> is stored; the draft is handed back separately and doesn't go into the history
    assert.equal(res.summary, '## 主人交代的事和要求\n在 (0,0)-(9,9) 平地到 y=64。')
    assert.deepEqual(res.analysis, ['先过一遍：主人让平地。'])
    assert.deepEqual(res.folded, { from: 1, to: 9, turns: 9 })
    // What is left are the newest turns, none of them split
    assert.deepEqual(res.turns, turns.slice(9))
    assertToolPairs(res.turns.flatMap((t) => t.messages))
    // Before 3,094 tokens (twelve turns plus the old note), after 789 (three turns plus the new note): a third of the
    // threshold, less than half
    assert.deepEqual([res.tokensBefore, res.tokensAfter, res.capChars], [3094, 789, 1080])
    // The call that writes the note: without tools; at least 30,000 tokens of output; the prompt has this line's
    // limit; it is shown the existing note and the turns being replaced
    const req = llm.requests[0]!
    assert.deepEqual([req.tools, req.minOutputTokens], [[], 30_000])
    // It takes long to write: this call waits at least twenty minutes and isn't retried unchanged after a timeout
    assert.deepEqual([req.minTimeoutMs, req.noRetryOnTimeout], [1_200_000, true])
    assert.match(req.system, /^你在替一个 Minecraft（GTNH 整合包）服务器里的 AI 玩家写“交接记录”。/)
    // The note goes up to where this stretch ended (followed by the original text of what wasn't replaced), so that
    // section is called "what it was doing when this stretch ended" and not "now"
    assert.ok(req.system.includes('这份记录后面还接着它最近的经历的原文（没被换掉的那些轮），所以记录写到这一段结束时为止：这一段结束时的情况，不一定是它现在的情况。\n'))
    assert.ok(req.system.includes('\n## 这一段结束时在做的事\n这一段结束的那一刻正在做哪件事、做到哪一步、紧接着的下一步是什么；'))
    assert.equal(req.system.includes('现在在做的事'), false)
    assert.match(req.system, /上限 1080 字，/)
    const text = shownTo(req)
    assert.match(text, /^【已有的交接记录】\n旧记录：它叫 Alu。\n\n【之后的经历】\n=== 第 1 轮 ===\n\[它看到的\] event of turn 1\n/)
    assert.match(text, /=== 第 9 轮 ===/)
    assert.equal(text.includes('=== 第 10 轮 ==='), false)
    assert.match(text, /\n\n先写 <analysis>，再在 <summary> 里写出合并后的完整交接记录。$/)
  })

  it('模型没按标签写：整段当交接记录存；只写了草稿标签的，草稿以外的当记录', async () => {
    const turns = Array.from({ length: 12 }, (_, i) => turn(i + 1, 300))
    const plain = await compactHistory('', turns, { threshold: 2400, llm: summarizer('主人让平地，做到一半。') })
    assert.deepEqual([plain.summary, plain.analysis], ['主人让平地，做到一半。', undefined])
    const half = await compactHistory('', turns, { threshold: 2400, llm: summarizer('<analysis>想了想</analysis>\n主人让平地，做到一半。') })
    assert.deepEqual([half.summary, half.analysis], ['主人让平地，做到一半。', ['想了想']])
  })

  it('写记录的那次调用停在了输出上限：半截的不当记录存，算没写成，历史原样留着', async () => {
    const turns = Array.from({ length: 12 }, (_, i) => turn(i + 1, 300))
    const cut: LlmClient = { generate: async () => wrote('<analysis>想了很久</analysis><summary>## 主人交代的事和要求\n在 (0,0)-(9', { stopReason: 'max_tokens' }) }
    const res = await compactHistory('旧记录', turns, { threshold: 2400, llm: cut })
    assert.deepEqual([res.action, res.summary, res.turns.length, res.calls], ['nothing', '旧记录', 12, 1])
    assert.match(res.error ?? '', /cut off by the output limit of the model \(max_tokens\)/)
  })

  it('写记录的那次调用超时了：只试这一次，这一段算没写成；原因里写明是超时、等了多久', async () => {
    const turns = Array.from({ length: 12 }, (_, i) => turn(i + 1, 300))
    let calls = 0
    const slow: LlmClient = {
      async generate() {
        calls++
        await new Promise((r) => setTimeout(r, 30))
        throw new LlmError('timeout', 'no response within 1200000 ms')
      },
    }
    const res = await compactHistory('旧记录', turns, { threshold: 2400, llm: slow })
    assert.deepEqual([res.action, res.summary, res.turns.length, res.calls, calls], ['nothing', '旧记录', 12, 1, 1])
    assert.match(res.error ?? '', /^timed out: the model did not finish writing the record after \d+ s \(no response within 1200000 ms\); it was not tried again$/)
    // How long it waited is handed back too (also when it failed)
    assert.ok(res.ms !== undefined && res.ms >= 25 && res.ms < 5000, `ms ${res.ms}`)
    assert.deepEqual(res.usage, { inputTokens: 0, outputTokens: 0 })
  })

  it('给写记录的模型看的记录：它自己写的字、叫醒它的事全给；工具调用的参数留两千字符；工具结果是第一步之后的样子（两千字符加那句说明）', async () => {
    const long: Turn = {
      id: 1,
      startedAt: 1,
      messages: [
        { role: 'user', content: [{ type: 'text', text: `主人说：${'事'.repeat(5000)}。` }] },
        { role: 'assistant', content: [{ type: 'text', text: `我想：${'想'.repeat(3000)}。` }, { type: 'tool_call', id: 'c1', name: 'run_program', input: { code: 'x'.repeat(3000) } }] },
        { role: 'user', content: [{ type: 'tool_result', toolCallId: 'c1', content: 'r'.repeat(2500) }] },
        { role: 'assistant', content: [{ type: 'text', text: '做完了' }] },
      ],
    }
    const llm = summarizer()
    const res = await compactHistory('', [long, turn(2), turn(3)], { threshold: 1000, llm })
    assert.equal(res.action, 'summarized')
    const text = shownTo(llm.requests[0]!)
    assert.ok(text.includes(`[它看到的] 主人说：${'事'.repeat(5000)}。\n`))
    assert.ok(text.includes(`[它的想法] 我想：${'想'.repeat(3000)}。\n`))
    assert.ok(text.includes(`[它调用工具] run_program {"code":"${'x'.repeat(1991)}…（原来 3011 字符，这里是前 2000 个）\n`))
    assert.ok(text.includes(`[工具结果 run_program] ${'r'.repeat(2000)} …[older result shortened: it was 2500 chars, the first 2000 are kept; call the tool again if you need the rest]\n`))
  })

  it('要换掉的记录一次看不完：按顺序一段段折进去——每段一次调用，前一段写成的记录带进下一段，被换掉的每一轮都有人看过，一轮不丢', async () => {
    const turns = Array.from({ length: 12 }, (_, i) => turn(i + 1, 300))
    const llm = versions()
    // The record of a turn is a little over 460 characters and a part holds at most 1,500, so three turns. The first
    // nine turns are to be replaced: three parts
    const res = await compactHistory('旧记录：它叫 Alu。', turns, { threshold: 2400, llm, segmentChars: 1500 })
    assert.deepEqual([res.action, res.removedTurns, res.calls, llm.seen.length], ['summarized', 9, 3, 3])
    // Each part says how many there are and which one it is; the first has the original note, and each later one what
    // the previous one wrote
    llm.seen.forEach((text, n) => {
      assert.ok(text.includes(`【之后的经历（一共 3 段，这是第 ${n + 1} 段）】\n=== 第 ${n * 3 + 1} 轮 ===\n`), text.slice(0, 120))
      assert.ok(text.startsWith(n === 0 ? '【已有的交接记录】\n旧记录：它叫 Alu。\n\n' : `【已有的交接记录】\n第 ${n} 版\n\n`), text.slice(0, 60))
    })
    // Every replaced turn is in exactly one part; those that weren't replaced are in none
    for (const t of turns) {
      const seen = llm.seen.filter((text) => text.includes(`[它看到的] event of turn ${t.id}\n`)).length
      assert.equal(seen, t.id <= 9 ? 1 : 0, `turn ${t.id} was read ${seen} time(s)`)
    }
    assert.equal(res.summary, '第 3 版')
    assert.deepEqual(res.folded, { from: 1, to: 9, turns: 9 })
    assert.deepEqual(res.turns, turns.slice(9))
    // It is accounted for how many characters it was shown in all
    assert.equal(res.inputChars, llm.seen.reduce((n, text) => n + text.length, 0))
  })

  it('一轮自己就比一段长（一轮里调了很多次工具）：拆到几段里，后面的写明是续；这一轮整个看完才算换掉', async () => {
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
    assert.ok(llm.seen[0]!.includes('】\n=== 第 7 轮 ===\n[它看到的] event of the big turn\n'))
    assert.ok(llm.seen[1]!.includes('】\n=== 第 7 轮（续）===\n'))
    // None of the forty results is missing, and each appears once
    for (let n = 0; n < 40; n++) assert.equal(llm.seen.filter((text) => text.includes(`block number ${n}.`)).length, 1, `result ${n}`)
    assert.deepEqual(res.turns.map((t) => t.id), [9, 10])
  })

  it('接口说给写记录的模型看的这一段太长：一段减半再试，直到写成；每一轮还是都有人看过', async () => {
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
        return wrote(`第 ${seen.length} 版`)
      },
    }
    // A part of 64000: everything in one, refused; halved to 32000 still one, refused; 16000 holds seven turns,
    // refused; 8000 holds three turns and works: three parts
    const res = await compactHistory('', turns, { threshold: 8000, llm: small, segmentChars: 64_000 })
    assert.deepEqual([res.action, res.removedTurns, res.error], ['summarized', 9, undefined])
    assert.deepEqual([refused, seen.length, res.calls], [3, 3, 6])
    for (const t of turns) assert.equal(seen.filter((text) => text.includes(`[它看到的] event of turn ${t.id}\n`)).length, t.id <= 9 ? 1 : 0, `turn ${t.id}`)
    assert.equal(res.summary, `第 ${seen.length} 版`)
  })

  it('这个模型收不了“输出至少三万 token”（接口回 bad_request）：去掉这个数、按它自己配置的上限再试一次', async () => {
    const turns = Array.from({ length: 12 }, (_, i) => turn(i + 1, 300))
    const asked: (number | undefined)[] = []
    const strict: LlmClient = {
      async generate(req) {
        asked.push(req.minOutputTokens)
        if (req.minOutputTokens !== undefined) throw new LlmError('bad_request', 'max_tokens: 30000 > 8192, which is the maximum allowed', { status: 400 })
        return wrote('写成了')
      },
    }
    const res = await compactHistory('', turns, { threshold: 2400, llm: strict })
    assert.deepEqual([res.action, res.summary, res.calls, asked], ['summarized', '写成了', 2, [30_000, undefined]])
  })

  it('折到一半有一段没写成：已经折进去的那几轮去掉、记录留着，没折的留到下次，不是整个作废', async () => {
    const turns = Array.from({ length: 12 }, (_, i) => turn(i + 1, 300))
    let calls = 0
    const flaky: LlmClient = {
      async generate() {
        calls++
        if (calls === 2) throw new Error('model is down')
        return wrote(`第 ${calls} 版`)
      },
    }
    // Three parts, the second of which fails: the first three turns are folded in. The remaining nine are less than
    // twice the threshold, so none are dropped
    const res = await compactHistory('', turns, { threshold: 2400, llm: flaky, segmentChars: 1500 })
    assert.deepEqual([res.action, res.removedTurns, res.summary, res.calls], ['summarized', 3, '第 1 版', 2])
    assert.deepEqual(res.folded, { from: 1, to: 3, turns: 3 })
    assert.match(res.error ?? '', /model is down/)
    assert.deepEqual(res.turns.map((t) => t.id), [4, 5, 6, 7, 8, 9, 10, 11, 12])
    assertToolPairs(res.turns.flatMap((t) => t.messages))
  })

  it('折到一半没写成、剩下的又超过两倍阈值：折进去的留在记录里，没折成的那几轮丢掉，记录里照实写明丢的是第几轮到第几轮', async () => {
    const turns = Array.from({ length: 12 }, (_, i) => turn(i + 1, 300))
    let calls = 0
    const flaky: LlmClient = {
      async generate() {
        calls++
        if (calls >= 2) throw new Error('model is down')
        return wrote('前三轮的记录')
      },
    }
    // Threshold 900: the first ten turns are to be replaced (keeping the last two), in four parts; the first works
    // and the rest fail, leaving nine turns of a little over 2,300 tokens
    const res = await compactHistory('', turns, { threshold: 900, llm: flaky, segmentChars: 1500 })
    assert.equal(res.action, 'dropped')
    assert.deepEqual([res.folded, res.discarded], [{ from: 1, to: 3, turns: 3 }, { from: 4, to: 10, turns: 7 }])
    assert.deepEqual(res.turns.map((t) => t.id), [11, 12])
    assert.equal(res.summary, '前三轮的记录\n（第 4 轮到第 10 轮共 7 轮因为太长被丢弃了，当时没能写成交接记录。原始记录还在活动日志里。）')
  })

  it('记录一段都没写成：没超太多就原样留着下次再试，超过两倍阈值才丢弃旧轮', async () => {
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
    assert.match(dropped.summary, /^（第 1 轮到第 8 轮共 8 轮因为太长被丢弃了/)
    assertToolPairs(dropped.turns.flatMap((t) => t.messages))
  })

  it('在后台写的（noDrop）：同样是一段都没写成、超过两倍阈值，也原样留着不丢；要调模型写之前告诉一声写的是哪几轮，只收拾不写的时候不说', async () => {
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

  it('该换的那部分太少（不到阈值的一成）：先攒着，不为它写一次记录', async () => {
    // The last two turns are a little over 3,000 tokens each, and earlier there is only one of 190; the threshold is
    // 6,000
    const turns = [turn(1, 100), turn(2, 9000), turn(3, 9000)]
    const llm = summarizer()
    const res = await compactHistory('', turns, { threshold: 6000, llm })
    assert.deepEqual([res.action, llm.requests.length, res.turns.length], ['nothing', 0, 3])
  })

  it('阈值比的是真实的上下文：有最近一次调用接口报的输入 token 时，按它折算（连提示词和工具清单）；报的数离谱就当没报', async () => {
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

  it('“现在就压”（不看阈值）：最近那一段以外的全部换成交接记录', async () => {
    const turns = Array.from({ length: 12 }, (_, i) => turn(i + 1, 300))
    const llm = summarizer('记录')
    // 3,090 is below the threshold of 4,000 and is normally left alone
    assert.equal((await compactHistory('', turns, { threshold: 4000, llm })).action, 'nothing')
    // The most recent stretch is a quarter of the threshold (1,000): three turns. The other nine are replaced
    const res = await compactHistory('', turns, { threshold: 4000, llm, mode: 'all' })
    assert.deepEqual([res.action, res.removedTurns, res.recentTurns, res.turns.map((t) => t.id)], ['summarized', 9, 3, [10, 11, 12]])
  })

  it('模型说上下文太长时（不看阈值）：留最近那一段，更早的换成记录；记录写不成就把那些轮丢掉、照实留一句', async () => {
    const turns = Array.from({ length: 12 }, (_, i) => turn(i + 1, 300))
    // The threshold is set higher than the model can hold: by the current size (3,090) the most recent stretch is a
    // quarter of it, which holds two turns
    const res = await compactHistory('', turns, { threshold: 1_000_000, llm: summarizer('记录'), mode: 'overflow' })
    assert.deepEqual([res.action, res.removedTurns, res.turns.map((t) => t.id)], ['summarized', 10, [11, 12]])
    const failing: LlmClient = { generate: async () => Promise.reject(new Error('model is down')) }
    const lost = await compactHistory('', turns, { threshold: 1_000_000, llm: failing, mode: 'overflow' })
    assert.deepEqual([lost.action, lost.discarded, lost.turns.map((t) => t.id)], ['dropped', { from: 1, to: 10, turns: 10 }, [11, 12]])
    assert.equal(lost.summary, '（第 1 轮到第 10 轮共 10 轮因为太长被丢弃了，当时没能写成交接记录。原始记录还在活动日志里。）')
    // The history has only the most recent stretch: tidy inside it as well (leaving the latest turn alone at first)
    const two = await compactHistory('', [stateTurn(1), stateTurn(2)], { threshold: 1_000_000, llm: failing, mode: 'overflow' })
    assert.deepEqual([two.action, two.tidied?.states, two.turns.length], ['truncated', 1, 2])
    const first = two.turns[1]!.messages[0]!.content[0]!
    assert.ok(first.type === 'text' && first.text.includes('[当前状态]'))
  })

  it('切点只落在轮的边界上，至少留下最新的一轮', () => {
    const turns = [turn(1, 3000), turn(2, 3000), turn(3, 3000)]
    assert.equal(chooseCut(turns, 0), 2)
    assert.equal(chooseCut(turns, 1_000_000), 0)
    assert.equal(chooseCut([turn(1, 50_000)], 10), 0)
  })

  it('截断旧结果不影响调用和结果的对应关系', () => {
    const { turns, changed } = truncateOldToolResults([turn(1, 5000), turn(2, 5000), turn(3, 5000)], 1, 200)
    assert.equal(changed, true)
    assertToolPairs(turns.flatMap((t) => t.messages))
    const ids = turns.flatMap((t) => t.messages).flatMap((m) => (m.role === 'user' ? m.content.filter((p) => p.type === 'tool_result').map((p) => p.toolCallId) : []))
    assert.deepEqual(ids, ['a1', 'b1', 'a2', 'b2', 'a3', 'b3'])
  })

  it('第一步收拾旧轮后，丢掉改动位置之后的 Anthropic thinking 块；未改动的前半部分保留', async () => {
    const thinkingTurn = (id: number, resultSize: number, withState: boolean): Turn => ({
      id,
      startedAt: id * 1000,
      messages: [
        { role: 'user', content: [{ type: 'text', text: withState ? `[需要你处理的事]\n事件 ${id}\n\n[当前状态]\n状态 ${id}` : `event ${id}` }] },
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

  it('第二步写成摘要后，丢掉保留下来的所有轮里的 Anthropic thinking 块', async () => {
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
  return `[更早经历的交接记录：${which}的经过换成了下面这一份，那些轮的原文不在你的对话历史里了。${to !== undefined ? `这一份写到第 ${to} 轮结束时为止，` : ''}后面接着的轮都比它新。当时查到、看到的东西，这一份里没写的就不在这里；原始记录还在活动日志里（按天存，留最近 14 天有记录的），read_log 能按第几轮、按时间、按词翻回去。你记的笔记和手册不在这一份里，它们一直都在。]`
}

/**
 * The work line's entries about compaction in the activity log (numbers replaced by N, which makes them easier to
 * compare).
 */
function compactionLog(h: ReturnType<typeof makeAgent>): string[] {
  return h.log
    .recent(0, 500)
    .filter((e) => e.agent === 'work' && (e.kind === 'info' || e.kind === 'error') && /历史|交接记录|上下文/.test(e.text))
    .map((e) => e.text.replace(/\d+ (字符|token|秒)/g, 'N $1'))
}

describe('agent 跑久了以后的历史', () => {
  it('上下文超过阈值：较早的轮换成一份交接记录，最近两轮原样留着；之后发给模型的消息以这份记录开头，开头那句把事实写全；日志里交代了每一步', async (t) => {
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
        return reply('<analysis>\n主人让平地，扫过八次地形。\n</analysis>\n<summary>\n## 主人交代的事和要求\n[10:00:00] Steve：把 0,0 到 19,19 平到 64\n</summary>')
      }
      const last = req.messages[req.messages.length - 1]!
      const afterTool = last.role === 'user' && last.content.some((p) => p.type === 'tool_result')
      return afterTool ? reply('') : reply('', [{ name: 'scan_area', input: { x1: 0, z1: 0, x2: 19, z2: 19 } }])
    }
    h.llm.enqueue(...Array.from({ length: 60 }, () => respond))
    for (let i = 1; i <= 7; i++) {
      h.agent.handleEvent(i === 1 ? told('把 0,0 到 19,19 平到 64') : taskEnded(`t${i}`, 'done'))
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
    assert.equal(state.summary, '## 主人交代的事和要求\n[10:00:00] Steve：把 0,0 到 19,19 平到 64')
    assert.equal(state.turns.length, 2)
    assert.deepEqual(state.summaryOf, { from: ids[0], to: ids[5], turns: 6 })
    // What the model that writes the note is shown: the course of the first six turns, with the state snapshots of
    // the old ones already removed
    const shown = shownTo(written[0]!)
    assert.ok(shown.startsWith(`【之后的经历】\n=== 第 ${ids[0]} 轮 ===\n[它看到的] [需要你处理的事]\n`))
    assert.equal(shown.includes('[当前状态]'), false)
    // The sentence "the state snapshot was removed" is for itself to read and isn't shown to the model that writes
    // the note
    assert.equal(shown.includes('状态快照已经从历史里拿掉了'), false)
    assert.match(shown, new RegExp(`\\n=== 第 ${ids[1]} 轮 ===\\n\\[它看到的\\] \\[需要你处理的事\\]\\n\\[[\\d:]+\\] 任务 t2（flatten）完成了。\\n\\[它调用工具\\] scan_area `))
    assert.match(written[0]!.system, /上限 2700 字，/)
    // Activity log: first why something was done and what was tidied (the history from how much to how much), then
    // which turns were replaced, how long the note is, how many model calls it took and the context before and after;
    // the draft is an entry of its own
    const log = h.log.recent(0, 500).filter((e) => e.agent === 'work' && e.kind === 'info' && /历史|交接记录/.test(e.text))
    assert.deepEqual(
      log.map((e) => e.text.replace(/\d+ (字符|token|秒)/g, 'N $1')),
      [
        '历史超过了阈值（上下文约 N token），先收拾最近 2 轮以外的：拿掉了 6 段旧的状态快照（每轮开头那段“当前状态”）。历史从 N 字符变成 N 字符。',
        `收拾完还是太长，把较早的 6 轮（第 ${ids[0]} 轮到第 ${ids[5]} 轮）换成了交接记录（N 字符，上限 2700），写它调了 1 次模型、给它看了 N 字符、等了 N 秒。上下文从约 N token 变成约 N token。`,
        '写交接记录前它打的草稿（不存进历史）。',
      ],
    )
    assert.deepEqual([log[1]!.detail, log[2]!.detail], [state.summary, '主人让平地，扫过八次地形。'])

    // One more turn, to see the messages really sent to the model
    h.agent.handleEvent(taskEnded('t99', 'done'))
    await h.agent.whenIdle()
    const sent = h.llm.requests.filter((r) => r.tools.length > 0).at(-1)!.messages
    const head = sent[0]!.content[0]!
    assert.equal(head.type === 'text' ? head.text : '', `${headLine(`第 ${ids[0]} 轮到第 ${ids[5]} 轮（共 6 轮）`, ids[5])}\n${state.summary}`)
    assertToolPairs(sent)
  })

  it('旧轮里的状态快照拿掉就够了的时候：auto 模式仍跳过第一步单独落盘，直接写交接记录并一并收拾旧轮（不再只改写 messages[0] 打断缓存）', async (t) => {
    // A turn (one that ends with a sentence) is a little over 160 tokens with its state, which is most of it: a
    // threshold of 1300 is crossed at turn 8
    const h = makeAgent({ settings: { historyTokenThreshold: 1300, backgroundCompaction: false } })
    t.onTestFinished(h.cleanup)
    let summaries = 0
    h.llm.auto = (_seen, req) => {
      if (req.tools.length === 0) {
        summaries++
        return reply('交接记录')
      }
      return reply('做完一件')
    }
    for (let i = 1; i <= 8; i++) {
      h.agent.handleEvent(i === 1 ? told('开始干活') : taskEnded(`t${i}`, 'done'))
      await h.agent.whenIdle()
    }
    assert.equal(summaries, 1)
    assert.equal(h.history.get().summary, '交接记录')
    assert.equal(h.history.get().turns.length, 2)
    assert.deepEqual(compactionLog(h).map((line) => line.replace(/第 \d+ 轮/g, '第 N 轮')), [
      '历史超过了阈值（上下文约 N token），先收拾最近 2 轮以外的：拿掉了 6 段旧的状态快照（每轮开头那段“当前状态”）。历史从 N 字符变成 N 字符。',
      '收拾完还是太长，把较早的 6 轮（第 N 轮到第 N 轮）换成了交接记录（N 字符，上限 585），写它调了 1 次模型、给它看了 N 字符、等了 N 秒。上下文从约 N token 变成约 N token。',
    ])
  })

  it('攒了很多轮才压（阈值调小了）：一次看不完就分几次写，日志里写清换了哪几轮、调了几次；每一轮都进了某一次', async (t) => {
    const h = makeAgent({ settings: { historyTokenThreshold: 1_000_000_000 } })
    t.onTestFinished(h.cleanup)
    const seen: string[] = []
    // Each turn leaves a text of 15,000 characters
    const respond = (i: number) => (req: GenerateRequest) => {
      if (req.tools.length > 0) return reply(`第 ${i} 轮做完了。${'话'.repeat(15_000)}`)
      seen.push(shownTo(req))
      return reply(`第 ${seen.length} 版`)
    }
    for (let i = 1; i <= 18; i++) {
      h.llm.enqueue(respond(i))
      h.agent.handleEvent(i === 1 ? told('开始') : taskEnded(`t${i}`, 'done'))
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
    assert.ok(seen[0]!.startsWith(`【之后的经历（一共 2 段，这是第 1 段）】\n=== 第 ${ids[0]} 轮 ===\n`))
    assert.ok(seen[1]!.startsWith('【已有的交接记录】\n第 1 版\n\n【之后的经历（一共 2 段，这是第 2 段）】\n=== 第 '))
    assert.ok(seen[0]!.length <= 240_100 && seen[0]!.length > 200_000, `first segment ${seen[0]!.length} chars`)
    const state = h.history.get()
    assert.equal(state.summary, '第 2 版')
    // Every replaced turn is in exactly one part, and the two that were kept are in none
    assert.equal(state.turns.length, 2)
    for (let i = 1; i <= 19; i++) {
      const times = seen.filter((text) => text.includes(`第 ${i} 轮做完了。`)).length
      assert.equal(times, i >= 18 ? 0 : 1, `my turn ${i}`)
    }
    assert.deepEqual(state.summaryOf, { from: ids[0], to: ids[16], turns: 17 })
    // Past 1.5 times the threshold at once with nothing being written in the background: compact in place, and take
    // up the next turn only once it is written
    assert.deepEqual(compactionLog(h), [
      '上下文约 N token，超过了阈值的 1.5 倍（N token），后台没有在写的交接记录：就地压，写完再接下一轮。',
      '历史超过了阈值（上下文约 N token），先收拾最近 2 轮以外的：拿掉了 17 段旧的状态快照（每轮开头那段“当前状态”）。历史从 N 字符变成 N 字符。',
      `收拾完还是太长，把较早的 17 轮（第 ${ids[0]} 轮到第 ${ids[16]} 轮）换成了交接记录（N 字符，上限 9000），写它调了 2 次模型、给它看了 N 字符、等了 N 秒。上下文从约 N token 变成约 N token。`,
    ])
  })

  it('和阈值比的是接口报的真实大小：提示词和工具清单也算在里面，字符估算少算的也补上', async (t) => {
    // This model's tokens are half as many again as the "characters ÷ 3" estimate (two characters per token), and
    // each time it truthfully reports the input tokens of the whole request
    const real = (req: GenerateRequest): number => Math.round((req.system.length + JSON.stringify(req.tools).length + JSON.stringify(req.messages).length) / 2)
    const h = makeAgent({ settings: { historyTokenThreshold: 60_000 } })
    t.onTestFinished(h.cleanup)
    let summaries = 0
    const respond = (i: number) => (req: GenerateRequest) => {
      if (req.tools.length === 0) {
        summaries++
        return reply('记录')
      }
      return reply(`第 ${i} 轮。${'话'.repeat(6000)}`, [], { usage: { inputTokens: real(req), outputTokens: 3000 } })
    }
    // No model call yet: only the character estimate of the history (which is empty)
    assert.equal(h.agent.contextTokens('work'), 0)
    h.llm.enqueue(respond(1))
    h.agent.handleEvent(told('开始'))
    await h.agent.whenIdle()
    // After one call: prompt and tool list alone are over 25,000 tokens, while the history itself is only a little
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
    assert.ok(h.agent.contextTokens('work') > 25_000 && h.agent.contextTokens('work') < 38_000, `context ${h.agent.contextTokens('work')}`)
    for (let i = 2; i <= 12; i++) {
      h.llm.enqueue(respond(i), respond(i))
      h.agent.handleEvent(taskEnded(`t${i}`, 'done'))
      await h.agent.whenIdle()
      if (summaries > 0) break
    }
    // When it compacts, the history by characters is less than half the threshold (by that alone it wouldn't); by
    // what the API reports it is already past 60,000
    assert.equal(summaries, 1)
    const line = h.log.recent(0, 500).find((e) => e.agent === 'work' && e.text.startsWith('历史超过了阈值'))!
    const reported = Number(/上下文约 (\d+) token/.exec(line.text)![1])
    assert.ok(reported > 60_000 && reported < 66_000, line.text)
    const state = h.history.get()
    assert.ok(state.summary === '记录' && state.turns.length >= 2 && state.turns.length < 8, `${state.turns.length} turns left`)
  })

  it('老数据：历史里有一段摘要、却没记着是哪几轮压成的——照常读；开头照实说“没有记下是哪几轮”；之后再压，范围从这次起记', async (t) => {
    const tmp = tmpDir()
    t.onTestFinished(tmp.cleanup)
    // A history.json from before this was recorded: a summary and two turns
    const old: Turn[] = [41, 42].map((id) => ({ id, startedAt: id, messages: [{ role: 'user', content: [{ type: 'text', text: `[需要你处理的事]\n老的第 ${id} 轮` }] }, { role: 'assistant', content: [{ type: 'text', text: `老的回答 ${id}` }] }] }))
    fs.writeFileSync(path.join(tmp.dir, 'history.json'), JSON.stringify({ summary: '很久以前：主人让我守着基地。', turns: old, nextTurnId: 43 }))
    const h = makeAgent({ dir: tmp.dir, settings: { historyTokenThreshold: 1_000_000 } })
    t.onTestFinished(h.cleanup)
    h.llm.enqueue(reply('在'))
    h.agent.handleEvent(told('还在吗'))
    await h.agent.whenIdle()
    const head = h.llm.requests[0]!.messages[0]!.content[0]!
    assert.equal(head.type === 'text' ? head.text : '', `${headLine('较早的若干轮（是哪几轮当时没有记下）')}\n很久以前：主人让我守着基地。`)
    // With a smaller threshold it compacts again: the two turns replaced now are recorded, and it says truthfully
    // that the earlier ones weren't
    h.settings.historyTokenThreshold = 60
    h.llm.enqueue(reply('好'), (req) => (req.tools.length === 0 ? reply('新记录') : reply('不该到这里')))
    h.agent.handleEvent(told('接着干'))
    await h.agent.whenIdle()
    const state = h.history.get()
    assert.equal(state.summary, '新记录')
    assert.deepEqual(state.summaryOf, { from: 41, to: 42, turns: 2, unknownBefore: true })
    h.settings.historyTokenThreshold = 1_000_000
    h.llm.enqueue(reply('嗯'))
    h.agent.handleEvent(told('再说一句'))
    await h.agent.whenIdle()
    const later = h.llm.requests.at(-1)!.messages[0]!.content[0]!
    assert.equal(later.type === 'text' ? later.text.split('\n')[0] : '', headLine('更早的若干轮（是哪几轮当时没有记下），加上第 41 轮到第 42 轮（共 2 轮）', 42))
  })

  it('模型说上下文超长时，先压历史再重试同一轮：最近那一段留着，更早的换成交接记录', async (t) => {
    // The threshold is very high, so it normally doesn't compact
    const h = makeAgent({ settings: { historyTokenThreshold: 1_000_000 } })
    t.onTestFinished(h.cleanup)
    for (let i = 1; i <= 8; i++) {
      h.llm.enqueue(reply(`第 ${i} 轮做完了`))
      h.agent.handleEvent(told(`Alu 做第 ${i} 件`))
      await h.agent.whenIdle()
    }
    const ids = h.history.get().turns.map((turn) => turn.id)
    assert.equal(ids.length, 8)

    h.llm.enqueue(
      new LlmError('context_length', 'prompt is too long', { status: 400 }),
      (req) => (req.tools.length === 0 ? reply('压出来的记录') : reply('不该先到这里')),
      reply('', [{ name: 'get_status' }]),
      reply('好的'),
    )
    h.agent.handleEvent(told('Alu 做第 9 件'))
    await h.agent.whenIdle()

    assert.deepEqual(sentToTalk(h).at(-1), '好的')
    assert.equal(h.agent.status().outage, undefined)
    // Of the eight turns the last two (what fits into a quarter of the current size) are kept and the first six
    // replaced by the note; this turn itself is recorded in the history as usual
    const state = h.history.get()
    assert.equal(state.summary, '压出来的记录')
    assert.deepEqual(state.turns.map((turn) => turn.id).slice(0, 2), [ids[6], ids[7]])
    assert.deepEqual(state.summaryOf, { from: ids[0], to: ids[5], turns: 6 })
    // The retried request: the old turns are replaced by the note, and the last two turns and this turn's event are
    // still there
    const retried = JSON.stringify(h.llm.requests.filter((r) => r.tools.length > 0).at(-2)!.messages)
    assert.ok(retried.includes('压出来的记录'))
    assert.equal(retried.includes('Alu 做第 6 件'), false)
    assert.ok(retried.includes('Alu 做第 7 件') && retried.includes('Alu 做第 8 件') && retried.includes('Alu 做第 9 件'))
    assert.deepEqual(compactionLog(h).slice(0, 3), [
      '模型说上下文太长，先压缩历史再试一次。',
      '模型说上下文太长，先收拾最近 2 轮以外的：拿掉了 6 段旧的状态快照（每轮开头那段“当前状态”）。历史从 N 字符变成 N 字符。',
      `收拾完还是太长，把较早的 6 轮（第 ${ids[0]} 轮到第 ${ids[5]} 轮）换成了交接记录（N 字符，上限 20000），写它调了 1 次模型、给它看了 N 字符、等了 N 秒。上下文从约 N token 变成约 N token。`,
    ])
  })

  it('模型说上下文超长、历史里又什么都收拾不出来：把历史里的轮丢掉，记录里和日志里都照实写明丢的是第几轮到第几轮', async (t) => {
    const tmp = tmpDir()
    t.onTestFinished(tmp.cleanup)
    // The history has only two turns (both in "the most recent stretch"), with no state snapshot to remove at the
    // start and no long tool results
    const old: Turn[] = [5, 6].map((id) => ({ id, startedAt: id, messages: [{ role: 'user', content: [{ type: 'text', text: `[需要你处理的事]\n第 ${id} 件` }] }, { role: 'assistant', content: [{ type: 'text', text: `回答 ${id}` }] }] }))
    fs.writeFileSync(path.join(tmp.dir, 'history.json'), JSON.stringify({ summary: '', turns: old, nextTurnId: 7 }))
    const h = makeAgent({ dir: tmp.dir })
    t.onTestFinished(h.cleanup)
    h.llm.enqueue(new LlmError('context_length', 'prompt is too long', { status: 400 }), reply('好的'))
    h.agent.handleEvent(told('Alu 在吗'))
    await h.agent.whenIdle()
    assert.deepEqual(sentToTalk(h).at(-1), '好的')
    const state = h.history.get()
    assert.equal(state.summary, '（第 5 轮到第 6 轮共 2 轮因为上下文超长被丢弃了，没能写成交接记录。原始记录还在活动日志里。）')
    assert.equal(state.turns.length, 1)
    assert.ok(h.log.recent(0, 100).some((e) => e.kind === 'error' && e.text === '模型说上下文超长，历史里的 2 轮（第 5 轮到第 6 轮）没法再压，从历史里直接丢掉了（活动日志里还有）。'))
  })

  it('面板上“现在就压”：先试一次（只写不存）看它会写成什么，历史不动；再真压，历史换掉；这条线正在跑一轮时不真压、如实说，试写不受影响', async (t) => {
    const h = makeAgent({ settings: { historyTokenThreshold: 4000 } })
    t.onTestFinished(h.cleanup)
    for (let i = 1; i <= 8; i++) {
      h.llm.enqueue(reply(`第 ${i} 轮做完了。${'话'.repeat(600)}`))
      h.agent.handleEvent(told(`Alu 做第 ${i} 件`))
      await h.agent.whenIdle()
    }
    const before = structuredClone(h.history.get())
    const ids = before.turns.map((turn) => turn.id)
    assert.deepEqual([before.turns.length, before.summary], [8, ''])

    // A trial: the most recent stretch is a quarter of the threshold (1,000 tokens, two turns), and the other six are
    // written up; the history isn't changed at all
    h.llm.enqueue(async () => {
      await new Promise((r) => setTimeout(r, 40))
      return reply('<analysis>草稿</analysis><summary>## 这一段结束时在做的事\n（无）</summary>', [], { usage: { inputTokens: 5000, outputTokens: 300 } })
    })
    const tried = await h.agent.compactNow('work', { dryRun: true })
    assert.ok(tried.ok)
    // How long this trial waited (the model answers after forty milliseconds)
    assert.ok(tried.ms >= 35 && tried.ms < 5000, `ms ${tried.ms}`)
    assert.deepEqual(
      [tried.applied, tried.action, tried.summary, tried.analysis, tried.turns, tried.kept, tried.calls, tried.usage, tried.summaryChars, tried.capChars],
      [false, 'summarized', '## 这一段结束时在做的事\n（无）', '草稿', { from: ids[0], to: ids[5], count: 6 }, 2, 1, { inputTokens: 5000, outputTokens: 300 }, 17, 1800],
    )
    assert.equal(tried.inputChars, shownTo(h.llm.requests.at(-1)!).length)
    assert.deepEqual(h.history.get(), before)

    // This line is in the middle of a turn: a real compaction isn't done and it says so truthfully; a trial still
    // works
    let release: (r: GenerateResult) => void = () => {}
    h.llm.enqueue(() => new Promise<GenerateResult>((resolve) => (release = resolve)))
    h.agent.handleEvent(told('Alu 做第 9 件'))
    await waitFor('the worker to be in a turn', () => h.agent.statusOf('work').busy)
    assert.deepEqual(await h.agent.compactNow('work', {}), { ok: false, reason: 'busy', message: '干活线正在跑一轮，等它停下来再压（或者带 dryRun 只试不存）' })
    h.llm.enqueue(reply('试写的'))
    const meanwhile = await h.agent.compactNow('work', { dryRun: true })
    assert.ok(meanwhile.ok && meanwhile.summary === '试写的' && !meanwhile.applied)
    release(reply('第 9 轮做完了'))
    await h.agent.whenIdle()

    // A real compaction once it has stopped (turn nine is short, so the most recent stretch now holds three turns):
    // the first six are replaced, and the history records which ones
    h.llm.enqueue(reply('<summary>真压的记录</summary>'))
    const done = await h.agent.compactNow('work', {})
    assert.ok(done.ok && done.applied)
    const state = h.history.get()
    assert.deepEqual([state.summary, state.turns.length, state.summaryOf], ['真压的记录', 3, { from: ids[0], to: ids[5], turns: 6 }])
    assert.deepEqual(compactionLog(h).slice(-2), [
      '面板上要求现在就压，先收拾最近 3 轮以外的：拿掉了 6 段旧的状态快照（每轮开头那段“当前状态”）。历史从 N 字符变成 N 字符。',
      `收拾完，把较早的 6 轮（第 ${ids[0]} 轮到第 ${ids[5]} 轮）换成了交接记录（N 字符，上限 1800），写它调了 1 次模型、给它看了 N 字符、等了 N 秒。上下文从约 N token 变成约 N token。`,
    ])
    // The two trials have an entry each as well, stating that the history wasn't changed
    assert.equal(compactionLog(h).filter((text) => text.startsWith('面板上试写了一次交接记录（历史没动）：')).length, 2)
  })

  it('模型响应带着 input_transformations（例如服务端丢掉了失效的 thinking 块）时，记进活动日志', async (t) => {
    const h = makeAgent()
    t.onTestFinished(h.cleanup)
    h.llm.enqueue({
      ...reply('ok'),
      inputTransformations: [{ type: 'thinking_dropped', path: 'messages.3.content.0', reason: 'prefix_binding_mismatch' }],
    })
    h.agent.handleEvent(told('测试变换日志'))
    await h.agent.whenIdle()
    const entry = h.log.recent(0, 100).find((e) => e.agent === 'work' && e.kind === 'info' && e.text.includes('输入变换'))
    assert.ok(entry, 'expected an activity log entry for input_transformations')
    assert.equal(entry.text, '模型接口做了 1 处输入变换：thinking_dropped at messages.3.content.0 (prefix_binding_mismatch)')
    assert.ok(entry.detail?.includes('prefix_binding_mismatch'))
  })
})
