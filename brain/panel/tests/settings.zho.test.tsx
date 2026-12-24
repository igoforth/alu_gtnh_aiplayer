// The Settings page in Chinese, where it puts sentences together: the notes about a rename and a skin, a rename while
// the game is not connected, and a trial write's result.

import assert from 'node:assert/strict'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeAll, describe, it } from 'vitest'
import { botStore } from '@/views/settings/bot'
import { PlayerTab } from '@/views/settings/player'
import { RecordsTab } from '@/views/settings/records'
import { useLanguage } from './catalog'
import { buttonIn, input, submit, type } from './harness'
import { botData, mockBrain, showTwoLines, toastNow, compactResult, trialResult } from './settings-fixtures'

const brain = mockBrain()
beforeAll(() => useLanguage('zho'))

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
    type('bf-name', 'Lua')
    submit('bf-name')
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
    const box = await compactResult()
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
