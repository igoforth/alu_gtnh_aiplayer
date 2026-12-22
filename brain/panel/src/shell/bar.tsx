'use client'

// The status area on a narrow screen: one line that is always there (who, what it is doing, stop), and the full
// status (the same cards as the side bar) in a sheet that opens under it.

import { useEffect, useRef } from 'react'
import { PlayerHead } from '@/components/sprites'
import { Since } from '@/components/ui'
import { useTranslation } from '@/i18n'
import { type PanelState, bodyAgent, botSkin, environmentOf, presenceOf, usePanel } from '@/lib/data'
import { duration } from '@/lib/format'
import { taskName } from '@/lib/game'
import { STALE_TASK_MS, modelState, taskStaleMs } from '@/lib/status'
import { StopAll } from './side'

interface Summary {
  tone: string
  text: string
  since?: number
}

/** What it is doing in one line. Whatever needs the owner comes first, then the routine, the body's task, the model. */
function useSummary(s: PanelState): Summary {
  const { _ } = useTranslation()
  const agents = s.status?.agents ?? []
  const o = s.overview
  if (s.lostAt !== null) return { tone: 'bad', text: _('Cannot reach the brain'), since: s.lostAt }
  const waiting = agents.find((a) => a.waitingAnswer)?.waitingAnswer
  if (waiting) return { tone: 'warn', text: _('Waiting for an answer'), since: waiting.since }
  if (!o) return { tone: 'idle', text: s.error ? _('Cannot reach the brain') : '…' }
  if (o.bridge?.state !== 'connected') return { tone: 'bad', text: _('Game not connected') }
  const models = agents.map((a) => modelState(a))
  const failing = models.find((m) => m.tone === 'bad')
  if (failing) return failing
  const { online, why } = presenceOf(s)
  if (!online) return why === 'idle' || why === 'owner' ? { tone: 'idle', text: _('Offline') } : { tone: 'warn', text: _('Not online') }
  const worker = bodyAgent(s.status)
  const task = worker?.body?.task
  const stale = task ? taskStaleMs(task) : 0
  if (stale > STALE_TASK_MS) return { tone: 'warn', text: _('No progress for {{time}}', { time: duration(stale) }) }
  if (worker?.routine) return { tone: 'routine', text: worker.routine.name || worker.routine.id, since: worker.routine.startedAt }
  if (task) return { tone: 'body', text: taskName(task.type) }
  return models.find((m) => m.tone !== 'idle') ?? { tone: 'ok', text: _('Idle') }
}

export function StatusBar({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  const { _ } = useTranslation()
  const s = usePanel()
  const env = environmentOf(s.status)
  const name = s.overview?.bot?.name ?? s.live?.name ?? '…'
  const summary = useSummary(s)
  return (
    <div className="status-bar">
      <button type="button" className="status-toggle" aria-expanded={open} aria-controls="side-status" onClick={onToggle}>
        <PlayerHead name={name} skin={botSkin(s.overview)} scale={4} />
        <span className="status-text">
          <span className="status-who">
            <span className="status-name">{name}</span>
            {env.tone !== 'none' ? <span className={`status-env ${env.tone}`}>{env.name}</span> : null}
            {summary.since !== undefined ? <Since since={summary.since} className="status-since" /> : null}
          </span>
          <span className={`state ${summary.tone}`}>
            <span className="status-doing">{summary.text}</span>
          </span>
        </span>
        <span className="status-caret" aria-hidden="true" />
        <span className="sr-only">{open ? _('Hide the full status') : _('Show the full status')}</span>
      </button>
      <StopAll s={s} short />
    </div>
  )
}

/** Closes the sheet on Escape and on a press outside it and the bar. */
export function useDismiss(open: boolean, close: () => void) {
  const ref = useRef<HTMLElement>(null)
  useEffect(() => {
    if (!open) return
    const key = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') close()
    }
    const press = (ev: PointerEvent) => {
      if (ev.target instanceof Node && !ref.current?.contains(ev.target)) close()
    }
    document.addEventListener('keydown', key)
    document.addEventListener('pointerdown', press)
    return () => {
      document.removeEventListener('keydown', key)
      document.removeEventListener('pointerdown', press)
    }
  }, [open, close])
  return ref
}
