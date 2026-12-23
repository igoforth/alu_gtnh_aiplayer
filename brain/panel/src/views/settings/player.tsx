'use client'

// Settings → Player: this world (its name and the rules here); this server (the time zone of its clock); it in the
// game (online or offline, invulnerable, gets hungry); automatic presence; its name, skin, aliases, owners and when it
// answers chat; the languages; the persona prompt.

import { type SubmitEvent, useEffect, useState } from 'react'
import { ActButton, Field } from '@/components/ui'
import { type Translate, useTranslation } from '@/i18n'
import { act, api } from '@/lib/api'
import { actions, envTone, presenceOf, refresh, usePanel } from '@/lib/data'
import { dimName, pos } from '@/lib/game'
import { toast } from '@/lib/toast'
import { botStore, loadBot, saveBot } from './bot'
import { dropDraft, useBusy, useDraft } from './forms'
import { LanguageCard } from './language'
import { ServerCard } from './server'
import type { WorldRef } from '@/lib/types'
import type { BotConfig, BotData, ProfileOutcome, SettingsOverview } from './types'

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

/**
 * This world: its name (at the top of the status area and on the browser tab) and the rules the owner writes for it
 * (both lines read them every turn). They are kept with the world the game server has loaded; while the owner gave no
 * name, the save's name stands in.
 */
function EnvironmentForm({ bot, world }: { bot: BotConfig; world: WorldRef | null }) {
  const { _ } = useTranslation()
  const env = bot.environment ?? { name: '', rules: '' }
  const [v, edit] = useDraft('bot-environment', { name: env.name, rules: env.rules })
  const [saving, save] = useSave('bot-environment', _('Saved; it sees the new version from the next turn'), true)
  const shownName = v.name.trim() || (world?.name?.trim() ?? '')
  const tone = envTone(shownName)
  return (
    <form className="card" onSubmit={(ev) => void save(ev, () => ({ environment: { name: v.name, rules: v.rules } }))}>
      <h2>{_('This world')}</h2>
      {world ? (
        <p className="hint">
          {world.name
            ? _('Loaded now: {{save}} ({{id}})', { save: world.name, id: world.id.slice(0, 8) })
            : _('Loaded now: the world {{id}}', { id: world.id.slice(0, 8) })}
        </p>
      ) : null}
      <p className="muted">
        {world
          ? _(
              'The world the game server has loaded. Each world has its own name and rules: they are kept when the server loads another world, and are back when it returns to this one.',
            )
          : _("The game's mod does not say which world it has loaded, so one name and one set of rules are kept for the whole server.")}
      </p>
      <p className="muted">
        {_(
          'With two panels open at once (say one for a test world and one for production), the name is how you tell them apart: it shows at the top left and on the browser tab; a name with “prod” in it is red, one with “test” in it is green.',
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
            placeholder={world?.name?.trim() || _('For example: Test world, Production world')}
          />
          <p className="hint">
            {_('At the top left it will look like this: ')}
            <span className={`env-band ${tone}`}>{tone === 'none' ? _('No name yet') : shownName}</span>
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
            placeholder={_('For example: This is the test world. Use materials freely; taking things apart to try them is fine.')}
          />
          <p className="hint">
            {_(
              "Written for it: the text goes word for word into both lines' prompt every turn (before “Your memory”), marked as settings you wrote for this world, not something it noted down. It belongs to this world: another world has its own rules, and the squad's bots all read the same. Up to 4000 characters.",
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

/**
 * What a new name or skin came to in the game, as sentences, and whether one of them needs the owner's attention:
 * the old player left behind, a skin the game keeps, a rejoin that failed.
 */
function profileNotes(game: ProfileOutcome, _: Translate): { lines: string[]; warn: boolean } {
  const lines: string[] = []
  let warn = false
  const renamed = game.renamed
  const skin = game.skin
  if (game.state === 'applied' && game.rejoinError) {
    return {
      lines: [_('It changed in the game, but could not log back in ({{error}}). Bring it online with “Go online” above.', { error: game.rejoinError })],
      warn: true,
    }
  }
  if (renamed) {
    if (game.state === 'applied') {
      lines.push(
        game.online
          ? _('It rejoined the game as {{name}}: the same player, with the same inventory, position and homes.', renamed)
          : _('It is called {{name}} in the game now, the same player; it comes online under that name.', renamed),
      )
    } else if (game.state === 'not_in_game') {
      lines.push(_('It is not in the game yet; it comes online as {{name}}.', renamed))
    } else {
      warn = true
      lines.push(
        game.state === 'old_body'
          ? _("The game's mod is too old to rename a player: the player named {{was}} stays in the game, and {{name}} comes online as a new player.", renamed)
          : _(
              'The game is not connected, so it was not renamed there: if a player named {{was}} is in the game, it stays, and {{name}} comes online as a new player.',
              renamed,
            ),
      )
    }
  }
  if (skin !== undefined) {
    const now = game.state === 'applied' && game.online === true
    if (skin === null && game.state === 'old_body') {
      warn = true
      lines.push(_("The game's mod is too old to take a skin off: it keeps the one it has until the mod is updated."))
    } else if (skin === null && game.state === 'disconnected') {
      warn = true
      lines.push(_('The game is not connected: the skin it has there stays until you change it again while connected.'))
    } else if (skin === null) {
      lines.push(now ? _('It wears the default skin now.') : _('It wears the default skin from the next time it comes online.'))
    } else {
      lines.push(
        now
          ? _('It wears the skin of {{account}} now.', { account: skin })
          : _('It wears the skin of {{account}} from the next time it comes online.', { account: skin }),
      )
    }
  }
  return { lines, warn }
}

/** Its name, skin, aliases, owners, and when it answers chat. */
function IdentityForm({ bot }: { bot: BotConfig }) {
  const { _ } = useTranslation()
  const wearing = bot.skin?.account ?? ''
  const [v, edit] = useDraft('bot-identity', {
    name: bot.name,
    skin: wearing,
    aliases: bot.aliases.join(' '),
    owners: bot.owners.join(' '),
    mode: bot.wake.mode,
    windowSec: String(bot.wake.conversationWindowSec),
  })
  const [saving, run] = useBusy()
  // What the last save that changed the name or skin came to in the game, when it needs the owner's attention
  const [notice, setNotice] = useState<string[]>([])
  const save = async (ev: SubmitEvent) => {
    ev.preventDefault()
    const skin = v.skin.trim()
    const saved = await run(() =>
      saveBot({
        name: v.name.trim(),
        // Only a different account is looked up again: the one it wears stays as it was taken
        ...(skin.toLowerCase() !== wearing.toLowerCase() ? { skin } : {}),
        aliases: v.aliases,
        owners: v.owners,
        wake: { mode: v.mode, conversationWindowSec: Number(v.windowSec) },
      }),
    )
    if (!saved) return
    const { game, ...data } = saved
    botStore.set(data)
    dropDraft('bot-identity')
    const notes = game ? profileNotes(game, _) : { lines: [], warn: false }
    setNotice(notes.warn ? notes.lines : [])
    toast(notes.warn || notes.lines.length === 0 ? _('Saved; takes effect now') : notes.lines.join(' '))
    await refresh()
  }
  return (
    <form className="card" onSubmit={(ev) => void save(ev)}>
      <h2>{_('Identity and who it listens to')}</h2>
      <div className="fields">
        <Field
          label={_('Name (player name in the game)')}
          htmlFor="bf-name"
          hint={_(
            'Renaming keeps the same player: the same inventory, position and homes. If it is online, it logs out and straight back in under the new name, and what it was doing is interrupted.',
          )}
        >
          <input id="bf-name" type="text" value={v.name} onChange={(ev) => edit({ name: ev.currentTarget.value })} maxLength={16} required />
        </Field>
        <Field
          label={_('Skin')}
          htmlFor="bf-skin"
          hint={
            wearing
              ? _(
                  'Now: the skin of {{account}}, as it was when you set it. Empty the field for the default skin; changing it while it is online makes it rejoin the game.',
                  {
                    account: wearing,
                  },
                )
              : _(
                  'Now: the default skin. Enter the name of a Minecraft account to wear the skin that account has now; changing it while it is online makes it rejoin the game.',
                )
          }
        >
          <input
            id="bf-skin"
            type="text"
            value={v.skin}
            onChange={(ev) => edit({ skin: ev.currentTarget.value })}
            maxLength={16}
            placeholder={_('For example: Notch')}
          />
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
            '“When its name is called”: a public chat message wakes it only if it mentions its name or an alias, or comes from someone whose reply it asked to hear (when it asks a question, it can listen for that person’s answer). Any other message is only background (it sees it the next time it wakes; on the Chat page, the message notes why it did not wake). Whispers to it and messages from the panel always wake it.',
          )}
        >
          <select id="bf-mode" value={v.mode} onChange={(ev) => edit({ mode: ev.currentTarget.value })}>
            <option value="mention">{_('When its name is called, or it is listening for a reply')}</option>
            <option value="all">{_('Every chat message (uses tokens)')}</option>
          </select>
        </Field>
        <Field
          label={_('Listen for a reply (seconds)')}
          htmlFor="bf-window"
          hint={_(
            'When it asks someone a question, it can listen for their reply: for this long, or until it has answered that reply, what they say wakes it without its name. 0: it never listens, and only its name wakes it.',
          )}
        >
          <input id="bf-window" type="number" min={0} max={3600} value={v.windowSec} onChange={(ev) => edit({ windowSec: ev.currentTarget.value })} />
        </Field>
      </div>
      {notice.map((line) => (
        <p key={line} className="warn">
          {line}
        </p>
      ))}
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

/** What a member of a squad mainly does there: its prompt shows it every turn. */
function JobForm({ bot }: { bot: BotConfig }) {
  const { _ } = useTranslation()
  const [v, edit] = useDraft('bot-job', { job: bot.job ?? '' })
  const [saving, save] = useSave('bot-job', _('Saved; takes effect from the next turn'), false)
  return (
    <form className="card" onSubmit={(ev) => void save(ev, () => ({ job: v.job }))}>
      <h2>{_('Job in the squad')}</h2>
      <textarea id="bf-job" maxLength={600} value={v.job} onChange={(ev) => edit({ job: ev.currentTarget.value })} aria-label={_('Job in the squad')} />
      <p className="hint">
        {_(
          'What it mainly does in the squad, in a sentence or two: it reads this every turn, next to what the leader asks of it. Empty: no job of its own. What the leader sets when it starts this member replaces it.',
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
      <EnvironmentForm bot={data.bot} world={data.world ?? null} />
      {data.server ? <ServerCard name={data.bot.name} server={data.server} /> : null}
      <LiveCard bot={data.bot} />
      <PresenceForm bot={data.bot} />
      <IdentityForm bot={data.bot} />
      <LanguageCard bot={data.bot} />
      {data.squadRole === 'member' ? <JobForm bot={data.bot} /> : null}
      <PersonaForm data={data} two={two} />
    </div>
  )
}
