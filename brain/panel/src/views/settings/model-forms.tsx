'use client'

// The Models tab's forms: a provider (API type, address, key: one per provider) and a model under it (its name and
// the settings that go with it). Keys are write-only: the key field starts empty, its placeholder shows the mask the
// brain sends, and an empty key on save means "keep the one saved".

import { type SubmitEvent, useState } from 'react'
import { Field } from '@/components/ui'
import { useTranslation } from '@/i18n'
import { api } from '@/lib/api'
import { FORM_DRAFT, applyProviderState, errorKind, parseJsonField, providerStore, startEditing } from './models-state'
import { useBusy, useDraft } from './forms'
import type { Adapter, AdapterOption, Model, Options, Provider, ProviderState, RemoteModels, TestResult } from './types'

type OptionValues = Record<string, boolean | string>

/** The adapter's switches that go with `scope`, as the form starts them: the saved value, else the default. */
function initialOptions(adapter: Adapter | undefined, scope: 'provider' | 'model', current: Options | undefined): OptionValues {
  const out: OptionValues = {}
  for (const opt of optionsIn(adapter, scope)) {
    const value = current && opt.key in current ? current[opt.key] : opt.default
    // What the control shows: a checkbox is on only for true; a list shows its first entry for a value it does not have
    out[opt.key] = opt.type === 'boolean' ? value === true : typeof value === 'string' && opt.values?.includes(value) ? value : (opt.values?.[0] ?? '')
  }
  return out
}

const optionsIn = (adapter: Adapter | undefined, scope: 'provider' | 'model'): AdapterOption[] =>
  (adapter?.options ?? []).filter((opt) => (opt.scope ?? 'model') === scope)

/** The adapter's switches drawn as form fields. */
function OptionFields({
  adapter,
  scope,
  values,
  onChange,
}: {
  adapter: Adapter | undefined
  scope: 'provider' | 'model'
  values: OptionValues
  onChange: (values: OptionValues) => void
}) {
  return (
    <div className="fields field-wide">
      {optionsIn(adapter, scope).map((opt) =>
        opt.type === 'boolean' ? (
          <div key={opt.key}>
            <label className="check">
              <input type="checkbox" checked={values[opt.key] === true} onChange={(ev) => onChange({ ...values, [opt.key]: ev.currentTarget.checked })} />
              {` ${opt.key}`}
            </label>
            <p className="hint">{opt.description}</p>
          </div>
        ) : (
          <div key={opt.key}>
            <label>{opt.key}</label>
            <select value={String(values[opt.key] ?? '')} onChange={(ev) => onChange({ ...values, [opt.key]: ev.currentTarget.value })}>
              {(opt.values ?? []).map((v) => (
                <option key={v} value={v}>
                  {v}
                </option>
              ))}
            </select>
            <p className="hint">{opt.description}</p>
          </div>
        ),
      )}
    </div>
  )
}

const IMAGE_ERROR_RE = /image|vision|picture|media_type|multimodal/i
const NON_IMAGE_PARAM_ERROR_RE =
  /extra inputs are not permitted|unknown field|unrecognized|reasoning_effort|output_config|cache_control|budget_tokens|max_tokens|max_completion_tokens|temperature|top_p|top_k|\bthinking\b|signature|anthropic-beta/i

/** Whether a failed connection test should suggest unticking "This model can see pictures". */
function isPictureHintRelevant(res: TestResult): boolean {
  if (!res.withPicture || res.error?.kind !== 'bad_request') return false
  const msg = res.error.message ?? ''
  return IMAGE_ERROR_RE.test(msg) || !NON_IMAGE_PARAM_ERROR_RE.test(msg)
}

/** What a connection test found, in one sentence. */
export function TestResultBox({ res }: { res: TestResult }) {
  const { _ } = useTranslation()
  if (res.ok) {
    const vars = { seconds: ((res.durationMs ?? 0) / 1000).toFixed(1), model: res.model, reply: res.reply }
    return (
      <div className="test-result ok">
        {res.withPicture
          ? _('Connection works: {{seconds}} s, model {{model}}, reply “{{reply}}”. The request carried a small picture, and the API accepted it', vars)
          : _('Connection works: {{seconds}} s, model {{model}}, reply “{{reply}}”', vars)}
      </div>
    )
  }
  const vars = { why: errorKind(res.error), message: res.error?.message }
  return (
    <div className="test-result bad">
      {isPictureHintRelevant(res)
        ? _(
            'Connection failed ({{why}}): {{message}}. This request carried a small picture (the model is marked as able to see pictures): if it does not actually accept pictures, untick “This model can see pictures” and try again',
            vars,
          )
        : _('Connection failed ({{why}}): {{message}}', vars)}
    </div>
  )
}

/**
 * The model name, with "Fetch from the API": what the API lists can then be picked in the box; when it cannot be
 * fetched the note says why, and the name can still be typed. `providerDraft()` says which provider to ask: { id }
 * for a saved one, the whole draft for one being filled in (it throws when the draft is not valid).
 */
function ModelNameField({
  id,
  value,
  onChange,
  required,
  providerDraft,
}: {
  id: string
  value: string
  onChange: (value: string) => void
  required?: boolean
  providerDraft: () => unknown
}) {
  const { _ } = useTranslation()
  const [fetched, setFetched] = useState<{ id: string; label?: string }[]>([])
  const [note, setNote] = useState<{ text: string; bad: boolean } | null>(null)
  const [busy, run] = useBusy()
  const fetchModels = async () => {
    setNote({ text: _('Asking the API which models it has…'), bad: false })
    let draft: unknown
    try {
      draft = providerDraft()
    } catch (e) {
      setNote({ text: e instanceof Error ? e.message : String(e), bad: true })
      return
    }
    const res = await run(() => api<RemoteModels>('POST', '/providers/remote-models', draft))
    if (!res) {
      setNote(null)
    } else if (res.ok) {
      const models = res.models ?? []
      setFetched(models)
      setNote({
        text:
          models.length === 0
            ? _('The API returned an empty list; type the name in by hand.')
            : models.length === 1
              ? _('The API lists 1 model: click the box to pick it, or type a few letters to filter.')
              : _('The API lists {{count}} models: click the box to pick one, or type a few letters to filter.', { count: models.length }),
        bad: false,
      })
    } else {
      setNote({
        text: _('Could not fetch them ({{why}}): {{message}}. You can type the model name by hand.', {
          why: errorKind(res.error),
          message: res.error?.message,
        }),
        bad: true,
      })
    }
  }
  return (
    <div>
      <label htmlFor={id}>{_('Model name')}</label>
      <div className="row nowrap">
        <div className="fill">
          <input
            id={id}
            type="text"
            value={value}
            onChange={(ev) => onChange(ev.currentTarget.value)}
            placeholder={_("Model name, as in the provider's docs, or fetched from the API")}
            spellCheck={false}
            autoComplete="off"
            list={`${id}-list`}
            required={required}
          />
        </div>
        <button type="button" className="small" disabled={busy} onClick={() => void fetchModels()}>
          {_('Fetch from the API')}
        </button>
      </div>
      <datalist id={`${id}-list`}>
        {fetched.map((m) => (
          <option key={m.id} value={m.id} label={m.label ?? ''} />
        ))}
      </datalist>
      <p className={note?.bad ? 'error' : 'hint'}>{note?.text ?? _('The model name sent to the API.')}</p>
    </div>
  )
}

interface ProviderValues {
  kind: string
  label: string
  baseUrl: string
  apiKey: string
  headers: string
  options: OptionValues
  /** The first model's name, filled in with a new provider (may stay empty). */
  model: string
}

/** A provider's form: what each provider has once (API type, address, key). A new one can bring its first model along. */
export function ProviderForm({ provider }: { provider: Provider | undefined }) {
  const { _ } = useTranslation()
  const { adapters } = providerStore.use().data
  const isNew = !provider
  const p = provider ?? { kind: adapters[0]?.kind ?? '', label: '', baseUrl: '', options: {} as Options }
  const adapterOf = (kind: string) => adapters.find((a) => a.kind === kind)
  const [v, edit] = useDraft<ProviderValues>(FORM_DRAFT, {
    kind: p.kind,
    label: p.label ?? '',
    baseUrl: p.baseUrl ?? '',
    apiKey: '',
    headers: provider?.extraHeaders ? JSON.stringify(provider.extraHeaders, null, 2) : '',
    options: initialOptions(adapterOf(p.kind), 'provider', p.options),
    model: '',
  })
  const [saving, run] = useBusy()
  const adapter = adapterOf(v.kind)
  // A local API (Claude Code, ChatGPT) has no address or key: it uses a subscription's own sign-in
  const local = adapter?.local === true

  /** What is sent: the key is sent only as typed, and an empty one keeps the saved key. */
  const collect = () => {
    const out: Record<string, unknown> = { kind: v.kind, label: v.label.trim(), baseUrl: v.baseUrl.trim(), apiKey: v.apiKey, options: v.options }
    const eh = parseJsonField(v.headers, _('Extra request headers'))
    if (eh) out.extraHeaders = eh
    return out
  }
  const submit = async (ev: SubmitEvent) => {
    ev.preventDefault()
    const saved = await run(() => {
      const body = collect()
      if (isNew && v.model.trim()) body.model = v.model.trim()
      return isNew ? api<ProviderState>('POST', '/providers', body) : api<ProviderState>('PUT', `/providers/${provider.id}`, body)
    }, _('Saved'))
    if (saved) applyProviderState(saved)
  }

  return (
    <form className="stack" onSubmit={(ev) => void submit(ev)}>
      <div className="fields">
        <Field label={_('API type')} htmlFor="pf-kind">
          <select
            id="pf-kind"
            value={v.kind}
            onChange={(ev) => {
              const kind = ev.currentTarget.value
              // Another type has other switches: they start over (the saved ones when back on the saved type)
              edit({ kind, options: initialOptions(adapterOf(kind), 'provider', kind === p.kind ? p.options : undefined) })
            }}
          >
            {adapters.map((a) => (
              <option key={a.kind} value={a.kind}>
                {a.label}
              </option>
            ))}
          </select>
        </Field>
        <Field label={_('Display name')} htmlFor="pf-label">
          <input
            id="pf-label"
            type="text"
            value={v.label}
            onChange={(ev) => edit({ label: ev.currentTarget.value })}
            placeholder={_('A name for yourself, for example “Official API”')}
          />
        </Field>
        <div className="field-wide" hidden={local}>
          <label htmlFor="pf-url">{_('Base URL')}</label>
          <input
            id="pf-url"
            type="url"
            value={v.baseUrl}
            onChange={(ev) => edit({ baseUrl: ev.currentTarget.value })}
            required={!local}
            placeholder={adapter ? _('For example {{example}}', { example: adapter.baseUrlExample }) : ''}
          />
        </div>
        <div className="field" hidden={local}>
          <label htmlFor="pf-key">API key</label>
          <input
            id="pf-key"
            type="password"
            autoComplete="off"
            value={v.apiKey}
            onChange={(ev) => edit({ apiKey: ev.currentTarget.value })}
            placeholder={provider?.apiKeySet ? _('Set ({{masked}}); leave empty to keep it', { masked: provider.apiKeyMasked }) : _('Not set yet')}
          />
          <p className="hint">{_('Write-only: once saved, only a mask is shown here.')}</p>
        </div>
        <p className="hint field-wide" hidden={!local}>
          {adapter?.localHint}
        </p>
        {isNew ? <ModelNameField id="pf-model" value={v.model} onChange={(model) => edit({ model })} providerDraft={collect} /> : null}
        <OptionFields adapter={adapter} scope="provider" values={v.options} onChange={(options) => edit({ options })} />
        <div className="field-wide" hidden={local}>
          <label htmlFor="pf-headers">{_('Extra request headers (JSON object, optional)')}</label>
          <textarea
            id="pf-headers"
            className="mono"
            rows={2}
            placeholder={'{"anthropic-beta": "…"}'}
            value={v.headers}
            onChange={(ev) => edit({ headers: ev.currentTarget.value })}
          />
        </div>
      </div>
      {isNew ? (
        <p className="hint">{_('Output limit, temperature and thinking settings belong to each model: set them on the model after adding it.')}</p>
      ) : null}
      <div className="row">
        <button type="submit" className="primary" disabled={saving}>
          {isNew ? _('Add') : _('Save')}
        </button>
        <button type="button" onClick={() => startEditing(null)}>
          {_('Cancel')}
        </button>
      </div>
    </form>
  )
}

interface ModelValues {
  name: string
  label: string
  maxOut: string
  temp: string
  timeout: string
  contextWindow: string
  extraBody: string
  options: OptionValues
  vision: boolean
}

/** A model's form: its name and the settings that go with it. `model` is the one edited, or the one a copy starts from. */
export function ModelForm({ provider, model, isNew }: { provider: Provider; model: Model | undefined; isNew: boolean }) {
  const { _ } = useTranslation()
  const { adapters } = providerStore.use().data
  const adapter = adapters.find((a) => a.kind === provider.kind)
  const m = model ?? { name: '', label: '', options: {} as Options }
  const [v, edit] = useDraft<ModelValues>(FORM_DRAFT, {
    name: m.name,
    label: m.label ?? '',
    maxOut: model?.maxOutputTokens !== undefined ? String(model.maxOutputTokens) : '',
    temp: model?.temperature !== undefined ? String(model.temperature) : '',
    timeout: model?.timeoutMs ? String(Math.round(model.timeoutMs / 1000)) : '',
    contextWindow: model?.contextWindow !== undefined ? String(model.contextWindow) : '',
    extraBody: model?.extraBody ? JSON.stringify(model.extraBody, null, 2) : '',
    options: initialOptions(adapter, 'model', m.options),
    vision: model?.vision === true,
  })
  const [saving, runSave] = useBusy()
  const [testing, runTest] = useBusy()
  const [result, setResult] = useState<TestResult | 'testing' | null>(null)

  const collect = () => {
    const out: Record<string, unknown> = { name: v.name.trim(), label: v.label.trim(), options: v.options, vision: v.vision }
    if (v.maxOut !== '') out.maxOutputTokens = Number(v.maxOut)
    if (v.temp !== '') out.temperature = Number(v.temp)
    if (v.timeout !== '') out.timeoutMs = Number(v.timeout) * 1000
    if (v.contextWindow !== '') out.contextWindow = Number(v.contextWindow)
    if (adapter?.ignoresExtraBody !== true) {
      const eb = parseJsonField(v.extraBody, _('Extra request parameters'))
      if (eb) out.extraBody = eb
    }
    return out
  }
  const test = async () => {
    setResult('testing')
    const res = await runTest(() => api<TestResult>('POST', '/providers/test', { id: provider.id, ...collect() }))
    setResult(res ?? null)
  }
  const submit = async (ev: SubmitEvent) => {
    ev.preventDefault()
    const saved = await runSave(
      () =>
        isNew || !model
          ? api<ProviderState>('POST', `/providers/${provider.id}/models`, collect())
          : api<ProviderState>('PUT', `/providers/${provider.id}/models/${model.id}`, collect()),
      _('Saved'),
    )
    if (saved) applyProviderState(saved)
  }

  return (
    <form className="stack" onSubmit={(ev) => void submit(ev)}>
      <div className="fields">
        <ModelNameField id="mf2-name" value={v.name} onChange={(name) => edit({ name })} required providerDraft={() => ({ id: provider.id })} />
        <Field
          label={_('Display name')}
          htmlFor="mf2-label"
          hint={_('To keep two sets of settings for the same model (say, with thinking on and off) and compare them, tell them apart by this name.')}
        >
          <input
            id="mf2-label"
            type="text"
            value={v.label}
            onChange={(ev) => edit({ label: ev.currentTarget.value })}
            maxLength={60}
            placeholder={_('Optional; when empty, the model name is shown')}
          />
        </Field>
        <Field label={_('Output limit (tokens)')} htmlFor="mf2-max">
          <input
            id="mf2-max"
            type="number"
            min={1}
            value={v.maxOut}
            onChange={(ev) => edit({ maxOut: ev.currentTarget.value })}
            placeholder={_('Empty uses the API default')}
          />
        </Field>
        <Field label={_('Temperature')} htmlFor="mf2-temp">
          <input
            id="mf2-temp"
            type="number"
            min={0}
            max={2}
            step={0.1}
            value={v.temp}
            onChange={(ev) => edit({ temp: ev.currentTarget.value })}
            placeholder={_('Empty uses the API default')}
          />
        </Field>
        <Field label={_('Timeout (seconds)')} htmlFor="mf2-timeout" hint={_('Give models that think for a long time more.')}>
          <input
            id="mf2-timeout"
            type="number"
            min={1}
            value={v.timeout}
            onChange={(ev) => edit({ timeout: ev.currentTarget.value })}
            placeholder={_('Default 120')}
          />
        </Field>
        <Field
          label={_('Context window (tokens)')}
          htmlFor="mf2-window"
          hint={_(
            'For a locally hosted model: the context length its server runs it with (Ollama num_ctx, llama.cpp -c, vLLM --max-model-len). The history is then compacted, and tool results cut, to fit it. Leave empty for a model with hundreds of thousands of tokens.',
          )}
        >
          <input
            id="mf2-window"
            type="number"
            min={16000}
            step={1000}
            value={v.contextWindow}
            onChange={(ev) => edit({ contextWindow: ev.currentTarget.value })}
            placeholder={_('Empty: large')}
          />
        </Field>
        <div>
          <label className="check">
            <input id="mf2-vision" type="checkbox" checked={v.vision} onChange={(ev) => edit({ vision: ev.currentTarget.checked })} />
            {` ${_('This model can see pictures')}`}
          </label>
          <p className="hint">
            {_(
              'On: the pictures it looks at (sketches of the world and of drafts, pictures you upload) are really sent to it. Off: it gets only text descriptions. Pictures cost much more than text; if the model does not actually accept pictures, “Test connection” reports it.',
            )}
          </p>
        </div>
        <OptionFields adapter={adapter} scope="model" values={v.options} onChange={(options) => edit({ options })} />
        {adapter?.ignoresExtraBody === true ? null : (
          <div className="field-wide">
            <label htmlFor="mf2-body">{_('Extra request parameters (JSON object, shallow-merged into the request body, optional)')}</label>
            <textarea
              id="mf2-body"
              className="mono"
              rows={3}
              placeholder={adapter?.extraBodyPlaceholder ?? '{"key": "value"}'}
              value={v.extraBody}
              onChange={(ev) => edit({ extraBody: ev.currentTarget.value })}
            />
            <p className="hint">{adapter?.extraBodyHint ?? _('Add provider-specific request body fields as documented by the API.')}</p>
          </div>
        )}
      </div>
      <div className="row">
        <button type="submit" className="primary" disabled={saving}>
          {isNew ? _('Add') : _('Save')}
        </button>
        <button type="button" disabled={testing} onClick={() => void test()}>
          {_('Test connection')}
        </button>
        <button type="button" onClick={() => startEditing(null)}>
          {_('Cancel')}
        </button>
      </div>
      <div>{result === 'testing' ? <p className="muted">{_('Testing…')}</p> : result ? <TestResultBox res={result} /> : null}</div>
    </form>
  )
}
