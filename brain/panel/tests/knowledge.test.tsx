// The Knowledge page in English: base methods and the guide (ported from the brain's i18n-panel2 test), and the guide's
// reading view, the methods form and the feedback book, with the brain's answers mocked.

import assert from 'node:assert/strict'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeAll, describe, it } from 'vitest'
import { FeedbackPane } from '@/views/knowledge/feedback'
import { GuidePane } from '@/views/knowledge/guide'
import { MethodsPane } from '@/views/knowledge/methods'
import { useLanguage } from './catalog'
import { guide, guidePage, methods, mockApi } from './knowledge-fixtures'

const api = mockApi()
beforeAll(() => useLanguage('eng'))

const requested = (url: string, method = 'GET') => api.requests.some((r) => r.url === url && r.method === method)

describe('the Knowledge page in English', () => {
  it('base methods put the recipe pages (game data) inside English sentences', async () => {
    api.answers['/methods'] = methods
    const { container } = render(<MethodsPane visit={0} />)
    await waitFor(() => assert.match(container.textContent ?? '', /With the same materials/))
    const text = container.textContent ?? ''
    assert.match(text, /With the same materials, use 有序合成, not 组装机Only when 有序合成 needs no tools/)
    assert.match(text, /Plate plate, only for Steel ← 卷板机, from Ingot ingot/)
    assert.match(text, /Set by you/)
    assert.match(text, /Set by itself/)
    // The recipe pages stay their own elements inside the sentence
    const ways = [...container.querySelectorAll('[class^="m-way"]')]
    assert.deepEqual(
      ways.map((e) => e.textContent),
      ['卷板机', '有序合成', '组装机'],
    )
  })

  it('the guide asks for the English version of a page first, and offers the Chinese one', async () => {
    Object.assign(api.answers, guide, { '/guide/page?path=gregtech%3Aintro&english=1': guidePage(true) })
    const { container } = render(<GuidePane visit={0} arg="gregtech:intro" />)
    await waitFor(() => assert.match(container.textContent ?? '', /Welcome\./))
    assert.ok(requested('/api/guide/page?path=gregtech%3Aintro&english=1'))
    const text = container.textContent ?? ''
    assert.match(text, /The in-game guide bundled with the modpack .*: 1 book, 1 page\./)
    assert.match(text, /IntroductionEnglish originalRead in Chinese/)
    assert.match(text, /Welcome\./)

    // "Read in Chinese" asks for the default version
    Object.assign(api.answers, guide, { '/guide/page?path=gregtech%3Aintro': guidePage(false) })
    fireEvent.click(screen.getByText('Read in Chinese'))
    await waitFor(() => assert.match(container.textContent ?? '', /欢迎。/))
    assert.ok(requested('/api/guide/page?path=gregtech%3Aintro'))
    assert.match(container.textContent ?? '', /入门Read the English original/)
  })

  it("the guide draws a page's structure as elements: links between pages and to the web, callouts, tables, items, what the game shows", async () => {
    Object.assign(api.answers, guide, {
      '/guide/page?path=gregtech%3Apower&english=1': {
        path: 'gregtech:power',
        book: 'gregtech',
        title: 'Power',
        lang: 'zh_cn',
        items: [{ id: 'gregtech:gt.blockmachines', meta: 15300 }],
        children: [{ path: 'gregtech:power/cables', book: 'gregtech', title: 'Cables', lang: 'en_us' }],
        sections: [],
        text: [
          '# Power',
          '> [!WARNING]',
          '> Switching a **live** transformer makes it <kbd>explode</kbd>.',
          '',
          'See [the transformer](gregtech:power/distribution.md#变压器), [the wiki](https://wiki.gtnewhorizons.com/) and [below](#tiers): 有源变压器 [gregtech:gt.blockmachines/15300].',
          '',
          '[image shown here in the game: GTNH Logo (gtnh_logo.png)]',
          '',
          '## Tiers',
          '',
          '| Tier | Volts |',
          '| :-- | --: |',
          '| LV | 32 |',
          '',
          '<script>alert(1)</script>',
        ].join('\n'),
      },
      '/items/names': { names: { 'gregtech:gt.blockmachines/15300': '有源变压器' } },
    })
    const { container } = render(<GuidePane visit={1} arg="gregtech:power" />)
    await waitFor(() => assert.ok(container.querySelector('.gbody table')))
    const body = container.querySelector('.gbody') as HTMLElement
    // The title the body starts with is not drawn twice
    assert.equal(body.querySelector('h3'), null)
    const callout = body.querySelector('blockquote.galert.warning') as HTMLElement
    assert.equal(callout.querySelector('.galert-title')?.textContent, 'Warning')
    assert.equal(callout.querySelector('strong')?.textContent, 'live')
    assert.equal(callout.querySelector('kbd')?.textContent, 'explode')
    const links = [...body.querySelectorAll('a')]
    assert.deepEqual(
      links.map((a) => a.getAttribute('href')),
      [
        `#knowledge/guide:${encodeURIComponent('gregtech:power/distribution.md#变压器')}`,
        'https://wiki.gtnewhorizons.com/',
        `#knowledge/guide:${encodeURIComponent('gregtech:power#tiers')}`,
      ],
    )
    assert.equal(links[1]?.getAttribute('target'), '_blank')
    assert.equal(links[1]?.getAttribute('rel'), 'noopener noreferrer')
    assert.equal(body.querySelector('.gid')?.textContent, 'gregtech:gt.blockmachines/15300')
    assert.equal(body.querySelector('.ggame .ggame-kind')?.textContent, 'Image in the game')
    const heading = body.querySelector('h4.ghead') as HTMLElement
    assert.deepEqual([heading.textContent, heading.dataset.slug], ['Tiers', 'tiers'])
    assert.deepEqual(
      [...body.querySelectorAll('th')].map((th) => th.style.textAlign),
      ['left', 'right'],
    )
    // HTML it does not know stays text
    assert.equal(body.querySelector('script'), null)
    assert.match(body.textContent ?? '', /<script>alert\(1\)<\/script>/)
    // The items it covers, by name once the names come
    await waitFor(() => assert.equal(container.querySelector('.gitems .chip')?.textContent, '有源变压器'))
    assert.equal(container.querySelector('.gkids a')?.getAttribute('href'), `#knowledge/guide:${encodeURIComponent('gregtech:power/cables')}`)
  })

  it("the methods form shows the backend's rejection under it, as the backend wrote it", async () => {
    api.answers['/methods'] = methods
    api.failures['PUT /methods'] = [400, 'There is no recipe page called 卷板机机.']
    const { container } = render(<MethodsPane visit={2} />)
    const add = await screen.findAllByText('Add one')
    fireEvent.click(add[0] as HTMLElement)
    const prefix = container.querySelector('#mf-prefix') as HTMLInputElement
    await waitFor(() => assert.equal(document.activeElement, prefix))
    fireEvent.change(prefix, { target: { value: 'plate' } })
    assert.match(container.querySelector('label[for="mf-prefix"]')?.textContent ?? '', /= Plate/)
    fireEvent.change(container.querySelector('#mf-way') as HTMLInputElement, { target: { value: '卷板机机' } })
    fireEvent.submit(container.querySelector('form.method-form') as HTMLFormElement)
    await waitFor(() => assert.equal(screen.getByRole('alert').textContent, 'Could not record it: There is no recipe page called 卷板机机.'))
    const put = api.requests.find((r) => r.method === 'PUT')
    assert.deepEqual(put?.body, { part: 'plate', way: '卷板机机', why: '' })
    // Machines' coordinates are checked before anything is sent
    fireEvent.click(screen.getByText('Cancel'))
    const machines = screen.getByRole('region', { name: 'Machine uses' })
    fireEvent.click(machines.querySelector('button') as HTMLElement)
    fireEvent.change(container.querySelector('#mf-at') as HTMLInputElement, { target: { value: '1 2' } })
    fireEvent.change(container.querySelector('#mf-does') as HTMLInputElement, { target: { value: 'plates' } })
    fireEvent.submit(container.querySelector('form.method-form') as HTMLFormElement)
    await waitFor(() => assert.equal(screen.getByRole('alert').textContent, 'Write coordinates as three integers, for example -510 70 84'))
    assert.equal(api.requests.filter((r) => r.method === 'PUT').length, 1)
  })

  it('opening a feedback entry counts as seeing it, and it can be marked handled', async () => {
    const entry = { id: 'f1', title: 'No tool for drawers', count: 2, status: 'new', category: 'missing_tool', time: Date.now(), lastTime: Date.now() }
    api.answers['/feedback'] = { reports: [entry], total: 1, unread: 1, more: 0 }
    api.answers['/feedback/view'] = {
      ...entry,
      goal: 'Empty a drawer',
      context: { bot: 'Alu', brainVersion: '1.0', turn: 3, instruction: 'go', recentTools: [], tasks: [] },
    }
    api.answers['POST /feedback/status'] = { report: { ...entry, status: 'seen', context: { bot: 'Alu', brainVersion: '1.0' } }, unread: 0 }
    const { container } = render(<FeedbackPane visit={0} />)
    await screen.findByText('No tool for drawers')
    assert.ok(requested('/api/feedback?status=open'))
    assert.equal(container.querySelector('a.button')?.getAttribute('href'), '/api/feedback/export?status=open')
    fireEvent.click(screen.getByText('No tool for drawers'))
    await screen.findByText('Mark as handled')
    const seen = api.requests.find((r) => r.method === 'POST')
    assert.deepEqual(seen?.body, { id: 'f1', status: 'seen' })
    assert.match(container.querySelector('.detail .muted')?.textContent ?? '', /^f1 · Missing tool · Seen, not handled · first recorded .*, 2 times in all/)

    api.answers['POST /feedback/status'] = { report: { ...entry, status: 'handled', context: {} }, unread: 0 }
    fireEvent.click(screen.getByText('Mark as handled'))
    await screen.findByText('Mark as not handled')
    assert.deepEqual(api.requests.filter((r) => r.method === 'POST').at(-1)?.body, { id: 'f1', status: 'handled' })

    // The filters ask again
    fireEvent.change(screen.getByLabelText('Filter by status'), { target: { value: '' } })
    await waitFor(() => assert.ok(requested('/api/feedback')))
  })
})
