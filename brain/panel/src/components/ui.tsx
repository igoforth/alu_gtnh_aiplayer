'use client'

// The small pieces every page uses: badges, key-value lists, form fields, empty and failed states, progress bars,
// segmented choices, sub-tabs, buttons that run an action, sentences with a link inside, and ticking durations.
// They render the same elements and classes the panel's stylesheet (app/panel.css) is written for.

import { type ButtonHTMLAttributes, Fragment, type ReactNode, useState } from 'react'
import { useTranslation } from '@/i18n'
import { act } from '@/lib/api'
import { useClock } from '@/lib/clock'
import { serverNow } from '@/lib/data'
import { duration } from '@/lib/format'

export function Badge({ text, tone = '', title }: { text: ReactNode; tone?: string; title?: string | undefined }) {
  return (
    <span className={tone ? `badge ${tone}` : 'badge'} title={title}>
      {text}
    </span>
  )
}

/** A key-value list; falsy pairs are left out. */
export function Kv({ pairs }: { pairs: (readonly [ReactNode, ReactNode] | null | undefined | false)[] }) {
  return (
    <dl className="kv grid grid-cols-[auto_minmax(0,1fr)] gap-x-3.5 gap-y-0.75 m-0">
      {pairs.map((pair, n) =>
        pair ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: the pairs are a fixed list in the order written
          <Fragment key={n}>
            <dt>{pair[0]}</dt>
            <dd>{pair[1]}</dd>
          </Fragment>
        ) : null,
      )}
    </dl>
  )
}

/** A form field: its label (for the control with id `htmlFor`), the control, and a hint under it. `wide` takes the whole width of the fields. */
export function Field({
  label,
  htmlFor,
  hint,
  wide,
  hidden,
  children,
}: {
  label: ReactNode
  htmlFor: string
  hint?: ReactNode
  wide?: boolean | undefined
  hidden?: boolean | undefined
  children: ReactNode
}) {
  return (
    <div className={wide ? 'field-wide' : 'field'} hidden={hidden}>
      <label htmlFor={htmlFor}>{label}</label>
      {children}
      {hint ? <p className="hint">{hint}</p> : null}
    </div>
  )
}

/** What an empty place says: a title, and under it what to do. */
export function Empty({ title, hint }: { title: ReactNode; hint?: ReactNode }) {
  return (
    <div className="empty">
      <p className="font-semibold mt-0 mb-1 in-[.empty.bad]:text-bad">{title}</p>
      {hint ? <p className="hint">{hint}</p> : null}
    </div>
  )
}

/** A part that did not load: why stays on the page, with a retry. */
export function LoadError({ message, retry }: { message: ReactNode; retry?: (() => void) | undefined }) {
  const { _ } = useTranslation()
  return (
    <div className="empty bad">
      <p className="font-semibold mt-0 mb-1 in-[.empty.bad]:text-bad">{message}</p>
      {retry ? (
        <button type="button" className="small" onClick={retry}>
          {_('Retry')}
        </button>
      ) : null}
    </div>
  )
}

/** A progress bar. ratio 0–1; null is unknown progress (drawn moving back and forth). */
export function ProgressBar({ ratio, tone = '' }: { ratio: number | null; tone?: string }) {
  return (
    <div
      className={`progress ${tone}${ratio === null ? ' unknown' : ''}`}
      role="progressbar"
      aria-valuenow={ratio === null ? undefined : Math.round(ratio * 100)}
    >
      <div style={ratio === null ? undefined : { width: `${Math.round(Math.max(0, Math.min(1, ratio)) * 100)}%` }} />
    </div>
  )
}

export interface SegmentedOption<T extends string> {
  value: T
  label: ReactNode
  title?: string
}

/** A row of mutually exclusive buttons. Clicking the chosen one again does nothing. */
export function Segmented<T extends string>({
  options,
  value,
  onChange,
  label,
}: {
  options: SegmentedOption<T>[]
  value: T
  onChange: (value: T) => void
  label?: string
}) {
  return (
    <div className="segmented inline-flex border border-line-strong rounded-[7px] overflow-hidden" role="radiogroup" aria-label={label}>
      {options.map((opt) => (
        <button
          key={opt.value}
          type="button"
          role="radio"
          title={opt.title}
          aria-checked={opt.value === value ? 'true' : 'false'}
          onClick={() => {
            if (opt.value !== value) onChange(opt.value)
          }}
        >
          {opt.label}
        </button>
      ))}
    </div>
  )
}

interface SubTab {
  id: string
  label: ReactNode
}

function SubTabs({ tabs, current, onPick }: { tabs: SubTab[]; current: string; onPick: (id: string) => void }) {
  return (
    <div className="subtabs flex gap-1 border-b border-b-line mb-4 overflow-x-auto" role="tablist">
      {tabs.map((tab) => (
        <button key={tab.id} type="button" role="tab" aria-selected={tab.id === current ? 'true' : 'false'} data-id={tab.id} onClick={() => onPick(tab.id)}>
          {tab.label}
        </button>
      ))}
    </div>
  )
}

interface TabbedPageProps<T extends string> {
  /** The page's name in the address. */
  name: string
  title: string
  tabs: { id: T; label: ReactNode }[]
  current: T
  /** What is in a tab's box; the boxes of the other tabs are hidden. */
  pane: (id: T) => ReactNode
}

/** A page with a second row of tabs inside (Knowledge, Build, Settings). */
export function TabbedPage<T extends string>({ name, title, tabs, current, pane }: TabbedPageProps<T>) {
  return (
    <section id={`page-${name}`} className="page" aria-label={title}>
      <h1 className="page-title">{title}</h1>
      <SubTabs
        tabs={tabs}
        current={current}
        onPick={(id) => {
          location.hash = `#${name}/${id}`
        }}
      />
      {tabs.map((tab) => (
        <div key={tab.id} data-tab={tab.id} hidden={tab.id !== current}>
          {pane(tab.id)}
        </div>
      ))}
    </section>
  )
}

/** The tabs shown so far, this one included: a pane is drawn the first time it is shown and kept after that. */
export function useShownTabs<T extends string>(current: T): ReadonlySet<T> {
  const [shown, setShown] = useState<ReadonlySet<T>>(() => new Set([current]))
  // Updated while rendering: the tab asked for is drawn in the same pass
  if (!shown.has(current)) setShown(new Set([...shown, current]))
  return shown
}

type ButtonProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'onClick' | 'type'>

/**
 * A button that runs an action: disabled while it runs, shows `ok` when it succeeds and the reason when it fails
 * (act() in lib/api.ts). `after` runs once it has settled, with the result (undefined when it failed), like
 * `act(…).then(after)`. A `run` that returns undefined (the viewer said no to a confirm) does nothing.
 */
export function ActButton<T>({
  run,
  ok,
  after,
  children,
  disabled,
  ...rest
}: ButtonProps & { run: () => Promise<T> | undefined; ok?: string | undefined; after?: (result: T | undefined) => void }) {
  const [busy, setBusy] = useState(false)
  return (
    <button
      type="button"
      {...rest}
      disabled={busy || disabled}
      onClick={async () => {
        const started = run()
        if (!started) return
        setBusy(true)
        const result = await act(() => started, ok)
        setBusy(false)
        after?.(result)
      }}
    >
      {children}
    </button>
  )
}

/**
 * A sentence with an element (usually a link) inside it: the key has a placeholder where it goes, filled with LINK,
 * so each language puts it where it belongs. withLink(_('… {{link}} …', { link: LINK }), <a …/>) → children.
 */
export const LINK = '\u0001'
export function withLink(sentence: string, link: ReactNode): ReactNode {
  const at = sentence.indexOf(LINK)
  if (at < 0) return [sentence, <Fragment key="link">{link}</Fragment>]
  return [sentence.slice(0, at), <Fragment key="link">{link}</Fragment>, sentence.slice(at + LINK.length)]
}

/**
 * A translated phrase with elements in it: the text around each {{name}} goes in a muted span, and nodes[name] in its
 * place. Leave those placeholders out of the vars, so they reach here as written.
 */
export function phrase(text: string, nodes: Record<string, ReactNode>): ReactNode[] {
  return text.split(/\{\{(\w+)\}\}/).map((part, n) =>
    n % 2 === 1 ? (
      // biome-ignore lint/suspicious/noArrayIndexKey: the pieces of one sentence, in order
      <Fragment key={n}>{nodes[part]}</Fragment>
    ) : part ? (
      // biome-ignore lint/suspicious/noArrayIndexKey: the pieces of one sentence, in order
      <span key={n} className="muted">
        {part}
      </span>
    ) : null,
  )
}

/** A select's options: the value of each and its words. */
export const Choices = ({ of }: { of: readonly (readonly [value: string, text: ReactNode])[] }) =>
  of.map(([value, text]) => (
    <option key={value} value={value}>
      {text}
    </option>
  ))

/**
 * A duration that ticks, on the brain's clock: "Running for 12 s". `label` goes in front. Re-renders every second.
 */
export function Since({ since, label = '', className, title }: { since: number; label?: string; className?: string | undefined; title?: string | undefined }) {
  useClock()
  return (
    <span className={className} title={title}>
      {`${label} ${duration(Math.max(0, serverNow() - since))}`.trim()}
    </span>
  )
}
