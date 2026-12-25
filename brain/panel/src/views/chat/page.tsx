'use client'

// The Chat page: on the left what was said (players, it, what you said on the panel), on the right the work beneath it
// (a turn → each model step → each tool). The two sides are aligned row by row, top to bottom in time; the latest is at
// the bottom. Scrolling to the top fetches earlier entries; away from the bottom, "Back to latest" brings it back.
// The bar on top chooses how much to show: talk only / plus the model's decisions / everything (plus game events and
// notes). The box at the bottom talks to it directly.

import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Segmented } from '@/components/ui'
import { useTranslation } from '@/i18n'
import { act } from '@/lib/api'
import { actions, usePanel } from '@/lib/data'
import { LEVEL, type Level, layoutRows } from '@/lib/logmodel'
import { entryCount, lastId, loadOlder, logStore, useLog, useTimeline } from '@/lib/logstore'
import { useItemNames } from '@/lib/names'
import { useNarrow } from '@/lib/narrow'
import type { PageProps } from '../types'
import { chatDraft, openVersion, saveLevel, savedLevel, setTurnsOpen, turnOpen, viewContext } from './state'
import { TimelineView, drawRows, withDays } from './timeline'

const LEVELS = [LEVEL.talk, LEVEL.work, LEVEL.all] as const
const levelOf = (value: string): Level => LEVELS.find((l) => String(l) === value) ?? LEVEL.work

/** Within this of the bottom counts as at the bottom: new entries keep it there. */
const AT_BOTTOM_PX = 60
/** Within this of the top fetches earlier entries. */
const AT_TOP_PX = 40

export function ChatPage(_props: PageProps) {
  const { _ } = useTranslation()
  const s = usePanel()
  const log = useLog()
  const timeline = useTimeline()
  const names = useItemNames()
  openVersion.use()
  const [level, setLevel] = useState<Level>(savedLevel)
  const [draft, setDraft] = useState(chatDraft.text)
  const [sending, setSending] = useState(false)
  const scroller = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  /** At the bottom: new entries keep it there. */
  const pinned = useRef(true)
  const [jumpHidden, setJumpHidden] = useState(true)
  /** The newest entry when it left the bottom: anything newer and "Back to latest" says there is more. */
  const seenUpTo = useRef(0)

  const rows = useMemo(() => withDays(layoutRows(timeline.items, level)), [timeline, level])
  const ctx = viewContext(timeline, s.status, level)
  const drawn = drawRows(rows, ctx, level, names)

  const setPinned = (at: boolean) => {
    pinned.current = at
    if (at) seenUpTo.current = lastId()
    setJumpHidden(at)
  }

  const toBottom = () => {
    const el = scroller.current
    if (el) el.scrollTop = el.scrollHeight
    setPinned(true)
  }

  // Entries came or the level changed: down to the latest when the viewer was there (also on coming to the page)
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs after each new set of rows, which is what it follows
  useLayoutEffect(() => {
    const el = scroller.current
    if (el && pinned.current) {
      el.scrollTop = el.scrollHeight
      seenUpTo.current = lastId()
    }
  }, [rows])

  async function older(): Promise<void> {
    const el = scroller.current
    // How far the view is from the end: once the earlier batch is drawn, the view goes back to the same entry
    const fromEnd = el ? el.scrollHeight - el.scrollTop : 0
    const added = await loadOlder()
    if (added > 0 && el) {
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          el.scrollTop = el.scrollHeight - fromEnd
        }),
      )
    }
  }

  function onScroll(): void {
    const el = scroller.current
    if (!el) return
    setPinned(el.scrollHeight - el.scrollTop - el.clientHeight < AT_BOTTOM_PX)
    // At the top: fetch earlier entries by itself
    const state = logStore.get()
    if (el.scrollTop < AT_TOP_PX && state.more !== false && state.canPage !== false && !state.loadingOlder && entryCount() > 0) void older()
  }

  function changeLevel(next: Level): void {
    saveLevel(next)
    setLevel(next)
  }

  /** Collapses every turn that is open on the page. */
  function collapseAll(): void {
    const keys: string[] = []
    for (const { row } of rows) {
      for (const item of [...row.left, ...row.right]) {
        if (item.type === 'work' && item.index === 0 && turnOpen(item, ctx)) keys.push(item.turn.key)
      }
    }
    setTurnsOpen(keys, false)
  }

  async function send(): Promise<void> {
    const text = draft.trim()
    if (!text || sending) return
    setSending(true)
    const ok = await act(() => actions.command(text))
    setSending(false)
    if (ok) {
      chatDraft.text = ''
      setDraft('')
      toBottom()
    }
    input.current?.focus()
  }

  const streamText = { connecting: _('Connecting…'), live: _('Updating live'), retrying: _('Live updates dropped, reconnecting…'), off: '' }[log.stream] ?? ''
  let olderBar = null
  if (log.loadingOlder) olderBar = <span className="muted">{_('Loading earlier entries…')}</span>
  else if (log.olderError) {
    olderBar = (
      <>
        <span className="bad">{_('Could not load earlier entries: {{error}}', { error: log.olderError })}</span>
        <button type="button" className="small" onClick={() => void older()}>
          {_('Try again')}
        </button>
      </>
    )
  } else if (log.canPage === false) {
    olderBar = (
      <span className="muted">
        {_('This is the earliest entry the brain keeps in memory; this version of the brain cannot page back through the log files.')}
      </span>
    )
  } else if (log.more === false) {
    olderBar = <span className="muted">{_("That's the start: older entries have expired and been deleted (they are kept for 14 days).")}</span>
  } else if (entryCount() > 0) {
    olderBar = (
      <button type="button" className="small quiet" onClick={() => void older()}>
        {_('Show earlier')}
      </button>
    )
  }

  const narrow = useNarrow()
  const audience = _(
    'Only it sees what you send here; it does not show up in the game chat. Its words are above, each marked with where it said them: public chat (everyone in the game sees it), whisper → someone, or panel only (only you see it).',
  )
  const placeholder = s.overview
    ? _('Talk to {{name}} directly as the owner. Enter sends, Shift+Enter starts a new line', { name: s.overview.bot?.name ?? _('it') })
    : _('Talk to it directly as the owner. Enter sends, Shift+Enter starts a new line')

  return (
    <section id="page-chat" className={`page page-chat${level === LEVEL.talk ? ' talk-only' : ''}`} aria-label={_('Chat')}>
      <div className="chat-bar flex items-center gap-3 flex-wrap mb-2">
        <Segmented
          options={[
            { value: String(LEVEL.talk), label: _('Talk only'), title: _('What players said, what it said, and what you said on the panel') },
            {
              value: String(LEVEL.work),
              label: _("Plus the model's decisions"),
              title: _('Adds every turn: each model step, the tools it called, runs of the programs it wrote, and errors'),
            },
            { value: String(LEVEL.all), label: _('Everything'), title: _('Adds game events (system messages, tasks starting…) and all the notes') },
          ]}
          value={String(level)}
          onChange={(value) => changeLevel(levelOf(value))}
          label={_('How much to show')}
        />
        <span className={`text-sm ${log.stream === 'retrying' ? 'bad' : 'muted'}`}>{streamText}</span>
        <span className="flex-1" />
        <button type="button" className="small quiet" title={_('Collapse every turn that is open')} onClick={collapseAll}>
          {_('Collapse all')}
        </button>
      </div>
      <div
        className="grid grid-cols-[minmax(0,5fr)_minmax(0,7fr)] pb-1 pr-2.5 border-b border-b-line items-baseline in-[.page-chat.talk-only]:hidden phone:hidden"
        aria-hidden="true"
      >
        <span className="lane-head text-xs text-faint tracking-[0.04em] [&.work]:pl-4 talk">{_('What was said')}</span>
        <span className="lane-head text-xs text-faint tracking-[0.04em] [&.work]:pl-4 work">{_('What was done')}</span>
      </div>
      <div className="relative flex-1 min-h-0">
        <div
          ref={scroller}
          className="log-scroll h-full overflow-y-auto pr-2.5 [scrollbar-gutter:stable] focus-visible:[outline-offset:-2px]"
          tabIndex={0}
          aria-label={_('Conversation and activity log')}
          onScroll={onScroll}
        >
          <div className="older text-center py-2 text-sm min-h-8.5">{olderBar}</div>
          <TimelineView rows={drawn} level={level} ctx={ctx} />
          <div className="text-center py-15" hidden={entryCount() > 0}>
            <p className="font-semibold mt-0 mb-1 in-[.empty.bad]:text-bad">{_('Nothing logged yet')}</p>
            <p className="hint">{_('Say something to it below, or call its name in the game.')}</p>
          </div>
        </div>
        <button
          type="button"
          className="jump absolute left-[50%] bottom-3 [transform:translateX(-50%)] rounded-full py-1.25 px-4 bg-accent-bg border-accent hover:bg-hover hover:border-faint [box-shadow:0_4px_14px_rgba(0,0,0,0.5)]"
          hidden={jumpHidden}
          onClick={toBottom}
        >
          {lastId() > seenUpTo.current ? _('Back to latest (new entries)') : _('Back to latest')}
        </button>
      </div>
      <form
        className="composer flex gap-2 mt-2 items-end"
        onSubmit={(ev) => {
          ev.preventDefault()
          void send()
        }}
      >
        <textarea
          ref={input}
          rows={2}
          maxLength={2000}
          placeholder={narrow ? _('Message {{name}}', { name: s.overview?.bot?.name ?? _('it') }) : placeholder}
          aria-label={_('Give it an instruction')}
          value={draft}
          onChange={(ev) => {
            chatDraft.text = ev.currentTarget.value
            setDraft(chatDraft.text)
          }}
          onKeyDown={(ev) => {
            if (ev.key === 'Enter' && !ev.shiftKey && !ev.nativeEvent.isComposing) {
              ev.preventDefault()
              void send()
            }
          }}
        />
        <button type="submit" className="primary" disabled={sending}>
          {_('Send')}
        </button>
      </form>
      {narrow ? (
        <details className="hint composer-hint mt-1 mb-0">
          <summary>{_('Who sees what you send?')}</summary>
          {audience}
        </details>
      ) : (
        <p className="hint composer-hint mt-1 mb-0">{audience}</p>
      )}
    </section>
  )
}
