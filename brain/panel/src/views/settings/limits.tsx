'use client'

// Settings → Limits: model calls per turn (each line's and the helpers'), the daily token limit, when history is
// compacted, memory and tool result lengths, routine time limits. Changes apply at once.

import { type SubmitEvent, type ReactNode, useEffect } from 'react'
import { Field } from '@/components/ui'
import { useTranslation } from '@/i18n'
import { refresh } from '@/lib/data'
import { botStore, loadBot, saveBot } from './bot'
import { dropDraft, useBusy, useDraft } from './forms'
import type { Limits } from './types'

const DRAFT = 'bot-limits'

interface LimitField {
  key: string
  id: string
  label: string
  hint?: string
  min: number
  max?: number
}

function LimitsForm({ limits }: { limits: Limits }) {
  const { _ } = useTranslation()
  const two = limits.talkMaxSteps !== undefined
  // Only the limits this brain has: the talk line's, the helpers' and the routines' are missing on older ones
  const fields: (LimitField | false)[] = [
    {
      key: 'maxSteps',
      id: 'lf-steps',
      label: two ? _('Work line: max model calls per turn') : _('Max model calls per turn'),
      hint: _(
        'Each time it is woken is one turn; at this many calls the turn is cut off. Multi-step goals like looking up recipes or finding materials often take dozens; messages that arrive while it works join the same turn. Default 60, at most 500.',
      ),
      min: 1,
      max: 500,
    },
    two && {
      key: 'talkMaxSteps',
      id: 'lf-talk-steps',
      label: _('Talk line: max model calls per turn'),
      hint: _('The talk line only talks and looks things up, so its turns are short anyway. Default 20.'),
      min: 1,
      max: 500,
    },
    limits.helperMaxSteps !== undefined && {
      key: 'helperMaxSteps',
      id: 'lf-helper-steps',
      label: _('Max model calls per helper'),
      hint: _(
        'The part of its mind the talk line sends off to think about one thing. At this many calls it gets one more, without tools, to write up what it found as the reply it hands back. Tracing recipes layer by layer or designing a building takes twenty or thirty steps. Default 40.',
      ),
      min: 1,
      max: 500,
    },
    {
      key: 'dailyTokenLimit',
      id: 'lf-daily',
      label: _('Daily token limit'),
      hint: two ? _('Input plus output, for both lines and the helpers together. 0 means no limit.') : _('Input plus output. 0 means no limit.'),
      min: 0,
    },
    {
      key: 'historyTokenThreshold',
      id: 'lf-history',
      label: two ? _('Work line: compact the history above (tokens)') : _('Compact the history above (tokens)'),
      hint: _('Default 240000. How it is measured and compacted is explained below.'),
      min: 2000,
    },
    two && {
      key: 'talkHistoryTokenThreshold',
      id: 'lf-talk-history',
      label: _('Talk line: compact the history above (tokens)'),
      hint: _("Default 120000. The talk line's history is short anyway; a lower value makes its replies faster."),
      min: 2000,
    },
    { key: 'memoryMaxChars', id: 'lf-memory', label: _('Max total memory length (characters)'), min: 200 },
    {
      key: 'toolResultMaxChars',
      id: 'lf-result',
      label: _('Max length of one tool result (characters)'),
      hint: _('The values its programs return are cut to this length too.'),
      min: 500,
    },
    limits.routineMinutes !== undefined && {
      key: 'routineMinutes',
      id: 'lf-routine',
      label: _('Default routine time limit (minutes)'),
      hint: _(
        'A routine is a program it writes that calls tools step by step in the background. The number of tool calls is not limited; it is kept in check by this time limit, by stopping after repeated errors, and by the stop button at any time. Default 120.',
      ),
      min: 1,
      max: 10080,
    },
    limits.routineMaxMinutes !== undefined && {
      key: 'routineMaxMinutes',
      id: 'lf-routine-max',
      label: _('Longest time a routine can ask for (minutes)'),
      hint: _('When it starts a routine it can ask for more time, up to this. Default 720 (12 hours).'),
      min: 1,
      max: 10080,
    },
  ]
  const shown = fields.filter((f): f is LimitField => f !== false)
  const [v, edit] = useDraft<Record<string, string>>(DRAFT, Object.fromEntries(shown.map((f) => [f.key, String(limits[f.key] ?? '')])))
  const [saving, run] = useBusy()
  const submit = async (ev: SubmitEvent) => {
    ev.preventDefault()
    const patch = Object.fromEntries(shown.map((f) => [f.key, Number(v[f.key])]))
    const saved = await run(() => saveBot({ limits: patch }), _('Saved; takes effect now'))
    if (saved) {
      botStore.set(saved)
      dropDraft(DRAFT)
      void refresh()
    }
  }
  const input = (f: LimitField): ReactNode => (
    <input id={f.id} type="number" value={v[f.key] ?? ''} min={f.min} max={f.max} onChange={(ev) => edit({ [f.key]: ev.currentTarget.value })} />
  )
  return (
    <form className="card" onSubmit={(ev) => void submit(ev)}>
      <h2>{_('Limits')}</h2>
      <p className="muted">{_('Safeguards against it running away or spending too much. Changes apply at once, with no restart.')}</p>
      <div className="fields">
        {shown.map((f) => (
          <Field key={f.key} label={f.label} htmlFor={f.id} hint={f.hint}>
            {input(f)}
          </Field>
        ))}
      </div>
      <p className="hint">
        {_(
          'History compaction: what counts is roughly how many tokens the whole request will be the next time this line calls the model (the current figure is under “History and reminders”). It is checked at the end of each turn. When over, it first cuts overlong tool results in earlier turns and drops stale state, without calling the model; if it is still over 70%, it calls the model once to write the earlier events into a handoff note, keeping the latest quarter as it is. Writing the note takes a minute or two and tens of thousands of tokens, so do not set the threshold too low.',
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

export function LimitsTab({ shown }: { shown: boolean }) {
  const { _ } = useTranslation()
  const data = botStore.use()
  useEffect(() => {
    if (shown) void loadBot()
  }, [shown])
  if (!data) return <p className="muted loading">{_('Loading…')}</p>
  return <LimitsForm limits={data.bot.limits} />
}
