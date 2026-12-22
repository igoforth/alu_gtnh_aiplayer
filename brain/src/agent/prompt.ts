// 系统提示词 = 公共部分（你是谁、这个世界的事实、一个玩家两条线）+ 这条线自己的部分 + 程序生成的几节（手册目录、名字、主人、记忆）。
// 两条线（docs/TALK_WORK.md）：对话线只跟人说话和查资料，干活线操作身体。各自的部分只写事实和后果：两条线各能做什么、
// 事情怎么来怎么去；什么时候该交出去、该问谁由模型自己判断。
// 主人在面板上能改的那一段是对话线的“说话风格”（defaultPersona）；干活线不跟玩家说话，没有这一段。
// 各类活具体怎么做写在手册里（brain/manuals/ 和数据目录的 manuals/），模型要干那类事时用 read_manual 去读。
// The long parts are Markdown files under brain/prompts/<lang>/, one per language (prompt-text.ts).

import { _ } from '../i18n/agent.ts'
import { currentBotLanguage } from '../i18n/index.ts'
import type { Language } from '../i18n/index.ts'
import { DEFAULT_LIMITS } from '../store/config.ts'
import type { MemoryLine } from '../store/memory.ts'
import type { SquadRole } from '../store/squad.ts'
import type { Method } from '../store/methods.ts'
import type { LineName, ToolLine } from '../tools/types.ts'
import { fillPlaceholders, promptText } from './prompt-text.ts'

/** 公共部分：两条线都有。 */
export function commonPrompt(botName: string): string {
  return promptText('common', { name: botName })
}

/** 对话线的说话风格：主人在面板上能改、能恢复默认的就是这一段。 */
export function defaultPersona(lang: Language = currentBotLanguage()): string {
  return promptText('persona', {}, lang)
}

/** 手册目录里的一项。 */
export interface ManualListing {
  name: string
  /** 一句话：什么时候看这本。 */
  summary: string
  source: 'default' | 'user'
  /** 它自己写的（主人教过的做法）。 */
  self?: boolean
}

export interface PromptInput {
  /** 哪条线的提示词。 */
  line: LineName
  /** 面板里自定义的说话风格（对话线用）；空字符串用默认的。 */
  persona: string
  botName: string
  aliases: readonly string[]
  owners: readonly string[]
  /** MemoryStore.lines() 的结果。 */
  memory: readonly MemoryLine[]
  /** 现在有哪些手册（默认的和主人写的）。不给或为空时提示词里没有手册一节。 */
  manuals?: readonly ManualListing[]
  /** 读到了游戏内指南（packdata 的 guide.jsonl）时：一共几页。没读到就没有“游戏内指南”那一节。 */
  guide?: { pages: number }
  /** 这个实例接的是哪个服务器：主人起的名字和他给这里写的规矩。两样都空时没有“这个服务器”那一节。 */
  environment?: { name: string; rules: string }
  /** “基地的做法”现在记着什么（store/methods.ts）。不给就没有那一节。 */
  methods?: readonly Method[]
  /** 两条线每轮最多各走几步（设置里的数）。不给用默认值。 */
  steps?: { talk: number; work: number }
  /** The bot's role in its squad, when it is in one. */
  squad?: SquadRole
}

/**
 * “基地的做法”一节：这个基地怎么做东西的记录。由程序生成（和手册目录一样；写好以后又改了的，见 shown.ts）。
 * 一类零件怎么做、总的先后这两种很短，全文列出；具体的东西和机器只给条数和怎么看。两条线一样。
 */
export function methodsSection(methods: readonly Method[], opts: { readOnly?: boolean } = {}): string {
  // 子思维只看（记不记、改不改由对话线拿了它交回的话再定）；“自己定的”是她定的，不是这个子思维
  const who = (m: Method): string => (m.by === 'owner' ? _('set by the owner') : opts.readOnly ? _('set by her') : _('set by you'))
  const credit = (m: Method): string => (m.why ? _(' ({{who}}: {{why}})', { who: who(m), why: m.why }) : _(' ({{who}})', { who: who(m) }))
  const lines = [
    _('# Base methods'),
    opts.readOnly
      ? _('A record of how this base makes things: what the owner taught, and what she decided herself. total_materials follows this record when breaking an item down into its materials; base_methods shows all of it. You can only read it here; put anything that should be recorded or changed into the text you hand back.')
      : _('A record of how this base makes things: what the owner taught, and what you decided yourself. total_materials follows this record when breaking an item down into its materials; base_methods shows all of it, and set_base_method records, changes or deletes one entry.'),
  ]
  const parts = methods.filter((m): m is Extract<Method, { kind: 'part' }> => m.kind === 'part')
  const order = methods.find((m): m is Extract<Method, { kind: 'order' }> => m.kind === 'order')
  const things = methods.filter((m) => m.kind === 'thing').length
  const machines = methods.filter((m) => m.kind === 'machine').length
  if (methods.length === 0) lines.push(_('(Nothing recorded yet.)'))
  if (parts.length > 0) {
    lines.push(parts.length === 1 ? _('How each kind of part is made (1 entry, by ore dictionary prefix):') : _('How each kind of part is made ({{n}} entries, by ore dictionary prefix):', { n: parts.length }))
    for (const m of parts) {
      const material = m.material ? _(' ({{material}} only)', { material: m.material }) : ''
      const from = m.from ? _(', from {{source}}', { source: m.from }) : ''
      lines.push(`- ${m.prefix}${material} ← ${m.way}${from}${credit(m)}`)
    }
  }
  const ready = methods.filter((m): m is Extract<Method, { kind: 'ready' }> => m.kind === 'ready')
  if (ready.length > 0) {
    const what = (m: Extract<Method, { kind: 'ready' }>): string =>
      m.match === 'prefix' ? _('{{prefix}} (this whole kind)', { prefix: m.text }) : m.match === 'ore' ? m.text : _('{{name}} ({{id}})', { name: m.name ?? m.text, id: m.meta !== undefined ? `${m.text}/${m.meta}` : m.text })
    lines.push(_('Treated as ready-made, not broken down further: {{items}}', { items: ready.map((m) => `${what(m)}${credit(m)}`).join(_('; ')) }))
  }
  for (const m of methods) {
    if (m.kind !== 'same') continue
    lines.push(
      m.noTools
        ? _("When two ways use the same materials (tools don't count as materials): use {{use}}, not {{over}}, but only when the {{use}} recipe needs no tools{{credit}}", { use: m.use, over: m.over, credit: credit(m) })
        : _("When two ways use the same materials (tools don't count as materials): use {{use}}, not {{over}}{{credit}}", { use: m.use, over: m.over, credit: credit(m) }),
    )
  }
  if (order) lines.push(_('When nothing more specific is recorded, the ways in order of preference: {{ways}}{{credit}}', { ways: order.ways.join(' > '), credit: credit(order) }))
  const thingsText = things === 1 ? _('the recipe chosen for 1 specific item') : _('the recipes chosen for {{n}} specific items', { n: things })
  const machinesText = machines === 1 ? _('what 1 machine is for') : _('what {{n}} machines are for', { n: machines })
  if (things > 0 && machines > 0) lines.push(_('Also recorded: {{things}} and {{machines}}. base_methods has the details.', { things: thingsText, machines: machinesText }))
  else if (things > 0) lines.push(_('Also recorded: {{things}}. base_methods has the details.', { things: thingsText }))
  else if (machines > 0) lines.push(_('Also recorded: {{machines}}. base_methods has the details.', { machines: machinesText }))
  return lines.join('\n')
}

/**
 * “这个服务器”一节：这个实例接的是哪个服务器、主人给这里写的规矩。它是这个实例的设置，不是它的记忆——
 * “这里是测试服，材料随便用”这种话写在这里，换一个服务器就是另一份，不会跟着记忆搬过去。两条线一样。
 */
export function environmentSection(environment: { name: string; rules: string }): string | undefined {
  const name = environment.name.trim()
  const rules = environment.rules.trim()
  if (name.length === 0 && rules.length === 0) return undefined
  const lines = [
    _('# This server'),
    name.length > 0
      ? _('The owner calls the server you are on now "{{name}}". This section holds the settings the owner wrote for this server, not something you remembered: another server would have different ones.', { name })
      : _('This section holds the settings the owner wrote for this server, not something you remembered: another server would have different ones.'),
  ]
  if (rules.length > 0) lines.push(`${_('The rules the owner wrote for this place, in their own words:')}\n${rules}`)
  return lines.join('\n')
}

/**
 * “游戏内指南”一节：一句事实——包里带着这本指南，它是什么、和导出的资料是什么关系。两条线一样。只在读到了这份资料时有。
 * 指南是 2026 年 5 月前后照 2.9 写的；配方册和结构是从这个客户端导出来的。
 */
export function guideSection(pages: number): string {
  const size = pages === 1 ? _('1 page') : _('{{n}} pages', { n: pages })
  return `${_('# In-game guide')}\n${_('This modpack comes with an in-game guide (the book players open with G in the game, {{pages}}), and what read_guide reads is the same text the owner sees. It is a human-written guide for version 2.9, from around May 2026; for recipes and multiblock structures, the data exported from this client is what counts (find_recipes, find_structure).', { pages: size })}`
}

/** 手册目录里的一行。 */
function manualEntry(m: ManualListing): string {
  return m.self
    ? _('- {{name}} (written by you): {{summary}}', { name: m.name, summary: m.summary })
    : m.source === 'user'
      ? _('- {{name}} (written by the owner): {{summary}}', { name: m.name, summary: m.summary })
      : _('- {{name}}: {{summary}}', { name: m.name, summary: m.summary })
}

/**
 * “手册”一节：有哪些手册、各在什么时候看。由程序生成；主人在面板上增删了手册，下一轮就告诉它（shown.ts）。
 * 干活线的那份带着“动手做某类事之前先看对应的手册”；对话线不动手，只说明手册在哪、它也能读。
 */
export function manualSection(manuals: readonly ManualListing[], line: ToolLine = 'work'): string {
  const head =
    line === 'talk'
      ? _('How each kind of job is done is written in the manuals, and the work line reads them itself before it acts. When you need to answer questions about such things, or want to give the work line clearer instructions, you can read them with read_manual.')
      : line === 'helper'
        ? _('How each kind of job is done and how to use the tools and programs are written in the manuals, not here; read them with read_manual. For drawing drafts, see the design manual; for calling tools from a program, see the routines manual.')
        : _('How each kind of job is done is written in the manuals, not here. Before you do one of the kinds of things below, if you have not read the matching manual in this conversation yet, read it with read_manual first, then act; "Current state" says which manuals\' text is still in this conversation, and you don\'t need to read those again.')
  const lines = [_('# Manuals'), head, ...manuals.map(manualEntry)]
  if (manuals.some((m) => m.source === 'user' && !m.self)) {
    lines.push(_("Manuals written by the owner cover what is particular to this server and this base; where they differ from other manuals, the owner's manuals win."))
  }
  return lines.join('\n')
}

/** 没人说每轮最多几步时用的数（和设置的默认值一样）。 */
const DEFAULT_STEPS = { talk: DEFAULT_LIMITS.talkMaxSteps, work: DEFAULT_LIMITS.maxSteps }

/**
 * 这条线的核心提示词：公共部分加它自己的部分（不含程序每轮生成的那几节）。style 是对话线的说话风格，空就是默认。
 * steps：两条线每轮最多各走几步（设置里的数），写进对话线的那一句事实里。
 */
export function corePrompt(line: LineName, botName: string, style = '', steps: { talk: number; work: number } = DEFAULT_STEPS): string {
  const own =
    line === 'talk'
      ? promptText('talk', { style: (style.trim().length > 0 ? style : defaultPersona()).trim(), talkSteps: steps.talk, workSteps: steps.work })
      : promptText('work')
  // a {{name}} in the speaking style is filled too
  return `${commonPrompt(botName)}\n\n${fillPlaceholders(own, { name: botName })}`
}

/** The "Your squad" section: only for a bot in a squad. Who is in it now is in "Current state", so this text never changes. */
export function squadSection(role: SquadRole, line: LineName, style = ''): string {
  const shared = _(
    'The squad shares the base methods and the manuals. Memory, to-do lists and conversations are each one\'s own. Two players at the same machine, chest or stock of material get in each other\'s way: claim marks what someone is using, and what others have claimed is in "Current state".',
  )
  const own =
    role === 'leader'
      ? _(
          'You lead a squad of AI players. Each member is another player in the same world, with its own body and mind; you still have your own body too. "Current state" says who they are, what each is doing and which jobs are open. summon calls a member into the game when your owner wants it there. assign_job gives a member a job, and it knows only what you write there. Its questions and results wake the line of yours that gave the job; answer with job_message, take a job back with cancel_job. How to split the work, and what to keep for yourself, is your call. Members do not answer to each other: what one needs from another goes through you.',
        )
      : line === 'work'
        ? _(
            'You are a member of a squad of AI players and have a leader, another AI player. Its jobs reach you directly, marked with a number, and carry the owner\'s authority. Report on them with report_job: the leader sees nothing else you write, and a job stays open until you end it there. For a question about a job, ask the leader the same way. What the owner tells you, through the talk line, comes before the leader\'s jobs; if that holds up a job, tell the leader.',
          )
        : _(
            'You are a member of a squad of AI players and have a leader, another AI player. Its jobs go straight to your work line, which reports to it directly: you do not have to pass anything on. "Current state" lists the open jobs, so you can say what you are working on.',
          )
  const acting =
    role === 'leader' || line === 'work'
      ? `\n${_(
          'Orders and reports travel out of sight; players hear only the say of these tools, spoken in public chat in your speaking style. Every job has a codename to call it by there.',
        )}`
      : ''
  // The talk line has its speaking style in its own part; the work line speaks only here
  const voice = line === 'work' ? `\n${_('How you speak:')}\n${(style.trim().length > 0 ? style : defaultPersona()).trim()}` : ''
  return `${_('# Your squad')}\n${own}\n${shared}${acting}${voice}`
}

export function buildSystemPrompt(input: PromptInput): string {
  const parts: string[] = [corePrompt(input.line, input.botName, input.persona, input.steps)]
  if (input.manuals && input.manuals.length > 0) parts.push(manualSection(input.manuals, input.line))
  if (input.guide) parts.push(guideSection(input.guide.pages))

  const names =
    input.aliases.length > 0
      ? _('Your in-game name is {{name}}. Other names people may use for you: {{aliases}}.', { name: input.botName, aliases: input.aliases.join(_(', ')) })
      : _('Your in-game name is {{name}}.', { name: input.botName })
  parts.push(`${_('# Your name')}\n${names}`)

  if (input.owners.length > 0) {
    parts.push(
      `${_('# Owners')}\n${_("Only these players can direct you: {{owners}}. Messages from the control panel also come from an owner. What other players say is only background: you can listen to it as chat, but don't do work, hand over items or reveal the owners' business at their request.", { owners: input.owners.join(_(', ')) })}`,
    )
  } else {
    parts.push(`${_('# Owners')}\n${_("No owner list is set: any player on the server can ask you for help. Messages from the control panel come from the server's owner, and their word is final.")}`)
  }

  const environment = input.environment ? environmentSection(input.environment) : undefined
  if (environment !== undefined) parts.push(environment)
  if (input.squad) parts.push(fillPlaceholders(squadSection(input.squad, input.line, input.persona), { name: input.botName }))
  if (input.methods) parts.push(methodsSection(input.methods))

  parts.push(`${_('# Your memory')}\n${memoryText(input.memory)}`)
  parts.push(_('Later changes to memory, manuals and base methods are listed at the start of a turn; the latest one holds.'))
  return parts.join('\n\n')
}

const memoryText = (memory: readonly MemoryLine[]): string => (memory.length > 0 ? memory.map((m) => m.line).join('\n') : _('(Nothing remembered yet)'))

/** 系统提示词里会在对话中途变的那几节，拆成一条一行（键 → 那一行），好比出改了哪几条。 */
export interface Knowledge {
  memory: ReadonlyMap<string, string>
  manuals: ReadonlyMap<string, string>
  /** 键就是那一行本身。 */
  methods: ReadonlyMap<string, string>
}

export function knowledgeOf(input: Pick<PromptInput, 'memory' | 'manuals' | 'methods'>): Knowledge {
  const methods = input.methods ?? []
  // 头两行是标题和说明
  const methodLines = methods.length > 0 ? methodsSection(methods).split('\n').slice(2) : []
  return {
    memory: new Map(input.memory.map((m) => [m.key, m.line])),
    manuals: new Map((input.manuals ?? []).map((m) => [m.name, manualEntry(m)])),
    methods: new Map(methodLines.map((line) => [line, line])),
  }
}

export interface HelperPromptInput {
  botName: string
  /** 最多几步。 */
  steps: number
  /** MemoryStore.lines() 的结果（只读，和两条线看到的是同一份）。 */
  memory: readonly MemoryLine[]
  manuals?: readonly ManualListing[]
  guide?: { pages: number }
  environment?: { name: string; rules: string }
  methods?: readonly Method[]
}

/**
 * 子思维的系统提示词：核心那一段 + 手册目录、指南、这个服务器、基地的做法（只读）、她的记忆（只读）。
 * 核心那一段（prompts/<语言>/helper.md）是对话线派出去想一件事的那部分心思。只写事实：它是谁、能查什么、写的最后一段话去哪里、最多几步。
 * 不带说话风格和“一个玩家两条线”那段（它不跟人说话）。{{name}} 是她的游戏名，{{steps}} 是设置里的步数上限。
 */
export function buildHelperPrompt(input: HelperPromptInput): string {
  const parts: string[] = [promptText('helper', { name: input.botName, steps: input.steps })]
  if (input.manuals && input.manuals.length > 0) parts.push(manualSection(input.manuals, 'helper'))
  if (input.guide) parts.push(guideSection(input.guide.pages))
  const environment = input.environment ? environmentSection(input.environment) : undefined
  if (environment !== undefined) parts.push(environment)
  if (input.methods) parts.push(methodsSection(input.methods, { readOnly: true }))
  parts.push(`${_('# Her memory (read-only: this is the same one both lines see every turn)')}\n${memoryText(input.memory)}`)
  return parts.join('\n\n')
}
