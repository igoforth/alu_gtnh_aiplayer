'use client'

// One thing on the timeline: something said, an exchange between the two lines, a stretch of a turn (its model steps
// and the tools each called), a note, a run of game events. Tool calls and runs of programs are in tools.tsx.

import type { ReactElement, ReactNode } from 'react'
import { PlayerHead } from '@/components/sprites'
import { Since } from '@/components/ui'
import { N_, _, t, useTranslation } from '@/i18n'
import { useBotSkin } from '@/lib/data'
import { clock, dateTime, duration } from '@/lib/format'
import {
  CLOSING_HINT,
  type EventLine,
  type EventsItem,
  LEVEL,
  type MsgItem,
  type NoteItem,
  type RelayItem,
  type Step,
  type StepNote,
  type TimelineItem,
  type TimelineTurn,
  type WorkItem,
  turnTag,
} from '@/lib/logmodel'
import { Fold, Time, tokensText, useDetails } from './bits'
import { type ViewContext, setTurnsOpen, turnOpen } from './state'
import { Run, Tool, pick } from './tools'

const STOP_REASONS: Readonly<Record<string, string>> = {
  tool_calls: N_('Wants to call tools'),
  end: N_('Finished writing'),
  truncated: N_('Cut off at the output limit'),
  other: N_('Stopped for another reason'),
  error: N_('Error'),
  halted: N_('Halted'),
}
/** The ticking "In progress 3 min 05 s", "Thinking now 8 s": the words before the duration. */
const IN_PROGRESS = N_('In progress')
const THINKING_NOW = N_('Thinking now')

// ── Something said ──

/** A player's name has a colour of its own: the same person always the same one. */
function nameHue(name: string): number {
  let x = 7
  for (const ch of name) x = (x * 31 + (ch.codePointAt(0) ?? 0)) >>> 0
  return x % 360
}

/**
 * Where it was said: public chat (everyone in the game sees it), a whisper (→ to whom), or only on the panel (nobody in
 * the game sees it). What the owner said on the panel already reads "You (panel)".
 */
function ChannelChip({ item }: { item: MsgItem }) {
  const { _ } = useTranslation()
  if (item.role === 'owner') return null
  if (item.channel === 'panel') {
    return (
      <span className="ch ch-panel" title={_('Written to you by the talk line: only on the panel; nobody in the game sees it')}>
        {_('Panel only')}
      </span>
    )
  }
  if (item.channel === 'whisper') {
    if (item.role === 'bot') {
      return (
        <span
          className="ch ch-whisper"
          title={item.to ? _('Whispered to {{player}} in the game: only they see it', { player: item.to }) : _('A whisper in the game')}
        >
          {item.to ? _('Whisper → {{player}}', { player: item.to }) : _('Whisper')}
        </span>
      )
    }
    return (
      <span className="ch ch-whisper" title={_('Whispered to it in the game: nobody else sees it')}>
        {_('Whispered to it')}
      </span>
    )
  }
  return (
    <span className="ch ch-public" title={_('Public chat in the game: everyone on the server sees it')}>
      {_('Public chat')}
    </span>
  )
}

function Msg({ item, prev }: { item: MsgItem; prev: TimelineItem | undefined }) {
  const { _ } = useTranslation()
  const skin = useBotSkin()
  const grouped =
    prev?.type === 'msg' &&
    prev.role === item.role &&
    prev.who === item.who &&
    prev.channel === item.channel &&
    prev.to === item.to &&
    prev.program === item.program &&
    item.time - prev.time < 120000
      ? prev
      : undefined
  const who = item.role === 'owner' ? _('You (panel)') : item.who
  return (
    <div
      className={`msg from-${item.role} at-${item.channel ?? 'public'}${item.whisper ? ' whisper' : ''}${grouped ? ' grouped' : ''}${item.role === 'player' && item.note ? ' unheard' : ''}`}
    >
      {grouped ? null : (
        <div className="msg-meta">
          {item.role === 'bot' ? <PlayerHead name={item.who} skin={skin} scale={2} /> : null}
          <span className="who" style={item.role === 'player' ? { color: `hsl(${nameHue(item.who)}, 55%, 70%)` } : undefined}>
            {who}
          </span>
          <ChannelChip item={item} />
          {item.program ? (
            <span className="ch ch-program" title={_('This line was said by the program for it; the model did not write it')}>
              {_('Said by the program')}
            </span>
          ) : null}
          <Time ms={item.time} />
        </div>
      )}
      <div className="bubble" title={grouped ? dateTime(item.time) : undefined}>
        {item.text}
      </div>
      {/* Several lines in a row with the same note ("did not wake the model: another bot said it"): under the first only */}
      {item.note && !(grouped && grouped.note === item.note) ? <div className={`msg-note${item.sent ? ' warn' : ''}`}>{item.note}</div> : null}
    </div>
  )
}

// ── An exchange between the two lines ──

/**
 * One strip across both sides: "Talk line" on the left and "Work line" on the right (where the two lines are on the
 * page), the arrow the way the words went. It is the thread between the two sides: what the talk line handed over,
 * what the work line reported, what it is stuck on and waiting to be answered.
 */
const RELAY_KINDS: Readonly<Record<string, readonly [string, string]>> = {
  tell: [N_('Handed over'), ''],
  report: [N_('Report'), ''],
  question: [N_('Question, waiting for an answer'), 'warn'],
  result: [N_('Work done'), 'ok'],
  progress: [N_('Still working, left a note'), ''],
  trouble: [N_('Ran into trouble'), 'bad'],
  stop: [N_('Halt'), 'bad'],
  helper: [N_('Helper handed back'), 'ok'],
}

/** In "Talk only" it takes one line and leaves the room to what people said; the full text is in the other levels. */
function Relay({ item, compact }: { item: RelayItem; compact: boolean }) {
  const { _, t } = useTranslation()
  const kind = pick(RELAY_KINDS, item.kind)
  const label = kind ? t(kind[0]) : item.kind
  const tone = kind?.[1] ?? ''
  const toWork = item.to === 'work'
  const fromPanel = item.kind === 'stop' && item.from === 'panel'
  const left = fromPanel ? _('Panel') : _('Talk line')
  const route = toWork
    ? fromPanel
      ? _('Handed to the work line by the panel')
      : _('Handed to the work line by the talk line')
    : _('Sent to the talk line by the work line')
  return (
    <div
      className={`rband k-${item.kind}${item.isError ? ' is-error' : ''} ${toWork ? 'to-work' : 'to-talk'}${compact ? ' compact' : ''}`}
      title={compact ? item.text : ''}
    >
      <div className="relay-route" title={route}>
        <span className="tag talk">{left}</span>
        <span className="relay-arrow" aria-label={toWork ? _('hands over to') : _('sends back to')}>
          {item.kind === 'stop' ? '■→' : toWork ? '──→' : '←──'}
        </span>
        <span className="tag work">{_('Work line')}</span>
      </div>
      <div className="relay-main">
        <span className={`chip ${tone}`}>{label}</span>
        {item.background && item.kind !== 'progress' ? (
          <span
            className="chip"
            title={_(
              "The two lines went back and forth too many times with no news from outside: this one only went into the other line's background and did not wake it",
            )}
          >
            {_('Background only, did not wake it')}
          </span>
        ) : null}
        <span className="relay-text">{item.text}</span>
        {item.kind === 'progress' ? (
          <span
            className="muted"
            title={_(
              "The task or routine it started is still running: this only went into the talk line's background and did not wake it; when the task or routine ends, the work line is woken by itself and carries on",
            )}
          >
            {item.waiting ? _('({{waiting}})', { waiting: item.waiting }) : _('(did not wake the talk line)')}
          </span>
        ) : null}
        {item.quotes > 0 && !compact ? (
          <span className="muted" title={_("The owner's own words, position and pointing, attached as-is by the program")}>
            {item.quotes === 1 ? _('(with 1 quote)') : _('(with {{n}} quotes)', { n: item.quotes })}
          </span>
        ) : null}
      </div>
      <Time ms={item.time} />
      {!compact && item.detail && item.detail !== item.text ? <Fold title={_('Full text')} text={item.detail} k={`relay:${item.id}`} /> : null}
    </div>
  )
}

/** A helper done thinking, its last words handed back to the talk line: across both sides, which helper on the right. */
function HelperRelay({ item, compact }: { item: RelayItem; compact: boolean }) {
  const { _ } = useTranslation()
  const word = item.ending
  // How it ended is in the brain's own language (old logs: Chinese), so both are read
  const tone = item.isError ? 'bad' : word === undefined || /想完了|finished/i.test(word) ? 'ok' : 'warn'
  return (
    <div className={`rband k-helper${item.isError ? ' is-error' : ''} to-talk${compact ? ' compact' : ''}`} title={compact ? item.text : ''}>
      <div className="relay-route" title={_('A helper the talk line sent out has finished thinking; its last words go back to the talk line (and wake it)')}>
        <span className="tag talk">{_('Talk line')}</span>
        <span className="relay-arrow" aria-label={_('hands back to')}>
          ←──
        </span>
        <span className="tag model">{item.helper ? _('Helper {{id}}', { id: item.helper }) : _('Helper')}</span>
      </div>
      <div className="relay-main">
        <span className={`chip ${tone}`}>{word ? _('Handed back: {{ending}}', { ending: word }) : _('Handed back')}</span>
        <span className="relay-text">{item.text}</span>
      </div>
      <Time ms={item.time} />
      {!compact && item.detail && item.detail !== item.text ? <Fold title={_('Full text')} text={item.detail} k={`relay:${item.id}`} /> : null}
    </div>
  )
}

// ── A turn: its steps, each step's tools ──

function StepHead({ step, live }: { step: Step; live: boolean }) {
  const { _, t } = useTranslation()
  const call = step.call
  /** What the head says after the step's number, joined with dots. */
  const parts: ReactElement[] = []
  if (call) {
    if (call.state === 'thinking') {
      parts.push(
        live ? (
          <Since key="thinking" className="thinking" since={call.startedAt ?? step.time} label={t(THINKING_NOW)} />
        ) : (
          <span key="thinking" className="muted">
            {_('Broke off mid-thought, with nothing after')}
          </span>
        ),
      )
    } else {
      if (typeof call.ms === 'number') parts.push(<span key="ms">{duration(call.ms)}</span>)
      const tokens = tokensText(call.inputTokens, call.outputTokens, call.cacheReadTokens)
      if (tokens) parts.push(<span key="tokens">{tokens}</span>)
      // Halted (the talk line's stop_work, the owner's "Stop everything") or cut off as the brain stopped: not the model's error
      if (call.state === 'halted' || call.stop === 'halted') {
        parts.push(
          <span key="end" className="warn" title={_('The talk line halted the work line, or you clicked “Stop everything” on the panel')}>
            {_('Halted mid-thought')}
          </span>,
        )
      } else if (call.state === 'failed' && call.errorKind === 'aborted') {
        parts.push(
          <span key="end" className="muted" title={call.error ?? ''}>
            {_('The brain process was stopping, so this step was aborted')}
          </span>,
        )
      } else if (call.state === 'failed') {
        parts.push(
          <span key="end" className="bad">
            {call.errorKind
              ? _('Failed ({{kind}}): {{error}}', { kind: call.errorKind, error: call.error ?? '' })
              : _('Failed: {{error}}', { error: call.error ?? '' })}
          </span>,
        )
      } else if (call.stop && call.stop !== 'tool_calls') {
        const reason = pick(STOP_REASONS, call.stop)
        parts.push(
          <span key="end" className={call.stop === 'truncated' ? 'warn' : ''}>
            {reason ? t(reason) : call.stop}
          </span>,
        )
      }
    }
  }
  return (
    <div className="step-head">
      <span className="step-n">{step.n !== undefined ? _('Step {{n}}', { n: step.n }) : _('In this turn')}</span>
      {/* The one step given after the step limit */}
      {call?.final ? (
        <span className="chip warn" title={t(CLOSING_HINT)}>
          {_('Wrap-up')}
        </span>
      ) : null}
      {parts.flatMap((part, n) =>
        n === 0
          ? [part]
          : [
              <span key={`sep-${part.key}`} className="sep">
                ·
              </span>,
              part,
            ],
      )}
    </div>
  )
}

function InlineNote({ note }: { note: StepNote }) {
  const { _ } = useTranslation()
  return (
    <div className={`inline-note ${note.tone}`}>
      <span className="chip">{note.tone === 'error' ? _('Error') : _('Note')}</span>
      <span>{note.text}</span>
      {note.detail ? <Fold title={_('Details')} text={note.detail} k={`note:${note.id}`} /> : null}
    </div>
  )
}

function StepView({ step, live, ctx }: { step: Step; live: boolean; ctx: ViewContext }) {
  const { _ } = useTranslation()
  return (
    <div className={`step${step.call?.state === 'failed' && step.call.errorKind !== 'aborted' ? ' failed' : ''}`}>
      {/* Old logs have no account of each step: no step head, the tools straight away */}
      {step.call || step.n !== undefined ? <StepHead step={step} live={live} /> : null}
      {step.texts.map((text) => (
        <div key={text.id} className="model-text" title={_('Text the model wrote. Only what it says with say reaches the game chat')}>
          <span className="label">{_('It wrote')}</span>
          <span>{text.text}</span>
        </div>
      ))}
      {step.tools.map((tool) => (
        <Tool key={tool.key} tool={tool} ctx={ctx} />
      ))}
      {step.notes.map((note) => (
        <InlineNote key={note.id} note={note} />
      ))}
    </div>
  )
}

interface Chip {
  name: string
  n: number
  bad: boolean
}

/** A collapsed turn's line: the tools it called in order (repeats in a row as ×N), the failed ones red. */
function toolChips(turn: TimelineTurn): Chip[] {
  const chips: Chip[] = []
  for (const part of turn.parts) {
    for (const step of part.steps) {
      for (const tool of step.tools) {
        const last = chips[chips.length - 1]
        if (last && last.name === tool.name && last.bad === tool.isError) last.n++
        else chips.push({ name: tool.name, n: 1, bad: tool.isError })
      }
    }
  }
  return chips
}

const chipEls = (chips: Chip[]): ReactNode[] =>
  chips.map((c, n) => (
    // biome-ignore lint/suspicious/noArrayIndexKey: the same tool can come back later in the turn; its place in the order is what tells them apart
    <span key={n} className={`tchip${c.bad ? ' bad' : ''}`}>
      {c.n > 1 ? `${c.name} ×${c.n}` : c.name}
    </span>
  ))

function lastText(turn: TimelineTurn): string {
  for (let p = turn.parts.length - 1; p >= 0; p--) {
    const steps = turn.parts[p]?.steps ?? []
    for (let s = steps.length - 1; s >= 0; s--) {
      const texts = steps[s]?.texts ?? []
      const last = texts[texts.length - 1]
      if (last) return last.text
    }
  }
  return ''
}

/** A turn's accounts: steps, tool uses, how long, tokens. brief: steps and how long only (the talk lane, collapsed). */
function statsText(turn: TimelineTurn, brief = false): string {
  const bits: string[] = []
  if (turn.calls !== undefined) bits.push(turn.calls === 1 ? _('1 step') : _('{{n}} steps', { n: turn.calls }))
  if (turn.tools > 0 && !brief) bits.push(turn.tools === 1 ? _('1 tool use') : _('{{n}} tool uses', { n: turn.tools }))
  if (turn.startedAt !== undefined && turn.endedAt !== undefined) bits.push(duration(turn.endedAt - turn.startedAt))
  if (turn.hasTokens && !brief) bits.push(tokensText(turn.inputTokens, turn.outputTokens, turn.cacheReadTokens))
  return bits.join(' · ')
}

function turnFlags(turn: TimelineTurn, live: boolean): ReactNode[] {
  const out: ReactNode[] = []
  // How it ended: a helper always says (done thinking, at the step limit, stopped…); a turn of the two lines only when
  // it was unusual (at the step limit, the last step a wrap-up). The words are the brain's own language (old logs:
  // Chinese), so both are read
  if (!turn.open && turn.ending) {
    const tone = /想完了|finished/i.test(turn.ending) ? 'ok' : /出错|太长|用量|error|context|usage/i.test(turn.ending) ? 'bad' : 'warn'
    out.push(
      <span
        key="ending"
        className={`chip ${tone}`}
        title={turn.helper ? '' : _('This turn hit the step limit and was cut short. Wrap-up: {{hint}}', { hint: t(CLOSING_HINT) })}
      >
        {turn.ending}
      </span>,
    )
  }
  if (turn.errors > 0) {
    out.push(
      <span key="errors" className="chip bad">
        {turn.errors === 1 ? _('1 failure') : _('{{n}} failures', { n: turn.errors })}
      </span>,
    )
  }
  if (turn.open) {
    out.push(
      live ? (
        <Since key="open" className="chip live" since={turn.startedAt ?? turn.firstTime} label={t(IN_PROGRESS)} />
      ) : (
        <span key="open" className="chip" title={_('No record of this turn ending: most likely the brain restarted in the middle of it')}>
          {_('No end record')}
        </span>
      ),
    )
  }
  return out
}

/**
 * One stretch of a turn. The first carries the turn's head: collapsed, one line of summary (what woke it, steps, how
 * long, tokens, the tools it called in order); open, each step. A turn of the talk line is drawn leaner: what woke it is
 * the sentence above, so its head keeps only the steps, how long and what it called.
 */
function Work({ item, ctx }: { item: WorkItem; ctx: ViewContext }) {
  const { _ } = useTranslation()
  const turn = item.turn
  const live = ctx.liveTurns.has(turn.id) && turn.open
  const quiet = item.lane === 'talk'
  const open = turnOpen(item, ctx)
  // Collapsed, the summary is on the first stretch and the others take no room
  const blank = !open && item.index > 0
  let head: ReactNode = null
  let brief: ReactNode = null
  if (item.index === 0) {
    const chips = toolChips(turn)
    const trigger = turn.hasStart ? (
      <span className="turn-trigger">{turn.trigger || _('(what woke it was not recorded)')}</span>
    ) : (
      <span className="turn-trigger muted">{_('(the start is in earlier records)')}</span>
    )
    head = (
      <button
        type="button"
        className="turn-head"
        aria-expanded={open ? 'true' : 'false'}
        title={open ? _('Collapse this turn') : _('Expand to see each step')}
        onClick={() => setTurnsOpen([turn.key], !open)}
      >
        <span className="caret" aria-hidden="true" />
        {/* Which line: the entry's own (not /api/status: a row drawn before the status came is not drawn again when it does) */}
        <span className={`tag ${quiet ? 'talk' : 'model'}`}>{turnTag(item)}</span>
        <span className="turn-title">
          <span className="turn-n">{turn.helper ? turn.helper : _('Turn {{turn}}', { turn: turn.id })}</span>
          {quiet ? (
            <span className="stats" title={statsText(turn)}>
              {statsText(turn, !open)}
            </span>
          ) : (
            trigger
          )}
        </span>
        <Time ms={turn.startedAt ?? turn.firstTime} />
        <span className="turn-meta">
          {quiet ? open ? null : chipEls(chips) : <span className="stats">{statsText(turn)}</span>}
          {turnFlags(turn, live)}
        </span>
      </button>
    )
    if (!open && !quiet) {
      const text = lastText(turn)
      if (chips.length > 0 || text) {
        brief = (
          <div className="turn-brief">
            {chips.length > 0 ? <div className="tool-chips">{chipEls(chips)}</div> : null}
            {text ? (
              <div className="turn-said" title={_('The last text the model wrote in this turn')}>
                {text}
              </div>
            ) : null}
          </div>
        )
      }
    }
  }
  let body: ReactNode = null
  if (open) {
    const parts: ReactNode[] = []
    if (item.index === 0) {
      if (quiet && turn.hasStart) {
        parts.push(
          <div key="woken" className="turn-model">
            <span className="muted">{_('Woken by:')}</span>
            {turn.trigger || _('(not recorded)')}
          </div>,
        )
      }
      if (turn.model) {
        parts.push(
          <div key="model" className="turn-model muted">
            {_('Model used: {{model}}', { model: turn.model })}
          </div>,
        )
      }
      if (turn.helper && turn.task)
        parts.push(<Fold key="seen" title={_('The task the talk line gave it (full text)')} text={turn.task} k={`seen:${turn.key}`} />)
      else if (turn.seen) parts.push(<Fold key="seen" title={_('What the model was shown when this turn started')} text={turn.seen} k={`seen:${turn.key}`} />)
    }
    for (const note of item.notes) parts.push(<InlineNote key={`n${note.id}`} note={note} />)
    for (const step of item.steps) parts.push(<StepView key={step.key} step={step} live={live} ctx={ctx} />)
    if (parts.length > 0) body = <div className="work-body">{parts}</div>
  }
  return (
    <div className={`turn${open ? ' open' : ''}${live ? ' live' : ''}${quiet ? ' quiet' : ''}${turn.errors > 0 ? ' has-error' : ''}${blank ? ' blank' : ''}`}>
      {head}
      {brief}
      {body}
    </div>
  )
}

// ── Notes, errors, game events ──

function Note({ item }: { item: NoteItem }) {
  const { _ } = useTranslation()
  return (
    <div className={`note ${item.tone}`}>
      <Time ms={item.time} />
      <span className={`chip${item.tone === 'error' ? ' bad' : ''}`}>{item.label}</span>
      <span className="note-text">{item.text}</span>
      {item.times !== undefined && item.times > 1 && item.lastTime !== undefined ? (
        <span className="chip" title={_('{{n}} identical entries in a row; the last at {{time}}', { n: item.times, time: dateTime(item.lastTime) })}>
          {_('×{{n}}, last at {{time}}', { n: item.times, time: clock(item.lastTime) })}
        </span>
      ) : null}
      {item.detail ? <Fold title={_('Details')} text={item.detail} k={`note:${item.id}`} /> : null}
    </div>
  )
}

function EventRow({ line }: { line: EventLine }) {
  const { _ } = useTranslation()
  return (
    <div className="event">
      <Time ms={line.time} />
      {line.system ? <span className="chip">{_('System message')}</span> : null}
      <span className="event-text">{line.text}</span>
      {line.detail ? <span className="muted">{_('({{detail}})', { detail: line.detail })}</span> : null}
    </div>
  )
}

/** Up to three events as they are; more fold into one line that says how many and what the first were. */
function Events({ item }: { item: EventsItem }) {
  const { _ } = useTranslation()
  const { open, onToggle } = useDetails(`events:${item.key}`)
  const lines = item.lines.map((line) => <EventRow key={line.id} line={line} />)
  if (item.lines.length <= 3) return <div className="events">{lines}</div>
  const n = item.lines.length
  const system = item.lines.filter((l) => l.system).length
  const others = item.lines.filter((l) => !l.system)
  const head =
    system === 0
      ? _('{{n}} game events', { n })
      : system === 1
        ? _('{{n}} game events, 1 of them a system message', { n })
        : _('{{n}} game events, {{system}} of them system messages', { n, system })
  const sample = others
    .slice(0, 2)
    .map((l) => l.text.slice(0, 24))
    .join(_('; '))
  const title = others.length === 0 ? head : others.length > 2 ? _('{{head}}: {{sample}}…', { head, sample }) : _('{{head}}: {{sample}}', { head, sample })
  return (
    <details className="events fold" open={open} onToggle={onToggle}>
      <summary>
        <Time ms={item.time} />
        <span>{title}</span>
      </summary>
      <div>{open ? lines : null}</div>
    </details>
  )
}

/** One thing on the timeline; `prev` is the one before it in the same cell (lines said in a row group together). */
export function ItemView({ item, prev, ctx }: { item: TimelineItem; prev: TimelineItem | undefined; ctx: ViewContext }) {
  switch (item.type) {
    case 'msg':
      return <Msg item={item} prev={prev} />
    case 'relay':
      return item.kind === 'helper' ? <HelperRelay item={item} compact={ctx.level === LEVEL.talk} /> : <Relay item={item} compact={ctx.level === LEVEL.talk} />
    case 'work':
      return <Work item={item} ctx={ctx} />
    case 'run':
      return <Run item={item} ctx={ctx} />
    case 'note':
      return <Note item={item} />
    default:
      return <Events item={item} />
  }
}
