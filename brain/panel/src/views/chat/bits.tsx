'use client'

// Small pieces the timeline's items share: a time, a fold of long text, a tool's arguments read as a sentence.

import { type SyntheticEvent, useState } from 'react'
import { _ } from '@/i18n'
import { describeArgs } from '@/lib/logmodel'
import { itemName } from '@/lib/names'
import { clock, compact, dateTime } from '@/lib/format'
import { isOpen, rememberOpen } from './state'

export function Time({ ms }: { ms: number }) {
  return (
    <time className="time" title={dateTime(ms)}>
      {clock(ms)}
    </time>
  )
}

export function tokensText(input: number | undefined, output: number | undefined, cache: number | undefined): string {
  if (typeof input !== 'number') return ''
  return cache
    ? _('in {{input}} (cached {{cached}}) · out {{output}}', { input: compact(input), cached: compact(cache), output: compact(output ?? 0) })
    : _('in {{input}} · out {{output}}', { input: compact(input), output: compact(output ?? 0) })
}

/**
 * A <details> that remembers being opened under `key` (a redraw or another visit finds it as it was left). What is
 * inside is drawn only once it is open.
 */
export function useDetails(key: string): { open: boolean; onToggle: (ev: SyntheticEvent<HTMLDetailsElement>) => void } {
  const [open, setOpen] = useState(() => isOpen(key, false))
  return {
    open,
    onToggle: (ev) => {
      const now = ev.currentTarget.open
      rememberOpen(key, now)
      setOpen(now)
    },
  }
}

/** A fold of long text. */
export function Fold({ title, text, k, cls = '' }: { title: string; text: string; k: string; cls?: string }) {
  const { open, onToggle } = useDetails(k)
  return (
    <details className="fold" open={open} onToggle={onToggle}>
      <summary>{title}</summary>
      <pre className={`code ${cls}`}>{open ? text : ''}</pre>
    </details>
  )
}

/** A tool's arguments, collapsed: as a sentence when they read as one, otherwise as they are (monospace). */
export function ArgsText({ raw, fallback }: { raw: unknown; fallback: string | undefined }) {
  const said = describeArgs(raw, itemName)
  if (said !== undefined) return said === '' ? null : <span className="tool-args said">{said}</span>
  return fallback ? <span className="tool-args">{fallback}</span> : null
}
