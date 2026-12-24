'use client'

// "Knowledge → Production planning": the production analyses it calculated, read-only. Static analyses only: the
// upstream planner's English fields stay as they are, and there is no button here that solves or acts in the world.

import { Fragment, type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import { Badge, Empty, Kv, LoadError } from '@/components/ui'
import { N_, _, t, useTranslation } from '@/i18n'
import { apiUrl } from '@/lib/bot'
import { api } from '@/lib/api'
import { dateTime } from '@/lib/format'
import { messageOf, sessionLost } from './common'

interface Paged<T> {
  items: T[]
  offset: number
  limit: number
  total: number
  more: boolean
  nextOffset: number | null
}

interface AnalysisItem {
  id: string
  namePreview?: string
  namePreviewTruncated?: boolean
  status?: unknown
  explanation?: unknown
  outcome?: unknown
  createdAt?: unknown
  parentId?: string
}

interface AnalysisSummary {
  id: string
  createdAt?: unknown
  status?: unknown
  unmetGoals?: unknown
  shortfalls?: unknown
  forcedFlows?: unknown
  externalInputs?: unknown
  issues?: unknown
  assumptions?: unknown
  averageEuT?: unknown
  buildPeakEuT?: unknown
  averageSteamMbPerSecond?: unknown
  buildPeakSteamMbPerSecond?: unknown
  error?: { code?: string; message?: string }
}

interface AnalysisPage extends Paged<unknown> {
  summary: AnalysisSummary
}

const STATES: Record<string, string> = {
  satisfied: N_('Meets the calculation targets'),
  'needs-external-supply': N_('Needs a continuous external supply'),
  'requires-forced-flow': N_('Relies on supply or discharge outside the graph'),
  unmet: N_('Targets or constraints not met'),
  infeasible: N_('Infeasible'),
  unanchored: N_('No valid target'),
  invalid: N_('Input failed the checks'),
  failed: N_('Calculation failed'),
  rejected: N_('Input rejected'),
  calculated: N_('Calculated; check the conditions'),
}
const SECTIONS: [string, string][] = [
  ['machines', N_('Machine counts')],
  ['energy', N_('Running power and steam')],
  ['goals', N_('Targets')],
  ['flows', N_('Material flows')],
  ['shortfalls', N_('Shortages')],
  ['externalInputs', N_('External inputs')],
  ['externalOutputs', N_('External outputs')],
  ['diagnostics', N_('Diagnostics')],
  ['assumptions', N_('Assumptions and limits')],
  ['provenance', N_('Recipe sources')],
  ['nodes', N_('Upstream nodes')],
  ['project', N_('Original plan')],
  ['native', N_('Full upstream report')],
  ['record', N_('Full analysis record')],
]

const number = (value: unknown): string =>
  typeof value === 'number' && Number.isFinite(value) ? value.toLocaleString('en-US', { maximumFractionDigits: 6 }) : '—'
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
const array = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])
const text = (value: unknown): string => (value === undefined || value === null ? '' : String(value))
function statusText(value: unknown): string {
  if (value === undefined || value === null) return _('Not assessed yet')
  const key = STATES[String(value)]
  return key ? t(key) : String(value)
}
const tone = (value: unknown): string =>
  value === 'satisfied' ? 'good' : ['failed', 'invalid', 'rejected', 'infeasible', 'unmet'].includes(String(value)) ? 'bad' : 'warn'
/** When a record was made (an ISO time from the planner); as written when it does not read as a time. */
function stamp(value: unknown): string {
  const ms = typeof value === 'number' ? value : Date.parse(text(value))
  return Number.isFinite(ms) ? dateTime(ms) : text(value)
}

function Json({ value }: { value: unknown }) {
  return (
    <pre className="whitespace-pre-wrap wrap-anywhere max-w-full overflow-auto text-xs leading-[1.5] p-2.5 bg-bg border border-line rounded-[5px]">
      {JSON.stringify(value, null, 2)}
    </pre>
  )
}

function Details({ value, label }: { value: unknown; label?: string }) {
  const { _ } = useTranslation()
  return (
    <details>
      <summary>{label ?? _('All raw fields')}</summary>
      <Json value={value} />
    </details>
  )
}

function MachineRows({ items }: { items: unknown[] }) {
  const { _ } = useTranslation()
  if (!items.length) {
    return <Empty title={_('No machines on this page')} hint={_('This is empty when the calculation failed, no node runs, or paging has reached the end.')} />
  }
  return (
    <div className="in-[.production-report]:overflow-x-auto">
      <table className="production-table w-full [border-collapse:collapse] text-md">
        <thead>
          <tr>
            {[_('Node / shared group'), _('Continuous load'), _('Machines to build'), _('Average EU/t'), _('All parameters')].map((head) => (
              <th key={head}>{head}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {items.map((item, n) => {
            const row = object(item)
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: one page of the planner's rows, in its order
              <tr key={n}>
                <td>
                  <code>{text(row.nodeId) || '—'}</code>
                  {row.shared ? <div className="muted">{_('Shared machines, rounded to whole machines on their combined load')}</div> : null}
                </td>
                <td>{number(row.fractionalMachines)}</td>
                <td>{number(row.buildMachines)}</td>
                <td>{number(row.averageEuT ?? row.euT)}</td>
                <td>
                  <Details value={item} label={_('Running power, steam and upstream fields')} />
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

function EnergyRows({ items }: { items: unknown[] }) {
  const { _ } = useTranslation()
  const totals = items.find((item) => object(item).kind === 'totals')
  const machines = items.filter((item) => object(item).kind === 'machine')
  return (
    <div>
      {totals ? (
        <p className="muted">
          {_(
            'Upstream total EU/t: {{total}} (in Build mode, the nameplate value); the actual average and the full-speed demand of whole machines are listed separately.',
            { total: number(object(totals).totalEuT) },
          )}
        </p>
      ) : null}
      {machines.length ? (
        <div className="in-[.production-report]:overflow-x-auto">
          <table className="production-table w-full [border-collapse:collapse] text-md">
            <thead>
              <tr>
                {[_('Node'), _('Average EU/t'), _('Full-speed EU/t'), _('Avg. steam mB/s'), _('Full-speed steam mB/s'), _('Upstream parameters')].map(
                  (head) => (
                    <th key={head}>{head}</th>
                  ),
                )}
              </tr>
            </thead>
            <tbody>
              {machines.map((item, n) => {
                const row = object(item)
                const energy = object(row.energy)
                return (
                  // biome-ignore lint/suspicious/noArrayIndexKey: one page of the planner's rows, in its order
                  <tr key={n}>
                    <td>
                      <code>{text(row.nodeId)}</code>
                    </td>
                    <td>{number(energy.averageEuT)}</td>
                    <td>{number(energy.buildPeakEuT)}</td>
                    <td>{number(energy.averageSteamMbPerSecond)}</td>
                    <td>{number(energy.buildPeakSteamMbPerSecond)}</td>
                    <td>
                      <Details value={item} label={_('Voltage, amperage and machine type conditions')} />
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <Empty title={_('No machine power use on this page')} hint={_('The full upstream parameters are still in the analysis record.')} />
      )}
    </div>
  )
}

function Entries({ items, section }: { items: unknown[]; section: string }) {
  const { _ } = useTranslation()
  if (section === 'machines') return <MachineRows items={items} />
  if (section === 'energy') return <EnergyRows items={items} />
  if (!items.length) {
    return <Empty title={_('No entries on this page')} hint={_('No entries does not mean the plan works; see the status, targets and diagnostics above.')} />
  }
  return (
    <div className="production-entries">
      {items.map((item, n) => {
        const row = object(item)
        let entry: ReactNode
        if (section === 'flows' && row.kind === 'edge') {
          const flow = object(row.data)
          const resource = object(flow.resource)
          entry = (
            <article className="card production-entry">
              <strong>{`${text(row.id)} · ${text(resource.displayName ?? resource.resourceId ?? resource.key) || _('Material')}`}</strong>
              <Kv
                pairs={[
                  [_('Flow rate'), `${number(flow.transferredPerSecond)} ${resource.kind === 'fluid' ? 'mB/s' : 'item/s'}`],
                  [_('Limit'), text(flow.constraint) || '—'],
                ]}
              />
              <Details value={item} />
            </article>
          )
        } else if ('path' in row) {
          entry = (
            <div className="production-entry">
              <code>{text(row.path) || '/'}</code>
              <Json value={row.value} />
            </div>
          )
        } else {
          entry = <div className="production-entry">{typeof item === 'string' ? <p>{item}</p> : <Json value={item} />}</div>
        }
        // biome-ignore lint/suspicious/noArrayIndexKey: one page of the planner's entries, in its order
        return <Fragment key={n}>{entry}</Fragment>
      })}
    </div>
  )
}

function Pagination({ data, load }: { data: Paged<unknown>; load: (offset: number) => void }) {
  const { _ } = useTranslation()
  return (
    <div className="flex flex-wrap gap-2.5 items-center my-4">
      <button type="button" className="small" disabled={data.offset <= 0} onClick={() => load(Math.max(0, data.offset - data.limit))}>
        {_('Previous')}
      </button>
      <span className="muted">
        {_('{{first}}–{{last}} of {{total}}', { first: data.total ? data.offset + 1 : 0, last: data.offset + data.items.length, total: data.total })}
      </span>
      <button type="button" className="small" disabled={!data.more} onClick={() => load(data.nextOffset ?? 0)}>
        {_('Next')}
      </button>
    </div>
  )
}

/** A part that loads: what came, or why it did not (the request's own words) and what retries it. */
type Loaded<T> = { state: 'loading' } | { state: 'ready'; data: T } | { state: 'failed'; reason: string; retry: () => void }

function AnalysisReport({ id, data, section, load }: { id: string; data: AnalysisPage; section: string; load: (section: string, offset: number) => void }) {
  const { _, t } = useTranslation()
  const summary = data.summary
  const incomplete = array(summary.unmetGoals).length + array(summary.shortfalls).length
  const forced = array(summary.forcedFlows).length
  return (
    <>
      <div className="section-head">
        <h3>{_('Static analysis')}</h3>
        <Badge text={statusText(summary.status)} tone={tone(summary.status)} />
      </div>
      <p className="muted">{`${summary.id} · ${stamp(summary.createdAt)}`}</p>
      <Kv
        pairs={[
          [_('Unmet targets / shortage records'), String(incomplete)],
          [_('Forced supply / discharge outside the graph'), String(forced)],
          [_('External input records'), String(array(summary.externalInputs).length)],
          [_('Average EU/t'), number(summary.averageEuT)],
          [_('Full-speed EU/t of whole machines'), number(summary.buildPeakEuT)],
          [_('Average steam mB/s'), number(summary.averageSteamMbPerSecond)],
          [_('Full-speed steam mB/s of whole machines'), number(summary.buildPeakSteamMbPerSecond)],
          [_('Diagnostic records'), String(array(summary.issues).length)],
          [_('Assumptions / limits'), String(array(summary.assumptions).length)],
        ]}
      />
      {forced ? (
        <p className="border-l-3 border-l-warn py-2.5 px-3 text-warn [background:color-mix(in_srgb,var(--warn)_6%,var(--panel))] wrap-anywhere">
          {_(
            'The upstream solver used supply or discharge from outside the graph. Reaching the target numbers does not mean the supply and the byproducts are taken care of; see the external inputs, shortages and diagnostics.',
          )}
        </p>
      ) : null}
      {summary.error ? (
        <p className="border-l-3 border-l-warn py-2.5 px-3 text-warn [background:color-mix(in_srgb,var(--warn)_6%,var(--panel))] wrap-anywhere">{`${summary.error.code}: ${summary.error.message}`}</p>
      ) : null}
      <p className="muted">
        {_(
          "Items are in item/s and fluids in mB/s (1 GT L = 1 mB). Average power use is not the supply capacity whole machines need to run; for steam, running power and machine type conditions, see the machines' full parameters. The different upstream views of external flows must not be added together.",
        )}
      </p>
      <div className="production-actions flex flex-wrap gap-2.5 items-center my-4">
        <select aria-label={_('Analysis section')} value={section} onChange={(ev) => load(ev.target.value, 0)}>
          {SECTIONS.map(([value, key]) => (
            <option key={value} value={value}>
              {t(key)}
            </option>
          ))}
        </select>
        <a className="button small" href={apiUrl(`/production/export?id=${encodeURIComponent(id)}`)}>
          {_('Download the full analysis JSON')}
        </a>
        <a className="button small" href={apiUrl(`/production/export?id=${encodeURIComponent(id)}&format=project`)}>
          {_('Download the original plan JSON')}
        </a>
      </div>
      <Entries items={data.items} section={section} />
      <Pagination data={data} load={(next) => load(section, next)} />
    </>
  )
}

/** One showing of the analyses: drawn afresh on each visit and on Refresh, as a new list and a new report. */
function Production({ selectedId, onRefresh }: { selectedId: string | undefined; onRefresh: () => void }) {
  const { _ } = useTranslation()
  const [listing, setListing] = useState<Loaded<Paged<AnalysisItem>>>({ state: 'loading' })
  const [report, setReport] = useState<Loaded<{ page: AnalysisPage; section: string }>>({ state: 'loading' })
  // Answers that come back after a newer request, or after this showing is gone, are dropped
  const live = useRef(true)
  const tickets = useRef({ list: 0, report: 0 })
  useEffect(() => {
    live.current = true
    return () => {
      live.current = false
    }
  }, [])

  const loadList = useCallback(async (offset = 0) => {
    const ticket = ++tickets.current.list
    setListing({ state: 'loading' })
    const current = () => live.current && ticket === tickets.current.list
    try {
      const data = await api<Paged<AnalysisItem>>('GET', `/production?offset=${offset}&limit=15`)
      if (current()) setListing({ state: 'ready', data })
    } catch (e) {
      if (current() && !sessionLost(e)) {
        setListing({ state: 'failed', reason: messageOf(e), retry: () => void loadList(offset) })
      }
    }
  }, [])

  const loadReport = useCallback(
    async (section = 'machines', offset = 0) => {
      if (!selectedId) return
      const ticket = ++tickets.current.report
      setReport({ state: 'loading' })
      const current = () => live.current && ticket === tickets.current.report
      try {
        const page = await api<AnalysisPage>(
          'GET',
          `/production/record?id=${encodeURIComponent(selectedId)}&section=${encodeURIComponent(section)}&offset=${offset}&limit=25`,
        )
        if (current()) setReport({ state: 'ready', data: { page, section } })
      } catch (e) {
        if (current() && !sessionLost(e)) {
          setReport({ state: 'failed', reason: messageOf(e), retry: () => void loadReport(section, offset) })
        }
      }
    },
    [selectedId],
  )

  useEffect(() => {
    void loadList()
    void loadReport()
  }, [loadList, loadReport])

  let list: ReactNode
  if (listing.state === 'loading') list = <p className="muted">{_('Loading the list of analyses…')}</p>
  else if (listing.state === 'failed') {
    list = <LoadError message={_('Could not load the list of analyses: {{message}}', { message: listing.reason })} retry={listing.retry} />
  } else {
    const data = listing.data
    list = (
      <>
        {data.items.map((item) => {
          const status = item.status ?? object(item.explanation).status ?? item.outcome
          return (
            <a
              key={item.id}
              className={`card flex flex-col gap-1.75 mb-2 p-3 no-underline [color:inherit] wrap-anywhere hover:border-accent [&.selected]:border-accent [&.selected]:[background:color-mix(in_srgb,var(--accent)_8%,var(--panel))] ${selectedId === item.id ? 'selected' : ''}`}
              href={`#knowledge/production:${encodeURIComponent(item.id)}`}
            >
              <strong>{item.namePreview ?? item.id}</strong>
              {item.namePreviewTruncated ? <small className="muted">{_('Name preview; the full name is in the original plan')}</small> : null}
              <div>
                <Badge text={statusText(status)} tone={tone(status)} />
              </div>
              <small className="muted">{stamp(item.createdAt)}</small>
              {item.parentId ? <small className="muted">{_('Based on {{parent}}', { parent: item.parentId })}</small> : null}
            </a>
          )
        })}
        {data.items.length ? (
          <Pagination data={data} load={(offset) => void loadList(offset)} />
        ) : (
          <Empty
            title={_('No production analyses yet')}
            hint={_(
              'She can build the graph and calculate straight from the local recipes; she needs neither the game client nor a plan imported by the owner.',
            )}
          />
        )}
      </>
    )
  }

  let detail: ReactNode
  if (!selectedId) {
    detail = (
      <Empty
        title={_('Choose an analysis')}
        hint={_(
          'You can have her compare different recipes, machine types, output targets and resource constraints. Each calculation saves a new record and never overwrites earlier plans.',
        )}
      />
    )
  } else if (report.state === 'loading') detail = <p className="muted">{_('Loading the analysis…')}</p>
  else if (report.state === 'failed') {
    detail = <LoadError message={_('Could not load the analysis: {{message}}', { message: report.reason })} retry={report.retry} />
  } else {
    detail = (
      <AnalysisReport id={selectedId} data={report.data.page} section={report.data.section} load={(section, offset) => void loadReport(section, offset)} />
    )
  }

  return (
    <>
      <div className="section-head">
        <h2>{_('Production planning')}</h2>
        <button type="button" className="small" onClick={onRefresh}>
          {_('Refresh')}
        </button>
      </div>
      <p className="muted">
        {_(
          'The analyses she left after building the graph, calculating and revising on her own; you do not have to draw anything first. The upstream English plans and results are kept as they are. These are static predictions, not construction drawings, and they do not prove that the machines, stock, power or piping on site are already enough.',
        )}
      </p>
      <div className={`production-layout${selectedId ? ' has-selected' : ''}`}>
        <div>{list}</div>
        <div className="production-report">{detail}</div>
      </div>
    </>
  )
}

export function ProductionPane({ visit, selectedId }: { visit: number; selectedId: string | undefined }) {
  const [refreshes, setRefreshes] = useState(0)
  return <Production key={`${visit}:${refreshes}`} selectedId={selectedId} onRefresh={() => setRefreshes((n) => n + 1)} />
}
