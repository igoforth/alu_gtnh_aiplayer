// agent 的输入事件：来自 bridge 的游戏事件，加上大脑自己产生的（面板指令、提醒、内部通知）。

import type { BridgeEvent, PlayerView, SeenBlock, TaskInfo } from '../bridge/protocol.ts'
import { N_, _, t } from '../i18n/agent.ts'
import { jobLabel } from '../store/squad.ts'
import type { SquadMessageKind } from '../store/squad.ts'
import { compactJson, nameOf, taskLines, trimTaskResult, withLocalNames } from '../tools/format.ts'

export type AgentEvent =
  /** speaker：他说这句话时站在哪、朝哪看、指着什么（身体给的；老的身体不给）。 */
  | { type: 'chat'; time: number; player: string; message: string; isBot: boolean; speaker?: PlayerView }
  /** isBot：说悄悄话的是另一个 bot（新的身体才给；老的身体不给时当作不是）。 */
  | { type: 'whisper'; time: number; from: string; message: string; isBot?: boolean; speaker?: PlayerView }
  | { type: 'bot_message'; time: number; text: string }
  | { type: 'task_started'; time: number; task: TaskInfo }
  | { type: 'task_ended'; time: number; task: TaskInfo }
  /**
   * 放下就走（leave）的那一批做完了，身体把它设过的编程电路改回原值（restored），或者没改、为什么（reason：中途有人改过、机器没了）。
   * at 是电路在的地方（单方块是机器，多方块是输入总线）；set 是那个任务设的，was 是原来的，now 是现在的。
   */
  | { type: 'machine_circuit'; time: number; task: string; at: { x: number; y: number; z: number }; machine?: { x: number; y: number; z: number }; set: number; was: number; now?: number; restored: boolean; reason?: string }
  | { type: 'hurt'; time: number; source: string; amount: number; health: number }
  | { type: 'death'; time: number; cause: string }
  /** renamed：主人把它改了名（bot.profile），它用新名字 name 重新上线，原来叫 was。 */
  | { type: 'spawned'; time: number; renamed?: { name: string; was: string } }
  | { type: 'despawned'; time: number; reason: string }
  /**
   * 有人进了服务器。isBot：进来的是另一个 bot（身体给的；老的身体不给时当作不是）。
   * wake：这一回要叫醒对话线——agent/lines.ts 定的（真人、同一个人 10 分钟内没为他叫醒过；身体自动下线时等它上线了才交过去）。
   * lastLeft、lastSaid：大脑见到他上次离开服务器、他上次在聊天里说话是什么时候（知道才有：前者是这次启动以来看到的，后者在聊天记录里）。
   */
  | { type: 'player_join'; time: number; player: string; isBot?: boolean; wake?: true; lastLeft?: number; lastSaid?: number }
  | { type: 'player_leave'; time: number; player: string }
  | { type: 'server_stopping'; time: number }
  | { type: 'panel_command'; time: number; text: string }
  | { type: 'reminder'; time: number; note: string; line?: 'talk' | 'work' }
  /** A background watcher fired (predicate matched or auto-disabled after repeated errors). */
  | { type: 'watcher'; time: number; id: string; note: string; line: 'talk' | 'work'; reason: 'triggered' | 'disabled'; summary?: string }
  /** 大脑自己产生的通知（重连、上一轮中断等）。wake 决定它是否触发一轮决策。 */
  | { type: 'notice'; time: number; text: string; wake: boolean }
  // ── 两条线之间的往来（docs/TALK_WORK.md）──
  /**
   * 对话线交给干活线的事或带的话（tell_worker）。text 是对话线自己写的；said 是当时在跟对话线说话的人的原话，
   * 由程序原样附上（带站位和指向），不是转述。saidBefore：这一轮的原话已经随上一条附过了，这一条不再重复。
   */
  | { type: 'told'; time: number; text: string; said: SaidEvent[]; saidBefore?: boolean }
  /** 干活线被叫停了（对话线的 stop_work，或主人在面板上按的总停止）。只是告诉它发生了什么，不叫醒它。 */
  | { type: 'halted'; time: number; by: 'talk' | 'panel' | 'squad'; reason: string; said: SaidEvent[] }
  /**
   * 干活线送给对话线的：中途汇报、提问（在等回答）、它停下来时留下的文字、它还在干（在等自己的任务或例程）时一轮结束留下的文字、
   * 它出了状况（程序替它报的：模型接口故障、到步数上限……）。waiting：progress 时它还在等什么（程序写的一句）。
   */
  | { type: 'worker'; time: number; kind: WorkerNote; text: string; waiting?: string }
  /**
   * 干活线停下来了（身体上没有任务、没有例程、也没有在等的回答），工作清单上却还有没做的：程序叫醒它一次，列出那几条（agent/lines.ts）。
   * open 是叫醒那一刻清单上“没做”的（在等人的不算）。
   */
  | { type: 'todo'; time: number; open: { id: number; text: string }[]; jobs?: { id: number; text: string }[] }
  /**
   * From another bot of the squad, about a job (agent/squad.ts). To a member's work line: assigned, told, canceled
   * (stopped: its body was stopped as well). To the leader's line that gave the job: the rest; lost is the program noticing
   * that the member's brain is not running, with the open jobs in text.
   */
  | { type: 'squad'; time: number; kind: SquadMessageKind | 'lost'; job: number; codename: string; from: string; line: 'talk' | 'work'; wake: boolean; text: string; stopped?: boolean }
  /**
   * 对话线派出去的子思维结束了（agent/helpers.ts）。task 是对话线当时写的任务，steps 调了几次模型，ms 用了多久；
   * text 是它最后写的那段话（全文，不截），note 是程序写的一句：它为什么在这里结束。叫醒对话线，由它决定说不说、记不记、交不交给干活线。
   */
  | { type: 'helper'; time: number; id: string; task: string; status: HelperEnd; steps: number; ms: number; text: string; note?: string }

/**
 * 子思维怎么结束的：done 想完了（它不再调工具）；limit 到了步数上限（最后再给它一次不能调工具的机会写交回的话）；
 * stopped 被停了；failed 模型接口出错；context 上下文超长；budget 每日 token 上限到了；interrupted 大脑重启时还没想完。
 */
export type HelperEnd = 'done' | 'limit' | 'stopped' | 'failed' | 'context' | 'budget' | 'interrupted'

/** 人说的话：聊天、悄悄话、面板上发来的。交事和叫停时原样附给干活线的就是这些。 */
export type SaidEvent = Extract<AgentEvent, { type: 'chat' | 'whisper' | 'panel_command' }>
/**
 * result：干活线停下来了（身体上没有它开的任务、没有例程在跑、也没有等它处理的事），这是它留下的话——叫醒对话线。
 * progress：它一轮结束留了话，但它的事还没完（它开的任务或例程还在跑，结束时它自己会被叫醒接着做）——只作背景，不叫醒对话线。
 */
export type WorkerNote = 'report' | 'question' | 'result' | 'progress' | 'trouble'

function s(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback
}

function n(v: unknown, fallback = 0): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback
}

function sameName(a: unknown, b: string): boolean {
  return typeof a === 'string' && a.toLowerCase() === b.toLowerCase()
}

/** 事件里的 speaker：是个对象、至少有位置才认。 */
function speakerOf(v: unknown): PlayerView | undefined {
  if (v === null || typeof v !== 'object') return undefined
  const view = v as PlayerView
  return view.block !== undefined || view.pos !== undefined ? view : undefined
}

function isPos(v: unknown): v is { x: number; y: number; z: number } {
  if (v === null || typeof v !== 'object') return false
  const p = v as Record<string, unknown>
  return typeof p.x === 'number' && typeof p.y === 'number' && typeof p.z === 'number'
}

function isTaskInfo(v: unknown): v is TaskInfo {
  if (v === null || typeof v !== 'object') return false
  const t = v as Record<string, unknown>
  return typeof t.id === 'string' && typeof t.type === 'string' && typeof t.state === 'string'
}

/**
 * 把 bridge 事件翻译成 agent 事件。
 * 返回 undefined 表示这件事和这个 bot 无关（别的 bot 的事、bot 自己说的话、不认识的事件）。
 */
export function fromBridgeEvent(e: BridgeEvent, botName: string, now: number): AgentEvent | undefined {
  const d = e.data
  const time = typeof e.time === 'number' ? e.time : now
  const mine = sameName(d.bot, botName)
  switch (e.event) {
    case 'chat': {
      const player = s(d.player)
      const message = s(d.message)
      if (player.length === 0 || message.length === 0) return undefined
      if (sameName(player, botName)) return undefined // 自己说的话已经在历史里了
      const speaker = speakerOf(d.speaker)
      return { type: 'chat', time, player, message, isBot: d.isBot === true, ...(speaker ? { speaker } : {}) }
    }
    case 'whisper': {
      const from = s(d.from)
      const message = s(d.message)
      if (!mine || from.length === 0 || message.length === 0) return undefined
      const speaker = speakerOf(d.speaker)
      return { type: 'whisper', time, from, message, ...(d.isBot === true ? { isBot: true } : {}), ...(speaker ? { speaker } : {}) }
    }
    case 'bot.message':
      return mine && s(d.text).length > 0 ? { type: 'bot_message', time, text: s(d.text) } : undefined
    case 'task.update': {
      if (!mine || !isTaskInfo(d.task)) return undefined
      const state = d.task.state
      if (state === 'running') return { type: 'task_started', time, task: d.task }
      if (state === 'done' || state === 'failed' || state === 'canceled') return { type: 'task_ended', time, task: d.task }
      return undefined
    }
    case 'machine.circuit': {
      if (!mine || !isPos(d.machine)) return undefined
      return {
        type: 'machine_circuit',
        time,
        task: s(d.task),
        at: isPos(d.bus) ? d.bus : d.machine,
        ...(isPos(d.bus) ? { machine: d.machine } : {}),
        set: n(d.set),
        was: n(d.was),
        ...(typeof d.now === 'number' ? { now: d.now } : {}),
        restored: d.restored === true,
        ...(typeof d.reason === 'string' ? { reason: d.reason } : {}),
      }
    }
    case 'bot.spawned':
      // 改名以后重新上线：事件里是新名字，was 是这里还记着的旧名字（大脑的设置在身体回话之后才改）
      if (!mine && sameName(d.was, botName)) return { type: 'spawned', time, renamed: { name: s(d.bot), was: s(d.was) } }
      return mine ? { type: 'spawned', time } : undefined
    case 'bot.despawned':
      return mine ? { type: 'despawned', time, reason: s(d.reason, 'unknown') } : undefined
    case 'bot.hurt':
      return mine ? { type: 'hurt', time, source: s(d.source, 'unknown'), amount: n(d.amount), health: n(d.health) } : undefined
    case 'bot.death':
      return mine ? { type: 'death', time, cause: s(d.cause, 'unknown') } : undefined
    case 'player.join':
      return s(d.player).length > 0 && !sameName(d.player, botName) ? { type: 'player_join', time, player: s(d.player), ...(d.isBot === true ? { isBot: true } : {}) } : undefined
    case 'player.leave':
      return s(d.player).length > 0 && !sameName(d.player, botName) ? { type: 'player_leave', time, player: s(d.player) } : undefined
    case 'server.stopping':
      return { type: 'server_stopping', time }
    default:
      return undefined
  }
}

/**
 * 任务结束时给模型看的一段话。结果和错误详情一般是紧凑 JSON；
 * 照图纸建、合成这类任务的结果或缺料清单是几张表，由 taskLines 排成几行短文本（字段名照协议），不然截断了模型看不到后半截。
 */
function describeTaskEnd(task: TaskInfo): string {
  const head = { id: task.id, type: task.type }
  const lines = taskLines(task)
  // 整理过的文字：只有一行就接在后面，多行则每行缩进另起
  const block = (ls: string[]) => (ls.length === 1 ? ls[0]! : ls.map((l) => `\n  ${l}`).join(''))
  const hasResult = task.result !== undefined && Object.keys(task.result).length > 0
  const result = !hasResult ? '' : lines.result ? block(lines.result) : compactJson(withLocalNames(trimTaskResult(task.result!)), 700)
  if (task.state === 'done') return result ? _('Task {{id}} ({{type}}) finished. Result: {{result}}', { ...head, result }) : _('Task {{id}} ({{type}}) finished.', head)
  if (task.state === 'canceled') return result ? _('Task {{id}} ({{type}}) was canceled. Done so far: {{result}}', { ...head, result }) : _('Task {{id}} ({{type}}) was canceled.', head)
  const e = task.error
  let text = _('Task {{id}} ({{type}}) failed: {{code}}', { ...head, code: e?.code ?? 'unknown' })
  if (e?.message) text += ` — ${e.message}`
  if (e?.detail && Object.keys(e.detail).length > 0) {
    text += lines.error ? lines.error.map((l) => `\n  ${l}`).join('') : ` detail=${compactJson(withLocalNames(e.detail), 500)}`
  }
  if (result) text += `${lines.error || (lines.result?.length ?? 0) > 1 ? '\n  ' : ' '}${_('Done so far: {{result}}', { result })}`
  return text
}

const FACING: Record<string, string> = {
  north: N_('facing north'),
  south: N_('facing south'),
  east: N_('facing east'),
  west: N_('facing west'),
  up: N_('facing up'),
  down: N_('facing down'),
}
const SEEN_KIND: Record<string, string> = { container: N_('container'), drawers: N_('drawers'), drawer_controller: N_('drawer controller'), machine: N_('machine') }

function seenText(b: SeenBlock): string {
  const name = nameOf(b, { block: true }) ?? b.id ?? _('a block')
  const kindKey = b.kind ? SEEN_KIND[b.kind] : undefined
  const kind = kindKey ? t(kindKey) : undefined
  // 旁边接着漏斗、管道的：是自动化的一环，提一句
  const auto = (b.attached ?? []).map((a) => nameOf(a, { block: true }) ?? a.kind ?? _('pipe'))
  const tag = kind && !name.includes(kind) ? _(' [{{kind}}]', { kind }) : ''
  const connected = auto.length > 0 ? _(' (connected to {{attached}})', { attached: auto.join(_(', ')) }) : ''
  return `${name} (${Math.floor(b.x)},${Math.floor(b.y)},${Math.floor(b.z)})${tag}${connected}`
}

/**
 * 说话的人当时站在哪、朝哪、准星指着什么、面前有哪些容器，整理成一行。
 * 人说“这个”“我面前的”时，模型靠它知道指的是哪个，不用再问。
 */
export function speakerLine(name: string, view: PlayerView): string {
  const at = view.block ?? view.pos
  const where = at ? _('standing at {{pos}}', { pos: `(${Math.floor(at.x)},${Math.floor(at.y)},${Math.floor(at.z)})` }) : ''
  const facingKey = view.facing ? FACING[view.facing] : undefined
  const facing = facingKey ? t(facingKey) : ''
  const looking = view.lookingAt
  const pointing = looking ? _('pointing at {{block}}', { block: seenText(looking) }) : _('not pointing at any block')
  const ahead = (view.ahead ?? []).filter((b) => !(looking && b.x === looking.x && b.y === looking.y && b.z === looking.z))
  const blocks = ahead.map(seenText).join(_(', '))
  const more = ahead.length === 0 ? '' : looking ? _('; also in front: {{blocks}}', { blocks }) : _('; in front: {{blocks}}', { blocks })
  return _('{{name}} {{position}}, {{pointing}}{{ahead}}', { name, position: [where, facing].filter(Boolean).join(' '), pointing, ahead: more })
}

/** A speaker or a player who joined, marked when it is another bot. */
function playerName(player: string, isBot: boolean | undefined): string {
  return isBot ? _('{{player}} (another bot)', { player }) : player
}

/** Where the speaker stood and what they pointed at, indented under what they said. */
function speakerSuffix(name: string, view: PlayerView | undefined): string {
  return view ? `\n  ${_('({{view}})', { view: speakerLine(name, view) })}` : ''
}

/** 一句话说明一个事件。给模型看，也用于面板日志。 */
export function describeEvent(ev: AgentEvent): string {
  switch (ev.type) {
    case 'chat':
      return `${_('{{who}} says: {{message}}', { who: playerName(ev.player, ev.isBot), message: ev.message })}${speakerSuffix(ev.player, ev.speaker)}`
    case 'whisper':
      return `${_('{{player}} whispers to you: {{message}}', { player: ev.from, message: ev.message })}${speakerSuffix(ev.from, ev.speaker)}`
    case 'bot_message':
      return _('System message: {{text}}', { text: ev.text })
    case 'task_started':
      return _('Task {{id}} ({{type}}) started', { id: ev.task.id, type: ev.task.type })
    case 'task_ended':
      return describeTaskEnd(ev.task)
    case 'machine_circuit': {
      const at = `(${ev.at.x},${ev.at.y},${ev.at.z})`
      const where = ev.machine ? _('{{bus}} (an input bus; the machine is at {{machine}})', { bus: at, machine: `(${ev.machine.x},${ev.machine.y},${ev.machine.z})` }) : at
      const circuit = { task: ev.task, where, was: circuitWord(ev.was) }
      if (ev.restored) {
        return _('The drop-and-go batch for task {{task}} is done: the programmed circuit at {{where}} has been set back to the original {{was}} (this batch used {{set}})', { ...circuit, set: circuitWord(ev.set) })
      }
      const reason = ev.reason ?? _('no reason given')
      return ev.now !== undefined
        ? _('After the drop-and-go batch for task {{task}}, the programmed circuit at {{where}} was not set back to the original {{was}} (it is {{now}} now): {{reason}}', { ...circuit, now: circuitWord(ev.now), reason })
        : _('After the drop-and-go batch for task {{task}}, the programmed circuit at {{where}} was not set back to the original {{was}}: {{reason}}', { ...circuit, reason })
    }
    case 'hurt':
      return _('You took {{amount}} damage (source: {{source}}); health left: {{health}}', { amount: ev.amount, source: ev.source, health: ev.health })
    case 'death':
      return _('You died ({{cause}}). What was in your inventory may have dropped where you died.', { cause: ev.cause })
    case 'spawned':
      return ev.renamed ? _('You came back online under a new name, {{name}} (you were {{was}}); you are the same player', ev.renamed) : _('You came online')
    case 'despawned':
      return _('You went offline ({{reason}})', { reason: ev.reason })
    case 'player_join': {
      // 她判断要不要打招呼用得上的事实：离上次离开多久、上次说话是多久以前（知道才写）
      const facts = [
        ev.lastLeft !== undefined ? _('{{ago}} since they last left the server', { ago: agoText(ev.time - ev.lastLeft) }) : '',
        ev.lastSaid !== undefined ? _('they last spoke in chat {{ago}} ago', { ago: agoText(ev.time - ev.lastSaid) }) : '',
      ].filter((f) => f.length > 0)
      const who = playerName(ev.player, ev.isBot)
      return facts.length > 0 ? _('{{who}} joined the server ({{facts}})', { who, facts: facts.join(_('; ')) }) : _('{{who}} joined the server', { who })
    }
    case 'player_leave':
      return _('{{player}} left the server', { player: ev.player })
    case 'server_stopping':
      return _('The server is shutting down')
    case 'panel_command':
      return _('Your owner says to you from the panel: {{text}}', { text: ev.text })
    case 'reminder':
      return _('A reminder you set for yourself is due: {{note}}', { note: ev.note })
    case 'watcher':
      if (ev.reason === 'disabled') {
        return ev.summary
          ? _('Watcher {{id}} was disabled after repeated errors ({{summary}}): {{note}}', { id: ev.id, summary: ev.summary, note: ev.note })
          : _('Watcher {{id}} was disabled after repeated errors: {{note}}', { id: ev.id, note: ev.note })
      }
      return ev.summary
        ? _('Watcher {{id}} triggered ({{summary}}): {{note}}', { id: ev.id, summary: ev.summary, note: ev.note })
        : _('Watcher {{id}} triggered: {{note}}', { id: ev.id, note: ev.note })
    case 'notice':
      return ev.text
    case 'told': {
      const none =
        ev.saidBefore === true
          ? _('(What people said this turn was attached to the previous message; it is not repeated here.)')
          : _('(Nothing said is attached this time: the talk line was not woken this turn by anyone speaking; this was its own decision.)')
      return `${_('From the talk line (it wrote this sentence): {{text}}', { text: ev.text })}${saidBlock(ev.said, none)}`
    }
    case 'halted': {
      const by = ev.by === 'panel' ? _('your owner pressed stop on the panel') : ev.by === 'squad' ? _('by your leader, who took back a job') : _('by the talk line')
      return (
        (ev.reason ? _('You were stopped ({{by}}): {{reason}}', { by, reason: ev.reason }) : _('You were stopped ({{by}}).', { by })) +
        `\n  ${_("The body's task queue and routine have been canceled, the step you were thinking through was interrupted, and the events you had not handled yet were set aside. This is only to tell you what happened; nothing needs to be done about it. Wait for new instructions before doing anything more.")}` +
        saidBlock(ev.said, '')
      )
    }
    case 'squad':
      return squadText(ev)
    case 'todo': {
      if (ev.jobs && ev.jobs.length > 0) return jobsText(ev.jobs, ev.open)
      const items = ev.open.map((i) => `#${i.id} ${i.text.length > TODO_TEXT_SHOWN ? `${i.text.slice(0, TODO_TEXT_SHOWN)}…` : i.text}`).join(_(', '))
      return ev.open.length === 1
        ? _('[System] You have stopped (no task running or queued on the body, no routine, no answer you are waiting for), but 1 item on the todo list is not done and not marked as waiting on someone: {{items}}', { items })
        : _('[System] You have stopped (no task running or queued on the body, no routine, no answer you are waiting for), but {{count}} items on the todo list are not done and not marked as waiting on someone: {{items}}', { count: ev.open.length, items })
    }
    case 'worker':
      if (ev.kind === 'progress') return _('The work line is still working ({{waiting}}); this is what it left on the way: {{text}}', { waiting: ev.waiting ?? _('its work is not finished yet'), text: ev.text })
      return t(WORKER_NOTE_HEAD[ev.kind], { text: ev.text })
    case 'helper':
      return helperText(ev)
  }
}

/** The reminder to a member that has stopped with jobs still open; its own to-do items, if any, go along in one line. */
function jobsText(jobs: readonly { id: number; text: string }[], open: readonly { id: number; text: string }[]): string {
  const list = (items: readonly { id: number; text: string }[]): string => items.map((i) => `#${i.id} ${i.text.length > TODO_TEXT_SHOWN ? `${i.text.slice(0, TODO_TEXT_SHOWN)}…` : i.text}`).join(_(', '))
  const text = _(
    '[System] You have stopped (no task running or queued on the body, no routine, no answer you are waiting for), but these jobs from your leader are still open: {{jobs}}. The leader hears nothing until you report: carry on with them, or use report_job (done, failed, or a question).',
    { jobs: list(jobs) },
  )
  return open.length > 0 ? sentences(text, _('Not done on the todo list either: {{items}}.', { items: list(open) })) : text
}

const SQUAD_TEXT: Record<Exclude<Extract<AgentEvent, { type: 'squad' }>['kind'], 'canceled'>, string> = {
  assigned: N_('Your leader {{from}} gives you job #{{job}}: {{text}}'),
  told: N_('Your leader {{from}} writes about job #{{job}}: {{text}}'),
  progress: N_('{{from}} notes about job #{{job}}: {{text}}'),
  question: N_('{{from}} asks about job #{{job}} (it is waiting for an answer; give one with job_message): {{text}}'),
  done: N_('{{from}} has finished job #{{job}}: {{text}}'),
  failed: N_('{{from}} could not do job #{{job}} and has ended it: {{text}}'),
  trouble: N_('{{from}} cannot go on with job #{{job}} right now (the program reports this for it): {{text}}'),
  lost: N_("{{from}}'s brain has not been running for a few minutes, and it has jobs open: {{text}}. It carries on when it is back; you can also take the jobs back."),
}

function squadText(ev: Extract<AgentEvent, { type: 'squad' }>): string {
  const job = jobLabel({ id: ev.job, codename: ev.codename })
  if (ev.kind !== 'canceled') return t(SQUAD_TEXT[ev.kind], { from: ev.from, job, text: ev.text })
  const said = ev.text
    ? _('Your leader {{from}} has taken back job #{{job}}: {{text}}', { from: ev.from, job, text: ev.text })
    : _('Your leader {{from}} has taken back job #{{job}}, without giving a reason.', { from: ev.from, job })
  return ev.stopped ? sentences(said, _("Your body's tasks and routine were canceled along with it.")) : said
}

/** How a helper ended, as a phrase: keys marked with N_(), shown with t(). */
export const HELPER_END_WORD: Record<HelperEnd, string> = {
  done: N_('finished thinking'),
  limit: N_('reached the step limit'),
  stopped: N_('was stopped'),
  failed: N_('stopped on an error'),
  context: N_("stopped because the context outgrew the model's limit"),
  budget: N_("stopped because today's model usage reached its limit"),
  interrupted: N_('did not finish because the brain restarted and everything it had thought of is lost'),
}

function circuitWord(n: number): string {
  return n === 0 ? _('0 (none)') : String(n)
}

function secondsText(s: number): string {
  return s === 1 ? _('1 second') : _('{{n}} seconds', { n: s })
}

/** 隔了多久，给模型看的一个词：秒、分钟、小时、天。 */
export function agoText(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  // The unit changes from 90 s up, so minutes, hours and days are always at least 2
  if (s < 90) return secondsText(s)
  if (s < 90 * 60) return _('{{n}} minutes', { n: Math.round(s / 60) })
  if (s < 48 * 3600) return _('{{n}} hours', { n: Math.round(s / 3600) })
  return _('{{n}} days', { n: Math.round(s / 86400) })
}

/** 用了多久，给人和模型看的一个词。 */
export function spentText(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  return s < 90 ? secondsText(s) : _('{{n}} minutes', { n: Math.round(s / 60) })
}

/** A step count. */
export function stepsText(n: number): string {
  return n === 1 ? _('1 step') : _('{{n}} steps', { n })
}

/** How many times it called the model, as "called the model N times" reads in a log line. */
export function modelCallsText(n: number): string {
  return n === 1 ? _('1 model call') : _('{{n}} model calls', { n })
}

/** A sentence and the one after it: English puts a space between them, Chinese does not. An empty next adds nothing. */
export function sentences(first: string, next: string): string {
  return next ? _('{{first}} {{next}}', { first, next }) : first
}

/** Clauses of one sentence, in order: joined with commas (Chinese ，, not the 、 of a list of names). */
export function clauses(parts: readonly string[]): string {
  return parts.length === 0 ? '' : parts.reduce((list, item) => _('{{list}}, {{item}}', { list, item }))
}

/** 子思维结束的事件给对话线看的样子：是哪个、怎么结束的、几步多久、交给它的事、它最后写的话全文。 */
function helperText(ev: Extract<AgentEvent, { type: 'helper' }>): string {
  const head = { id: ev.id, ending: t(HELPER_END_WORD[ev.status]), steps: stepsText(ev.steps), spent: spentText(ev.ms) }
  const parts = [
    ev.note
      ? _('Helper {{id}}, which you sent out, {{ending}} ({{steps}}, {{spent}}). {{note}}', { ...head, note: ev.note })
      : _('Helper {{id}}, which you sent out, {{ending}} ({{steps}}, {{spent}}).', head),
  ]
  parts.push(`  ${_('What you gave it (as you wrote it then): {{task}}', { task: ev.task })}`)
  if (ev.status !== 'interrupted') {
    const handed = ev.status === 'done' || ev.status === 'limit'
    if (ev.text.length === 0) parts.push(`  ${_('It left nothing written.')}`)
    else if (handed) parts.push(`  ${_('What it handed back (verbatim; only you can see it):\n{{text}}', { text: ev.text })}`)
    else parts.push(`  ${_('The last thing it wrote (verbatim; only you can see it):\n{{text}}', { text: ev.text })}`)
  }
  return parts.join('\n')
}

/** 叫醒干活线的那句话里，每一条只给开头这么多字（全文在“当前状态”的清单里）。 */
const TODO_TEXT_SHOWN = 80

const WORKER_NOTE_HEAD: Record<Exclude<WorkerNote, 'progress'>, string> = {
  report: N_('The work line reports: {{text}}'),
  question: N_('The work line asks (it is waiting for an answer; pass one to it with tell_worker): {{text}}'),
  result: N_('The work line has stopped (no task of its own on the body, no routine running); it left this: {{text}}'),
  trouble: N_('Something went wrong with the work line (the program reports this for it): {{text}}'),
}

/** 原样附上的原话：每句一行，带时间；说话的人的站位和指向照 describeEvent 的样子缩进在下面。 */
function saidBlock(said: readonly SaidEvent[], none: string): string {
  if (said.length === 0) return none ? `\n  ${none}` : ''
  const lines = said.map((e) => `[${clockTime(e.time)}] ${describeEvent(e)}`.split('\n').map((l) => `    ${l}`).join('\n'))
  return `\n  ${_('What was said at the time (attached verbatim by the program, not retold; in brackets, where the speaker stood and what they pointed at):')}\n${lines.join('\n')}`
}

export function clockTime(time: number): string {
  const d = new Date(time)
  const pad = (x: number) => String(x).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

/** 带时间的一行；不是今天的事再带上日期。 */
export function eventLine(ev: AgentEvent, now: number): string {
  const d = new Date(ev.time)
  const today = new Date(now)
  const sameDay = d.getFullYear() === today.getFullYear() && d.getMonth() === today.getMonth() && d.getDate() === today.getDate()
  const date = sameDay ? '' : `${_('{{month}}/{{day}}', { month: d.getMonth() + 1, day: d.getDate() })} `
  return `[${date}${clockTime(ev.time)}] ${describeEvent(ev)}`
}

/** 是不是“有人在跟 bot 说话”这一类事件。兜底说话、对话窗口都只看这一类。 */
export function isHumanInput(ev: AgentEvent): ev is SaidEvent {
  return ev.type === 'chat' || ev.type === 'whisper' || ev.type === 'panel_command'
}
