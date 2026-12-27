'use client'

// Settings → Models: which model each line (and the helpers) uses, and the providers (API type, address, key) with
// the models under each. A provider can hold several models, each with its own settings; which line uses which can
// be switched at any time.

import { useEffect, useState } from 'react'
import { ActButton, Badge, Empty, Field, Kv, Choices } from '@/components/ui'
import { type Translate, useTranslation } from '@/i18n'
import { api } from '@/lib/api'
import { actions, usePanel } from '@/lib/data'
import { dotted, num } from '@/lib/format'
import { AntigravityAccountBox } from './antigravity'
import { ChatGptAccountBox, PlanLine, chatgptStore } from './chatgpt'
import { ClaudeCodeAccountBox } from './claude-code'
import { ModelForm, ProviderForm, TestResultBox } from './model-forms'
import {
  type LineChoice,
  applyProviderState,
  editingStore,
  helperChoice,
  lineChoices,
  loadModels,
  modelLabel,
  providerStore,
  setTestResult,
  startEditing,
  switchLine,
  switchedText,
  testResults,
} from './models-state'
import type { Model, Provider, ProviderState, TestResult } from './types'

interface Choice {
  value: string
  text: string
}

/** A model's settings in one line. */
const modelSummary = (m: Model, _: Translate): string =>
  dotted([
    m.label && m.label !== m.name && m.name,
    m.vision && _('Sees pictures'),
    !!m.contextWindow && _('Context window {{tokens}}', { tokens: num(m.contextWindow) }),
    !!m.maxOutputTokens && _('Output limit {{tokens}}', { tokens: num(m.maxOutputTokens) }),
    m.temperature !== undefined && _('Temperature {{value}}', { value: m.temperature }),
    m.extraBody && _('Extra parameters {{keys}}', { keys: Object.keys(m.extraBody).join(_(', ')) }),
  ])

interface ModelSelectProps {
  line: LineChoice
  label: string
  hint?: string
  choices: Choice[]
  value: string
  /** The words of an option with no model, at the top; `emptyModel` says what choosing it uses (without it, choosing it does nothing). */
  empty?: string | undefined
  emptyModel?: string
}

/** The model of a line or the helpers: switching it applies from the next turn. While the switch is under way it shows the choice, disabled. */
function ModelSelect({ line, label, hint, choices, value, empty, emptyModel }: ModelSelectProps) {
  const [picked, setPicked] = useState<string | null>(null)
  const id = `line-model-${line.agent}`
  return (
    <Field label={label} htmlFor={id} hint={hint}>
      <select
        id={id}
        value={picked ?? value}
        disabled={picked !== null}
        onChange={async (ev) => {
          const select = ev.currentTarget
          const model = select.value ? (select.selectedOptions[0]?.textContent ?? '') : emptyModel
          if (model === undefined) return
          const [providerId = '', modelId = ''] = select.value.split('/')
          setPicked(select.value)
          await switchLine(line, providerId, modelId, model)
          setPicked(null)
        }}
      >
        {empty === undefined ? null : <option value="">{empty}</option>}
        <Choices of={choices.map((o) => [o.value, o.text])} />
      </select>
    </Field>
  )
}

function LineSelect({ line, label, choices }: { line: LineChoice; label: string; choices: Choice[] }) {
  const { _ } = useTranslation()
  const value = `${line.providerId}/${line.modelId}`
  const known = choices.some((o) => o.value === value)
  return <ModelSelect line={line} label={label} choices={choices} value={known ? value : ''} empty={known ? undefined : _('Not chosen yet')} />
}

/** The helpers' model: first "Same as the talk line" (not chosen separately), then every model. */
function HelperSelect({ helper, talk, choices }: { helper: LineChoice; talk: LineChoice | undefined; choices: Choice[] }) {
  const { _ } = useTranslation()
  const talkText = choices.find((o) => o.value === `${talk?.providerId}/${talk?.modelId}`)?.text
  return (
    <ModelSelect
      line={helper}
      label={_('Helpers')}
      hint={_(
        'The part of its mind the talk line sends off to think about one thing (looking things up, designing a building); up to 3 think at once. With “Same as the talk line” they follow whatever the talk line uses. A change applies from the next helper sent out.',
      )}
      choices={choices}
      value={helper.followsTalk ? '' : `${helper.providerId}/${helper.modelId}`}
      empty={talkText ? _('Same as the talk line (now {{model}})', { model: talkText }) : _('Same as the talk line')}
      emptyModel={_('the same model as the talk line')}
    />
  )
}

/** The card at the top: which model each line uses now, switched in place. */
function LinesCard({ lines, state }: { lines: LineChoice[]; state: ProviderState }) {
  const { _ } = useTranslation()
  const choices = state.providers.flatMap((p) => p.models.map((m) => ({ value: `${p.id}/${m.id}`, text: `${p.label} / ${modelLabel(m)}` })))
  const many = lines.length > 1
  const helper = helperChoice(state)
  // OpenAI asks for this line wherever its plan is in use: shown when a line or the helpers run on it
  const account = chatgptStore.use()
  const onPlan = [...lines, ...(helper && !helper.followsTalk ? [helper] : [])].some((line) => {
    const kind = state.providers.find((p) => p.id === line.providerId)?.kind
    return state.adapters.find((a) => a.kind === kind)?.account === 'chatgpt'
  })
  return (
    <div className="card">
      <h2>{many ? (helper ? _('Which model each line and the helpers use') : _('Which model each line uses')) : _('Which model it uses')}</h2>
      <p className="muted">
        {many
          ? _(
              'The talk line should answer fast and the work line should think deeply: pick a model for each, or the same one for both. A change applies from the next turn, with no restart. You can also switch on the cards in the status area.',
            )
          : _('A change applies from the next turn, with no restart. You can also switch on the cards in the status area.')}
      </p>
      {choices.length === 0 ? (
        <p className="error">{_('No models to choose from yet: add a provider and a model for it below. Until then it cannot think.')}</p>
      ) : (
        <div className="fields">
          {lines.map((line) => (
            <LineSelect key={line.agent} line={line} label={many ? line.label : _('Current model')} choices={choices} />
          ))}
          {helper ? <HelperSelect helper={helper} talk={lines.find((line) => line.agent === 'talk')} choices={choices} /> : null}
        </div>
      )}
      {onPlan ? (
        <p className="hint">
          <PlanLine usageUrl={account?.usageUrl ?? 'https://chatgpt.com/settings/usage'} />
        </p>
      ) : null}
    </div>
  )
}

/** A model under a provider: which lines use it, its settings, and what can be done with it. */
function ModelRow({ p, m, lines, state, busy }: { p: Provider; m: Model; lines: LineChoice[]; state: ProviderState; busy: boolean }) {
  const { _ } = useTranslation()
  const key = `${p.id}/${m.id}`
  const tested = testResults.use()[key]
  const users = lines.filter((line) => line.providerId === p.id && line.modelId === m.id)
  // The helpers count as using it only when chosen separately ("Same as the talk line" is marked on the talk line's)
  const helper = helperChoice(state)
  const helperUses = helper && !helper.followsTalk && helper.providerId === p.id && helper.modelId === m.id
  const what = `${p.label} / ${modelLabel(m)}`
  const summary = modelSummary(m, _)
  return (
    <li className="wrap flex-wrap">
      {users.map((line) => (
        <Badge key={line.agent} text={lines.length > 1 ? _('{{line}}: in use', { line: line.label }) : _('In use')} tone="ok" />
      ))}
      {helperUses ? <Badge text={_('Helpers: in use')} tone="ok" /> : null}
      <div className="grow">
        <span className="mono">{modelLabel(m)}</span>
        {summary ? <span className="muted">{`  ${summary}`}</span> : null}
      </div>
      {lines.map((line) => (
        <ActButton
          key={line.agent}
          className="small"
          disabled={users.includes(line)}
          run={() => actions.switchModel(line.agent, p.id, m.id) as Promise<ProviderState>}
          ok={switchedText(line, what)}
          after={(next) => {
            if (next) applyProviderState(next)
          }}
        >
          {lines.length > 1 ? _('{{line}}: use this', { line: line.label }) : _('Use this')}
        </ActButton>
      ))}
      <ActButton
        className="small"
        run={() => {
          setTestResult(key, 'testing')
          return api<TestResult>('POST', '/providers/test', { id: p.id, modelId: m.id })
        }}
        after={(res) => setTestResult(key, res)}
      >
        {_('Test')}
      </ActButton>
      <button type="button" className="small" disabled={busy} onClick={() => startEditing({ provider: p.id, model: m.id })}>
        {_('Edit')}
      </button>
      {/* A copy: the same model with another set of settings, to compare them */}
      <button
        type="button"
        className="small"
        disabled={busy}
        onClick={() => startEditing({ provider: p.id, model: 'new', from: { ...m, label: _('{{model}} (copy)', { model: modelLabel(m) }) } })}
      >
        {_('Copy')}
      </button>
      <ActButton
        className="small danger"
        run={() =>
          confirm(_('Delete the model “{{model}}” from “{{provider}}”?', { model: modelLabel(m), provider: p.label }))
            ? api<ProviderState>('DELETE', `/providers/${p.id}/models/${m.id}`, {})
            : undefined
        }
        ok={_('Deleted')}
        after={(next) => {
          if (!next) return
          setTestResult(key, undefined)
          applyProviderState(next)
        }}
      >
        {_('Delete')}
      </ActButton>
      <div className="field-wide">{tested === 'testing' ? <p className="muted">{_('Testing…')}</p> : tested ? <TestResultBox res={tested} /> : null}</div>
    </li>
  )
}

function ProviderCard({ p, lines, state, busy }: { p: Provider; lines: LineChoice[]; state: ProviderState; busy: boolean }) {
  const { _ } = useTranslation()
  const editing = editingStore.use()
  const adapter = state.adapters.find((a) => a.kind === p.kind)
  if (editing?.provider === p.id && editing.model === undefined) {
    return (
      <div className="card">
        <h2>{_('Edit provider: {{provider}}', { provider: p.label })}</h2>
        <ProviderForm provider={p} />
      </div>
    )
  }
  const adding = editing?.provider === p.id && editing.model === 'new'
  return (
    <div className="card">
      <div className="provider-head flex flex-wrap gap-2 items-center">
        <span className="name">{p.label}</span>
        <Badge text={adapter?.label ?? p.kind} />
        <span className="flex-1" />
        <button type="button" className="small" disabled={busy} onClick={() => startEditing({ provider: p.id })}>
          {_('Edit')}
        </button>
        <ActButton
          className="small danger"
          run={() => {
            const question =
              p.models.length === 1
                ? _('Delete the provider “{{provider}}”? Its API key and its 1 model are deleted with it.', { provider: p.label })
                : _('Delete the provider “{{provider}}”? Its API key and its {{count}} models are deleted with it.', {
                    provider: p.label,
                    count: p.models.length,
                  })
            return confirm(question) ? api<ProviderState>('DELETE', `/providers/${p.id}`, {}) : undefined
          }}
          ok={_('Deleted')}
          after={(next) => {
            if (next) applyProviderState(next)
          }}
        >
          {_('Delete')}
        </ActButton>
      </div>
      {adapter?.account === 'chatgpt' ? (
        <ChatGptAccountBox />
      ) : adapter?.account === 'antigravity' ? (
        <AntigravityAccountBox />
      ) : adapter?.account === 'claude-code' ? (
        <ClaudeCodeAccountBox />
      ) : adapter?.local === true ? (
        <Kv pairs={[[_('Sign-in'), <span key="v">{adapter.signIn}</span>]]} />
      ) : (
        <Kv
          pairs={[
            [
              _('Base URL'),
              <span key="v" className="mono">
                {p.baseUrl}
              </span>,
            ],
            [
              'API key',
              p.apiKeySet ? (
                <span key="v" className="mono">
                  {_('Set {{masked}}', { masked: p.apiKeyMasked })}
                </span>
              ) : (
                <span key="v" className="error">
                  {_('Not set')}
                </span>
              ),
            ],
          ]}
        />
      )}
      <div className="row mt-3.5 mb-0.5">
        <h3 className="flex-1">{_('Models ({{count}})', { count: p.models.length })}</h3>
        <button type="button" className="small" disabled={busy} onClick={() => startEditing({ provider: p.id, model: 'new' })}>
          {_('Add model')}
        </button>
      </div>
      {p.models.length === 0 && !adding ? (
        <p className="muted">{_('This provider has no models yet.')}</p>
      ) : (
        <ul className="plain">
          {p.models.map((m) =>
            editing?.provider === p.id && editing.model === m.id ? (
              <li key={m.id} className="block">
                <h3>{_('Edit model: {{model}}', { model: modelLabel(m) })}</h3>
                <ModelForm provider={p} model={m} isNew={false} />
              </li>
            ) : (
              <ModelRow key={m.id} p={p} m={m} lines={lines} state={state} busy={busy} />
            ),
          )}
        </ul>
      )}
      {adding ? (
        <div>
          <h3>{_('Add model')}</h3>
          <ModelForm provider={p} model={editing.from} isNew />
        </div>
      ) : null}
    </div>
  )
}

export function ModelsTab({ shown }: { shown: boolean }) {
  const { _ } = useTranslation()
  const s = usePanel()
  const { data: state, loaded } = providerStore.use()
  const editing = editingStore.use()
  useEffect(() => {
    if (shown) void loadModels()
  }, [shown])
  if (!loaded) return <p className="muted loading">{_('Loading…')}</p>
  const lines = lineChoices(s.status, state)
  const busy = editing !== null
  return (
    <div className="stack">
      <LinesCard lines={lines} state={state} />
      <div className="row">
        <div className="fill">
          <h2>{_('Model providers')}</h2>
          <p className="muted">
            {_('A provider (API address and key) can hold several models. Keys are write-only: once saved, only a mask is shown anywhere.')}
          </p>
        </div>
        <button type="button" className="primary" disabled={busy} onClick={() => startEditing({ provider: 'new' })}>
          {_('Add provider')}
        </button>
      </div>
      {editing?.provider === 'new' ? (
        <div className="card">
          <h2>{_('Add provider')}</h2>
          <ProviderForm provider={undefined} />
        </div>
      ) : null}
      {state.providers.length === 0 && editing?.provider !== 'new' ? (
        <div className="card">
          <Empty title={_('No model provider yet')} hint={_('Click “Add provider” and fill in the API address and key. Without one it cannot think.')} />
        </div>
      ) : null}
      {state.providers.map((p) => (
        <ProviderCard key={p.id} p={p} lines={lines} state={state} busy={busy} />
      ))}
    </div>
  )
}
