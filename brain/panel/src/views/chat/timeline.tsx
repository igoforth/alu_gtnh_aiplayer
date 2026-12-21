'use client'

// The timeline drawn on the page: the talk lane on the left, the work lane on the right, aligned row by row (layoutRows
// in lib/logmodel.ts); narrower than 760 px the two stack into one column (the stylesheet). A row draws again only when
// what it shows changes (its rev), so a tool call or fold opened inside it stays open while entries keep arriving.

import { memo } from 'react'
import { dayLabel, sameDay } from '@/lib/format'
import { LEVEL, type Level, type Row, type SideItem, type TimelineItem } from '@/lib/logmodel'
import { ItemView } from './items'
import { type ViewContext, turnOpen } from './state'

/** A row as drawn: the day line above it when the day changed, and what tells whether it must draw again. */
export interface DrawnRow {
  row: Row
  /** The day to write above the row (its first thing's time); undefined on the same day as the row before. */
  day: number | undefined
  rev: string
}

/** What a thing shows: its content, and for a turn whether it is open and running, for a run which routine runs. */
function itemRev(item: TimelineItem, ctx: ViewContext, names: number): string {
  if (item.type === 'work') return `${item.rev}:${turnOpen(item, ctx) ? 1 : 0}:${ctx.liveTurns.has(item.turn.id) ? 1 : 0}:${names}`
  if (item.type === 'run') return `${item.rev}:${ctx.runningRoutine}:${names}`
  return item.rev
}

/** The rows with their day lines (days do not change with the status; revs do). */
export function withDays(rows: readonly Row[]): { row: Row; day: number | undefined }[] {
  let prevTime: number | undefined
  return rows.map((row) => {
    const first = row.both ?? row.left[0] ?? row.right[0]
    const time = first?.time ?? 0
    const day = prevTime === undefined || !sameDay(prevTime, time) ? time : undefined
    prevTime = time
    return { row, day }
  })
}

export function drawRows(rows: readonly { row: Row; day: number | undefined }[], ctx: ViewContext, level: Level, names: number): DrawnRow[] {
  return rows.map(({ row, day }) => {
    const items = row.both ? [row.both] : [...row.left, ...row.right]
    return { row, day, rev: `${day ?? ''}|${level}|${items.map((i) => `${i.key}=${itemRev(i, ctx, names)}`).join(',')}` }
  })
}

function Cell({ items, lane, ctx }: { items: SideItem[]; lane: 'talk' | 'work'; ctx: ViewContext }) {
  return (
    <div className={`lane ${lane}`}>
      {items.map((item, n) => (
        <ItemView key={item.key} item={item} prev={items[n - 1]} ctx={ctx} />
      ))}
    </div>
  )
}

const RowView = memo(
  function RowView({ drawn, ctx }: { drawn: DrawnRow; ctx: ViewContext }) {
    const { row, day } = drawn
    const dayLine = day !== undefined ? <div className="day">{dayLabel(day)}</div> : null
    if (row.both) {
      return (
        <div className="trow span">
          {dayLine}
          <div className="lane both">
            <ItemView item={row.both} prev={undefined} ctx={ctx} />
          </div>
        </div>
      )
    }
    return (
      <div className={`trow${row.left.length === 0 ? ' no-talk' : ''}${row.right.length === 0 ? ' no-work' : ''}`}>
        {dayLine}
        <Cell items={row.left} lane="talk" ctx={ctx} />
        <Cell items={row.right} lane="work" ctx={ctx} />
      </div>
    )
  },
  // Everything a row shows is in its rev: the context changes every second and must not draw it again by itself
  (a, b) => a.drawn.rev === b.drawn.rev,
)

export function TimelineView({ rows, level, ctx }: { rows: DrawnRow[]; level: Level; ctx: ViewContext }) {
  return (
    <div aria-live="polite" className={`timeline${level === LEVEL.talk ? ' talk-only' : ''}`}>
      {rows.map((drawn) => (
        <RowView key={drawn.row.key} drawn={drawn} ctx={ctx} />
      ))}
    </div>
  )
}
