// How the state of a line reads: the model (idle / thinking about step N / running tools / API outage), and whether a
// body task's progress has stalled. Used by the status area and the "Now" page.

import { N_, _ } from '@/i18n'
import { panelStore, serverNow } from './data'
import type { AgentView, BodyTask } from './types'
import { aboutBot } from '@/lib/store'

/** A model step thinking this long is "longer than usual" (the default API timeout is 120 seconds). */
export const SLOW_STEP_MS = 90_000
/** A body task whose progress has not moved for this long "may be stuck". */
export const STALE_TASK_MS = 120_000

/** How a routine or program stands or ended (keys: show them with t()). */
export const RUN_STATES: Readonly<Record<string, string>> = {
  running: N_('Still running'),
  done: N_('Finished'),
  failed: N_('Stopped on an error'),
  stopped: N_('Stopped'),
  limit: N_('Stopped at the limit'),
}

/** Task id → the progress last seen and when: to notice "the progress has not moved for a long time". */
const progressSeen = new Map<string, { mark: string; at: number }>()
aboutBot(() => progressSeen.clear())

/** How long this task's progress has not moved (ms); 0 for one with no progress to watch. */
export function taskStaleMs(task: BodyTask | null | undefined): number {
  if (!task || task.state !== 'running') return 0
  const now = serverNow()
  const mark = `${task.progress?.done ?? ''}/${task.progress?.total ?? ''}/${task.progress?.phase ?? ''}`
  const seen = progressSeen.get(task.id)
  if (!seen || seen.mark !== mark) {
    progressSeen.set(task.id, { mark, at: now })
    if (progressSeen.size > 50) {
      const oldest = progressSeen.keys().next().value
      if (oldest !== undefined) progressSeen.delete(oldest)
    }
    return 0
  }
  return now - seen.at
}

/** A task's progress 0–1, or null when it reports none. */
export function taskProgress(task: BodyTask | null | undefined): number | null {
  const p = task?.progress
  if (!p || typeof p.done !== 'number' || typeof p.total !== 'number' || p.total <= 0) return null
  return Math.min(1, p.done / p.total)
}

export interface ModelStateView {
  tone: 'bad' | 'warn' | 'think' | 'tools' | 'routine' | 'body' | 'idle'
  text: string
  since?: number
  slow?: boolean
  hint?: string
}

/** The model line of a line's card: { tone, text, since?, slow?, hint? }. */
export function modelState(agent: AgentView): ModelStateView {
  const m = agent.model ?? { state: 'idle' }
  const now = serverNow()
  if (m.state === 'outage') return { tone: 'bad', text: _('API outage') }
  if (m.state === 'thinking') {
    const since = m.since
    const slow = typeof since === 'number' && now - since > SLOW_STEP_MS
    return {
      tone: slow ? 'warn' : 'think',
      text: m.step !== undefined ? _('Thinking (step {{step}})', { step: m.step }) : _('Thinking now'),
      ...(since !== undefined ? { since } : {}),
      slow,
      ...(slow
        ? {
            hint: _(
              'This step has been thinking for over {{seconds}} seconds, longer than usual: the API may be slow, or it may be stuck (the API times out after 120 seconds by default).',
              { seconds: SLOW_STEP_MS / 1000 },
            ),
          }
        : {}),
    }
  }
  if (m.state === 'tools') return { tone: 'tools', text: m.step !== undefined ? _('Running the tools of step {{step}}', { step: m.step }) : _('Running tools') }
  const overview = panelStore.get().overview
  if (!m.provider && !m.model && overview && !overview.provider) return { tone: 'bad', text: _('No model set up') }
  // The work line is not thinking right now, but a task or routine it started is still running: it is woken when that ends
  if (agent.routine)
    return {
      tone: 'routine',
      text: _('Waiting for the routine to finish'),
      hint: _('Not thinking right now; when the routine ends, it is woken by itself and carries on.'),
    }
  const own = agent.ownTasks ?? []
  if (own.length > 0) {
    return {
      tone: 'body',
      text: _('Waiting for tasks to finish'),
      hint: _('Not thinking right now; when the tasks it started ({{tasks}}) end, it is woken by itself and carries on.', { tasks: own.join(_(', ')) }),
    }
  }
  return { tone: 'idle', text: _('Idle') }
}
