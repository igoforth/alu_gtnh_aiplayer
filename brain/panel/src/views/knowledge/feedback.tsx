'use client'

// "Knowledge → Feedback book": what it noted down by itself when something seemed wrong while it worked. Filter by
// category and status, open one for the details and the situation the brain attached, mark it handled, export them.
// Opening one counts as seeing it; the number beside "Knowledge" in the navigation is how many are not seen yet.

import { useEffect } from 'react'
import { ActButton, Badge, Empty, Kv, LoadError } from '@/components/ui'
import { N_, _, t, useTranslation } from '@/i18n'
import { apiUrl } from '@/lib/bot'
import { api } from '@/lib/api'
import { dateTime, num, when } from '@/lib/format'
import { taskState } from '@/lib/game'
import { createStore } from '@/lib/store'
import { Loading, messageOf, sessionLost } from './common'

interface FeedbackSummary {
  id: string
  title: string
  count: number
  status: string
  category: string
  time: number
  lastTime: number
}

interface FeedbackList {
  reports?: FeedbackSummary[]
  total: number
  unread: number
  /** Older entries not listed (the export has them). */
  more?: number
}

interface FeedbackTask {
  id: string | number
  type?: string
  state?: string
  error?: string
}

interface FeedbackReport extends FeedbackSummary {
  goal?: string
  problem?: string
  wish?: string
  /** The situation at the time, attached by the brain. */
  context?: {
    bot?: string
    brainVersion?: string
    modVersion?: string
    turn?: number
    instruction?: string
    recentTools?: { tool: string; input: string; result: string; isError?: boolean }[]
    tasks?: FeedbackTask[]
  }
}

const CATEGORY_LABELS: Record<string, string> = {
  missing_tool: N_('Missing tool'),
  tool_problem: N_('Tool problem'),
  data_or_manual: N_('Data or manual problem'),
  cannot_do: N_('Cannot do'),
  other: N_('Other'),
}
const STATUS_LABELS: Record<string, string> = { new: N_('Not seen'), seen: N_('Seen, not handled'), handled: N_('Handled') }
const STATUS_TONES: Record<string, string> = { new: 'warn', seen: '', handled: 'ok' }
const STATUS_FILTERS: [string, string][] = [
  ['open', N_('Not handled yet')],
  ['new', N_('Not seen yet')],
  ['handled', N_('Already handled')],
  ['', N_('All')],
]

const labelOf = (labels: Record<string, string>, value: string): string => {
  const key = labels[value]
  return key ? t(key) : value
}

/** The count beside the "Feedback book" sub-tab: entries not seen yet. */
export const feedbackUnread = createStore(0)

interface FeedbackView {
  /** The filter. status 'open' is "not handled yet"; '' is all. */
  category: string
  status: string
  /** The entry being read. */
  openId: string | null
  report: FeedbackReport | null
  data: FeedbackList | null
  error: string | null
}

const store = createStore<FeedbackView>({ category: '', status: 'open', openId: null, report: null, data: null, error: null })
const update = (patch: Partial<FeedbackView>) => store.set((v) => ({ ...v, ...patch }))

function feedbackQuery(v: FeedbackView): string {
  const q = new URLSearchParams()
  if (v.category) q.set('category', v.category)
  if (v.status) q.set('status', v.status)
  const text = q.toString()
  return text ? `?${text}` : ''
}

async function loadFeedback(): Promise<void> {
  try {
    const data = await api<FeedbackList>('GET', `/feedback${feedbackQuery(store.get())}`)
    update({ data, error: null })
    feedbackUnread.set(data.unread)
  } catch (e) {
    if (!sessionLost(e)) update({ error: _('Could not load the feedback book: {{message}}', { message: messageOf(e) }) })
  }
}

async function openFeedback(id: string): Promise<void> {
  let report = await api<FeedbackReport>('GET', `/feedback/view?id=${encodeURIComponent(id)}`)
  // Opening one counts as seeing it
  if (report.status === 'new') report = (await api<{ report: FeedbackReport }>('POST', '/feedback/status', { id, status: 'seen' })).report
  update({ openId: id, report })
  await loadFeedback()
}

/** One task in the situation a report attached: id, type, state, error. */
function taskText(task: FeedbackTask): string {
  let text = task.type ? _('{{id}} ({{type}})', { id: task.id, type: task.type }) : String(task.id)
  if (task.state) text = `${text} ${taskState(task.state)}`
  return task.error ? _('{{task}}: {{error}}', { task: text, error: task.error }) : text
}

function Part({ title, text }: { title: string; text: string | undefined }) {
  if (!text) return null
  return (
    <>
      <h4>{title}</h4>
      <p className="whitespace-pre-wrap wrap-anywhere">{text}</p>
    </>
  )
}

function FeedbackDetail({ r }: { r: FeedbackReport }) {
  const { _ } = useTranslation()
  const c = r.context ?? {}
  const handled = r.status === 'handled'
  const tools = c.recentTools ?? []
  const tasks = c.tasks ?? []
  const category = labelOf(CATEGORY_LABELS, r.category)
  const status = labelOf(STATUS_LABELS, r.status)
  return (
    <div className="card detail">
      <div className="row">
        <h2 className="fill">{r.title}</h2>
        <ActButton
          className={handled ? '' : 'primary'}
          run={() => api<{ report: FeedbackReport }>('POST', '/feedback/status', { id: r.id, status: handled ? 'seen' : 'handled' })}
          ok={handled ? _('Marked as not handled') : _('Marked as handled')}
          after={(res) => {
            if (!res) return
            update({ report: res.report })
            void loadFeedback()
          }}
        >
          {handled ? _('Mark as not handled') : _('Mark as handled')}
        </ActButton>
      </div>
      <p className="muted">
        {r.count > 1
          ? _('{{id}} · {{category}} · {{status}} · first recorded {{when}}, {{n}} times in all, most recently {{last}}', {
              id: r.id,
              category,
              status,
              when: dateTime(r.time),
              n: r.count,
              last: dateTime(r.lastTime),
            })
          : _('{{id}} · {{category}} · {{status}} · recorded {{when}}', { id: r.id, category, status, when: dateTime(r.time) })}
      </p>
      <Part title={_('What it was trying to do')} text={r.goal} />
      <Part title={_('What happened')} text={r.problem} />
      <Part title={_('What it wishes it had')} text={r.wish} />
      <h4>{_('The situation at the time (attached by the brain automatically)')}</h4>
      <Kv
        pairs={[
          [_('Who'), c.bot],
          [_('Versions'), _('brain {{brain}}, mod {{mod}}', { brain: c.brainVersion ?? '?', mod: c.modVersion ?? '?' })],
          [_('Turn'), c.turn === undefined ? '–' : String(c.turn)],
          [_('Related tasks'), tasks.length === 0 ? '–' : tasks.map(taskText).join(_('; '))],
        ]}
      />
      <Part title={_('What woke this turn')} text={c.instruction} />
      {tools.length === 0 ? null : (
        <details className="fold" open>
          <summary>
            {tools.length === 1
              ? _('The last tool call before this was recorded')
              : _('The last {{n}} tool calls before this was recorded', { n: tools.length })}
          </summary>
          {tools.map((tool, n) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: the calls are a fixed list in the order they were made
            <pre key={n} className="code">{`${tool.tool} ${tool.input}\n→ ${tool.isError ? `${_('[error]')} ` : ''}${tool.result}`}</pre>
          ))}
        </details>
      )}
    </div>
  )
}

function Feedback({ v, data }: { v: FeedbackView; data: FeedbackList }) {
  const { _, t } = useTranslation()
  const list = data.reports ?? []
  const more = data.more ?? 0
  const exported = list.length + more
  const shown = v.report && v.openId === v.report.id ? v.report : null
  const filter = (patch: Partial<FeedbackView>) => {
    update(patch)
    void loadFeedback()
  }
  return (
    <>
      <p className="muted">
        {_(
          'What it noted down here by itself when something seemed wrong while it worked: no suitable tool, a wrong tool result, a manual that does not match reality, something you asked for that it cannot do. Recording the same problem again within a day only adds to its count. {{total}} in all, {{unread}} not seen yet.',
          { total: num(data.total), unread: num(data.unread) },
        )}
      </p>
      <div className="row filters">
        <select aria-label={_('Filter by category')} value={v.category} onChange={(ev) => filter({ category: ev.target.value })}>
          <option value="">{_('All categories')}</option>
          {Object.entries(CATEGORY_LABELS).map(([value, key]) => (
            <option key={value} value={value}>
              {t(key)}
            </option>
          ))}
        </select>
        <select aria-label={_('Filter by status')} value={v.status} onChange={(ev) => filter({ status: ev.target.value })}>
          {STATUS_FILTERS.map(([value, key]) => (
            <option key={value} value={value}>
              {t(key)}
            </option>
          ))}
        </select>
        <span className="flex-1" />
        {/* The export is what the filter shows now, each with the situation it attached */}
        {list.length > 0 ? (
          <a className="button" href={apiUrl(`/feedback/export${feedbackQuery(v)}`)} download="">
            {exported === 1 ? _('Export this 1 entry') : _('Export these {{n}} entries', { n: exported })}
          </a>
        ) : null}
      </div>
      <div className="split">
        <div>
          {list.length === 0 ? (
            <Empty
              title={data.total === 0 ? _('Nothing recorded yet') : _('Nothing matches this filter')}
              hint={data.total === 0 ? _('It records problems by itself when it runs into them.') : _('Try another filter.')}
            />
          ) : (
            <ul className="picks" aria-label={_('Feedback')}>
              {list.map((r) => (
                <li key={r.id}>
                  <ActButton className="pick" aria-current={r.id === v.openId ? 'true' : 'false'} run={() => openFeedback(r.id)}>
                    <span className="flex gap-2 items-baseline flex-wrap wrap-anywhere">
                      <span>{r.title}</span>
                      {r.count > 1 ? <span className="muted">{`×${r.count}`}</span> : null}
                    </span>
                    <span className="line-clamp-2 text-xs text-muted">
                      <Badge text={labelOf(STATUS_LABELS, r.status)} tone={STATUS_TONES[r.status] ?? ''} />
                      <Badge text={labelOf(CATEGORY_LABELS, r.category)} />
                      <span>{` ${when(r.lastTime)}`}</span>
                    </span>
                  </ActButton>
                </li>
              ))}
            </ul>
          )}
          {more > 0 ? (
            <p className="hint">
              {more === 1
                ? _('1 older entry is not listed; the export has everything.')
                : _('{{n}} older entries are not listed; the export has everything.', { n: more })}
            </p>
          ) : null}
        </div>
        {shown ? (
          <FeedbackDetail r={shown} />
        ) : (
          <div className="card detail">
            <Empty
              title={list.length > 0 ? _('Click an entry on the left for details') : ''}
              hint={list.length > 0 ? _('Opening one counts as seeing it; the number in the navigation is how many have not been seen yet.') : ''}
            />
          </div>
        )}
      </div>
    </>
  )
}

export function FeedbackPane({ visit }: { visit: number }) {
  const v = store.use()
  // biome-ignore lint/correctness/useExhaustiveDependencies: every visit to the tab loads it again, as entering the page did
  useEffect(() => {
    void loadFeedback()
  }, [visit])
  if (v.error) return <LoadError message={v.error} retry={() => void loadFeedback()} />
  return v.data ? <Feedback v={v} data={v.data} /> : <Loading />
}
