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
    <div className="status-bar flex items-center gap-2.5 py-2 px-3 narrow:[grid-row:1] narrow:min-w-0 narrow:bg-panel narrow:border-b narrow:border-b-line narrow:pt-[max(8px,env(safe-area-inset-top))] narrow:pb-2 narrow:pr-[max(12px,env(safe-area-inset-right))] narrow:pl-[max(12px,env(safe-area-inset-left))] narrow:in-[.app[data-env=prod]]:[box-shadow:inset_0_3px_0_#e5484d] narrow:in-[.with-squad]:[grid-row:2] narrow:in-[.with-squad]:pt-2">
      <button
        type="button"
        className="flex-1 min-w-0 flex items-center gap-2.5 min-h-11 py-0.5 pr-2 pl-0.5 border-0 bg-transparent hover:bg-hover text-text text-left"
        aria-expanded={open}
        aria-controls="side-status"
        onClick={onToggle}
      >
        <PlayerHead name={name} skin={botSkin(s.overview)} scale={4} />
        <span className="flex-1 min-w-0 flex flex-col">
          <span className="flex items-center gap-2 min-w-0">
            <span className="truncate text-[15px] font-[650] leading-[1.35]">{name}</span>
            {env.tone !== 'none' ? (
              <span
                className={`truncate max-w-[12em] px-1.5 border border-[#2a4a78] rounded-sm bg-accent-bg text-accent text-2xs font-[650] [&.prod]:border-[#e5484d] [&.prod]:bg-[#8f1d22] [&.prod]:text-white [&.test]:border-[#1f6b5c] [&.test]:bg-[#0f2a25] [&.test]:text-[#7fe0c9] ${env.tone}`}
              >
                {env.name}
              </span>
            ) : null}
            {summary.since !== undefined ? (
              <Since since={summary.since} className="flex-none ml-auto text-sm text-muted tabular-nums max-[359px]:hidden" />
            ) : null}
          </span>
          <span className={`state text-md min-w-0 ${summary.tone}`}>
            <span className="overflow-hidden text-ellipsis">{summary.text}</span>
          </span>
        </span>
        <span
          className="size-2 -mt-1 mx-1 border-r-2 border-b-2 border-muted [transform:rotate(45deg)] flex-none in-[.side.open]:mt-1 in-[.side.open]:[transform:rotate(-135deg)]"
          aria-hidden="true"
        />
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
