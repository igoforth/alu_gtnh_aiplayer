import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import type { BridgeApi } from '../src/bridge/api.ts'
import { splitChatText } from '../src/tools/chat-chunk.ts'
import { speakInChat } from '../src/tools/chat.ts'
import { has } from './helpers.ts'

describe('splitChatText', () => {
  it('validates limit against prefix overhead', () => {
    assert.throws(() => splitChatText('x', { limit: 10, prefix: 'tell Steve ' }), RangeError)
    assert.throws(() => splitChatText('x', { limit: 12.5 }), RangeError)
    assert.deepEqual(splitChatText('x'.repeat(88), { limit: 99, prefix: 'tell Steve ' }), ['x'.repeat(88)])
  })

  it('returns empty for blank input and flattens short multi-line text onto one line', () => {
    assert.deepEqual(splitChatText('   \n\t  ', { limit: 100 }), [])
    assert.deepEqual(
      splitChatText('Iron is ready:\n64 ingots\n16 plates', { limit: 100 }),
      ['Iron is ready: 64 ingots 16 plates'],
    )
  })

  /** The text; the lines it becomes, or how many (or at least) and what stood at the breaks; what holds for each line; the limits. */
  type Case = { text: string; glue?: '' | ' '; lines?: string[]; count?: number; atLeast?: number; each?: (line: string) => boolean; limits?: Partial<Parameters<typeof splitChatText>[1]> }
  const FIRST = 'I moved all 64 steel ingots and 32 copper plates into the chest by the furnace.'
  const CHECKED = 'I checked the chest next to the steam turbine and the boiler,'
  const WAITING = 'Here is what is waiting in the output chest beside the EBF:'
  const CASES: Record<string, Case> = {
    'avoids trailing one-word orphans on 200+ char messages too': {
      text: 'I checked the blast furnace, the vacuum freezer, the chemical reactor, the assembling machine, the macerator, the bending machine, the wiremill, the lathe, the compressor, and the alloy smelter for you.',
      count: 3, each: (line) => line.length >= 35,
    },
    'prefers sentence boundaries over mid-sentence spaces': {
      text: `${FIRST} Next I will start crafting the MV machine hulls for you.`,
      lines: [FIRST, 'Next I will start crafting the MV machine hulls for you.'],
    },
    'prefers clause punctuation (comma/semicolon) over plain spaces when reasonably balanced': {
      text: `${CHECKED} and there are still plenty of steel plates left for the next batch.`,
      lines: [CHECKED, 'and there are still plenty of steel plates left for the next batch.'],
    },
    'ignores a very late comma that would leave a single-word orphan': {
      text: 'I finished smelting all the steel ingots and moved all of them into the iron chest by the assembler, ok.',
      count: 2, each: (line) => line.length >= 30,
    },
    'preserves explicit newlines as high-priority break points on multi-line messages > limit': {
      text: `${WAITING}\n64 steel ingots, 32 copper plates, and 16 tin gears ready to grab.`,
      lines: [WAITING, '64 steel ingots, 32 copper plates, and 16 tin gears ready to grab.'],
    },
    // Should not cut right after "e.g." leaving an awkward tiny first line
    'does not split decimals, versions, abbreviations, or ellipses as sentence ends': {
      text: 'Running pack v2.9.3 with e.g. 3.14 seconds delay... checking the output chest next to the furnace now for more steel.',
      count: 2, each: (line) => line.length >= 40,
    },
    // 165 characters; the prefix takes 22 of 99 and leaves room for 77
    'balances CJK clauses cleanly and respects prefix overhead': {
      text: '这是一段很长的悄悄话，'.repeat(15), glue: '', limits: { limit: 99, prefix: 'tell LongPlayerName16 ' },
      count: 3, each: (line) => line.endsWith('，') && line.length === 55,
    },
    'splits long unbroken runs evenly instead of leaving a tiny tail': { text: '长'.repeat(210), glue: '', count: 3, each: (line) => line.length === 70 },
    'breaks overlong paths after / and never starts a chunk with /': {
      text: 'https://example.com/very/long/path/segment/alpha/beta/gamma/delta/epsilon/zeta/eta/theta/iota/kappa/lambda/mu/nu',
      glue: '', limits: { limit: 60 }, atLeast: 2, each: (line) => !line.startsWith('/'),
    },
    'never splits UTF-16 surrogate pairs': { text: '🙂'.repeat(60), glue: '', each: (line) => line.isWellFormed() },
    'keeps 3D coordinate tuples and ranges intact on one line instead of breaking at their commas': {
      text: 'The clean east-west utility trench runs along (172..195, 53, -618..-616) right under the concrete floor north of the LV wall.',
      count: 2, each: (line) => !line.includes('172..195') || line.includes('(172..195, 53, -618..-616)'),
    },
    'keeps corner-pair coordinate ranges intact across line wraps': {
      text: 'The clean east-west utility trench runs from 172, 53, -618 to 195, 53, -616 right under the concrete floor north of the LV wall.',
      count: 2, each: (line) => !line.includes('172, 53, -618') || line.includes('172, 53, -618 to 195, 53, -616'),
    },
  }
  it.each(Object.entries(CASES))('%s', (_, { text, glue = ' ', lines, count, atLeast = 0, each = () => true, limits }) => {
    const room = { limit: 100, ...limits }
    const got = splitChatText(text, room)
    if (lines) assert.deepEqual(got, lines)
    else assert.equal(got.join(glue), text, 'nothing is lost')
    if (count !== undefined) assert.equal(got.length, count)
    assert.ok(got.length >= atLeast)
    for (const line of got) assert.ok(line.length + (room.prefix ?? '').length <= room.limit && each(line), `(${line.length}) "${line}"`)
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

    has(spoken, { outcome: 'sent', text, lines: 2 })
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
