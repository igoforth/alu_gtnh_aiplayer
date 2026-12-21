// The Models tab's state, kept for the panel's lifetime (an open form survives leaving the page): the providers as the
// brain last gave them, which form is open, and the last connection test of each model.

import { _ } from '@/i18n'
import { act, api } from '@/lib/api'
import { actions, agentLabel, refresh } from '@/lib/data'
import { createStore } from '@/lib/store'
import type { StatusView } from '@/lib/types'
import { dropDraft } from './forms'
import type { ErrorInfo, LineSelection, Model, ProviderState, TestResult } from './types'

export const providerStore = createStore<{ data: ProviderState; loaded: boolean }>({
  data: { providers: [], activeProviderId: '', activeModelId: '', adapters: [] },
  loaded: false,
})

/**
 * The form being filled in: null for none; { provider: 'new' | id } a provider's; { provider: id, model: 'new' | id,
 * from? } one of its models (`from` is the model a copy starts from).
 */
export type Editing = { provider: string; model?: undefined } | { provider: string; model: string; from?: Model }
export const editingStore = createStore<Editing | null>(null)

/** The one open form's unsaved input (only one form is open at a time). */
export const FORM_DRAFT = 'models-form'

/** The last test of each saved model ("providerId/modelId"): 'testing' while it runs. */
export const testResults = createStore<Readonly<Record<string, TestResult | 'testing'>>>({})

export function setTestResult(key: string, result: TestResult | 'testing' | undefined): void {
  testResults.set((all) => {
    const { [key]: _old, ...rest } = all
    return result === undefined ? rest : { ...rest, [key]: result }
  })
}

/** Opens a form (or closes it, with null), dropping what was typed into the one open before. */
export function startEditing(next: Editing | null): void {
  dropDraft(FORM_DRAFT)
  editingStore.set(next)
}

/** Asks the brain for the providers again, unless a form is open (its input would be lost). */
export async function loadModels(): Promise<void> {
  if (editingStore.get() !== null) return
  const data = await act(() => api<ProviderState>('GET', '/providers'))
  if (data) providerStore.set({ data, loaded: true })
}

/** Takes the providers an edit returned: closes the form, and refreshes the status area (its model pickers). */
export function applyProviderState(next: ProviderState): void {
  providerStore.set({ data: next, loaded: true })
  startEditing(null)
  void refresh()
}

export const modelLabel = (m: Model): string => m.label || m.name

/** The kind of an API error, with its HTTP status when there is one. */
export const errorKind = (error: ErrorInfo | undefined): string =>
  error?.status ? _('{{kind}}, HTTP {{status}}', { kind: error.kind, status: error.status }) : (error?.kind ?? '')

/** A JSON object typed into a form; empty is undefined. Throws with the reason for people when it is not one. */
export function parseJsonField(text: string, label: string): Record<string, unknown> | undefined {
  const trimmed = text.trim()
  if (!trimmed) return undefined
  let value: unknown
  try {
    value = JSON.parse(trimmed)
  } catch {
    throw new Error(_('{{label}} is not valid JSON', { label }))
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new Error(_('{{label}} must be a JSON object, for example {"a": 1}', { label }))
  return value as Record<string, unknown>
}

export interface LineChoice {
  agent: string
  label: string
  /** The only line of a one-line brain: messages leave out its name. */
  single?: boolean
  providerId: string
  modelId: string
  /** Only the helpers': not chosen separately, they follow the talk line. */
  followsTalk?: boolean
}

/** Which model each line uses: one entry per line, or just one on a one-line brain. The helpers are not here (helperChoice). */
export function lineChoices(status: StatusView | null, state: ProviderState): LineChoice[] {
  const agents = status?.agents ?? []
  const lines = state.lines
  if (agents.length > 1 || lines) {
    const ids = agents.length > 1 ? agents.map((a) => a.agent) : Object.keys(lines ?? {}).filter((id) => id !== 'helper')
    return ids.map((id) => {
      const a = agents.find((x) => x.agent === id)
      // What this line uses now: the brain's list when it says; the status when it carries ids; matched by name when
      // it only has names; otherwise the "current model"
      const byLabel = (): LineSelection | undefined => {
        const provider = state.providers.find((p) => p.label === a?.model?.provider)
        const model = provider?.models.find((m) => modelLabel(m) === a?.model?.model)
        return provider && model ? { providerId: provider.id, modelId: model.id } : undefined
      }
      const listed = lines?.[id]
      const picked: LineSelection =
        listed ??
        (a?.model?.providerId
          ? { providerId: a.model.providerId, modelId: a.model.modelId ?? '' }
          : (byLabel() ?? { providerId: state.activeProviderId, modelId: state.activeModelId }))
      return { agent: id, label: agentLabel(a ?? id), providerId: picked.providerId, modelId: picked.modelId }
    })
  }
  return [{ agent: agents[0]?.agent ?? 'main', label: _('It'), single: true, providerId: state.activeProviderId, modelId: state.activeModelId }]
}

/** Which model the helpers the talk line sends out use: only when the brain's list has lines.helper. */
export function helperChoice(state: ProviderState): LineChoice | null {
  const helper = state.lines?.helper
  if (!helper) return null
  return {
    agent: 'helper',
    label: _('Helpers'),
    providerId: helper.providerId,
    modelId: helper.modelId,
    followsTalk: helper.followsTalk !== false && !helper.providerId,
  }
}

/** What a line's switch says when it worked. */
export function switchedText(line: LineChoice, what: string): string {
  if (line.agent === 'helper') return _('Helpers now use {{model}}, starting with the next one sent out', { model: what })
  if (line.single) return _('Switched to {{model}}; takes effect from the next turn', { model: what })
  return _('{{line}} switched to {{model}}; takes effect from the next turn', { line: line.label, model: what })
}

/** Switches a line to a model; the providers it returns are taken in. Resolves undefined when it failed (the reason is shown). */
export async function switchLine(line: LineChoice, providerId: string, modelId: string, what: string): Promise<ProviderState | undefined> {
  const next = await act(() => actions.switchModel(line.agent, providerId, modelId) as Promise<ProviderState>, switchedText(line, what))
  if (next) applyProviderState(next)
  return next
}
