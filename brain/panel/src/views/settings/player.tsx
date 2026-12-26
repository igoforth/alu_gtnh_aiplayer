'use client'

// Settings → Player: this world (its name and the rules here); this server (the time zone of its clock); it in the
// game (online or offline, invulnerable, gets hungry); automatic presence; its name, skin, aliases, owners and when it
// answers chat; the languages; the persona prompt.

import { type SubmitEvent, useEffect, useState } from 'react'
import { Fields, FormCard } from '@/components/form'
import { ActButton } from '@/components/ui'
import { type Translate, useTranslation } from '@/i18n'
import { act, api } from '@/lib/api'
import { actions, envTone, presenceOf, refresh, usePanel } from '@/lib/data'
import { dimName, pos } from '@/lib/game'
import { toast } from '@/lib/toast'
import { botStore, loadBot, saveBot, useBotForm } from './bot'
import { dropDraft, useBusy, useDraft } from './forms'
import { LanguageCard } from './language'
import { ServerCard } from './server'
import type { WorldRef } from '@/lib/types'
import type { BotConfig, BotData, ProfileOutcome, SettingsOverview } from './types'

/**
 * This world: its name (at the top of the status area and on the browser tab) and the rules the owner writes for it
 * (both lines read them every turn). They are kept with the world the game server has loaded; while the owner gave no
 * name, the save's name stands in.
 */
function EnvironmentForm({ bot, world }: { bot: BotConfig; world: WorldRef | null }) {
  const { _ } = useTranslation()
  const env = bot.environment ?? { name: '', rules: '' }
  const { form, v, saving, save } = useBotForm(
    'bot-environment',
    { name: env.name, rules: env.rules },
    _('Saved; it sees the new version from the next turn'),
    true,
  )
  const shownName = v.name.trim() || (world?.name?.trim() ?? '')
  const tone = envTone(shownName)
  return (
    <FormCard title={_('This world')} busy={saving} onSubmit={(ev) => save(ev, { environment: { name: v.name, rules: v.rules } })}>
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
      <Fields
        form={form}
        fields={[
          {
            name: 'name',
            id: 'bf-env-name',
            label: _('Name'),
            hint: (
              <>
                {_('At the top left it will look like this: ')}
                <span className={`env-band ${tone}`}>{tone === 'none' ? _('No name yet') : shownName}</span>
              </>
            ),
            maxLength: 40,
            placeholder: world?.name?.trim() || _('For example: Test world, Production world'),
          },
          {
            control: 'textarea',
            name: 'rules',
            id: 'bf-env-rules',
            label: _('House rules'),
            hint: _(
              "Written for it: the text goes word for word into both lines' prompt every turn (before “Your memory”), marked as settings you wrote for this world, not something it noted down. It belongs to this world: another world has its own rules, and the squad's bots all read the same. Up to 4000 characters.",
            ),
            wide: true,
            rows: 4,
            maxLength: 4000,
            placeholder: _('For example: This is the test world. Use materials freely; taking things apart to try them is fine.'),
          },
        ]}
      />
    </FormCard>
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
        <GameToggle setting="defends" label={_('Defends itself')} on={st?.settings?.defends !== false} online={st?.online === true} />
      </div>
      <p className="hint">
        {_(
          '“Defends itself” matters once “Invulnerable” is off: when a creature comes after it, it fights the ones it can beat and gets away from the ones it cannot, and its task waits meanwhile. Off, it does nothing about them unless it is told to attack.',
        )}
      </p>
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
  const { v, edit, saving, save } = useBotForm(
    'bot-presence',
    { on: p.idleOffline === true, minutes: String(p.idleMinutes) },
    _('Saved; takes effect now'),
    true,
  )
  const away = presenceOf(s).why === 'idle'
  return (
    <FormCard title={_('Automatic presence')} busy={saving} onSubmit={(ev) => save(ev, { presence: { idleOffline: v.on, idleMinutes: Number(v.minutes) } })}>
      <div className="row">
        <label className="check">
          <input id="bf-idle-on" type="checkbox" checked={v.on} onChange={(ev) => edit({ on: ev.currentTarget.checked })} />
          {` ${_('Go offline by itself when nobody is around and it has nothing to do')}`}
        </label>
        <span className="muted">{_('after')}</span>
        <input
          id="bf-idle-minutes"
          className="w-24"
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
    </FormCard>
  )
}

/**
 * What a new name or skin came to in the game, as sentences, and whether one of them needs the owner's attention:
 * the old player left behind, a skin the game keeps, a rejoin that failed.
 */
function profileNotes(game: ProfileOutcome, _: Translate): { lines: string[]; warn: boolean } {
  const { state, online, rejoinError, renamed, skin } = game
  if (state === 'applied' && rejoinError) {
    return {
      lines: [_('It changed in the game, but could not log back in ({{error}}). Bring it online with “Go online” above.', { error: rejoinError })],
      warn: true,
    }
  }
  const unchanged = state === 'old_body' || state === 'disconnected'
  const now = state === 'applied' && online === true
  const lines: string[] = []
  if (renamed) {
    const said: Record<ProfileOutcome['state'], string> = {
      applied: online
        ? _('It rejoined the game as {{name}}: the same player, with the same inventory, position and homes.', renamed)
        : _('It is called {{name}} in the game now, the same player; it comes online under that name.', renamed),
      not_in_game: _('It is not in the game yet; it comes online as {{name}}.', renamed),
      old_body: _(
        "The game's mod is too old to rename a player: the player named {{was}} stays in the game, and {{name}} comes online as a new player.",
        renamed,
      ),
      disconnected: _(
        'The game is not connected, so it was not renamed there: if a player named {{was}} is in the game, it stays, and {{name}} comes online as a new player.',
        renamed,
      ),
    }
    lines.push(said[state])
  }
  if (skin === null) {
    const kept = {
      old_body: _("The game's mod is too old to take a skin off: it keeps the one it has until the mod is updated."),
      disconnected: _('The game is not connected: the skin it has there stays until you change it again while connected.'),
    }
    lines.push(unchanged ? kept[state] : now ? _('It wears the default skin now.') : _('It wears the default skin from the next time it comes online.'))
  } else if (skin !== undefined) {
    lines.push(
      now
        ? _('It wears the skin of {{account}} now.', { account: skin })
        : _('It wears the skin of {{account}} from the next time it comes online.', { account: skin }),
    )
  }
  return { lines, warn: unchanged && (Boolean(renamed) || skin === null) }
}

/** Its name, skin, aliases, owners, and when it answers chat. */
function IdentityForm({ bot }: { bot: BotConfig }) {
  const { _ } = useTranslation()
  const wearing = bot.skin?.account ?? ''
  const form = useDraft('bot-identity', {
    name: bot.name,
    skin: wearing,
    aliases: bot.aliases.join(' '),
    owners: bot.owners.join(' '),
    mode: bot.wake.mode,
    windowSec: String(bot.wake.conversationWindowSec),
  })
  const [v] = form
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
    <FormCard title={_('Identity and who it listens to')} busy={saving} onSubmit={save}>
      <Fields
        form={form}
        ids="bf-"
        fields={[
          {
            name: 'name',
            label: _('Name (player name in the game)'),
            hint: _(
              'Renaming keeps the same player: the same inventory, position and homes. If it is online, it logs out and straight back in under the new name, and what it was doing is interrupted.',
            ),
            maxLength: 16,
            required: true,
          },
          {
            name: 'skin',
            label: _('Skin'),
            hint: wearing
              ? _(
                  'Now: the skin of {{account}}, as it was when you set it. Empty the field for the default skin; changing it while it is online makes it rejoin the game.',
                  {
                    account: wearing,
                  },
                )
              : _(
                  'Now: the default skin. Enter the name of a Minecraft account to wear the skin that account has now; changing it while it is online makes it rejoin the game.',
                ),
            maxLength: 16,
            placeholder: _('For example: Notch'),
          },
          {
            name: 'aliases',
            label: _('Aliases'),
            hint: _('Mentioning any of these in chat also counts as calling it.'),
            placeholder: _('Separated by spaces, for example: alu lulu'),
          },
          {
            name: 'owners',
            label: _('Owners'),
            hint: _("When not empty, only players on the list can give it orders; anyone else's words are only background to it."),
            placeholder: _('Empty = anyone can give it work'),
          },
          {
            control: 'select',
            name: 'mode',
            label: _('When it answers chat'),
            hint: _(
              '“When its name is called”: a public chat message wakes it only if it mentions its name or an alias, or comes from someone whose reply it asked to hear (when it asks a question, it can listen for that person’s answer). Any other message is only background (it sees it the next time it wakes; on the Chat page, the message notes why it did not wake). Whispers to it and messages from the panel always wake it.',
            ),
            children: (
              <>
                <option value="mention">{_('When its name is called, or it is listening for a reply')}</option>
                <option value="all">{_('Every chat message (uses tokens)')}</option>
              </>
            ),
          },
          {
            name: 'windowSec',
            id: 'bf-window',
            label: _('Listen for a reply (seconds)'),
            hint: _(
              'When it asks someone a question, it can listen for their reply: for this long, or until it has answered that reply, what they say wakes it without its name. 0: it never listens, and only its name wakes it.',
            ),
            type: 'number',
            min: 0,
            max: 3600,
          },
        ]}
      />
      {notice.map((line) => (
        <p key={line} className="warn">
          {line}
        </p>
      ))}
    </FormCard>
  )
}

/** The persona prompt (on two-line brains: how the talk line speaks). Empty on the brain means the default, shown filled in. */
function PersonaForm({ data, two }: { data: BotData; two: boolean }) {
  const { _ } = useTranslation()
  const usingDefault = data.bot.systemPrompt.trim() === ''
  const { v, edit, saving, save } = useBotForm(
    'bot-persona',
    { text: usingDefault ? data.defaultPersona : data.bot.systemPrompt, restored: false },
    _('Saved; takes effect from the next turn'),
  )
  return (
    <FormCard title={two ? _('How the talk line speaks') : _('Persona prompt')} busy={saving} onSubmit={(ev) => save(ev, { systemPrompt: v.text })}>
      <div className="row">
        <span className="muted">
          {v.restored
            ? _('Default prompt filled back in; it takes effect once saved')
            : usingDefault
              ? _('Using the default prompt')
              : _('Using a custom prompt')}
        </span>
        <span className="flex-1" />
        <button type="button" className="small" onClick={() => edit({ text: data.defaultPersona, restored: true })}>
          {_('Restore default')}
        </button>
      </div>
      <textarea
        id="bf-persona"
        className="min-h-85"
        value={v.text}
        onChange={(ev) => edit({ text: ev.currentTarget.value })}
        aria-label={_('Persona prompt')}
      />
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
    </FormCard>
  )
}

/** What a member of a squad mainly does there: its prompt shows it every turn. */
function JobForm({ bot }: { bot: BotConfig }) {
  const { _ } = useTranslation()
  const { v, edit, saving, save } = useBotForm('bot-job', { job: bot.job ?? '' }, _('Saved; takes effect from the next turn'))
  return (
    <FormCard title={_('Job in the squad')} busy={saving} onSubmit={(ev) => save(ev, { job: v.job })}>
      <textarea id="bf-job" maxLength={600} value={v.job} onChange={(ev) => edit({ job: ev.currentTarget.value })} aria-label={_('Job in the squad')} />
      <p className="hint">
        {_(
          'What it mainly does in the squad, in a sentence or two: it reads this every turn, next to what the leader asks of it. Empty: no job of its own. What the leader sets when it starts this member replaces it.',
        )}
      </p>
    </FormCard>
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
