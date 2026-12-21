'use client'

// "Trial write" and "Compact now" on the History and reminders tab: each line's last run, and what it returned.
// Writing a handoff note takes a minute or two; the run is kept outside the page, so the viewer can go elsewhere
// meanwhile and find the result here when they come back.

import { Badge, Kv, Since } from '@/components/ui'
import { N_, _, useTranslation } from '@/i18n'
import { ApiError, api } from '@/lib/api'
import { refresh, serverNow } from '@/lib/data'
import { clock, duration, num } from '@/lib/format'
import { createStore } from '@/lib/store'
import type { CompactResult } from './types'

export interface CompactRun {
  dryRun: boolean
  /** On the brain's clock. */
  startedAt: number
  result?: CompactResult
  error?: string
}

/** Each line's last run; one that has neither a result nor an error is still being written. */
export const compactRuns = createStore<Readonly<Record<string, CompactRun>>>({})

const setRun = (line: string, run: CompactRun | undefined) =>
  compactRuns.set((all) => {
    const { [line]: _old, ...rest } = all
    return run ? { ...rest, [line]: run } : rest
  })

export const compactBusy = (runs: Readonly<Record<string, CompactRun>>, line: string): boolean => {
  const run = runs[line]
  return run !== undefined && !run.result && !run.error
}

/** Writes a line's history into a handoff note now (a trial only shows it). A real one asks first. */
export async function compactNow(line: string, label: string, dryRun: boolean): Promise<void> {
  if (
    !dryRun &&
    !confirm(
      _(
        "{{line}}: compact its history now?\nThe turns before the latest stretch are replaced with a handoff note (the original text stays in the log on the Chat page). This uses the line's own model and takes a minute or two and tens of thousands of tokens.",
        { line: label },
      ),
    )
  )
    return
  const startedAt = serverNow()
  setRun(line, { dryRun, startedAt })
  try {
    const result = await api<CompactResult>('POST', '/history/compact', { line, ...(dryRun ? { dryRun: true } : {}) })
    setRun(line, { dryRun, startedAt, result })
    if (!dryRun) void refresh()
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) return
    setRun(line, { dryRun, startedAt, error: e instanceof Error ? e.message : String(e) })
  }
}

/** What the brain did, in a sentence, by `action`; `trial` is what a trial says when it differs. */
const COMPACT_ACTIONS: Record<string, { real: string; trial?: string }> = {
  summarized: { real: N_('Written and swapped into the history.'), trial: N_('Written. This was a trial: nothing was saved and the history is unchanged.') },
  nothing: { real: N_('Nothing to replace: there are no turns before the latest stretch.') },
  truncated: {
    real: N_(
      'No handoff note was written: there were no turns to replace before the latest stretch, or no part of it got written (only overlong tool results in earlier turns were tidied).',
    ),
  },
  dropped: {
    real: N_('Not written; those turns were dropped (the note says so in one sentence).'),
    trial: N_('Not written; a real compaction would drop those turns and leave a sentence in the note saying so.'),
  },
}

/** A line's last run: still writing (with the time it has taken so far), failed, or what came back, listed as it is. */
export function CompactResultBox({ run, label, onDismiss }: { run: CompactRun; label: string; onDismiss: () => void }) {
  const { _, t } = useTranslation()
  if (!run.result && !run.error) {
    return (
      <div className="compact-box running">
        <strong>
          {run.dryRun ? _('{{line}}: writing a trial handoff note', { line: label }) : _('{{line}}: compacting into a handoff note', { line: label })}
        </strong>
        <Since since={run.startedAt} label={_('for')} className="muted" />
        <p className="hint">
          {_('It returns only once the model finishes writing, usually in a minute or two. You can go to another page meanwhile; the result stays here.')}
        </p>
      </div>
    )
  }
  if (run.error || !run.result) {
    return (
      <div className="compact-box bad">
        <strong>{run.dryRun ? _('{{line}}: the trial write failed', { line: label }) : _('{{line}}: compaction failed', { line: label })}</strong>
        <p className="error">{run.error}</p>
      </div>
    )
  }
  const r = run.result
  const started = { line: label, time: clock(run.startedAt) }
  const tokens = { before: num(r.tokensBefore), after: num(r.tokensAfter) }
  const writing = { chars: num(r.inputChars), input: num(r.usage?.inputTokens), output: num(r.usage?.outputTokens), time: duration(r.ms ?? 0) }
  const action = COMPACT_ACTIONS[r.action]
  return (
    <div className={`compact-box${r.error ? ' warn' : ''}`}>
      <div className="row">
        <strong className="fill">
          {run.dryRun ? _('{{line}}: trial result (started {{time}})', started) : _('{{line}}: compaction result (started {{time}})', started)}
        </strong>
        {r.applied ? <Badge text={_('History changed')} tone="warn" /> : <Badge text={_('History unchanged')} />}
        <button type="button" className="small quiet" onClick={onDismiss}>
          {_('Dismiss')}
        </button>
      </div>
      <p>{action ? t((run.dryRun ? action.trial : undefined) ?? action.real) : r.action}</p>
      <Kv
        pairs={[
          [
            _('Replaced with the note'),
            r.turns
              ? r.turns.count === 1
                ? _("1 turn (this line's, between turns {{from}}–{{to}}; the two lines share turn numbers)", { from: r.turns.from, to: r.turns.to })
                : _("{{count}} turns (this line's, between turns {{from}}–{{to}}; the two lines share turn numbers)", {
                    count: r.turns.count,
                    from: r.turns.from,
                    to: r.turns.to,
                  })
              : _('None'),
          ],
          [_('Kept as is'), r.kept === 1 ? _('1 turn') : _('{{count}} turns', { count: num(r.kept) })],
          [
            _('Context'),
            run.dryRun
              ? _('About {{before}} → {{after}} tokens (trial: this is how it would be after a real compaction)', tokens)
              : _('About {{before}} → {{after}} tokens', tokens),
          ],
          [
            _('Writing the note'),
            r.calls === 1
              ? _('1 model call, {{chars}} characters shown to it, the API reported {{input}} input and {{output}} output tokens, waited {{time}}', writing)
              : _('{{calls}} model calls, {{chars}} characters shown to it, the API reported {{input}} input and {{output}} output tokens, waited {{time}}', {
                  ...writing,
                  calls: num(r.calls),
                }),
          ],
          [
            _('Note length'),
            r.capChars
              ? _('{{chars}} characters (limit {{cap}}, stated only in the prompt; going over is not cut)', {
                  chars: num(r.summaryChars),
                  cap: num(r.capChars),
                })
              : _('{{chars}} characters', { chars: num(r.summaryChars) }),
          ],
          r.tidied
            ? [
                _('Tidied first'),
                _('Tool results cut: {{results}}; stale state blocks removed: {{states}}; history {{before}} → {{after}} characters', {
                  results: num(r.tidied.results),
                  states: num(r.tidied.states),
                  before: num(r.tidied.charsBefore),
                  after: num(r.tidied.charsAfter),
                }),
              ]
            : null,
          r.error
            ? [
                _('One part was not written'),
                <span key="v" className="warn">
                  {r.error}
                </span>,
              ]
            : null,
        ]}
      />
      {r.summary ? (
        <details className="fold" open>
          <summary>{_('Full handoff note ({{chars}} characters)', { chars: num(r.summary.length) })}</summary>
          <pre className="manual-text">{r.summary}</pre>
        </details>
      ) : null}
      {r.analysis ? (
        <details className="fold">
          <summary>{_('The draft it made before writing the note')}</summary>
          <pre className="manual-text">{r.analysis}</pre>
        </details>
      ) : null}
    </div>
  )
}

/** Forgets a line's last run (its result's "Dismiss"). */
export const dismissRun = (line: string): void => setRun(line, undefined)
