// The Settings page in English: the provider form (the key is write-only), the panel language (kept in this browser,
// applied by reloading), a trial write and its result listed as returned, and a save the brain refuses.

import assert from 'node:assert/strict'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeAll, describe, it, vi } from 'vitest'
import { panelStore } from '@/lib/data'
import { toastStore } from '@/lib/toast'
import { botStore } from '@/views/settings/bot'
import { dropDraft } from '@/views/settings/forms'
import { LanguageCard } from '@/views/settings/language'
import { TestResultBox } from '@/views/settings/model-forms'
import { ModelsTab } from '@/views/settings/models'
import { providerStore } from '@/views/settings/models-state'
import { PlayerTab } from '@/views/settings/player'
import { RecordsTab } from '@/views/settings/records'
import { ServerCard, zoneClock } from '@/views/settings/server'
import { useLanguage } from './catalog'
import { botData, mockBrain, providers, refusal, showTwoLines, trialResult } from './settings-fixtures'

const brain = mockBrain()
beforeAll(() => useLanguage('eng'))

const input = (id: string): HTMLInputElement => {
  const el = document.getElementById(id)
  assert.ok(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement, `no control #${id}`)
  return el as HTMLInputElement
}
const type = (id: string, value: string) => fireEvent.change(input(id), { target: { value } })
const buttonIn = (el: Element, text: string): HTMLButtonElement => {
  const button = [...el.querySelectorAll('button')].find((b) => b.textContent === text)
  assert.ok(button, `no button "${text}"`)
  return button
}
const cardOf = (name: string): HTMLElement => {
  const card = [...document.querySelectorAll<HTMLElement>('.card')].find((c) => c.querySelector('.provider-head .name')?.textContent === name)
  assert.ok(card, `no provider card "${name}"`)
  return card
}
/** Every value the page's controls hold, to check a secret is in none of them. */
const controlValues = (): string[] => [...document.querySelectorAll<HTMLInputElement>('input, textarea, select')].map((el) => el.value)

describe('Settings → Models: the provider form', () => {
  const openEdit = async (name: string) => {
    providerStore.set({ data: providers(), loaded: true })
    brain.answer = (method, path) => (method === 'GET' && path === '/providers' ? Response.json(providers()) : Response.json(providers()))
    render(<ModelsTab shown />)
    fireEvent.click(buttonIn(cardOf(name).querySelector('.provider-head') as HTMLElement, 'Edit'))
    await screen.findByText(`Edit provider: ${name}`)
  }

  it('starts with the key empty and the mask only as its placeholder; saving sends the form with an empty key, never the mask', async () => {
    await openEdit('Official')
    assert.equal(input('pf-key').value, '')
    assert.equal(input('pf-key').placeholder, 'Set (sk-ant-…abcd); leave empty to keep it')
    assert.equal(input('pf-key').type, 'password')
    assert.ok(!controlValues().some((v) => v.includes('abcd')))
    // The provider-wide switch is shown as saved
    assert.equal(input('pf-url').value, 'https://api.anthropic.com')
    type('pf-label', 'Official API')
    fireEvent.submit(input('pf-label').closest('form') as HTMLFormElement)
    await waitFor(() => assert.equal(brain.writes().length, 1))
    assert.deepEqual(brain.writes()[0], {
      method: 'PUT',
      path: '/providers/p_anthro0002',
      body: { kind: 'anthropic-messages', label: 'Official API', baseUrl: 'https://api.anthropic.com', apiKey: '', options: { authStyle: 'bearer' } },
    })
    assert.doesNotMatch(JSON.stringify(brain.writes()[0]?.body), /abcd|…/)
    await waitFor(() => assert.equal(document.getElementById('pf-key'), null))
    assert.deepEqual({ message: toastStore.get()?.message, bad: toastStore.get()?.bad }, { message: 'Saved', bad: false })
  })

  it('sends a key only when one is typed', async () => {
    await openEdit('Gateway')
    assert.equal(input('pf-key').placeholder, 'Set (sk-…wxyz); leave empty to keep it')
    type('pf-key', 'sk-brand-new')
    fireEvent.submit(input('pf-key').closest('form') as HTMLFormElement)
    await waitFor(() => assert.equal(brain.writes().length, 1))
    assert.deepEqual(brain.writes()[0]?.body, {
      kind: 'openai-chat',
      label: 'Gateway',
      baseUrl: 'https://gateway.example.com/v1',
      apiKey: 'sk-brand-new',
      options: {},
    })
  })

  it('a new provider: a local API type hides the address and the key; headers that are not JSON are refused before sending', async () => {
    providerStore.set({ data: providers(), loaded: true })
    render(<ModelsTab shown={false} />)
    fireEvent.click(screen.getByRole('button', { name: 'Add provider' }))
    assert.equal(input('pf-key').placeholder, 'Not set yet')
    assert.equal(input('pf-url').placeholder, 'For example https://api.openai.com/v1')
    fireEvent.change(input('pf-kind'), { target: { value: 'claude-code' } })
    assert.equal(input('pf-url').closest('div')?.hidden, true)
    assert.equal(input('pf-key').closest('div')?.hidden, true)
    screen.getByText('No URL or key needed: run claude auth login first.')
    assert.equal(input('pf-url').required, false)
    fireEvent.change(input('pf-kind'), { target: { value: 'openai-chat' } })
    type('pf-url', 'https://gateway.example.com/v1')
    type('pf-headers', '{oops')
    fireEvent.submit(input('pf-url').closest('form') as HTMLFormElement)
    await waitFor(() => assert.equal(toastStore.get()?.message, 'Extra request headers is not valid JSON'))
    assert.equal(toastStore.get()?.bad, true)
    assert.deepEqual(brain.writes(), [])
  })

  it('unsaved input survives the providers arriving again', async () => {
    await openEdit('Gateway')
    type('pf-label', 'Gateway (typed)')
    act(() => providerStore.set({ data: { ...providers(), activeModelId: 'm1' }, loaded: true }))
    assert.equal(input('pf-label').value, 'Gateway (typed)')
  })

  it('shows adapter-specific extraBody hints and hides extraBody when ignored', async () => {
    const data = providers()
    data.providers.push({
      id: 'p_cc0003',
      kind: 'claude-code',
      label: 'Claude Code',
      baseUrl: '',
      options: {},
      models: [{ id: 'm1', name: 'default' }],
    })
    providerStore.set({ data, loaded: true })
    brain.answer = () => Response.json(data)
    render(<ModelsTab shown />)
    fireEvent.click(buttonIn(cardOf('Official').querySelector('li.wrap') as HTMLElement, 'Edit'))
    await screen.findByText('Edit model: Big')
    assert.equal(input('mf2-body').placeholder, '{"thinking": {"type": "enabled", "budget_tokens": 4096}}')
    screen.getByText(/Do not use reasoning_effort here\./)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    fireEvent.click(buttonIn(cardOf('Claude Code').querySelector('li.wrap') as HTMLElement, 'Edit'))
    await screen.findByText('Edit model: default')
    assert.equal(document.getElementById('mf2-body'), null)
  })
})

describe('Settings → Models: TestResultBox picture hint', () => {
  it('omits the picture hint on parameter errors and non-bad_request errors, keeps it for generic or image bad_request', () => {
    const { rerender } = render(
      <TestResultBox
        res={{
          ok: false,
          withPicture: true,
          error: { kind: 'bad_request', status: 400, message: 'reasoning_effort: Extra inputs are not permitted' },
        }}
      />,
    )
    assert.doesNotMatch(document.body.textContent ?? '', /small picture/)
    rerender(
      <TestResultBox
        res={{
          ok: false,
          withPicture: true,
          error: { kind: 'auth', status: 401, message: 'invalid key' },
        }}
      />,
    )
    assert.doesNotMatch(document.body.textContent ?? '', /small picture/)
    rerender(
      <TestResultBox
        res={{
          ok: false,
          withPicture: true,
          error: { kind: 'bad_request', status: 400, message: 'Invalid request' },
        }}
      />,
    )
    assert.match(document.body.textContent ?? '', /small picture/)
    rerender(
      <TestResultBox
        res={{
          ok: false,
          withPicture: true,
          error: { kind: 'bad_request', status: 400, message: 'image input is not supported for this model' },
        }}
      />,
    )
    assert.match(document.body.textContent ?? '', /small picture/)
  })
})

describe('Settings → Player: the panel language', () => {
  it('is kept in this browser and applied by reloading the page', () => {
    const reload = vi.fn()
    vi.stubGlobal('location', { ...window.location, reload })
    localStorage.removeItem('panel.lang')
    render(<LanguageCard bot={botData().bot} />)
    assert.equal(input('bf-panel-lang').value, 'eng')
    assert.equal(screen.getByText('Only for this browser. Changing it reloads the page.').className, 'hint')
    fireEvent.change(input('bf-panel-lang'), { target: { value: 'zho' } })
    assert.equal(localStorage.getItem('panel.lang'), 'zho')
    assert.equal(reload.mock.calls.length, 1)
    // The panel's language is not the bot's: nothing is sent
    assert.deepEqual(brain.writes(), [])
    localStorage.removeItem('panel.lang')
  })

  it("the bot's own language is saved with the player's settings", async () => {
    brain.answer = () => Response.json({ ...botData(), bot: { ...botData().bot, language: 'zho' } })
    render(<LanguageCard bot={botData().bot} />)
    assert.equal(screen.getByText("Alu's language").tagName, 'LABEL')
    fireEvent.change(input('bf-bot-lang'), { target: { value: 'zho' } })
    fireEvent.submit(input('bf-bot-lang').closest('form') as HTMLFormElement)
    await waitFor(() => assert.equal(botStore.get()?.bot.language, 'zho'))
    assert.deepEqual(brain.writes(), [{ method: 'PUT', path: '/bot', body: { language: 'zho' } }])
    assert.equal(toastStore.get()?.message, 'Saved; takes effect from the next turn')
  })
})

describe('Settings → Player: this server', () => {
  const NOW = Date.UTC(2026, 11, 23, 5, 16, 40)
  afterEach(() => {
    dropDraft('bot-server')
    vi.restoreAllMocks()
  })

  it('writes the clock of a zone as the bot is told it, through daylight saving time and offsets that are not whole hours', () => {
    assert.equal(zoneClock('UTC', NOW), '2026-12-23 05:16 UTC')
    assert.equal(zoneClock('America/Chicago', NOW), '2026-12-22 23:16 UTC-06:00')
    assert.equal(zoneClock('America/Chicago', Date.UTC(2026, 6, 4, 0, 30)), '2026-07-03 19:30 UTC-05:00')
    assert.equal(zoneClock('Asia/Kolkata', NOW), '2026-12-23 10:46 UTC+05:30')
    assert.equal(zoneClock('Mars/Olympus', NOW), undefined)
  })

  it("starts on the host's zone, offers the zones to choose from, and shows the clock of the zone typed", () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW)
    render(<ServerCard name="Alu" server={{ timezone: '', hostTimezone: 'Etc/UTC' }} />)
    assert.equal(input('bf-timezone').value, '')
    assert.equal(input('bf-timezone').placeholder, "The host's zone (Etc/UTC)")
    assert.equal(input('bf-timezone').getAttribute('list'), 'bf-timezone-names')
    const offered = [...document.querySelectorAll('#bf-timezone-names option')].map((o) => o.getAttribute('value'))
    assert.ok(offered.includes('UTC') && offered.includes('America/Chicago') && offered.length > 300, `${offered.length} zones`)
    assert.equal(document.getElementById('bf-timezone-clock')?.textContent, "The host's clock shows 2026-12-23 05:16 UTC now.")
    type('bf-timezone', 'America/Chicago')
    assert.equal(document.getElementById('bf-timezone-clock')?.textContent, 'The clock of America/Chicago shows 2026-12-22 23:16 UTC-06:00 now.')
    type('bf-timezone', 'Mars/Olympus')
    assert.equal(document.getElementById('bf-timezone-clock')?.textContent, 'This browser knows no time zone named Mars/Olympus.')
    assert.deepEqual(brain.writes(), [])
  })

  it("saves the zone with the player's settings and shows what the brain kept; a refusal leaves what was typed", async () => {
    botStore.set(botData())
    brain.answer = (method) => Response.json(method === 'PUT' ? { ...botData(), server: { timezone: 'Asia/Kolkata', hostTimezone: 'Etc/UTC' } } : botData())
    render(<PlayerTab shown={false} />)
    assert.equal(screen.getByText('This server').tagName, 'H2')
    type('bf-timezone', ' asia/kolkata ')
    fireEvent.submit(input('bf-timezone').closest('form') as HTMLFormElement)
    await waitFor(() => assert.equal(botStore.get()?.server?.timezone, 'Asia/Kolkata'))
    assert.deepEqual(brain.writes(), [{ method: 'PUT', path: '/bot', body: { server: { timezone: 'asia/kolkata' } } }])
    assert.equal(toastStore.get()?.message, 'Saved; it reads the new clock from the next turn')
    await waitFor(() => assert.equal(input('bf-timezone').value, 'Asia/Kolkata'))
    brain.answer = () => refusal(400, 'Mars/Olympus is not a time zone.')
    type('bf-timezone', 'Mars/Olympus')
    fireEvent.submit(input('bf-timezone').closest('form') as HTMLFormElement)
    await waitFor(() =>
      assert.deepEqual({ message: toastStore.get()?.message, bad: toastStore.get()?.bad }, { message: 'Mars/Olympus is not a time zone.', bad: true }),
    )
    assert.equal(input('bf-timezone').value, 'Mars/Olympus')
    assert.equal(botStore.get()?.server?.timezone, 'Asia/Kolkata')
  })

  it('is left out with a brain too old to keep it', () => {
    const { server: _none, ...old } = botData()
    botStore.set(old)
    render(<PlayerTab shown={false} />)
    assert.equal(document.getElementById('bf-timezone'), null)
  })
})

describe('Settings → Player: saving', () => {
  it("a refusal is shown in the brain's words; what was typed stays, and the button is disabled only while saving", async () => {
    botStore.set(botData())
    let reply: (res: Response) => void = () => {}
    brain.answer = (method) => (method === 'PUT' ? new Promise<Response>((resolve) => (reply = resolve)) : Response.json(botData()))
    render(<PlayerTab shown={false} />)
    type('bf-name', 'Alu Two')
    type('bf-env-name', 'Test server')
    const save = buttonIn(input('bf-name').closest('form') as HTMLFormElement, 'Save')
    fireEvent.click(save)
    await waitFor(() => assert.equal(save.disabled, true))
    assert.deepEqual(brain.writes()[0]?.body, { name: 'Alu Two', aliases: 'alu lulu', owners: 'Steve', wake: { mode: 'mention', conversationWindowSec: 300 } })
    await act(async () => reply(refusal(400, 'A player name may only hold letters, digits and underscores')))
    await waitFor(() => assert.equal(save.disabled, false))
    assert.deepEqual(
      { message: toastStore.get()?.message, bad: toastStore.get()?.bad },
      { message: 'A player name may only hold letters, digits and underscores', bad: true },
    )
    assert.equal(input('bf-name').value, 'Alu Two')
    // Another form's unsaved input is untouched, and so is the preview of the top-left band
    assert.equal(input('bf-env-name').value, 'Test server')
    assert.equal(document.querySelector('.env-band')?.className, 'env-band test')
    // A later answer from the brain does not wipe what was typed
    act(() => botStore.set({ ...botData(), defaultPersona: 'You are {{name}}, again.' }))
    assert.equal(input('bf-name').value, 'Alu Two')
  })
})

describe('Settings → Player: name and skin', () => {
  /** Saves the identity form; the brain answers with the settings it then has and what came of it in the game. */
  const saveIdentity = async (game: unknown, bot = botData().bot) => {
    brain.answer = (method) => Response.json(method === 'PUT' ? { ...botData(), bot, game } : botData())
    fireEvent.submit(input('bf-name').closest('form') as HTMLFormElement)
    await waitFor(() => assert.equal(brain.writes().length, 1))
    await waitFor(() => assert.ok(toastStore.get()))
  }

  it('shows whose skin it wears; a new name and account go to the brain, and the toast says it rejoined as the same player', async () => {
    botStore.set({ ...botData(), bot: { ...botData().bot, skin: { account: 'Notch' } } })
    render(<PlayerTab shown={false} />)
    assert.equal(input('bf-skin').value, 'Notch')
    assert.ok(
      screen.getByText(
        'Now: the skin of Notch, as it was when you set it. Empty the field for the default skin; changing it while it is online makes it rejoin the game.',
      ),
    )
    screen.getByText(
      'Renaming keeps the same player: the same inventory, position and homes. If it is online, it logs out and straight back in under the new name, and what it was doing is interrupted.',
    )
    type('bf-name', 'Lua')
    type('bf-skin', 'jeb_')
    await saveIdentity(
      { state: 'applied', online: true, renamed: { was: 'Alu', name: 'Lua' }, skin: 'jeb_' },
      { ...botData().bot, name: 'Lua', skin: { account: 'jeb_' } },
    )
    assert.deepEqual(brain.writes()[0]?.body, {
      name: 'Lua',
      skin: 'jeb_',
      aliases: 'alu lulu',
      owners: 'Steve',
      wake: { mode: 'mention', conversationWindowSec: 300 },
    })
    assert.deepEqual(
      { message: toastStore.get()?.message, bad: toastStore.get()?.bad },
      { message: 'It rejoined the game as Lua: the same player, with the same inventory, position and homes. It wears the skin of jeb_ now.', bad: false },
    )
    assert.equal(document.querySelector('form .warn'), null)
    await waitFor(() => assert.equal(input('bf-skin').value, 'jeb_'))
  })

  it('the account it already wears is not sent again (any case); an empty field asks for the default skin', async () => {
    botStore.set({ ...botData(), bot: { ...botData().bot, skin: { account: 'Notch' } } })
    render(<PlayerTab shown={false} />)
    type('bf-skin', 'notch')
    await saveIdentity(undefined, { ...botData().bot, skin: { account: 'Notch' } })
    assert.equal('skin' in (brain.writes()[0]?.body as object), false)
    assert.equal(toastStore.get()?.message, 'Saved; takes effect now')
    cleanup()
    brain.requests = []
    render(<PlayerTab shown={false} />)
    type('bf-skin', '')
    await saveIdentity({ state: 'applied', online: false, skin: null })
    assert.equal((brain.writes()[0]?.body as { skin?: string }).skin, '')
    assert.equal(toastStore.get()?.message, 'It wears the default skin from the next time it comes online.')
  })

  it('a game too old to rename a player: the form says the old player stays behind, and that stays on the page', async () => {
    botStore.set(botData())
    render(<PlayerTab shown={false} />)
    type('bf-name', 'Lua')
    await saveIdentity({ state: 'old_body', renamed: { was: 'Alu', name: 'Lua' } }, { ...botData().bot, name: 'Lua' })
    assert.equal(
      document.querySelector('form .warn')?.textContent,
      "The game's mod is too old to rename a player: the player named Alu stays in the game, and Lua comes online as a new player.",
    )
    assert.equal(toastStore.get()?.message, 'Saved; takes effect now')
  })
})

describe('Settings → History and reminders: trial write and compact now', () => {
  const lineItem = (label: string): HTMLElement => {
    const li = [...document.querySelectorAll<HTMLElement>('ul.plain > li')].find((x) => x.querySelector('strong')?.textContent === `${label}　`)
    assert.ok(li, `no history line "${label}"`)
    return li
  }
  const pairs = (box: Element): [string, string][] =>
    [...box.querySelectorAll('dl.kv > dt')].map((dt) => [dt.textContent ?? '', dt.nextElementSibling?.textContent ?? ''])

  it('shows the time it has been writing, then the result as the brain returned it, with the note and the draft to expand', async () => {
    showTwoLines()
    let reply: (res: Response) => void = () => {}
    brain.answer = (_method, path) => (path === '/history/compact' ? new Promise<Response>((resolve) => (reply = resolve)) : Response.json({}))
    render(<RecordsTab />)
    assert.match(
      lineItem('Work line').textContent ?? '',
      /16 turns, context about 30,000 tokens \(compacts at 240,000\); the 2 earlier turns \(between turns 1–2\) are in a handoff note/,
    )
    fireEvent.click(buttonIn(lineItem('Work line'), 'Trial write'))
    const running = document.querySelector('.compact-box.running')
    assert.ok(running)
    assert.equal(running.querySelector('strong')?.textContent, 'Work line: writing a trial handoff note')
    assert.match(running.querySelector('span.muted')?.textContent ?? '', /^for \d+ ms$/)
    assert.equal(buttonIn(lineItem('Work line'), 'Trial write').disabled, true)
    assert.equal(buttonIn(lineItem('Work line'), 'Compact now').disabled, true)
    assert.equal(buttonIn(lineItem('Talk line'), 'Trial write').disabled, false)
    assert.deepEqual(brain.writes(), [{ method: 'POST', path: '/history/compact', body: { line: 'work', dryRun: true } }])

    await act(async () => reply(Response.json(trialResult())))
    const box = await waitFor(() => {
      const el = document.querySelector('.compact-box')
      assert.ok(el && !el.classList.contains('running'))
      return el
    })
    assert.equal(box.className, 'compact-box warn')
    assert.match(box.querySelector('strong')?.textContent ?? '', /^Work line: trial result \(started \d\d:\d\d:\d\d\)$/)
    assert.equal(box.querySelector('.badge')?.textContent, 'History unchanged')
    assert.equal(box.querySelector(':scope > p')?.textContent, 'Written. This was a trial: nothing was saved and the history is unchanged.')
    assert.deepEqual(pairs(box), [
      ['Replaced with the note', "12 turns (this line's, between turns 3–20; the two lines share turn numbers)"],
      ['Kept as is', '4 turns'],
      ['Context', 'About 30,000 → 9,000 tokens (trial: this is how it would be after a real compaction)'],
      ['Writing the note', '2 model calls, 50,000 characters shown to it, the API reported 12,000 input and 2,500 output tokens, waited 1 min 05 s'],
      ['Note length', '6,000 characters (limit 8,000, stated only in the prompt; going over is not cut)'],
      ['Tidied first', 'Tool results cut: 5; stale state blocks removed: 2; history 90,000 → 60,000 characters'],
      ['One part was not written', 'the second half timed out'],
    ])
    const [note, draft] = [...box.querySelectorAll('details')]
    assert.ok(note && draft)
    assert.equal(note.open, true)
    assert.equal(note.querySelector('summary')?.textContent, 'Full handoff note (38 characters)')
    assert.equal(note.querySelector('pre')?.textContent, 'Handoff: we were building the furnace.')
    assert.equal(draft.open, false)
    assert.equal(draft.querySelector('summary')?.textContent, 'The draft it made before writing the note')
    assert.equal(buttonIn(lineItem('Work line'), 'Trial write').disabled, false)

    fireEvent.click(buttonIn(box, 'Dismiss'))
    assert.equal(document.querySelector('.compact-box'), null)
  })

  it('compact now asks first, and says the history changed', async () => {
    showTwoLines()
    const ask = vi.fn(() => false)
    vi.stubGlobal('confirm', ask)
    brain.answer = (_method, path) =>
      Response.json(
        path === '/history/compact'
          ? {
              applied: true,
              action: 'summarized',
              turns: { from: 3, to: 3, count: 1 },
              kept: 1,
              calls: 1,
              ms: 400,
              summaryChars: 10,
              tokensBefore: 3000,
              tokensAfter: 900,
            }
          : {},
      )
    render(<RecordsTab />)
    fireEvent.click(buttonIn(lineItem('Work line'), 'Compact now'))
    assert.match(String(ask.mock.calls[0]), /^Work line: compact its history now\?\nThe turns before the latest stretch are replaced with a handoff note/)
    assert.deepEqual(brain.writes(), [])
    ask.mockReturnValue(true)
    fireEvent.click(buttonIn(lineItem('Work line'), 'Compact now'))
    const box = await waitFor(() => {
      const el = document.querySelector('.compact-box')
      assert.ok(el && !el.classList.contains('running'))
      return el
    })
    assert.deepEqual(brain.writes(), [{ method: 'POST', path: '/history/compact', body: { line: 'work' } }])
    assert.match(box.querySelector('strong')?.textContent ?? '', /^Work line: compaction result \(started /)
    assert.equal(box.querySelector('.badge.warn')?.textContent, 'History changed')
    assert.equal(box.querySelector(':scope > p')?.textContent, 'Written and swapped into the history.')
    assert.deepEqual(pairs(box).slice(0, 4), [
      ['Replaced with the note', "1 turn (this line's, between turns 3–3; the two lines share turn numbers)"],
      ['Kept as is', '1 turn'],
      ['Context', 'About 3,000 → 900 tokens'],
      ['Writing the note', '1 model call, – characters shown to it, the API reported – input and – output tokens, waited 400 ms'],
    ])
    assert.equal(box.querySelectorAll('details').length, 0)
  })

  it('a trial write the brain refuses shows why', async () => {
    showTwoLines()
    brain.answer = () => refusal(409, 'This line is in the middle of a turn')
    render(<RecordsTab />)
    fireEvent.click(buttonIn(lineItem('Work line'), 'Trial write'))
    const box = await waitFor(() => {
      const el = document.querySelector('.compact-box.bad')
      assert.ok(el)
      return el
    })
    assert.equal(box.querySelector('strong')?.textContent, 'Work line: the trial write failed')
    assert.equal(box.querySelector('p.error')?.textContent, 'This line is in the middle of a turn')
  })

  it('lists predicate watchers with state and error details and removes via DELETE /watchers', async () => {
    const ask = vi.spyOn(window, 'confirm').mockReturnValue(true)
    try {
      showTwoLines()
      panelStore.set((s) => ({
        ...s,
        overview: {
          ...s.overview,
          watchers: [
            {
              id: 'w1',
              line: 'work',
              note: 'Fluid tank low',
              label: 'oxygen',
              mode: 'edge',
              trigger: { kind: 'fluid_level', at: { x: 4, y: 65, z: -8 }, fluid: 'oxygen', op: 'lt', mb: 1000 },
              intervalMs: 30_000,
              cooldownMs: 60_000,
              enabled: true,
              lastState: 'unknown',
              createdAt: Date.now() - 10_000,
            },
            {
              id: 'r1',
              line: 'talk',
              note: 'Timer only',
              mode: 'once',
              trigger: { kind: 'time', dueAt: Date.now() + 60_000 },
              intervalMs: 30_000,
              enabled: true,
              createdAt: Date.now(),
            },
          ],
        },
      }))
      brain.answer = (method, path) => (method === 'DELETE' && path === '/watchers' ? Response.json({ removed: true }) : Response.json({}))
      render(<RecordsTab />)
      const heading = screen.getByRole('heading', { name: 'Watchers (1)' })
      const card = heading.closest('.card') as HTMLElement
      assert.match(card.textContent ?? '', /Fluid tank low \[oxygen\]/)
      assert.match(card.textContent ?? '', /oxygen < 1000 mB at 4, 65, -8/)
      assert.match(card.textContent ?? '', /Unknown/)
      assert.match(card.textContent ?? '', /edge · cooldown 1 min 00 s/)
      assert.doesNotMatch(card.textContent ?? '', /Timer only/)
      fireEvent.click(buttonIn(card, 'Remove'))
      await waitFor(() => assert.deepEqual(brain.writes(), [{ method: 'DELETE', path: '/watchers', body: { id: 'w1' } }]))
    } finally {
      ask.mockRestore()
    }
  })
})
