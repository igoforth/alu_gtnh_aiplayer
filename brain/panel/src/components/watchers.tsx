'use client'

// Shared watchers display used on both the "Now" tab (live active watchers) and Settings → History and reminders
// (predicate watchers alongside Reminders).

import { ActButton, Badge } from '@/components/ui'
import { type Translate, useTranslation } from '@/i18n'
import { api } from '@/lib/api'
import { refresh } from '@/lib/data'
import { dateTime, duration, when } from '@/lib/format'
import type { WatcherItem, WatcherPos } from '@/lib/types'

function formatPos(at: WatcherPos): string {
  const base = `${at.x}, ${at.y}, ${at.z}`
  return at.dim !== undefined ? `${base} (dim ${at.dim})` : base
}

function compareSymbol(op: 'gte' | 'lte' | 'gt' | 'lt'): string {
  switch (op) {
    case 'gte':
      return '≥'
    case 'lte':
      return '≤'
    case 'gt':
      return '>'
    case 'lt':
      return '<'
  }
}

export function watcherKindLabel(w: WatcherItem, _: Translate): string {
  switch (w.trigger.kind) {
    case 'time':
      return _('Time')
    case 'machine':
      return _('Machine')
    case 'item_count':
      return _('Items')
    case 'fluid_level':
      return _('Fluid')
    case 'player_nearby':
      return _('Player')
  }
}

export function watcherSummary(w: WatcherItem, _: Translate): string {
  const t = w.trigger
  switch (t.kind) {
    case 'time':
      return dateTime(t.dueAt)
    case 'machine': {
      const pos = formatPos(t.at)
      switch (t.state) {
        case 'idle':
          return _('{{pos}} is idle', { pos })
        case 'busy':
          return _('{{pos}} is busy', { pos })
        case 'unformed':
          return _('{{pos}} is unformed', { pos })
        case 'switched_off':
          return _('{{pos}} is switched off', { pos })
        case 'progress_gte':
          return _('{{pos}} progress ≥ {{pct}}%', { pos, pct: Math.round((t.value ?? 0) * 100) })
        case 'progress_lte':
          return _('{{pos}} progress ≤ {{pct}}%', { pos, pct: Math.round((t.value ?? 0) * 100) })
      }
    }
    case 'item_count': {
      const item = t.ore
        ? `ore:${t.ore}`
        : t.meta !== undefined
          ? `${t.id ?? ''}@${t.meta}`
          : (t.id ?? '')
      const op = compareSymbol(t.op)
      const where = t.radius && t.radius > 0 ? _('{{pos}} (r={{r}})', { pos: formatPos(t.at), r: t.radius }) : formatPos(t.at)
      return _('{{item}} {{op}} {{count}} at {{where}}', { item, op, count: t.count, where })
    }
    case 'fluid_level': {
      const fluid = t.fluid || _('any fluid')
      return _('{{fluid}} {{op}} {{mb}} mB at {{pos}}', { fluid, op: compareSymbol(t.op), mb: t.mb, pos: formatPos(t.at) })
    }
    case 'player_nearby': {
      const who = t.player || _('any player')
      const pos = formatPos(t.at)
      return t.present === false
        ? _('{{who}} leaves {{r}} blocks of {{pos}}', { who, r: t.radius, pos })
        : _('{{who}} within {{r}} blocks of {{pos}}', { who, r: t.radius, pos })
    }
  }
}

export function watcherStatus(w: WatcherItem, _: Translate): { text: string; tone: string; title?: string } {
  if (!w.enabled) {
    return {
      text: _('Disabled'),
      tone: 'bad',
      ...(w.lastError ? { title: w.lastError } : {}),
    }
  }
  if (w.trigger.kind === 'time') return { text: _('Scheduled'), tone: '' }
  if (w.lastState === 'true') return { text: _('Matched'), tone: 'ok' }
  if (w.lastState === 'unknown') return { text: _('Unknown'), tone: 'warn' }
  if (w.confirmPolls && w.confirmPolls > 1 && w.matchStreak && w.matchStreak > 0) {
    return { text: _('Confirming ({{k}}/{{n}})', { k: w.matchStreak, n: w.confirmPolls }), tone: 'warn' }
  }
  return { text: _('Watching'), tone: '' }
}

function WatcherMeta({ w }: { w: WatcherItem }) {
  const { _ } = useTranslation()
  const parts: string[] = []
  if (w.trigger.kind !== 'time') parts.push(_('every {{interval}}', { interval: duration(w.intervalMs) }))
  if (w.mode === 'edge') {
    parts.push(w.cooldownMs ? _('edge · cooldown {{d}}', { d: duration(w.cooldownMs) }) : _('edge'))
  }
  if (w.lastCheckedAt !== undefined) parts.push(_('checked {{time}}', { time: when(w.lastCheckedAt) }))
  if (w.lastFiredAt !== undefined) parts.push(_('fired {{time}}', { time: when(w.lastFiredAt) }))
  if (w.expiresAt !== undefined) parts.push(_('expires {{time}}', { time: dateTime(w.expiresAt) }))
  if (w.errors && w.errors > 0) parts.push(_('{{n}} error(s)', { n: w.errors }))
  if (parts.length === 0) return null
  return <div className="muted" style={{ fontSize: '0.85em' }}>{parts.join(' · ')}</div>
}

export function WatcherRow({ w, two, compact = false }: { w: WatcherItem; two: boolean; compact?: boolean }) {
  const { _ } = useTranslation()
  const status = watcherStatus(w, _)
  return (
    <li key={w.id} style={{ alignItems: 'flex-start', flexWrap: 'wrap', gap: '0.45rem' }}>
      <Badge text={watcherKindLabel(w, _)} />
      <Badge text={status.text} tone={status.tone} title={status.title} />
      {two ? (
        <Badge
          text={w.line === 'work' ? _('Work') : _('Talk')}
          title={w.line === 'work' ? _('Wakes the work line when triggered') : _('Wakes the talk line when triggered')}
        />
      ) : null}
      <div className="grow" style={{ minWidth: '14rem' }}>
        <div>
          <strong>{w.note}</strong>
          {w.label ? <span className="muted mono">{` [${w.label}]`}</span> : null}
        </div>
        <div className="muted mono" style={{ fontSize: '0.9em' }}>{watcherSummary(w, _)}</div>
        {compact ? null : <WatcherMeta w={w} />}
        {!w.enabled && w.lastError ? (
          <div style={{ fontSize: '0.85em', color: 'var(--bad)' }}>{_('Last error: {{error}}', { error: w.lastError })}</div>
        ) : null}
      </div>
      <ActButton
        className="small danger"
        run={() => (confirm(_('Remove this watcher?\n{{note}}', { note: w.note })) ? api('DELETE', '/watchers', { id: w.id }) : undefined)}
        ok={_('Removed')}
        after={() => void refresh()}
      >
        {_('Remove')}
      </ActButton>
    </li>
  )
}
