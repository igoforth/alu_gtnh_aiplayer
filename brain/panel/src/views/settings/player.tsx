'use client'

// Settings → Player: this server (its name and the rules here); it in the game (online or offline, invulnerable,
// gets hungry); automatic presence; its name, aliases, owners and when it answers chat; the languages; the persona
// prompt.

import { type SubmitEvent, useEffect, useState } from 'react'
import { ActButton, Field } from '@/components/ui'
import { useTranslation } from '@/i18n'
import { act, api } from '@/lib/api'
import { actions, envTone, presenceOf, refresh, usePanel } from '@/lib/data'
import { dimName, pos } from '@/lib/game'
import { botStore, loadBot, saveBot } from './bot'
import { dropDraft, useBusy, useDraft } from './forms'
import { LanguageCard } from './language'
import type { BotConfig, BotData, SettingsOverview } from './types'

/**
 * A player form's save: sends the patch, takes the settings the brain answers and forgets the form's draft. Unsaved
 * input in the other forms stays.
 */
function useSave(draft: string, ok: string, refreshAfter: boolean) {
  const [saving, run] = useBusy()
  const save = async (ev: SubmitEvent, patch: () => Record<string, unknown>) => {
    ev.preventDefault()
    const saved = await run(() => saveBot(patch()), ok)
    if (!saved) return
    botStore.set(saved)
    dropDraft(draft)
    if (refreshAfter) await refresh()
  }
  return [saving, save] as const
}

/** This server: its name (at the top of the status area and on the browser tab) and the rules the owner writes for it (both lines read them every turn). */
function EnvironmentForm({ bot }: { bot: BotConfig }) {
  const { _ } = useTranslation()
  const env = bot.environment ?? { name: '', rules: '' }
  const [v, edit] = useDraft('bot-environment', { name: env.name, rules: env.rules })
  const [saving, save] = useSave('bot-environment', _('Saved; it sees the new version from the next turn'), true)
  const tone = envTone(v.name.trim())
  return (
    <form className="card" onSubmit={(ev) => void save(ev, () => ({ environment: { name: v.name, rules: v.rules } }))}>
      <h2>{_('This server')}</h2>
      <p className="muted">
        {_(
          'Which server this brain is connected to. With two panels open at once (say one for the test server and one for production), this is how you tell them apart: the name shows at the top left and on the browser tab; a name with “prod” in it is red, one with “test” in it is green.',
        )}
      </p>
      <div className="fields">
        <div className="field">
          <label htmlFor="bf-env-name">{_('Name')}</label>
          <input
            id="bf-env-name"
            type="text"
            value={v.name}
            onChange={(ev) => edit({ name: ev.currentTarget.value })}
            maxLength={40}
            placeholder={_('For example: Test server, Production server')}
          />
          <p className="hint">
            {_('At the top left it will look like this: ')}
            <span className={`env-band ${tone}`}>{tone === 'none' ? _('No name yet') : v.name.trim()}</span>
          </p>
        </div>
        <div className="field-wide">
          <label htmlFor="bf-env-rules">{_('House rules')}</label>
          <textarea
            id="bf-env-rules"
            rows={4}
            value={v.rules}
            onChange={(ev) => edit({ rules: ev.currentTarget.value })}
            maxLength={4000}
            placeholder={_('For example: This is the test server. Use materials freely; taking things apart to try them is fine.')}
          />
          <p className="hint">
            {_(
              "Written for it: the text goes word for word into both lines' prompt every turn (before “Your memory”), marked as settings you wrote for this server, not something it noted down. It belongs to this server, not to its memory: it does not carry over to another server. Up to 4000 characters.",
            )}
          </p>
        </div>
      </div>
      <div className="row">
        <button type="submit" className="primary" disabled={saving}>
          {_('Save')}
        </button>
      </div>
    </form>
  )
}

/** A switch that acts on it in the game at once. Shows the new state while the change is under way; back to what it was when it fails. */
function GameToggle({ setting, label, on, online }: { setting: string; label: string; on: boolean; online: boolean }) {
  const { _ } = useTranslation()
  const [pending, setPending] = useState<boolean | null>(null)
  return (
    <label className="check">
      <input
        type="checkbox"
        checked={pending ?? on}
        disabled={!online || pending !== null}
        onChange={async (ev) => {
          const checked = ev.currentTarget.checked
          setPending(checked)
          await act(() => api('POST', '/bot/configure', { [setting]: checked }), _('Setting applied'))
          await refresh()
          setPending(null)
        }}
      />
      {` ${label}`}
    </label>
  )
}

/** Online, offline, invulnerable, gets hungry: these act on it in the game directly. */
function LiveCard({ bot }: { bot: BotConfig }) {
  const { _ } = useTranslation()
  const s = usePanel()
  const o = s.overview as SettingsOverview | null
  const st = o?.bot?.status
  const connected = o?.bridge?.state === 'connected'
  const why = presenceOf(s).why
  const offline =
    why === 'idle'
      ? _(
          'Offline: nobody was around, so it went offline by itself (“Automatic presence” is on). It comes back when someone joins, you send an instruction, or a reminder is due.',
        )
      : why === 'owner'
        ? _('Offline: you took it offline. It does not come back by itself when someone joins.')
        : _('Offline')
  return (
    <div className="card" data-live="">
      <h2>{_('{{name}} in the game', { name: bot.name })}</h2>
      <p className={connected ? '' : 'error'}>
        {!connected
          ? _('Not connected to the game; the buttons below cannot be used for now.')
          : st?.online
            ? _('Online at {{pos}} ({{dimension}})', { pos: pos(st.block ?? st.pos), dimension: dimName(st.dim) })
            : offline}
      </p>
      <div className="row">
        <ActButton disabled={!connected || st?.online === true} run={actions.spawn} ok={_('Brought it online')} after={() => void refresh()}>
          {_('Go online')}
        </ActButton>
        <ActButton disabled={!connected || !st?.online} run={actions.despawn} ok={_('Took it offline')} after={() => void refresh()}>
          {_('Go offline')}
        </ActButton>
        <GameToggle setting="invulnerable" label={_('Invulnerable')} on={st?.settings?.invulnerable === true} online={st?.online === true} />
        <GameToggle setting="hunger" label={_('Gets hungry')} on={st?.settings?.hunger === true} online={st?.online === true} />
      </div>
      <p className="error">
        {_(
          'Be careful with “Gets hungry” on: it can eat the food it carries, but it only eats when it is woken and sees its hunger is low; if nobody wakes it and it carries no food, it still starves once the hunger bar runs out. Keep it off unless you have a reason.',
        )}
      </p>
      <p className="hint">
        {_(
          "Your “Go online” and “Go offline” are remembered: when the brain reconnects to the game, it brings it in or not by your last choice. If it is kicked, it only comes back when you click “Go online” here. Going offline through “Automatic presence” below is different: it comes back by itself when someone arrives. By default it is invulnerable and does not lose hunger; with invulnerability off it can get hurt and die, drops items by the server's rules and respawns automatically.",
        )}
      </p>
    </div>
  )
}

/** Automatic presence: with nobody around and nothing on its hands, it goes offline after a while, and comes back when someone does. */
function PresenceForm({ bot }: { bot: BotConfig }) {
  const { _ } = useTranslation()
  const s = usePanel()
  const p = bot.presence ?? { idleOffline: false, idleMinutes: 5 }
  const [v, edit] = useDraft('bot-presence', { on: p.idleOffline === true, minutes: String(p.idleMinutes) })
  const [saving, save] = useSave('bot-presence', _('Saved; takes effect now'), true)
  const away = presenceOf(s).why === 'idle'
  return (
    <form className="card" onSubmit={(ev) => void save(ev, () => ({ presence: { idleOffline: v.on, idleMinutes: Number(v.minutes) } }))}>
      <h2>{_('Automatic presence')}</h2>
      <div className="row">
        <label className="check">
          <input id="bf-idle-on" type="checkbox" checked={v.on} onChange={(ev) => edit({ on: ev.currentTarget.checked })} />
          {` ${_('Go offline by itself when nobody is around and it has nothing to do')}`}
        </label>
        <span className="muted">{_('after')}</span>
        <input
          id="bf-idle-minutes"
          className="narrow"
          type="number"
          min={0.05}
          max={1440}
          step="any"
          value={v.minutes}
          onChange={(ev) => edit({ minutes: ev.currentTarget.value })}
          disabled={!v.on}
          aria-label={_('Minutes before going offline')}
          title={_('Decimals allowed, 0.05 to 1440')}
        />
        <span className="muted">{_('minutes (decimals allowed)')}</span>
      </div>
      <p className="hint">
        {_(
          'When on: once there have been no real players on the server (other bots do not count) and nothing on its hands (neither line thinking, nothing queued, no tasks or routines) for this many minutes, it goes offline by itself. When a real player joins, you send an instruction from the panel, or one of its reminders is due, it comes back by itself and handles that as usual. Clicking “Go offline” yourself is different: it stays offline even when someone arrives, until you click “Go online”.',
        )}
      </p>
      {away ? <p className="ok">{_('Now: nobody is around, and it has gone offline by itself.')}</p> : null}
      <div className="row">
        <button type="submit" className="primary" disabled={saving}>
          {_('Save')}
        </button>
      </div>
    </form>
  )
}

/** Its name, aliases, owners, and when it answers chat. */
function IdentityForm({ bot }: { bot: BotConfig }) {
  const { _ } = useTranslation()
  const [v, edit] = useDraft('bot-identity', {
    name: bot.name,
    aliases: bot.aliases.join(' '),
    owners: bot.owners.join(' '),
    mode: bot.wake.mode,
    windowSec: String(bot.wake.conversationWindowSec),
  })
  const [saving, save] = useSave('bot-identity', _('Saved; takes effect now'), true)
  return (
    <form
      className="card"
      onSubmit={(ev) =>
        void save(ev, () => ({
          name: v.name.trim(),
          aliases: v.aliases,
          owners: v.owners,
          wake: { mode: v.mode, conversationWindowSec: Number(v.windowSec) },
        }))
      }
    >
      <h2>{_('Identity and who it listens to')}</h2>
      <div className="fields">
        <Field
          label={_('Name (player name in the game)')}
          htmlFor="bf-name"
          hint={_('Renaming means a different player: the one with the old name stays in the game, so take it offline first.')}
        >
          <input id="bf-name" type="text" value={v.name} onChange={(ev) => edit({ name: ev.currentTarget.value })} maxLength={16} required />
        </Field>
        <Field label={_('Aliases')} htmlFor="bf-aliases" hint={_('Mentioning any of these in chat also counts as calling it.')}>
          <input
            id="bf-aliases"
            type="text"
            value={v.aliases}
            onChange={(ev) => edit({ aliases: ev.currentTarget.value })}
            placeholder={_('Separated by spaces, for example: alu lulu')}
          />
        </Field>
        <Field
          label={_('Owners')}
          htmlFor="bf-owners"
          hint={_("When not empty, only players on the list can give it orders; anyone else's words are only background to it.")}
        >
          <input
            id="bf-owners"
            type="text"
            value={v.owners}
            onChange={(ev) => edit({ owners: ev.currentTarget.value })}
            placeholder={_('Empty = anyone can give it work')}
          />
        </Field>
        <Field
          label={_('When it answers chat')}
          htmlFor="bf-mode"
          hint={_(
            '“When its name is called”: a public chat message wakes it only if it mentions its name or an alias; within the conversation window, follow-ups need no name. A message after the window without its name does not wake it and is only background (it sees it the next time it wakes; on the Chat page, the message notes why it did not wake). Whispers to it and messages from the panel always wake it.',
          )}
        >
          <select id="bf-mode" value={v.mode} onChange={(ev) => edit({ mode: ev.currentTarget.value })}>
            <option value="mention">{_('When its name is called, or someone just talked to it')}</option>
            <option value="all">{_('Every chat message (uses tokens)')}</option>
          </select>
        </Field>
        <Field
          label={_('Conversation window (seconds)')}
          htmlFor="bf-window"
          hint={_(
            "After someone's message wakes it, or after it speaks in that turn, that person can keep talking for this long without calling its name again; after that they must call it again.",
          )}
        >
          <input id="bf-window" type="number" min={0} max={3600} value={v.windowSec} onChange={(ev) => edit({ windowSec: ev.currentTarget.value })} />
        </Field>
      </div>
      <div className="row">
        <button type="submit" className="primary" disabled={saving}>
          {_('Save')}
        </button>
      </div>
    </form>
  )
}

/** The persona prompt (on two-line brains: how the talk line speaks). Empty on the brain means the default, shown filled in. */
function PersonaForm({ data, two }: { data: BotData; two: boolean }) {
  const { _ } = useTranslation()
  const usingDefault = data.bot.systemPrompt.trim() === ''
  const [v, edit] = useDraft('bot-persona', { text: usingDefault ? data.defaultPersona : data.bot.systemPrompt, restored: false })
  const [saving, save] = useSave('bot-persona', _('Saved; takes effect from the next turn'), false)
  return (
    <form className="card" onSubmit={(ev) => void save(ev, () => ({ systemPrompt: v.text }))}>
      <h2>{two ? _('How the talk line speaks') : _('Persona prompt')}</h2>
      <div className="row">
        <span className="muted">
          {v.restored
            ? _('Default prompt filled back in; it takes effect once saved')
            : usingDefault
              ? _('Using the default prompt')
              : _('Using a custom prompt')}
        </span>
        <span className="spacer" />
        <button type="button" className="small" onClick={() => edit({ text: data.defaultPersona, restored: true })}>
          {_('Restore default')}
        </button>
      </div>
      <textarea id="bf-persona" className="tall" value={v.text} onChange={(ev) => edit({ text: ev.currentTarget.value })} aria-label={_('Persona prompt')} />
      {/* The hints show {{name}} literally: with no value given, i18next leaves the placeholder as written */}
      <p className="hint">
        {two
          ? _(
              'Who it is, how it talks, its boundaries. The work line does not talk to players and has no use for this part. How to do each kind of job goes in “Knowledge → Manuals”. {{name}} in the prompt is replaced with its name.',
            )
          : _(
              'Write here only what applies at all times: who it is, how it talks, its boundaries. How to do each kind of job goes in “Knowledge → Manuals”, which it looks up when it does that kind of work. {{name}} in the prompt is replaced with its name; the manual index, name, aliases, owner list and memory are appended by the program, so leave them out.',
            )}
      </p>
      <div className="row">
        <button type="submit" className="primary" disabled={saving}>
          {_('Save')}
        </button>
      </div>
    </form>
  )
}

export function PlayerTab({ shown }: { shown: boolean }) {
  const { _ } = useTranslation()
  const s = usePanel()
  const data = botStore.use()
  useEffect(() => {
    if (shown) void loadBot()
  }, [shown])
  if (!data) return <p className="muted loading">{_('Loading…')}</p>
  const two = (s.status?.agents?.length ?? 0) > 1
  return (
    <div className="stack">
      <EnvironmentForm bot={data.bot} />
      <LiveCard bot={data.bot} />
      <PresenceForm bot={data.bot} />
      <IdentityForm bot={data.bot} />
      <LanguageCard bot={data.bot} />
      <PersonaForm data={data} two={two} />
    </div>
  )
}
