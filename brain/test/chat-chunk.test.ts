import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import type { BridgeApi } from '../src/bridge/api.ts'
import { ChatChunker, splitChatText } from '../src/tools/chat-chunk.ts'
import { speakInChat } from '../src/tools/chat.ts'

describe('ChatChunker', () => {
  it('validates limit against prefix and suffix overhead', () => {
    assert.throws(() => new ChatChunker({ limit: 10, prefix: 'tell Steve ' }), RangeError)
    assert.throws(() => new ChatChunker({ limit: 5, prefix: 'abc', suffix: 'de' }), RangeError)
    assert.throws(() => new ChatChunker({ limit: 12.5 }), RangeError)
    const c = new ChatChunker({ limit: 99, prefix: 'tell Steve ' })
    assert.equal(c.available, 88)
  })

  it('returns empty for blank input and flattens short multi-line text onto one line', () => {
    assert.deepEqual(splitChatText('   \n\t  ', { limit: 100 }), [])
    assert.deepEqual(
      splitChatText('Iron is ready:\n64 ingots\n16 plates', { limit: 100 }),
      ['Iron is ready: 64 ingots 16 plates'],
    )
  })

  it('rebalances a slightly-over-limit single sentence instead of leaving a one-word orphan', () => {
    const msg = 'I finished smelting all the steel ingots and moved them into the iron chest next to the assembler for you.'
    assert.ok(msg.length > 100 && msg.length < 115, `expected length just over 100, got ${msg.length}`)

    const lines = splitChatText(msg, { limit: 100 })
    assert.equal(lines.length, 2)
    assert.equal(lines.join(' '), msg)
    for (const line of lines) {
      assert.ok(line.length <= 100, `line too long: ${line.length}`)
      assert.ok(line.length >= 35, `unexpected short/orphan line (${line.length}): "${line}"`)
      assert.equal(line, line.trim())
    }
  })

  it('avoids trailing one-word orphans on 200+ char messages too', () => {
    const msg =
      'I checked the blast furnace, the vacuum freezer, the chemical reactor, the assembling machine, the macerator, the bending machine, the wiremill, the lathe, the compressor, and the alloy smelter for you.'
    const lines = splitChatText(msg, { limit: 100 })
    assert.equal(lines.length, 3)
    assert.equal(lines.join(' '), msg)
    for (const line of lines) {
      assert.ok(line.length <= 100)
      assert.ok(line.length >= 35, `unexpected short/orphan line (${line.length}): "${line}"`)
    }
  })

  it('prefers sentence boundaries over mid-sentence spaces', () => {
    const s1 = 'I moved all 64 steel ingots and 32 copper plates into the chest by the furnace.'
    const s2 = 'Next I will start crafting the MV machine hulls for you.'
    const lines = splitChatText(`${s1} ${s2}`, { limit: 100 })
    assert.deepEqual(lines, [s1, s2])
  })

  it('prefers clause punctuation (comma/semicolon) over plain spaces when reasonably balanced', () => {
    const left = 'I checked the chest next to the steam turbine and the boiler,'
    const right = 'and there are still plenty of steel plates left for the next batch.'
    const lines = splitChatText(`${left} ${right}`, { limit: 100 })
    assert.deepEqual(lines, [left, right])
  })

  it('ignores a very late comma that would leave a single-word orphan', () => {
    const msg = 'I finished smelting all the steel ingots and moved all of them into the iron chest by the assembler, ok.'
    assert.ok(msg.length > 100 && msg.length < 110, `expected 101-109 chars, got ${msg.length}`)
    const lines = splitChatText(msg, { limit: 100 })
    assert.equal(lines.length, 2)
    assert.equal(lines.join(' '), msg)
    assert.ok(lines[1]!.length >= 30, `should not leave "ok." orphaned, got: ${JSON.stringify(lines)}`)
  })

  it('preserves explicit newlines as high-priority break points on multi-line messages > limit', () => {
    const l1 = 'Here is what is waiting in the output chest beside the EBF:'
    const l2 = '64 steel ingots, 32 copper plates, and 16 tin gears ready to grab.'
    const lines = splitChatText(`${l1}\n${l2}`, { limit: 100 })
    assert.deepEqual(lines, [l1, l2])
  })

  it('does not split decimals, versions, abbreviations, or ellipses as sentence ends', () => {
    const msg =
      'Running pack v2.9.3 with e.g. 3.14 seconds delay... checking the output chest next to the furnace now for more steel.'
    const lines = splitChatText(msg, { limit: 100 })
    assert.equal(lines.length, 2)
    assert.equal(lines.join(' '), msg)
    // Should not cut right after "e.g." leaving an awkward tiny first line.
    assert.ok(lines[0]!.length >= 40, `split too early at abbreviation: ${JSON.stringify(lines)}`)
  })

  it('balances CJK clauses cleanly and respects prefix overhead', () => {
    const long = '这是一段很长的悄悄话，'.repeat(15) // 165 chars
    const prefix = 'tell LongPlayerName16 ' // 22 chars -> room 77
    const lines = splitChatText(long, { limit: 99, prefix })
    assert.equal(lines.length, 3)
    assert.equal(lines.join(''), long)
    for (const line of lines) {
      assert.ok(prefix.length + line.length <= 99)
      assert.ok(line.endsWith('，'), `expected clause break at comma, got "${line}"`)
      assert.equal(line.length, 55)
    }
  })

  it('splits long unbroken runs evenly instead of leaving a tiny tail', () => {
    const lines = splitChatText('长'.repeat(210), { limit: 100 })
    assert.deepEqual(lines.map((l) => l.length), [70, 70, 70])
    assert.equal(lines.join(''), '长'.repeat(210))
  })

  it('breaks overlong paths after / and never starts a chunk with /', () => {
    const url = 'https://example.com/very/long/path/segment/alpha/beta/gamma/delta/epsilon/zeta/eta/theta/iota/kappa/lambda/mu/nu'
    const lines = splitChatText(url, { limit: 60 })
    assert.ok(lines.length >= 2)
    assert.equal(lines.join(''), url)
    for (const line of lines) {
      assert.ok(line.length <= 60)
      assert.equal(line.startsWith('/'), false, `line must not start with '/': "${line}"`)
    }
  })

  it('never splits UTF-16 surrogate pairs', () => {
    const text = '🙂'.repeat(60) // 120 UTF-16 code units
    const lines = splitChatText(text, { limit: 100 })
    assert.equal(lines.join(''), text)
    for (const line of lines) {
      assert.ok(line.length <= 100)
      assert.equal(line.isWellFormed(), true)
    }
  })

  it('supports greedy mode when balance is false', () => {
    const msg = 'First sentence is short. Second sentence is also short. Third sentence fits on the next line too.'
    const lines = splitChatText(msg, { limit: 65, balance: false })
    assert.ok(lines.length >= 2)
    assert.equal(lines.join(' '), msg)
    for (const line of lines) assert.ok(line.length <= 65)
  })
})

describe('speakInChat wire splitting', () => {
  it('sends pre-split lines joined by newlines while keeping spoken.text flat', async () => {
    const sentPayloads: string[] = []
    const bridge = {
      async botChat(_bot: string, message: string) {
        sentPayloads.push(message)
        return { lines: message.split('\n').length }
      },
    } as unknown as BridgeApi

    const text = 'I finished smelting all the steel ingots and moved them into the iron chest next to the assembler for you.'
    const spoken = await speakInChat(bridge, 'Alu', text)

    assert.equal(spoken.outcome, 'sent')
    assert.equal(spoken.text, text)
    assert.equal(spoken.lines, 2)
    assert.equal(sentPayloads.length, 1)
    const wireLines = sentPayloads[0]!.split('\n')
    assert.equal(wireLines.length, 2)
    assert.equal(wireLines.join(' '), text)
    assert.ok(wireLines.every((l) => l.length <= 100 && l.length >= 35))
  })

  it('falls back to unsplit line when CJK 991-1000 char message would exceed MAX_SAY_CHARS with newlines', async () => {
    const sentPayloads: string[] = []
    const bridge = {
      async botChat(_bot: string, message: string) {
        sentPayloads.push(message)
        return { lines: 10 }
      },
    } as unknown as BridgeApi

    const text = '长'.repeat(1000)
    const spoken = await speakInChat(bridge, 'Alu', text)
    assert.equal(spoken.outcome, 'sent')
    assert.equal(sentPayloads[0]!.length, 1000)
    assert.equal(sentPayloads[0]!.includes('\n'), false)
  })
})
