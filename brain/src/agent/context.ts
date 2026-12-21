// 组装每一轮给模型的 user 消息：待处理事件 + 背景 + 当前状态快照。

import type { BridgeApi } from '../bridge/api.ts'
import { BridgeError } from '../bridge/protocol.ts'
import type { BotStatus } from '../bridge/protocol.ts'
import { N_, _, t } from '../i18n/agent.ts'
import type { Message } from '../llm/index.ts'
import { manualInText, manualVersion } from '../store/manuals.ts'
import type { Manual } from '../store/manuals.ts'
import type { TodoItem } from '../store/todo.ts'
import { formatServerInfo, formatStatus } from '../tools/format.ts'
import { todoStateText } from '../tools/todo.ts'
import { eventLine } from './events.ts'
import type { AgentEvent } from './events.ts'
import { errorText } from '../util.ts'

export interface Snapshot {
  text: string
  /** bot 是否在线；bridge 不通时为 undefined。 */
  online: boolean | undefined
  /** 这次现场快照确认身体在线、没有运行或排队的任务。 */
  bodyIdle: boolean
}

export interface PendingReminder {
  dueAt: number
  note: string
  /** 哪条线定的（没有是对话线）。 */
  line?: 'talk' | 'work'
}

export interface ActiveWatcherSummary {
  id: string
  note: string
  mode: 'once' | 'edge'
  kind: string
  label?: string
}

const WEEKDAYS = [N_('Sunday'), N_('Monday'), N_('Tuesday'), N_('Wednesday'), N_('Thursday'), N_('Friday'), N_('Saturday')]

function realTime(now: number): string {
  const d = new Date(now)
  const pad = (x: number) => String(x).padStart(2, '0')
  const time = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
  return _('{{time}} ({{weekday}})', { time, weekday: t(WEEKDAYS[d.getDay()]!) })
}

/** 当前状态快照：位置、血量、背包摘要、当前任务和队列、在线玩家、提醒、工作清单、时间。拿不到的部分如实说明。 */
export async function buildSnapshot(
  bridge: BridgeApi,
  botName: string,
  reminders: readonly PendingReminder[],
  now: number,
  /** 工作清单（两条线一样）：没做的、在等人的全列，加最近做完的几条。 */
  todo: readonly TodoItem[] = [],
  activeWatchers: readonly ActiveWatcherSummary[] = [],
): Promise<Snapshot> {
  const lines: string[] = []
  let online: boolean | undefined
  let bodyIdle = false
  const [status, info] = await Promise.allSettled([bridge.botStatus(botName), bridge.serverInfo()])

  if (status.status === 'fulfilled') {
    const st: BotStatus = status.value
    online = st.online === true
    bodyIdle = online && !st.task && !st.queue?.length
    lines.push(formatStatus({ ...st, name: st.name ?? botName }))
  } else {
    const e: unknown = status.reason
    if (e instanceof BridgeError && e.code === 'disconnected') {
      lines.push(_('The brain is not connected to the game server right now (the bridge is down). Nothing in the game can be done and nothing can be said until it reconnects.'))
    } else if (e instanceof BridgeError && (e.code === 'not_found' || e.code === 'offline')) {
      online = false
      lines.push(`${botName}: OFFLINE (not in the game world; nothing can be done until it is brought online)`)
    } else {
      lines.push(_('Could not get your own status: {{error}}', { error: errorText(e) }))
    }
  }

  if (info.status === 'fulfilled') {
    const dim = status.status === 'fulfilled' ? status.value.dim : undefined
    const text = formatServerInfo(info.value, botName, dim)
    if (text.length > 0) lines.push(text)
  }

  if (reminders.length > 0) {
    const shown = reminders.slice(0, 5).map((r) => _('"{{note}}" in {{minutes}} min', { note: r.note, minutes: Math.max(0, Math.round((r.dueAt - now) / 60_000)) }))
    lines.push(`Pending reminders: ${shown.join(_('; '))}${reminders.length > 5 ? _(' ({{count}} in all)', { count: reminders.length }) : ''}`)
  }
  if (activeWatchers.length > 0) {
    const shown = activeWatchers.slice(0, 5).map((w) => (w.label ? `${w.id} [${w.label}] (${w.kind}/${w.mode}): "${w.note}"` : `${w.id} (${w.kind}/${w.mode}): "${w.note}"`))
    lines.push(`Active watchers: ${shown.join(_('; '))}${activeWatchers.length > 5 ? _(' ({{count}} in all)', { count: activeWatchers.length }) : ''}`)
  }
  const list = todoStateText(todo, now)
  if (list.length > 0) lines.push(list)
  lines.push(`Real time: ${realTime(now)}`)
  return { text: lines.join('\n'), online, bodyIdle }
}

/** 背景事件太多时只留最近的这么多条。 */
export const BACKGROUND_SHOWN = 30

/**
 * 对话线每一轮消息的最后一句：这一轮是谁、在哪跟它说的，它写的字谁看得到。放在最后，离它下笔最近，小模型也不会弄错
 * （它写的字不进游戏，只给主人在面板上看；在游戏里说话要用 say、whisper）。
 */
export function talkClosing(events: readonly AgentEvent[]): string {
  const unique = (names: string[]): string[] => [...new Map(names.map((n) => [n.toLowerCase(), n])).values()]
  const chatters = unique(events.flatMap((e) => (e.type === 'chat' ? [e.player] : [])))
  const whisperers = unique(events.flatMap((e) => (e.type === 'whisper' ? [e.from] : [])))
  const panel = events.some((e) => e.type === 'panel_command')
  const parts: string[] = []
  if (chatters.length > 0) {
    const names = chatters.join(_(', '))
    parts.push(
      chatters.length > 1
        ? _('{{names}} spoke to you in the game chat. To answer them, use say (everyone sees it) or whisper (only that person sees it); they cannot see text you only write.', { names })
        : _('{{name}} spoke to you in the game chat. To answer them, use say (everyone sees it) or whisper (only that person sees it); they cannot see text you only write.', { name: names }),
    )
  }
  if (whisperers.length > 0) {
    const names = whisperers.join(_(', '))
    parts.push(
      whisperers.length > 1
        ? _('{{names}} whispered to you in the game. To answer them, use whisper or say; they cannot see text you only write.', { names })
        : _('{{name}} whispered to you in the game. To answer them, use whisper or say; they cannot see text you only write.', { name: names }),
    )
  }
  if (panel) parts.push(parts.length > 0 ? _('The message on the panel is from your owner, who can see the text you write.') : _('Your owner said this on the panel and can see the text you write.'))
  if (parts.length === 0) parts.push(_('No one spoke to you this turn. Only your owner, on the panel, sees the text you write; people in the game do not. To speak in the game, use say or whisper.'))
  return `${_('[Who is talking to you]')} ${parts.join(' ')}`
}

/** closing：放在最后的一句（对话线的 talkClosing）。 */
export function composeTurnMessage(
  triggers: readonly AgentEvent[],
  background: readonly AgentEvent[],
  snapshot: string,
  now: number,
  closing?: string,
): string {
  const parts: string[] = []
  parts.push(`${_('[For you to handle]')}\n${triggers.map((e) => eventLine(e, now)).join('\n')}`)
  if (background.length > 0) {
    const shown = background.slice(-BACKGROUND_SHOWN)
    const skipped = background.length - shown.length
    const omitted = skipped === 0 ? '' : `${skipped === 1 ? _('(1 earlier one left out)') : _('({{count}} earlier ones left out)', { count: skipped })}\n`
    parts.push(`${_('[Recent events (background only; no response needed)]')}\n${omitted}${shown.map((e) => eventLine(e, now)).join('\n')}`)
  }
  parts.push(`${_('[Current state]')}\n${snapshot}`)
  if (closing !== undefined) parts.push(closing)
  return parts.join('\n\n')
}

/**
 * 一轮进行到一半时新到的事（有人说话、任务结束、例程有结果……本来会另开一轮的那些）：接在刚凑齐的工具结果后面，
 * 这一轮就让模型看到。格式和开头的“需要你处理的事”一样（说话的带着他站在哪、指着什么）。
 */
export function composeArrivals(events: readonly AgentEvent[], now: number, closing?: string): string {
  return `${_('[For you to handle (arrived while you were on your last step)]')}\n${events.map((e) => eventLine(e, now)).join('\n')}${closing !== undefined ? `\n\n${closing}` : ''}`
}

/**
 * 哪几本手册的原文现在还完整地留在这段对话里。
 * 只认 read_manual 的工具结果里完整的那种：被历史压缩截短了的不算，主人后来改过的（版本对不上）也不算——
 * 这两种情况模型手里都没有能用的原文，要用时得重新读。
 */
export function manualsInContext(messages: readonly Message[], manuals: readonly Manual[]): string[] {
  const current = new Map(manuals.map((m) => [m.name, manualVersion(m)]))
  const found = new Set<string>()
  for (const m of messages) {
    if (m.role !== 'user') continue
    for (const part of m.content) {
      if (part.type !== 'tool_result' || part.isError) continue
      const seen = manualInText(part.content)
      if (seen && current.get(seen.name) === seen.version) found.add(seen.name)
    }
  }
  return manuals.filter((m) => found.has(m.name)).map((m) => m.name)
}

/**
 * “当前状态”里讲手册的那一行。没有手册时返回空字符串。
 * 对话线不动手，不用“做事之前先看”：只在它读过的还留着时说一声。
 */
export function manualStatusLine(manuals: readonly Manual[], inContext: readonly string[], line: 'talk' | 'work' = 'work'): string {
  if (manuals.length === 0) return ''
  const names = inContext.join(_(', '))
  if (line === 'talk') return inContext.length > 0 ? _('Manuals: the text of {{names}} is still in this conversation.', { names }) : ''
  if (inContext.length === 0) return _("Manuals: no manual's text is in this conversation right now; read_manual before you start a kind of job.")
  if (inContext.length === manuals.length) return _('Manuals: the text of every manual is still in this conversation; no need to read them again.')
  return _('Manuals: the text of {{names}} is still in this conversation, so no need to read it again; read_manual the others before you use them.', { names })
}
