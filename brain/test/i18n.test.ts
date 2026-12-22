import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, it } from 'vitest'
import { _ } from '../src/i18n/agent.ts'
import { TextError, languageOf, loadResources, setFallbackLanguage, translator } from '../src/i18n/index.ts'
import { domainOf, extract, placeholders, template } from '../scripts/i18n/collect.ts'
import { writeCatalog } from '../scripts/i18n/add.ts'
import { tmpDir } from './helpers.ts'

describe('translations', () => {
  beforeEach(() => setFallbackLanguage('zho'))
  afterEach(() => setFallbackLanguage('eng'))

  it('reads a language from a tag or an Accept-Language list; Chinese of any region is zho', () => {
    assert.equal(languageOf('zh-CN,zh;q=0.9,en;q=0.8', 'eng'), 'zho')
    assert.equal(languageOf('zh_TW', 'eng'), 'zho')
    assert.equal(languageOf('en-US,en;q=0.9', 'zho'), 'eng')
    assert.equal(languageOf('fr-FR', 'eng'), 'eng')
    assert.equal(languageOf(undefined, 'zho'), 'zho')
  })

  it('English shows the key itself with its placeholders filled; Chinese comes from the catalog', () => {
    const eng = translator('agent', 'eng')
    assert.equal(eng('{{name}} joined the server', { name: 'Steve' }), 'Steve joined the server')
    assert.equal(translator('agent', 'zho')('{{name}} joined the server', { name: 'Steve' }), 'Steve 进了服务器')
    assert.equal(translator('agent', 'zho')('A sentence nobody translated'), 'A sentence nobody translated')
  })

  it('agent text follows the bot language', () => {
    setFallbackLanguage('eng')
    assert.equal(_('Automatic presence was turned off'), 'Automatic presence was turned off')
    setFallbackLanguage('zho')
    assert.equal(_('Automatic presence was turned off'), '自动上下线关掉了')
  })

  it('a TextError carries its key and placeholders, and its message is the English text', () => {
    const e = new TextError('{{name}} joined the server', { name: 'Steve' })
    assert.equal(e.message, 'Steve joined the server')
    assert.equal(translator('server', 'eng')(e.key, e.vars), 'Steve joined the server')
  })

  it('catalog parts under <lang>/<domain>/ merge with the main file', (t) => {
    const tmp = tmpDir()
    t.onTestFinished(() => tmp.cleanup())
    writeCatalog(path.join(tmp.dir, 'zho', 'panel.po'), { One: '一' }, 'zho')
    writeCatalog(path.join(tmp.dir, 'zho', 'panel', 'a.po'), { Two: '二' }, 'zho')
    assert.deepEqual(loadResources(tmp.dir).zho?.panel, { One: '一', Two: '二' })
  })
})

describe('panel catalog', () => {
  it('the zho part keeps the original Chinese', () => {
    const zho = translator('panel', 'zho')
    assert.equal(zho('Talk line'), '对话线')
    assert.equal(zho('{{name}}: {{n}} calls', { name: '搬东西', n: 3 }), '搬东西：3 次调用')
    assert.equal(zho('{{m}} min {{s}} s', { m: 2, s: '05' }), '2 分 05 秒')
  })
})

describe('collector', () => {
  it('picks the domain by path, or by an i18n-domain line', () => {
    assert.equal(domainOf('src/panel/server.ts', ''), 'server')
    assert.equal(domainOf('src/store/config.ts', ''), 'server')
    assert.equal(domainOf('src/agent/prompt.ts', ''), 'agent')
    assert.equal(domainOf('src/tools/recipe-book.ts', '// i18n-domain: server\n'), 'server')
  })

  it('reads the web panel: its .tsx, its domain, and a _() that would run at module load', (t) => {
    assert.equal(domainOf('panel/src/views/now/page.tsx', ''), 'panel')
    assert.equal(domainOf('panel/src/lib/format.ts', ''), 'panel')
    const tmp = tmpDir()
    t.onTestFinished(() => tmp.cleanup())
    const file = path.join(tmp.dir, 'page.tsx')
    fs.writeFileSync(
      file,
      "// i18n-domain: panel\nconst TABLE = { a: N_('Marked') }\nconst early = _('Too early')\nexport function Page() {\n  const { _ } = useTranslation()\n  return <p title={_('Hello')}>{t(TABLE.a)}</p>\n}\n",
    )
    const found = extract([file])
    assert.deepEqual([...found.keys.get('panel')!.keys()].sort(), ['Hello', 'Marked', 'Too early'])
    assert.deepEqual(found.atLoad.map((u) => [u.line, u.text]), [[3, "_('Too early')"]])
  })

  it('collects literal keys from _() and N_(), and reports any other first argument', (t) => {
    const tmp = tmpDir()
    t.onTestFinished(() => tmp.cleanup())
    const file = path.join(tmp.dir, 'sample.ts')
    fs.writeFileSync(file, "const a = _('Hello {{who}}', { who })\nconst b = N_('Marked')\nconst c = _(dynamic)\nconst d = t(dynamic)\n")
    const found = extract([file])
    // Files outside src/ have no domain, so pass one explicitly.
    assert.equal(found.unresolved.length, 0)
    const header = path.join(tmp.dir, 'with-domain.ts')
    fs.writeFileSync(header, `// i18n-domain: agent\n${fs.readFileSync(file, 'utf8')}`)
    const withDomain = extract([header])
    assert.deepEqual([...withDomain.keys.get('agent')!.keys()].sort(), ['Hello {{who}}', 'Marked'])
    assert.equal(withDomain.unresolved.length, 1)
    assert.match(withDomain.unresolved[0]!.text, /_\(dynamic\)/)
  })

  it('templates are sorted, carry references, and name the placeholders to keep', () => {
    const found = new Map([
      ['b {{x}}', [{ key: 'b {{x}}', file: 'src/a.ts', line: 3 }]],
      ['a', [{ key: 'a', file: 'src/a.ts', line: 1 }]],
    ])
    const text = template(found)
    assert.ok(text.indexOf('msgid "a"') < text.indexOf('msgid "b {{x}}"'))
    assert.match(text, /#: src\/a.ts:3/)
    assert.match(text, /Keep the placeholders: \{\{x\}\}/)
    assert.deepEqual(placeholders('{{b}} then {{a}} and {{b}}'), ['a', 'b'])
  })
})

describe('domains', () => {
  it('a key collected in one domain resolves from another', () => {
    assert.equal(translator('agent', 'zho')('No such page'), '没有这个页面')
    assert.equal(translator('panel', 'zho')('{{name}} joined the server', { name: 'A' }), 'A 进了服务器')
  })
})
