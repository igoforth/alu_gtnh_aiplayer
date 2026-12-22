// The Settings page in Chinese: the provider form's write-only key, the panel language, a trial
// write's result, and a refusal in the brain's words.

import assert from 'node:assert/strict'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeAll, describe, it, vi } from 'vitest'
import { toastStore } from '@/lib/toast'
import { botStore } from '@/views/settings/bot'
import { LanguageCard } from '@/views/settings/language'
import { ModelsTab } from '@/views/settings/models'
import { providerStore } from '@/views/settings/models-state'
import { PlayerTab } from '@/views/settings/player'
import { RecordsTab } from '@/views/settings/records'
import { useLanguage } from './catalog'
import { botData, mockBrain, providers, refusal, showTwoLines, trialResult } from './settings-fixtures'

const brain = mockBrain()
beforeAll(() => useLanguage('zho'))

const input = (id: string): HTMLInputElement => {
  const el = document.getElementById(id)
  assert.ok(el, `no control #${id}`)
  return el as HTMLInputElement
}
const buttonIn = (el: Element, text: string): HTMLButtonElement => {
  const button = [...el.querySelectorAll('button')].find((b) => b.textContent === text)
  assert.ok(button, `no button "${text}"`)
  return button
}
const toastNow = () => ({ message: toastStore.get()?.message, bad: toastStore.get()?.bad })

describe('Settings → Models: the form of a provider', () => {
  it('the key box is empty and the mask only in the placeholder; saving with an empty key does not send the mask back', async () => {
    providerStore.set({ data: providers(), loaded: true })
    brain.answer = () => Response.json(providers())
    render(<ModelsTab shown={false} />)
    const card = [...document.querySelectorAll('.card')].find((c) => c.querySelector('.provider-head .name')?.textContent === 'Official')
    assert.ok(card)
    fireEvent.click(buttonIn(card.querySelector('.provider-head') as Element, '编辑'))
    await screen.findByText('编辑服务商：Official')
    assert.equal(input('pf-key').value, '')
    assert.equal(input('pf-key').placeholder, '已设置（sk-ant-…abcd），留空表示不修改')
    fireEvent.submit(input('pf-key').closest('form') as HTMLFormElement)
    await waitFor(() => assert.equal(brain.writes().length, 1))
    assert.deepEqual(brain.writes()[0]?.body, {
      kind: 'anthropic-messages',
      label: 'Official',
      baseUrl: 'https://api.anthropic.com',
      apiKey: '',
      options: { authStyle: 'bearer' },
    })
    await waitFor(() => assert.deepEqual(toastNow(), { message: '已保存', bad: false }))
  })

  it('a new provider: when the request headers are not JSON it does not send and says why', async () => {
    providerStore.set({ data: providers(), loaded: true })
    render(<ModelsTab shown={false} />)
    fireEvent.click(screen.getByRole('button', { name: '添加服务商' }))
    assert.equal(input('pf-key').placeholder, '还没设置')
    fireEvent.change(input('pf-url'), { target: { value: 'https://gateway.example.com/v1' } })
    fireEvent.change(input('pf-headers'), { target: { value: '{oops' } })
    fireEvent.submit(input('pf-url').closest('form') as HTMLFormElement)
    await waitFor(() => assert.deepEqual(toastNow(), { message: '额外请求头 不是合法的 JSON', bad: true }))
    assert.deepEqual(brain.writes(), [])
  })
})

describe("Settings → Player: the panel's language", () => {
  it('is kept in this browser, and changing it reloads the page', () => {
    const reload = vi.fn()
    vi.stubGlobal('location', { ...window.location, reload })
    render(<LanguageCard bot={botData().bot} />)
    assert.equal(input('bf-panel-lang').value, 'zho')
    assert.ok(screen.getByText('只对这个浏览器有效。换了会重新载入页面。'))
    assert.ok(screen.getByText('Alu 用的语言'))
    fireEvent.change(input('bf-panel-lang'), { target: { value: 'eng' } })
    assert.equal(localStorage.getItem('panel.lang'), 'eng')
    assert.equal(reload.mock.calls.length, 1)
    assert.deepEqual(brain.writes(), [])
    localStorage.removeItem('panel.lang')
  })
})

describe('Settings → Player: saving is refused', () => {
  it("shows the brain's own words, keeps what was filled in, and disables the button only while saving", async () => {
    botStore.set(botData())
    let reply: (res: Response) => void = () => {}
    brain.answer = (method) => (method === 'PUT' ? new Promise<Response>((resolve) => (reply = resolve)) : Response.json(botData()))
    render(<PlayerTab shown={false} />)
    fireEvent.change(input('bf-name'), { target: { value: 'Alu Two' } })
    const save = buttonIn(input('bf-name').closest('form') as HTMLFormElement, '保存')
    fireEvent.click(save)
    await waitFor(() => assert.equal(save.disabled, true))
    await act(async () => reply(refusal(400, '名字只能用字母、数字和下划线')))
    await waitFor(() => assert.equal(save.disabled, false))
    assert.deepEqual(toastNow(), { message: '名字只能用字母、数字和下划线', bad: true })
    assert.equal(input('bf-name').value, 'Alu Two')
  })
})

describe('Settings → Player: name and skin', () => {
  it('says that a renamed player is the same one and whose skin it wears; renamed while the game is not connected, the form keeps a reminder', async () => {
    botStore.set({ ...botData(), bot: { ...botData().bot, skin: { account: 'Notch' } } })
    render(<PlayerTab shown={false} />)
    screen.getByText('改名后还是同一个玩家：背包、位置、home 都不变。它在线的话会下线再立刻用新名字上线，手上正在做的事会被打断。')
    screen.getByText('现在：Notch 的皮肤（设置那一刻的样子）。清空这一栏就是默认皮肤；它在线时改皮肤会让它重新进一次游戏。')
    assert.equal(input('bf-skin').placeholder, '例如：Notch')
    brain.answer = (method) =>
      Response.json(
        method === 'PUT'
          ? { ...botData(), bot: { ...botData().bot, name: 'Lua' }, game: { state: 'disconnected', renamed: { was: 'Alu', name: 'Lua' } } }
          : botData(),
      )
    fireEvent.change(input('bf-name'), { target: { value: 'Lua' } })
    fireEvent.submit(input('bf-name').closest('form') as HTMLFormElement)
    await waitFor(() => assert.ok(document.querySelector('form .warn')))
    assert.equal(
      document.querySelector('form .warn')?.textContent,
      '没连上游戏，所以游戏里没改名：游戏里要是有叫 Alu 的玩家，它会留在那里，Lua 上线时是一个新玩家。',
    )
    assert.deepEqual(toastNow(), { message: '已保存，立刻生效', bad: false })
  })
})

describe('Settings → History and reminders: a trial note', () => {
  it('shows how long it has waited, then lists the result as it is, and the handoff note and the draft can be opened', async () => {
    showTwoLines()
    let reply: (res: Response) => void = () => {}
    brain.answer = (_method, path) => (path === '/history/compact' ? new Promise<Response>((resolve) => (reply = resolve)) : Response.json({}))
    render(<RecordsTab />)
    const work = [...document.querySelectorAll('ul.plain > li')].find((li) => li.querySelector('strong')?.textContent === '干活线　')
    assert.ok(work)
    fireEvent.click(buttonIn(work, '试写一份'))
    const running = document.querySelector('.compact-box.running')
    assert.ok(running)
    assert.equal(running.querySelector('strong')?.textContent, '干活线：正在试写交接记录')
    assert.match(running.querySelector('span.muted')?.textContent ?? '', /^已经 \d+ 毫秒$/)
    assert.equal(running.querySelector('p.hint')?.textContent, '要等模型写完才回来，一般一两分钟。可以先去别的页，结果会留在这里。')

    await act(async () => reply(Response.json(trialResult())))
    const box = await waitFor(() => {
      const el = document.querySelector('.compact-box')
      assert.ok(el && !el.classList.contains('running'))
      return el
    })
    assert.match(box.querySelector('strong')?.textContent ?? '', /^干活线：试写的结果（\d\d:\d\d:\d\d 开始）$/)
    assert.equal(box.querySelector('.badge')?.textContent, '历史没动')
    assert.equal(box.querySelector(':scope > p')?.textContent, '写成了。这是试写：没存，历史没动。')
    assert.deepEqual(
      [...box.querySelectorAll('dl.kv > dt')].map((dt) => `${dt.textContent}｜${dt.nextElementSibling?.textContent}`),
      [
        '换成记录的｜12 轮（第 3–20 轮之间这条线的；轮次编号两条线共用）',
        '原样留着｜4 轮',
        '上下文｜约 30,000 → 9,000 token（试写：真压以后会是这样）',
        '写记录｜调了 2 次模型，给它看了 50,000 字符，接口报输入 12,000、输出 2,500 token，等了 1 分 05 秒',
        '记录多长｜6,000 字符（上限 8,000，只写在提示词里，写超了不截）',
        '先收拾了｜截短 5 条工具结果、拿掉 2 段过时的状态，历史 90,000 → 60,000 字符',
        '有一段没写成｜the second half timed out',
      ],
    )
    assert.deepEqual(
      [...box.querySelectorAll('details')].map((d) => [d.open, d.querySelector('summary')?.textContent]),
      [
        [true, '交接记录全文（38 字符）'],
        [false, '它写记录之前打的草稿'],
      ],
    )
    fireEvent.click(buttonIn(box, '收起'))
    assert.equal(document.querySelector('.compact-box'), null)
  })
})
