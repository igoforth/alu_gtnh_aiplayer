'use client'

// Settings → Game connection: the current connection to the body, and how to reach it (the bridge's port and token
// file). The host is fixed to what config.json or the environment says. A brain the game server started itself got
// all of it from there: it is shown, with nothing to set.

import { type SubmitEvent, useEffect } from 'react'
import { FormCard, InputField } from '@/components/form'
import { Kv } from '@/components/ui'
import { useTranslation } from '@/i18n'
import { act, api } from '@/lib/api'
import { refresh, usePanel } from '@/lib/data'
import { when } from '@/lib/format'
import { createStore } from '@/lib/store'
import { dropDraft, editing, useBusy, useDraft } from './forms'
import type { GameSettings, SettingsOverview } from './types'

const DRAFT = 'game-bridge'

/** GET /api/settings as last asked, kept for the panel's lifetime: coming back shows it while it is asked again. */
const gameStore = createStore<GameSettings | null>(null)

/** Asks again, unless the form has unsaved input (`force` asks anyway). */
async function loadGame(force = false): Promise<void> {
  if (editing(DRAFT) && !force) return
  const data = await act(() => api<GameSettings>('GET', '/settings'))
  if (data) gameStore.set(data)
}

function StatusCard({ data }: { data: GameSettings }) {
  const { _ } = useTranslation()
  const o = usePanel().overview as SettingsOverview | null
  const st = data.status
  const connected = st.state === 'connected'
  const stateText = connected
    ? _('Connected')
    : st.state === 'unconfigured'
      ? _('No token file configured yet, so not connecting')
      : st.state === 'connecting'
        ? _('Connecting')
        : _('Not connected; retrying automatically')
  const server = o?.server
  return (
    <div className="card">
      <h2>{_('Current connection')}</h2>
      <Kv
        pairs={[
          [
            _('State'),
            <span key="v" className={`state ${connected ? 'ok' : st.state === 'connecting' ? 'warn' : 'bad'}`}>
              {stateText}
            </span>,
          ],
          [
            _('Address'),
            <span key="v" className="mono">
              {st.address || '–'}
            </span>,
          ],
          connected && st.hello
            ? [
                _('Body version'),
                _('mod {{mod}} / MC {{mc}} / protocol {{protocol}}', {
                  mod: st.hello.modVersion ?? '?',
                  mc: st.hello.mcVersion ?? '?',
                  protocol: st.hello.protocol,
                }),
              ]
            : null,
          connected && st.connectedAt ? [_('Connected at'), when(st.connectedAt)] : null,
          !connected && st.lastError
            ? [
                _('Reason'),
                <span key="v" className="error">
                  {st.lastError}
                </span>,
              ]
            : null,
          server
            ? [
                _('Server'),
                [`TPS ${server.tps ?? '?'}`, server.isDay === false ? _('night') : _('day'), server.raining ? _('raining') : '']
                  .filter(Boolean)
                  .reduce((a, b) => _('{{earlier}}, {{next}}', { earlier: a, next: b })),
              ]
            : null,
          server
            ? [_('Players online'), (server.players ?? []).map((p) => (p.isBot ? _('{{name}} (bot)', { name: p.name }) : p.name)).join(_(', ')) || _('Nobody')]
            : null,
        ]}
      />
    </div>
  )
}

/** Says when the value in use comes from an environment variable, so a change here does nothing until it is removed. */
function OverrideNote({ on, name, value }: { on: boolean | undefined; name: string; value: string | number }) {
  const { _ } = useTranslation()
  if (!on) return null
  return (
    <p className="error">
      {_('The value in use comes from the environment variable {{name}}: {{value}}. A value changed here only takes effect once that variable is removed.', {
        name,
        value,
      })}
    </p>
  )
}

function BridgeForm({ data }: { data: GameSettings }) {
  const { _ } = useTranslation()
  const ov = data.overridden
  const eff = data.effective
  const form = useDraft(DRAFT, { port: String(data.bridge.port), tokenFile: data.bridge.tokenFile })
  const [v] = form
  const [saving, run] = useBusy()
  const submit = async (ev: SubmitEvent) => {
    ev.preventDefault()
    const saved = await run(
      () => api<GameSettings>('PUT', '/settings/bridge', { port: Number(v.port), tokenFile: v.tokenFile }),
      _('Saved; connecting with the new settings'),
    )
    if (!saved) return
    gameStore.set(saved)
    dropDraft(DRAFT)
    // Give it a moment to connect, then show how that went
    setTimeout(async () => {
      await refresh()
      if (!editing(DRAFT)) await loadGame(true)
    }, 1200)
  }
  return (
    <FormCard title={_('How to reach the game (bridge)')} busy={saving} submitLabel={_('Save and reconnect')} onSubmit={submit}>
      <div className="fields">
        <div>
          <InputField
            form={form}
            name="port"
            id="sf-port"
            label={_('Port')}
            hint={_(
              'The port the body (mod) listens on, set in config/aiplayer/aiplayer.json on the game server (bridgePort). The default on a production server is 25590.',
            )}
            type="number"
            min={1}
            max={65535}
            required
          />
          <OverrideNote on={ov.bridgePort} name="AIPLAYER_BRIDGE_PORT" value={eff.port} />
        </div>
        <div className="field-wide">
          <InputField
            form={form}
            name="tokenFile"
            id="sf-token-file"
            label={_('Token file path')}
            hint={_(
              'config/aiplayer/bridge-token.txt under the game server directory, created when the mod first starts. Use an absolute path; a relative path is relative to the brain/ directory. Leave it empty to not connect to the game.',
            )}
            placeholder={_('For example {{example}}', { example: '/srv/gtnh/config/aiplayer/bridge-token.txt' })}
            spellCheck={false}
          />
          <OverrideNote on={ov.bridgeTokenFile} name="AIPLAYER_BRIDGE_TOKEN_FILE" value={eff.tokenFile} />
          {ov.bridgeToken ? (
            <p className="error">{_('The token currently comes straight from the environment variable AIPLAYER_BRIDGE_TOKEN; the token file is not used.')}</p>
          ) : null}
        </div>
      </div>
      <p className="hint">{_('The host it connects to is {{host}}; it can only be changed in config.json or an environment variable.', { host: eff.host })}</p>
    </FormCard>
  )
}

/** A brain the game server started: the port and the token came from it, and change with it. */
function ManagedCard({ data }: { data: GameSettings }) {
  const { _ } = useTranslation()
  return (
    <div className="card">
      <h2>{_('How to reach the game (bridge)')}</h2>
      <Kv
        pairs={[
          [_('Set up by'), _('Managed by the game server')],
          [
            _('Address'),
            <span key="v" className="mono">
              {data.effective.host}:{data.effective.port}
            </span>,
          ],
        ]}
      />
      <p className="hint">
        {_(
          'The game server started this brain and gave it the address and the token, anew at each start. There is nothing to set here: the port is bridgePort in the game server’s config/aiplayer/aiplayer.json.',
        )}
      </p>
    </div>
  )
}

export function GameTab({ shown }: { shown: boolean }) {
  const { _ } = useTranslation()
  const data = gameStore.use()
  useEffect(() => {
    if (shown) void loadGame()
  }, [shown])
  if (!data) return <p className="muted loading">{_('Loading…')}</p>
  return (
    <div className="stack">
      <StatusCard data={data} />
      {data.managed ? <ManagedCard data={data} /> : <BridgeForm data={data} />}
    </div>
  )
}
