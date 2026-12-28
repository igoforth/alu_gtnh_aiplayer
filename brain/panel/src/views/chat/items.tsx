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
import { own } from '@/lib/table'
import { Fold, Time, tokensText, useDetails } from './bits'
import { type ViewContext, setTurnsOpen, turnOpen } from './state'
import { Run, Tool } from './tools'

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
      <span
        className="ch text-[#a9b8cc] border border-[#3a475a] bg-[#19202a]"
        title={_('Written to you by the talk line: only on the panel; nobody in the game sees it')}
      >
        {_('Panel only')}
      </span>
    )
  }
  if (item.channel === 'whisper') {
    if (item.role === 'bot') {
      return (
        <span
          className="ch ch-whisper text-[#e9c46a] border border-dashed border-[#7a6324] bg-[#241d0c]"
          title={item.to ? _('Whispered to {{player}} in the game: only they see it', { player: item.to }) : _('A whisper in the game')}
        >
          {item.to ? _('Whisper → {{player}}', { player: item.to }) : _('Whisper')}
        </span>
      )
    }
    return (
      <span
        className="ch ch-whisper text-[#e9c46a] border border-dashed border-[#7a6324] bg-[#241d0c]"
        title={_('Whispered to it in the game: nobody else sees it')}
      >
        {_('Whispered to it')}
      </span>
    )
  }
  return (
    <span className="ch text-[#0f2014] bg-[#5fbf74]" title={_('Public chat in the game: everyone on the server sees it')}>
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
    Boolean(prev.note) === Boolean(item.note) &&
    item.time - prev.time < 120000
      ? prev
      : undefined
  const who = item.role === 'owner' ? _('You (panel)') : item.who
  return (
    <div
      className={`msg mt-2 mb-0.5 max-w-[94%] w-[fit-content] [&.grouped]:mt-0.75 [&.from-owner]:ml-auto from-${item.role} at-${item.channel ?? 'public'}${item.whisper ? ' whisper' : ''}${grouped ? ' grouped' : ''}${item.role === 'player' && item.note ? ' unheard' : ''}`}
    >
      {grouped ? null : (
        <div className="msg-meta flex items-center gap-1.5 text-xs text-muted mb-0.5 in-[.msg.from-owner]:justify-end">
          {item.role === 'bot' ? <PlayerHead name={item.who} skin={skin} scale={2} /> : null}
          <span className="who" style={item.role === 'player' ? { color: `hsl(${nameHue(item.who)}, 55%, 70%)` } : undefined}>
            {who}
          </span>
          <ChannelChip item={item} />
          {item.program ? (
            <span
              className="ch text-faint border border-line-strong font-medium"
              title={_('This line was said by the program for it; the model did not write it')}
            >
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
      {item.note && !(grouped && grouped.note === item.note) ? (
        <div className={`text-2xs text-faint mt-0.25 [&.warn]:text-warn in-[.msg.from-owner]:text-right ${item.sent ? 'warn' : ''}`}>{item.note}</div>
      ) : null}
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

/** The strip itself; in "Talk only" it takes one line and leaves the room to what people said (the full text is in the other levels). */
function Band({
  item,
  compact,
  route,
  ends,
  arrow,
  chip,
  children,
}: {
  item: RelayItem
  compact: boolean
  /** Who handed what to whom, in words. */
  route: string
  /** What is at the left and at the right end of the arrow. */
  ends: [string, ReactNode]
  arrow: { tone: string; label: string; glyph: string }
  chip: { tone: string; label: string }
  children?: ReactNode
}) {
  const { _ } = useTranslation()
  return (
    <div className={`rband k-${item.kind}${item.isError ? ' is-error' : ''}${compact ? ' compact' : ''}`} title={compact ? item.text : ''}>
      <div className="relay-route flex items-center gap-1.5 whitespace-nowrap" title={route}>
        <span className="tag talk">{ends[0]}</span>
        <span className={`font-bold tracking-[-1px] ${arrow.tone}`} aria-label={arrow.label}>
          {arrow.glyph}
        </span>
        {ends[1]}
      </div>
      <div className={`min-w-0 flex gap-x-2 gap-y-0.5 items-baseline ${compact ? '' : 'flex-wrap'}`}>
        <span className={`chip ${chip.tone}`}>{chip.label}</span>
        {children}
      </div>
      <Time ms={item.time} />
      {!compact && item.detail && item.detail !== item.text ? <Fold title={_('Full text')} text={item.detail} k={`relay:${item.id}`} /> : null}
    </div>
  )
}

function RelayText({ item, compact }: { item: RelayItem; compact: boolean }) {
  return (
    <span className={`relay-text ${compact ? 'truncate' : 'wrap-anywhere whitespace-pre-wrap'} ${compact || item.kind === 'progress' ? 'text-muted' : ''}`}>
      {item.text}
    </span>
  )
}

function Relay({ item, compact }: { item: RelayItem; compact: boolean }) {
  const { _, t } = useTranslation()
  const [label, tone] = own(RELAY_KINDS, item.kind) ?? [item.kind, '']
  const toWork = item.to === 'work'
  const fromPanel = item.kind === 'stop' && item.from === 'panel'
  const fromRoutine = item.from === 'routine'
  const route = toWork
    ? fromPanel
      ? _('Handed to the work line by the panel')
      : fromRoutine
        ? _('Sent to the work line by its routine')
        : _('Handed to the work line by the talk line')
    : _('Sent to the talk line by the work line')
  const arrow = {
    tone: tone === 'warn' ? 'text-warn' : tone === 'bad' ? 'text-bad' : toWork ? 'text-accent' : 'text-model',
    label: toWork ? _('hands over to') : _('sends back to'),
    glyph: item.kind === 'stop' ? '■→' : toWork ? '──→' : '←──',
  }
  return (
    <Band
      item={item}
      compact={compact}
      route={route}
      ends={[
        fromPanel ? _('Panel') : fromRoutine ? _('Routine') : _('Talk line'),
        <span key="to" className="tag work">
          {_('Work line')}
        </span>,
      ]}
      arrow={arrow}
      chip={{ tone, label: t(label) }}
    >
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
      <RelayText item={item} compact={compact} />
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
    </Band>
  )
}

/** A helper done thinking, its last words handed back to the talk line: across both sides, which helper on the right. */
function HelperRelay({ item, compact }: { item: RelayItem; compact: boolean }) {
  const { _ } = useTranslation()
  const word = item.ending
  // How it ended is in the brain's own language (old logs: Chinese), so both are read
  const tone = item.isError ? 'bad' : word === undefined || /想完了|finished/i.test(word) ? 'ok' : 'warn'
  return (
    <Band
      item={item}
      compact={compact}
      route={_('A helper the talk line sent out has finished thinking; its last words go back to the talk line (and wake it)')}
      ends={[
        _('Talk line'),
        <span key="to" className="tag model">
          {item.helper ? _('Helper {{id}}', { id: item.helper }) : _('Helper')}
        </span>,
      ]}
      arrow={{ tone: 'text-model', label: _('hands back to'), glyph: '←──' }}
      chip={{ tone, label: word ? _('Handed back: {{ending}}', { ending: word }) : _('Handed back') }}
    >
      <RelayText item={item} compact={compact} />
    </Band>
  )
}

// ── A turn: its steps, each step's tools ──

/** How a model call ended, when that is worth saying: what matters most first. */
function endingOf(call: NonNullable<Step['call']>): { text: string; tone: string; title?: string } | undefined {
  // Halted (the talk line's stop_work, the owner's "Stop everything") or cut off as the brain stopped: not the model's error
  if (call.state === 'halted' || call.stop === 'halted')
    return { tone: 'warn', text: _('Halted mid-thought'), title: _('The talk line halted the work line, or you clicked “Stop everything” on the panel') }
  const error = call.error ?? ''
  if (call.state === 'failed' && call.errorKind === 'aborted')
    return { tone: 'muted', text: _('The brain process was stopping, so this step was aborted'), title: error }
  if (call.state === 'failed')
    return { tone: 'bad', text: call.errorKind ? _('Failed ({{kind}}): {{error}}', { kind: call.errorKind, error }) : _('Failed: {{error}}', { error }) }
  if (!call.stop || call.stop === 'tool_calls') return undefined
  const reason = own(STOP_REASONS, call.stop)
  return { tone: call.stop === 'truncated' ? 'warn' : '', text: reason ? t(reason) : call.stop }
}

/** What the head says after the step's number, joined with dots. */
function callParts(step: Step, live: boolean): ReactElement[] {
  const call = step.call
  if (!call) return []
  if (call.state === 'thinking') {
    return [
      live ? (
        <Since key="thinking" className="thinking text-model" since={call.startedAt ?? step.time} label={t(THINKING_NOW)} />
      ) : (
        <span key="thinking" className="muted">
          {_('Broke off mid-thought, with nothing after')}
        </span>
      ),
    ]
  }
  const facts = [
    { key: 'ms', text: typeof call.ms === 'number' ? duration(call.ms) : '' },
    { key: 'tokens', text: tokensText(call.inputTokens, call.outputTokens, call.cacheReadTokens) },
    { key: 'end', text: '', ...endingOf(call) },
  ]
  return facts
    .filter(({ text }) => text)
    .map(({ key, text, tone, title }: { key: string; text: string; tone?: string; title?: string }) => (
      <span key={key} className={tone} title={title}>
        {text}
      </span>
    ))
}

function StepHead({ step, live }: { step: Step; live: boolean }) {
  const { _, t } = useTranslation()
  const call = step.call
  return (
    <div className="step-head">
      <span className="in-[.helper-step.failed]:text-bad text-model font-semibold">
        {step.n !== undefined ? _('Step {{n}}', { n: step.n }) : _('In this turn')}
      </span>
      {/* The one step given after the step limit */}
      {call?.final ? (
        <span className="chip warn" title={t(CLOSING_HINT)}>
          {_('Wrap-up')}
        </span>
      ) : null}
      {callParts(step, live).flatMap((part, n) =>
        n === 0
          ? [part]
          : [
              <span key={`sep-${part.key}`} className="text-faint">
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
    <div className={`flex flex-wrap gap-1.5 items-baseline text-sm text-muted py-0.5 [&.error]:text-bad ${note.tone}`}>
      <span className="chip">{note.tone === 'error' ? _('Error') : _('Note')}</span>
      <span>{note.text}</span>
      {note.detail ? <Fold title={_('Details')} text={note.detail} k={`note:${note.id}`} /> : null}
    </div>
  )
}

function StepView({ step, live, ctx }: { step: Step; live: boolean; ctx: ViewContext }) {
  const { _ } = useTranslation()
  return (
    <div className={`step py-1 ${step.call?.state === 'failed' && step.call.errorKind !== 'aborted' ? 'failed' : ''}`}>
      {/* Old logs have no account of each step: no step head, the tools straight away */}
      {step.call || step.n !== undefined ? <StepHead step={step} live={live} /> : null}
      {step.texts.map((text) => (
        <div
          key={text.id}
          className="model-text flex gap-2 items-baseline text-md text-[#cdc6f3] py-0.5 wrap-anywhere whitespace-pre-wrap"
          title={_('Text the model wrote. Only what it says with say reaches the game chat')}
        >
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

const stepsOf = (turn: TimelineTurn): Step[] => turn.parts.flatMap((part) => part.steps)

interface Chip {
  name: string
  n: number
  bad: boolean
}

/** A collapsed turn's line: the tools it called in order (repeats in a row as ×N), the failed ones red. */
function toolChips(turn: TimelineTurn): Chip[] {
  const chips: Chip[] = []
  for (const { name, isError: bad } of stepsOf(turn).flatMap((step) => step.tools)) {
    const last = chips.at(-1)
    if (last && last.name === name && last.bad === bad) last.n++
    else chips.push({ name, n: 1, bad })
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

const lastText = (turn: TimelineTurn): string =>
  stepsOf(turn)
    .flatMap((step) => step.texts)
    .at(-1)?.text ?? ''

/** A turn's accounts: steps, tool uses, how long, tokens. brief: steps and how long only (the talk lane, collapsed). */
function statsText(turn: TimelineTurn, brief = false): string {
  const { calls, tools, startedAt, endedAt } = turn
  return [
    calls !== undefined && (calls === 1 ? _('1 step') : _('{{n}} steps', { n: calls })),
    tools > 0 && !brief && (tools === 1 ? _('1 tool use') : _('{{n}} tool uses', { n: tools })),
    startedAt !== undefined && endedAt !== undefined && duration(endedAt - startedAt),
    turn.hasTokens && !brief && tokensText(turn.inputTokens, turn.outputTokens, turn.cacheReadTokens),
  ]
    .filter((bit) => bit !== false)
    .join(' · ')
}

function turnFlags(turn: TimelineTurn, live: boolean): ReactNode {
  const tone = /想完了|finished/i.test(turn.ending ?? '') ? 'ok' : /出错|太长|用量|error|context|usage/i.test(turn.ending ?? '') ? 'bad' : 'warn'
  return (
    <>
      {/* How it ended: a helper always says (done thinking, at the step limit, stopped…); a turn of the two lines only
          when it was unusual (at the step limit, the last step a wrap-up). The words are the brain's own language (old
          logs: Chinese), so both are read */}
      {!turn.open && turn.ending ? (
        <span
          className={`chip ${tone}`}
          title={turn.helper ? '' : _('This turn hit the step limit and was cut short. Wrap-up: {{hint}}', { hint: t(CLOSING_HINT) })}
        >
          {turn.ending}
        </span>
      ) : null}
      {turn.errors > 0 ? <span className="chip bad">{turn.errors === 1 ? _('1 failure') : _('{{n}} failures', { n: turn.errors })}</span> : null}
      {turn.open && live ? <Since className="chip live" since={turn.startedAt ?? turn.firstTime} label={t(IN_PROGRESS)} /> : null}
      {turn.open && !live ? (
        <span className="chip" title={_('No record of this turn ending: most likely the brain restarted in the middle of it')}>
          {_('No end record')}
        </span>
      ) : null}
    </>
  )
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
        className="turn-head grid grid-cols-[10px_auto_minmax(0,1fr)_auto] gap-x-2 gap-y-0 items-baseline w-full text-left border-0 bg-transparent py-1 px-1.5 rounded-md whitespace-normal hover:not-disabled:bg-raised in-[.turn.quiet]:pt-0.25 in-[.turn.quiet]:pb-0.25 phone:flex-wrap"
        aria-expanded={open ? 'true' : 'false'}
        title={open ? _('Collapse this turn') : _('Expand to see each step')}
        onClick={() => setTurnsOpen([turn.key], !open)}
      >
        <span
          className="text-faint text-[10px] self-center before:content-['▶'] before:inline-block before:[transition:transform_0.12s] in-[.turn.open]:before:[transform:rotate(90deg)]"
          aria-hidden="true"
        />
        {/* Which line: the entry's own (not /api/status: a row drawn before the status came is not drawn again when it does) */}
        <span className={`tag ${quiet ? 'talk' : 'model'}`}>{turnTag(item)}</span>
        <span className="truncate min-w-0 in-[.turn.open]:whitespace-normal in-[.turn.open]:wrap-anywhere in-[.turn.quiet]:text-xs">
          <span className="turn-n text-muted mr-2 tabular-nums in-[.turn.quiet]:text-xs">
            {turn.helper ? turn.helper : _('Turn {{turn}}', { turn: turn.id })}
          </span>
          {quiet ? (
            <span className="stats text-muted text-xs" title={statsText(turn)}>
              {statsText(turn, !open)}
            </span>
          ) : (
            trigger
          )}
        </span>
        <Time ms={turn.startedAt ?? turn.firstTime} />
        <span className="turn-meta">
          {quiet ? open ? null : chipEls(chips) : <span className="stats text-muted text-xs">{statsText(turn)}</span>}
          {turnFlags(turn, live)}
        </span>
      </button>
    )
    if (!open && !quiet) {
      const text = lastText(turn)
      if (chips.length > 0 || text) {
        brief = (
          <div className="pt-0.25 pb-0.5 pr-1.5 pl-6">
            {chips.length > 0 ? <div className="flex flex-wrap gap-x-1 gap-y-0.75 in-[.run]:mt-1.25 in-[.run]:mb-0.5">{chipEls(chips)}</div> : null}
            {text ? (
              <div className="line-clamp-2 text-muted text-sm mt-0.5" title={_('The last text the model wrote in this turn')}>
                {text}
              </div>
            ) : null}
          </div>
        )
      }
    }
  }
  // What the turn started from, on its first stretch only
  const first = open && item.index === 0
  const seen = turn.helper && turn.task ? turn.task : turn.seen
  const filled = item.notes.length > 0 || item.steps.length > 0 || (first && ((quiet && turn.hasStart) || turn.model || seen))
  const body =
    open && filled ? (
      <div className="mt-0.5 mb-1 ml-2.5 py-0.5 pl-3.25 border-l-2 border-l-[#3a3270] in-[.turn.live]:border-l-model in-[.turn.quiet]:border-l-[#26436d] in-[.turn.quiet.live]:border-l-accent">
        {first && quiet && turn.hasStart ? (
          <div className="turn-model text-xs wrap-anywhere">
            <span className="muted">{_('Woken by:')}</span>
            {turn.trigger || _('(not recorded)')}
          </div>
        ) : null}
        {first && turn.model ? <div className="turn-model text-xs wrap-anywhere muted">{_('Model used: {{model}}', { model: turn.model })}</div> : null}
        {first && seen ? (
          <Fold
            title={turn.helper && turn.task ? _('The task the talk line gave it (full text)') : _('What the model was shown when this turn started')}
            text={seen}
            k={`seen:${turn.key}`}
          />
        ) : null}
        {item.notes.map((note) => (
          <InlineNote key={note.id} note={note} />
        ))}
        {item.steps.map((step) => (
          <StepView key={step.key} step={step} live={live} ctx={ctx} />
        ))}
      </div>
    ) : null
  return (
    <div
      className={`turn my-0.75 [&.blank]:hidden ${open ? 'open' : ''}${live ? ' live' : ''}${quiet ? ' quiet' : ''}${turn.errors > 0 ? ' has-error' : ''}${blank ? ' blank' : ''}`}
    >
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
      <span className="in-[.note]:flex-1 in-[.note]:min-w-[12em] in-[.note]:wrap-anywhere in-[.note.error]:text-bad">{item.text}</span>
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
    <div className="flex gap-2 items-baseline py-0.25 in-[.lane.talk]:justify-center">
      <Time ms={line.time} />
      {line.system ? <span className="chip">{_('System message')}</span> : null}
      <span className="wrap-anywhere">{line.text}</span>
      {line.detail ? <span className="muted">{_('({{detail}})', { detail: line.detail })}</span> : null}
    </div>
  )
}

/** Up to three events as they are; more fold into one line that says how many and what the first were. */
function Events({ item }: { item: EventsItem }) {
  const { _ } = useTranslation()
  const { open, onToggle } = useDetails(`events:${item.key}`)
  const lines = item.lines.map((line) => <EventRow key={line.id} line={line} />)
  if (item.lines.length <= 3) return <div className="events text-sm text-faint py-0.5 px-1.5 in-[.lane.talk]:text-center">{lines}</div>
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
    <details className="events text-sm text-faint py-0.5 px-1.5 in-[.lane.talk]:text-center fold" open={open} onToggle={onToggle}>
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
