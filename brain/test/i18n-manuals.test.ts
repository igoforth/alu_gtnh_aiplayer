import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { afterEach, beforeEach, describe, it } from 'vitest'
import { setFallbackLanguage, translator } from '../src/i18n/index.ts'
import { ManualError, ManualStore, manualInText, manualVersion } from '../src/store/manuals.ts'
import { readManual } from '../src/tools/manuals.ts'
import type { ToolContext, ToolResult } from '../src/tools/types.ts'
import { DEFAULT_MANUALS_DIR } from './agent-harness.ts'
import { tmpDir } from './helpers.ts'

/** read_manual only needs the manuals. */
async function read(manuals: ManualStore, name: string): Promise<ToolResult> {
  const res = await readManual.run({ manuals } as unknown as ToolContext, { name })
  return typeof res === 'string' ? { content: res } : res
}

const shipped = fs.readdirSync(DEFAULT_MANUALS_DIR).filter((f) => f.endsWith('.md') && !f.endsWith('.en.md')).map((f) => f.slice(0, -3)).sort()
const text = (name: string, suffix: string): string => fs.readFileSync(path.join(DEFAULT_MANUALS_DIR, `${name}${suffix}`), 'utf8')

describe('manuals in English', () => {
  beforeEach(() => setFallbackLanguage('zho'))
  afterEach(() => setFallbackLanguage('eng'))

  it('with eng, read_manual gives the English translation under the same name; with zho, the Chinese original', async (t) => {
    const tmp = tmpDir()
    t.onTestFinished(tmp.cleanup)
    const store = new ManualStore(DEFAULT_MANUALS_DIR, path.join(tmp.dir, 'manuals'))
    setFallbackLanguage('eng')
    const english = await read(store, 'travel')
    assert.equal(english.isError, undefined)
    assert.match(english.content, /^Manual "travel": Read this when you need to go somewhere, walk up to a player/)
    assert.match(english.content, /\n\n# Walking\n- go_to walks to a position/)
    assert.equal(english.keepWhole, true)
    assert.deepEqual(manualInText(english.content)?.name, 'travel')
    const names = store.list().map((m) => m.name)
    const englishVersion = manualVersion(store.get('travel')!)

    setFallbackLanguage('zho')
    const chinese = await read(store, 'travel')
    assert.match(chinese.content, /^Manual "travel": 要去某个地方、走到某个玩家身边/)
    // the same manuals by the same names; the language makes it another version, so a copy read in the other language counts as stale
    assert.deepEqual(store.list().map((m) => m.name), names)
    assert.notEqual(manualVersion(store.get('travel')!), englishVersion)
  })

  it('a default manual without an English file falls back to the Chinese; a translation is never a manual of its own; the owner’s manuals are read as written', (t) => {
    const tmp = tmpDir()
    t.onTestFinished(tmp.cleanup)
    const defaults = path.join(tmp.dir, 'shipped')
    const mine = path.join(tmp.dir, 'data', 'manuals')
    fs.mkdirSync(defaults)
    fs.mkdirSync(mine, { recursive: true })
    fs.writeFileSync(path.join(defaults, 'build.md'), '盖房子之前看。\n\n先 check_blueprint。\n')
    fs.writeFileSync(path.join(defaults, 'build.en.md'), 'Read this before building.\n\nFirst check_blueprint.\n')
    fs.writeFileSync(path.join(defaults, 'travel.md'), '要去某个地方时看。\n\n走不到就先传送。\n')
    fs.writeFileSync(path.join(defaults, 'empty.md'), '挖东西之前看。\n\n先 probe_block。\n')
    fs.writeFileSync(path.join(defaults, 'empty.en.md'), '\n\n')
    fs.writeFileSync(path.join(defaults, 'orphan.en.md'), 'Read this never.\n\nThere is no Chinese original.\n')
    fs.writeFileSync(path.join(mine, '基地.md'), '找仓库时看。\n\n仓库在南边。\n')
    fs.writeFileSync(path.join(mine, '基地.en.md'), 'Read when looking for storage.\n\nStorage is to the south.\n')
    const store = new ManualStore(defaults, mine)

    setFallbackLanguage('eng')
    assert.deepEqual(store.list().map((m) => [m.name, m.summary, m.body, m.source]), [
      ['build', 'Read this before building.', 'First check_blueprint.', 'default'],
      ['empty', '挖东西之前看。', '先 probe_block。', 'default'],
      ['travel', '要去某个地方时看。', '走不到就先传送。', 'default'],
      ['基地', '找仓库时看。', '仓库在南边。', 'user'],
    ])
    assert.equal(store.get('travel')?.body, '走不到就先传送。')
    assert.equal(store.get('orphan'), undefined)
    assert.equal(store.get('build.en'), undefined)

    // the owner's copy covers the default in every language; the default the panel shows beside it is in the bot's language
    store.save({ name: 'build', summary: 'Read before building on our server.', body: 'Ask me first.' })
    assert.deepEqual([store.get('build')?.body, store.get('build')?.overridesDefault], ['Ask me first.', true])
    assert.equal(store.defaults().find((m) => m.name === 'build')?.body, 'First check_blueprint.')
    setFallbackLanguage('zho')
    assert.equal(store.get('build')?.body, 'Ask me first.')
    assert.equal(store.defaults().find((m) => m.name === 'build')?.body, '先 check_blueprint。')
    // removing the owner's copy brings back the default in the current language
    assert.equal(store.remove('build'), true)
    setFallbackLanguage('eng')
    assert.equal(store.get('build')?.body, 'First check_blueprint.')
  })

  it('a manual error is in the bot’s language and keeps its key, so the panel can show it in the viewer’s', (t) => {
    const tmp = tmpDir()
    t.onTestFinished(tmp.cleanup)
    const store = new ManualStore(path.join(tmp.dir, 'shipped'), path.join(tmp.dir, 'manuals'))
    setFallbackLanguage('eng')
    const tooLong = (() => {
      try {
        store.save({ name: 'base', summary: 'when looking for storage', body: 'x'.repeat(50_001) })
      } catch (e) {
        return e
      }
    })()
    assert.ok(tooLong instanceof ManualError)
    assert.equal(tooLong.message, 'The text of the manual is 50001 characters; it can be at most 50000. If it is too long, split it into several manuals')
    assert.equal(translator('server', 'zho')(tooLong.key, tooLong.vars), '手册正文有 50001 个字符，最长 50000。太长就拆成几本')
    assert.throws(() => store.save({ name: 'has space', summary: 's', body: 'b' }), /^ManualError: A manual name can only have letters, digits, Chinese characters/)
    assert.throws(() => store.remove('../config'), /^ManualError: Invalid manual name$/)

    // what the model gets back from write_manual: its own English message around save's, which follows the bot's language
    assert.throws(() => store.saveOwn({ name: 'notes', summary: 'when', body: '' }), /^ManualError: the manual was not saved: The text of the manual cannot be empty$/)
    setFallbackLanguage('zho')
    assert.throws(() => store.saveOwn({ name: 'notes', summary: 'when', body: '' }), /^ManualError: the manual was not saved: 手册正文不能是空的$/)
    assert.throws(() => store.saveOwn({ name: 'notes', summary: 'when', body: 'x'.repeat(4001) }), /^ManualError: the text is 4001 characters; a manual of yours can be at most 4000\./)
  })
})

/** Lines of a manual by shape: headings by level, list items by indent, numbered items, code, table rows, paragraphs. */
function shape(markdown: string): string[] {
  let code = false
  return markdown.split('\n').map((line) => {
    if (line.startsWith('```')) {
      code = !code
      return 'fence'
    }
    if (code) return 'code'
    if (line.trim() === '') return 'blank'
    const heading = /^(#+) /.exec(line)
    if (heading) return `h${heading[1]!.length}`
    const item = /^(\s*)(?:[-*]|\d+\.) /.exec(line)
    if (item) return `${/^\s*\d/.test(line) ? 'ol' : 'li'}${item[1]!.length}`
    return line.startsWith('|') ? 'table' : 'p'
  })
}

const codeBlocks = (markdown: string): string[] => [...markdown.matchAll(/```js\n([\s\S]*?)```/g)].map((m) => m[1]!)

/**
 * A program as a list of tokens, with comments gone and each string or template part kept as its text. Two
 * programs are the same code when their tokens match, apart from strings that held Chinese text or punctuation in the original.
 */
function tokens(code: string): { kind: string; text?: string }[] {
  const file = ts.createSourceFile('example.js', `async function example() {\n${code}\n}`, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  const out: { kind: string; text?: string }[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) out.push({ kind: 'string', text: node.text })
    else if (ts.isIdentifier(node) || ts.isNumericLiteral(node)) out.push({ kind: ts.SyntaxKind[node.kind], text: node.text })
    else out.push({ kind: ts.SyntaxKind[node.kind] })
    ts.forEachChild(node, visit)
  }
  visit(file)
  return out
}

describe('the English manuals are complete translations', () => {
  it('every shipped manual has an English translation of the same shape: the same headings, list items, code and tables, line for line', () => {
    assert.ok(shipped.length >= 16)
    for (const name of shipped) {
      assert.ok(fs.existsSync(path.join(DEFAULT_MANUALS_DIR, `${name}.en.md`)), `${name}.en.md exists`)
      assert.deepEqual(shape(text(name, '.en.md')), shape(text(name, '.md')), `${name}.en.md has the shape of ${name}.md`)
    }
  })

  it('their example programs are the same code: only comments and Chinese text in strings are translated', () => {
    const AsyncFunction = (async () => {}).constructor as new (...args: string[]) => unknown
    for (const name of shipped) {
      const originals = codeBlocks(text(name, '.md'))
      const translations = codeBlocks(text(name, '.en.md'))
      assert.equal(translations.length, originals.length, `${name}: as many programs`)
      originals.forEach((original, i) => {
        const translated = translations[i]!
        assert.doesNotThrow(() => new AsyncFunction('tool', 'data', 'log', 'wait', translated), `${name} program ${i + 1} compiles`)
        const a = tokens(original)
        const b = tokens(translated)
        assert.equal(b.length, a.length, `${name} program ${i + 1}: as many tokens`)
        a.forEach((token, k) => {
          const other = b[k]!
          const translatable = token.kind === 'string' && /[\p{Script=Han}\u3000-\u303f\uff00-\uffef]/u.test(token.text ?? '')
          assert.deepEqual(translatable ? other.kind : other, translatable ? 'string' : token, `${name} program ${i + 1}, token ${k}: ${JSON.stringify(token)} vs ${JSON.stringify(other)}`)
        })
      })
    }
  })

  it('the English manuals start with a line saying when to read them, and are read in place of the Chinese ones', (t) => {
    const tmp = tmpDir()
    t.onTestFinished(tmp.cleanup)
    setFallbackLanguage('eng')
    t.onTestFinished(() => setFallbackLanguage('eng'))
    const store = new ManualStore(DEFAULT_MANUALS_DIR, path.join(tmp.dir, 'manuals'))
    assert.deepEqual(store.list().map((m) => m.name), shipped)
    for (const m of store.list()) {
      assert.match(m.summary, /^Read (this|it) /, `${m.name}: ${m.summary}`)
      assert.equal(m.body, text(m.name, '.en.md').split('\n').slice(1).join('\n').trim(), `${m.name} is read from ${m.name}.en.md`)
    }
  })
})
