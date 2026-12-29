'use client'

// Settings → History and reminders: the conversation history each line remembers (how much, how big, what is in a
// handoff note; compact now, trial write, clear), today's usage, and the reminders it set itself.

import { ActButton, Badge, Kv } from '@/components/ui'
import { WatcherRow } from '@/components/watchers'
import { type Translate, useTranslation } from '@/i18n'
import { api } from '@/lib/api'
import { agentLabel, refresh, usePanel } from '@/lib/data'
import { dateTime, num } from '@/lib/format'
import { CompactResultBox, compactBusy, compactNow, compactRuns, dismissRun } from './compact'
import type { HistorySize, SettingsOverview } from './types'

interface LineHistory extends Partial<HistorySize> {
  /** Undefined on brains with one history. */
  line: string | undefined
  label: string
}

/** One line's history in a sentence: how many turns, how big, when it compacts, what is already in a handoff note. */
function historyText(x: LineHistory, _: Translate): string {
  let text =
    x.turns === 1
      ? _('1 turn, context about {{tokens}} tokens', { tokens: num(x.estimatedTokens) })
      : _('{{count}} turns, context about {{tokens}} tokens', { count: x.turns, tokens: num(x.estimatedTokens) })
  if (x.threshold) text = _('{{text}} (compacts at {{threshold}})', { text, threshold: num(x.threshold) })
  if (x.summaryOf) {
    const range = { text, from: x.summaryOf.from, to: x.summaryOf.to }
    text =
      x.summaryOf.turns === 1
        ? _('{{text}}; the 1 earlier turn (between turns {{from}}–{{to}}) is in a handoff note', range)
        : _('{{text}}; the {{count}} earlier turns (between turns {{from}}–{{to}}) are in a handoff note', { ...range, count: x.summaryOf.turns })
  } else if (x.hasSummary) {
    text = _('{{text}}; earlier turns are in a handoff note', { text })
  }
  return text
}

/** Clears one line's history, or every line's (line undefined). Asks first. */
function ClearButton({ line, label }: { line: string | undefined; label: string }) {
  const { _ } = useTranslation()
  return (
    <ActButton
      className="small danger"
      run={() =>
        confirm(_('{{action}}? Memory is not affected. Once cleared, it does not remember what was said before or how far it got.', { action: label }))
          ? api('POST', '/history/clear', line ? { line } : {})
          : undefined
      }
      ok={_('Cleared')}
      after={() => void refresh()}
    >
      {label}
    </ActButton>
  )
}

function HistoryCard({ histories }: { histories: LineHistory[] }) {
  const { _ } = useTranslation()
  const runs = compactRuns.use()
  return (
    <div className="card">
      <div className="card-head">
        <h2>{_('The conversation history it remembers')}</h2>
        <ClearButton line={undefined} label={histories.length > 1 ? _('Clear both lines') : _('Clear conversation history')} />
      </div>
      <p className="muted">
        {_(
          'What the model saw each turn, which tools it called and what came back are all kept in the history and used again the next turn. When it gets too long, the earlier part is written into a handoff note automatically (the original record stays in the log on the Chat page). If the API keeps returning errors after you switch providers, try clearing it.',
        )}
      </p>
      <ul className="plain">
        {histories.map((x) => (
          <li key={x.line ?? ''}>
            <span className="grow">
              {x.label ? <strong>{`${x.label}　`}</strong> : null}
              {historyText(x, _)}
            </span>
            {x.line ? (
              <>
                <button
                  type="button"
                  className="small"
                  disabled={compactBusy(runs, x.line)}
                  title={_('Write without swapping it in: the history stays as it is, and you see what it would write')}
                  onClick={() => void compactNow(x.line ?? '', x.label, true)}
                >
                  {_('Trial write')}
                </button>
                <button
                  type="button"
                  className="small"
                  disabled={compactBusy(runs, x.line)}
                  title={_('Replace the turns before the latest stretch with a handoff note now')}
                  onClick={() => void compactNow(x.line ?? '', x.label, false)}
                >
                  {_('Compact now')}
                </button>
                <ClearButton line={x.line} label={_('Clear {{line}}', { line: x.label })} />
              </>
            ) : null}
          </li>
        ))}
      </ul>
      {histories.some((x) => x.line) ? (
        <p className="hint">
          {_(
            "Compact now: without waiting for the threshold, write the turns before this line's latest stretch (a quarter of the threshold, at least 2 turns) into a handoff note now, replacing them in the history (the original text stays in the log on the Chat page). It uses this line's own model, takes a minute or two and tens of thousands of tokens, and cannot run while this line is in the middle of a turn. Trial write: writes the same way but only shows it to you; nothing is saved and the history stays as it is.",
          )}
        </p>
      ) : null}
      {histories.map((x) => {
        const run = x.line ? runs[x.line] : undefined
        return run && x.line ? <CompactResultBox key={x.line} run={run} label={x.label} onDismiss={() => dismissRun(x.line ?? '')} /> : null
      })}
    </div>
  )
}

function UsageCard({ o }: { o: SettingsOverview }) {
  const { _ } = useTranslation()
  const u = o.usage?.today
  const limit = o.usage?.dailyTokenLimit ?? 0
  const cached = u?.cacheReadTokens ?? 0
  const freshInput = Math.max(0, (u?.inputTokens ?? 0) - cached)
  const used = freshInput + (u?.outputTokens ?? 0)
  return (
    <div className="card">
      <h2>{_('Usage today')}</h2>
      <Kv
        pairs={[
          [_('Calls'), num(u?.calls)],
          [
            _('Input tokens'),
            cached > 0
              ? _('{{fresh}} fresh (+ {{cached}} from cache)', { fresh: num(freshInput), cached: num(cached) })
              : num(u?.inputTokens),
          ],
          [_('Output tokens'), num(u?.outputTokens)],
          [_('Daily limit'), limit > 0 ? `${num(used)} / ${num(limit)}` : _('No limit (set under “Limits”)')],
        ]}
      />
    </div>
  )
}

function RemindersCard({ o, two }: { o: SettingsOverview; two: boolean }) {
  const { _ } = useTranslation()
  const reminders = o.reminders ?? []
  return (
    <div className="card">
      <h2>{_('Reminders ({{count}})', { count: reminders.length })}</h2>
      <p className="muted">
        {two
          ? _('Alarms it set itself: when one is due, it wakes the line that set it, with the note it wrote at the time. They survive a brain restart.')
          : _('Alarms it set itself: when one is due, it is woken with the note it wrote at the time. They survive a brain restart.')}
      </p>
      {reminders.length === 0 ? (
        <p className="muted">{_('No reminders right now.')}</p>
      ) : (
        <ul className="plain">
          {reminders.map((r) => (
            <li key={r.id}>
              <span className="muted">{dateTime(r.dueAt)}</span>
              {two ? (
                <Badge
                  text={r.line === 'work' ? _('Set by the work line') : _('Set by the talk line')}
                  title={r.line === 'work' ? _('Wakes the work line when due') : _('Wakes the talk line when due')}
                />
              ) : null}
              <span className="grow">{r.note}</span>
              <ActButton
                className="small danger"
                run={() => (confirm(_('Remove this reminder?\n{{note}}', { note: r.note })) ? api('DELETE', '/reminders', { id: r.id }) : undefined)}
                ok={_('Removed')}
                after={() => void refresh()}
              >
                {_('Remove')}
              </ActButton>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

function WatchersCard({ o, two }: { o: SettingsOverview; two: boolean }) {
  const { _ } = useTranslation()
  const watchers = (o.watchers ?? []).filter((w) => w.trigger.kind !== 'time')
  return (
    <div className="card">
      <h2>{_('Watchers ({{count}})', { count: watchers.length })}</h2>
      <p className="muted">
        {_(
          'Background condition checks it set itself (machine state, item counts, fluid levels, players nearby). They are read-only, do not use the routine slot, and survive a brain restart.',
        )}
      </p>
      {watchers.length === 0 ? (
        <p className="muted">{_('No condition watchers right now.')}</p>
      ) : (
        <ul className="plain">
          {watchers.map((w) => (
            <WatcherRow key={w.id} w={w} two={two} />
          ))}
        </ul>
      )}
    </div>
  )
}

export function RecordsTab() {
  const { _ } = useTranslation()
  const s = usePanel()
  const o = s.overview as SettingsOverview | null
  if (!o) return <p className="muted loading">{_('Loading…')}</p>
  const histories: LineHistory[] = o.histories
    ? Object.entries(o.histories).map(([line, size]) => ({ line, label: agentLabel(s.status?.agents?.find((a) => a.agent === line) ?? line), ...size }))
    : [{ line: undefined, label: '', ...o.history }]
  const two = (s.status?.agents?.length ?? 0) > 1
  return (
    <div className="stack">
      <HistoryCard histories={histories} />
      <UsageCard o={o} />
      <RemindersCard o={o} two={two} />
      <WatchersCard o={o} two={two} />
    </div>
  )
}
