// 把时间线（logmodel.js）画到页面上：左边是对话那条线，右边是干活那条线，一行一行对齐；窄屏时两条线叠成一列。
// 一轮决策默认收成一行汇总，点开看模型的每一步，再点开看每个工具的参数和结果；最新的那一轮自己开着。
// 开合的状态记在这个模块里（按键），所以重画、切页都不丢。

import { _ } from './i18n.js'
import { actions, serverNow, state } from './data.js'
import { CLOSING_HINT, LEVEL, describeArgs, layoutRows, toolHistogram, turnTag } from './logmodel.js'
import { itemName, namesVersion } from './names.js'
import { act, api, button, clock, compact, dateTime, dayLabel, duration, h, put, reconcile, sameDay } from './ui.js'
import { playerHead } from './items.js'
import { createViewer } from './viewer3d.js'

/** 开合的状态：键 → 开着没有。没记过的用默认值。 */
const openState = new Map()
const isOpen = (key, fallback) => openState.get(key) ?? fallback

const RUN_STATES = { running: _('Still running'), done: _('Finished'), failed: _('Stopped on an error'), stopped: _('Stopped'), limit: _('Stopped at the limit') }
const RUN_TONES = { running: 'running', done: 'ok', failed: 'bad', stopped: 'warn', limit: 'warn' }
const STOP_REASONS = { tool_calls: _('Wants to call tools'), end: _('Finished writing'), truncated: _('Cut off at the output limit'), other: _('Stopped for another reason'), error: _('Error'), halted: _('Halted') }
/** 会跳的“在跑 12 秒”“进行中 3 分 05 秒”“正在想 8 秒”：data-label 是前面那半，tickClocks 每秒接上时长。 */
const RUNNING_FOR = _('Running for')
const IN_PROGRESS = _('In progress')
const THINKING_NOW = _('Thinking now')

/** 玩家名字的颜色：由名字定，同一个人总是同一种。 */
function nameHue(name) {
  let x = 7
  for (const ch of String(name)) x = (x * 31 + ch.codePointAt(0)) >>> 0
  return x % 360
}

const time = (ms) => h('time', { class: 'time', title: dateTime(ms), text: clock(ms) })

function tokensText(input, output, cache) {
  if (typeof input !== 'number') return ''
  return cache ? _('in {{input}} (cached {{cached}}) · out {{output}}', { input: compact(input), cached: compact(cache), output: compact(output ?? 0) }) : _('in {{input}} · out {{output}}', { input: compact(input), output: compact(output ?? 0) })
}

/** 可折叠的一块长文字。 */
function fold(title, text, key, cls = '') {
  const pre = h('pre', { class: `code ${cls}` })
  const el = h('details', { class: 'fold', open: isOpen(key, false) }, h('summary', { text: title }), pre)
  const fill = () => {
    if (el.open && pre.textContent === '') pre.textContent = text
  }
  el.addEventListener('toggle', () => {
    openState.set(key, el.open)
    fill()
  })
  fill()
  return el
}

// ── 对话：一句话 ──

/**
 * 这句话在哪里说的那个记号：公屏（游戏里所有人看得到）、私聊（→ 给谁）、只在面板（游戏里没人看到）。
 * 主人在面板上说的已经写着“你（面板）”，不再加。
 */
function channelChip(item) {
  if (item.role === 'owner') return null
  if (item.channel === 'panel') return h('span', { class: 'ch ch-panel', title: _('Written to you by the talk line: only on the panel; nobody in the game sees it'), text: _('Panel only') })
  if (item.channel === 'whisper') {
    if (item.role === 'bot') return h('span', { class: 'ch ch-whisper', title: item.to ? _('Whispered to {{player}} in the game: only they see it', { player: item.to }) : _('A whisper in the game'), text: item.to ? _('Whisper → {{player}}', { player: item.to }) : _('Whisper') })
    return h('span', { class: 'ch ch-whisper', title: _('Whispered to it in the game: nobody else sees it'), text: _('Whispered to it') })
  }
  return h('span', { class: 'ch ch-public', title: _('Public chat in the game: everyone on the server sees it'), text: _('Public chat') })
}

function renderMsg(item, prev) {
  const grouped = prev && prev.type === 'msg' && prev.role === item.role && prev.who === item.who && prev.channel === item.channel && prev.to === item.to && prev.program === item.program && item.time - prev.time < 120000
  const who = item.role === 'owner' ? _('You (panel)') : item.who
  const el = h('div', { class: `msg from-${item.role} at-${item.channel ?? 'public'}${item.whisper ? ' whisper' : ''}${grouped ? ' grouped' : ''}${item.role === 'player' && item.note ? ' unheard' : ''}` })
  if (!grouped) {
    const name = h('span', { class: 'who', text: who })
    if (item.role === 'player') name.style.color = `hsl(${nameHue(item.who)}, 55%, 70%)`
    el.append(
      h(
        'div',
        { class: 'msg-meta' },
        item.role === 'bot' ? playerHead(item.who, 2) : null,
        name,
        channelChip(item),
        item.program ? h('span', { class: 'ch ch-program', title: _('This line was said by the program for it; the model did not write it'), text: _('Said by the program') }) : null,
        time(item.time),
      ),
    )
  }
  const bubble = h('div', { class: 'bubble', text: item.text })
  if (grouped) bubble.title = dateTime(item.time)
  el.append(bubble)
  // 连着几句都是同一个说明（“没有叫醒模型：这是另一个 bot 说的”）：只在头一句下面写
  if (item.note && !(grouped && prev.note === item.note)) el.append(h('div', { class: `msg-note${item.sent ? ' warn' : ''}`, text: item.note }))
  return el
}

// ── 干活：工具、步、一轮 ──

/** 对话日志里同时只开一个三维预览（浏览器能开的 WebGL 画布有限）：开新的就把旧的收起来。 */
let logViewer = null
function closeLogViewer() {
  if (!logViewer) return
  logViewer.viewer?.destroy()
  put(logViewer.holder)
  logViewer.button.textContent = _('3D preview')
  logViewer = null
}
async function toggleLogViewer(id, holder, btn) {
  const wasOpen = logViewer?.id === id
  closeLogViewer()
  if (wasOpen) return
  const scene = await act(btn, () => api('GET', `/pictures/model?id=${encodeURIComponent(id)}`))
  if (!scene) return
  closeLogViewer()
  btn.textContent = _('Close 3D preview')
  logViewer = { id, holder, button: btn, viewer: createViewer(holder, scene, _) }
}

function pictures(tool) {
  return tool.pictures.map((id) => {
    const src = `/api/pictures/file?id=${encodeURIComponent(id)}`
    const img = h('img', { class: 'log-picture', src, alt: _('Picture from the tool result'), loading: 'lazy' })
    const link = h('a', { href: src, target: '_blank', rel: 'noopener', title: _('Open the full-size picture') }, img)
    img.addEventListener('error', () => link.replaceWith(h('span', { class: 'muted', text: _('(this picture has been cleaned up)') })))
    const box = h('div', { class: 'log-picture-box' }, link)
    // 简图还存着画它用的方块数据：可以打开一个能拖着转的三维预览
    if (tool.scenes.includes(id)) {
      const holder = h('div', { class: 'log-viewer' })
      box.append(h('div', { class: 'row' }, button(_('3D preview'), { class: 'small' }, (btn) => toggleLogViewer(id, holder, btn))), holder)
    }
    return box
  })
}

/** 收起来时参数那一小段：能读成一句话的写成一句话，读不成的照原样（等宽）。 */
function argsEl(raw, fallback) {
  const said = describeArgs(raw, itemName)
  if (said !== undefined) return said === '' ? null : h('span', { class: 'tool-args said', text: said })
  return fallback ? h('span', { class: 'tool-args', text: fallback }) : null
}

function prettyArgs(tool) {
  const raw = tool.argsDetail ?? tool.args ?? ''
  try {
    return JSON.stringify(JSON.parse(raw), null, 2)
  } catch {
    return raw
  }
}

function renderTool(tool) {
  const key = `tool:${tool.key}`
  const tone = tool.pending ? 'pending' : tool.isError ? 'bad' : 'ok'
  const summary = h(
    'summary',
    null,
    h('span', { class: `dot ${tone}`, title: tool.pending ? _('Not back yet') : tool.isError ? _('Returned an error') : _('Succeeded') }),
    h('span', { class: 'tool-name', text: tool.name }),
    tool.args !== undefined ? argsEl(tool.argsDetail ?? tool.args, tool.args) : null,
    h('span', { class: `tool-result${tool.isError ? ' bad' : ''}`, text: tool.pending ? '…' : `→ ${tool.result ?? ''}` }),
    typeof tool.ms === 'number' && !tool.pending ? h('span', { class: 'ms', text: duration(tool.ms) }) : null,
  )
  const body = h('div', { class: 'tool-body' })
  const el = h('details', { class: `tool ${tone}`, open: isOpen(key, false) }, summary, body)
  const fill = () => {
    if (!el.open || body.childElementCount > 0) return
    if (tool.args !== undefined) body.append(h('div', { class: 'label', text: _('Arguments') }), h('pre', { class: 'code', text: prettyArgs(tool) }))
    if (!tool.pending) body.append(h('div', { class: 'label', text: tool.isError ? _('Result (error)') : _('Result') }), h('pre', { class: `code${tool.isError ? ' bad' : ''}`, text: tool.resultDetail ?? tool.result ?? '' }))
  }
  el.addEventListener('toggle', () => {
    openState.set(key, el.open)
    fill()
  })
  fill()
  const out = [el]
  // 图不用点开就看得到：它看的就是这张
  if (tool.pictures.length > 0) out.push(h('div', { class: 'tool-pictures' }, pictures(tool)))
  if (tool.run) out.push(renderRun(tool.run, true))
  return out
}

/**
 * 两条线之间的一次往来：横跨两边的一条，左边写“对话线”、右边写“干活线”（和两条线在页面上的位置一致），箭头是话往哪边去。
 * 它是连着两边的线索：对话线把什么交给了手、手汇报了什么、卡在什么问题上等回答。
 */
const RELAY_KINDS = {
  tell: [_('Handed over'), ''],
  report: [_('Report'), ''],
  question: [_('Question, waiting for an answer'), 'warn'],
  result: [_('Work done'), 'ok'],
  progress: [_('Still working, left a note'), ''],
  trouble: [_('Ran into trouble'), 'bad'],
  stop: [_('Halt'), 'bad'],
  helper: [_('Helper handed back'), 'ok'],
}

function renderRelay(item, compact = false) {
  if (item.kind === 'helper') return renderHelperRelay(item, compact)
  const [label, tone] = RELAY_KINDS[item.kind] ?? [item.kind, '']
  const toWork = item.to === 'work'
  const fromPanel = item.kind === 'stop' && item.from === 'panel'
  const left = fromPanel ? _('Panel') : _('Talk line')
  const route = toWork ? (fromPanel ? _('Handed to the work line by the panel') : _('Handed to the work line by the talk line')) : _('Sent to the talk line by the work line')
  const el = h(
    'div',
    { class: `rband k-${item.kind}${item.isError ? ' is-error' : ''} ${toWork ? 'to-work' : 'to-talk'}${compact ? ' compact' : ''}`, title: compact ? item.text : '' },
    h('div', { class: 'relay-route', title: route }, h('span', { class: 'tag talk', text: left }), h('span', { class: 'relay-arrow', 'aria-label': toWork ? _('hands over to') : _('sends back to'), text: item.kind === 'stop' ? '■→' : toWork ? '──→' : '←──' }), h('span', { class: 'tag work', text: _('Work line') })),
    h(
      'div',
      { class: 'relay-main' },
      h('span', { class: `chip ${tone}`, text: label }),
      item.background && item.kind !== 'progress' ? h('span', { class: 'chip', title: _("The two lines went back and forth too many times with no news from outside: this one only went into the other line's background and did not wake it"), text: _('Background only, did not wake it') }) : null,
      h('span', { class: 'relay-text', text: item.text }),
      item.kind === 'progress' ? h('span', { class: 'muted', title: _("The task or routine it started is still running: this only went into the talk line's background and did not wake it; when the task or routine ends, the work line is woken by itself and carries on"), text: item.waiting ? _('({{waiting}})', { waiting: item.waiting }) : _('(did not wake the talk line)') }) : null,
      item.quotes > 0 && !compact ? h('span', { class: 'muted', title: _("The owner's own words, position and pointing, attached as-is by the program"), text: item.quotes === 1 ? _('(with 1 quote)') : _('(with {{n}} quotes)', { n: item.quotes }) }) : null,
    ),
    time(item.time),
  )
  // “只看对话”那一档里它只占一行，不抢人话的位置；全文在另外两档里看
  if (!compact && item.detail && item.detail !== item.text) el.append(fold(_('Full text'), item.detail, `relay:${item.id}`))
  return el
}

/** 子思维结束、它最后写的话交回对话线的那一条：横跨两边，右边是哪一个子思维。 */
function renderHelperRelay(item, compact) {
  const word = item.ending
  // 怎么结束的那几个字是大脑用它自己的语言写的（旧日志是中文），所以两种都认
  const tone = item.isError ? 'bad' : word === undefined || /想完了|finished/i.test(word) ? 'ok' : 'warn'
  const text = item.text
  const el = h(
    'div',
    { class: `rband k-helper${item.isError ? ' is-error' : ''} to-talk${compact ? ' compact' : ''}`, title: compact ? item.text : '' },
    h('div', { class: 'relay-route', title: _('A helper the talk line sent out has finished thinking; its last words go back to the talk line (and wake it)') }, h('span', { class: 'tag talk', text: _('Talk line') }), h('span', { class: 'relay-arrow', 'aria-label': _('hands back to'), text: '←──' }), h('span', { class: 'tag model', text: item.helper ? _('Helper {{id}}', { id: item.helper }) : _('Helper') })),
    h('div', { class: 'relay-main' }, h('span', { class: `chip ${tone}`, text: word ? _('Handed back: {{ending}}', { ending: word }) : _('Handed back') }), h('span', { class: 'relay-text', text })),
    time(item.time),
  )
  if (!compact && item.detail && item.detail !== text) el.append(fold(_('Full text'), item.detail, `relay:${item.id}`))
  return el
}

function stepHead(step, live) {
  const call = step.call
  const parts = []
  if (call) {
    if (call.state === 'thinking') {
      parts.push(live ? h('span', { class: 'thinking', 'data-since': call.startedAt ?? step.time, 'data-label': THINKING_NOW, text: _('Thinking…') }) : h('span', { class: 'muted', text: _('Broke off mid-thought, with nothing after') }))
    } else {
      if (typeof call.ms === 'number') parts.push(h('span', { text: duration(call.ms) }))
      const tokens = tokensText(call.inputTokens, call.outputTokens, call.cacheReadTokens)
      if (tokens) parts.push(h('span', { text: tokens }))
      // 被叫停（对话线 stop_work、主人点“全部停下”）和大脑进程要关时中止的那一次都不是模型出错
      if (call.state === 'halted' || call.stop === 'halted') parts.push(h('span', { class: 'warn', title: _('The talk line halted the work line, or you clicked “Stop everything” on the panel'), text: _('Halted mid-thought') }))
      else if (call.state === 'failed' && call.errorKind === 'aborted') parts.push(h('span', { class: 'muted', title: call.error ?? '', text: _('The brain process was stopping, so this step was aborted') }))
      else if (call.state === 'failed') parts.push(h('span', { class: 'bad', text: call.errorKind ? _('Failed ({{kind}}): {{error}}', { kind: call.errorKind, error: call.error ?? '' }) : _('Failed: {{error}}', { error: call.error ?? '' }) }))
      else if (call.stop && call.stop !== 'tool_calls') parts.push(h('span', { class: call.stop === 'truncated' ? 'warn' : '', text: STOP_REASONS[call.stop] ?? call.stop }))
    }
  }
  // 到了步数上限以后多给的那一步
  const closing = call?.final ? h('span', { class: 'chip warn', title: CLOSING_HINT, text: _('Wrap-up') }) : null
  return h('div', { class: 'step-head' }, h('span', { class: 'step-n', text: step.n !== undefined ? _('Step {{n}}', { n: step.n }) : _('In this turn') }), closing, parts.flatMap((p, i) => (i === 0 ? [p] : [h('span', { class: 'sep', text: '·' }), p])))
}

function renderStep(step, live) {
  return h(
    'div',
    { class: `step${step.call?.state === 'failed' && step.call.errorKind !== 'aborted' ? ' failed' : ''}` },
    // 旧日志没有每一步的账：不画步头，工具直接排
    step.call || step.n !== undefined ? stepHead(step, live) : null,
    step.texts.map((t) => h('div', { class: 'model-text', title: _('Text the model wrote. Only what it says with say reaches the game chat') }, h('span', { class: 'label', text: _('It wrote') }), h('span', { text: t.text }))),
    step.tools.flatMap(renderTool),
    step.notes.map(renderInlineNote),
  )
}

function renderInlineNote(note) {
  return h('div', { class: `inline-note ${note.tone}` }, h('span', { class: 'chip', text: note.tone === 'error' ? _('Error') : _('Note') }), h('span', { text: note.text }), note.detail ? fold(_('Details'), note.detail, `note:${note.id}`) : null)
}

/** 一轮收起来时的那行汇总：依次调了哪些工具（连着重复的并成 ×N），出错的标红。 */
function toolChips(turn) {
  const chips = []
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

function lastText(turn) {
  for (let p = turn.parts.length - 1; p >= 0; p--) {
    const steps = turn.parts[p].steps
    for (let s = steps.length - 1; s >= 0; s--) {
      const texts = steps[s].texts
      if (texts.length > 0) return texts[texts.length - 1].text
    }
  }
  return ''
}

/** 一轮的账：几步、几次工具、多久、多少 token。brief：只要步数和时长（对话线那边收着的时候）。 */
function statsText(turn, brief = false) {
  const bits = []
  if (turn.calls !== undefined) bits.push(turn.calls === 1 ? _('1 step') : _('{{n}} steps', { n: turn.calls }))
  if (turn.tools > 0 && !brief) bits.push(turn.tools === 1 ? _('1 tool use') : _('{{n}} tool uses', { n: turn.tools }))
  if (turn.startedAt !== undefined && turn.endedAt !== undefined) bits.push(duration(turn.endedAt - turn.startedAt))
  if (turn.hasTokens && !brief) bits.push(tokensText(turn.inputTokens, turn.outputTokens, turn.cacheReadTokens))
  return bits.join(' · ')
}

/**
 * 一轮没人动过它的时候开着还是收着：干活那一道最新的一轮开着（看得到它一步步在干什么）；
 * 对话那一道的只在它正在跑的时候开着（它的结果就是下面那句话，不用摊开）。
 */
function defaultOpen(item, ctx) {
  const turn = item.turn
  if (item.lane === 'talk') return ctx.liveTurns.has(turn.id) && turn.open
  return ctx.latestTurns.has(turn.key)
}

function turnFlags(turn, live) {
  const out = []
  // 怎么结束的：子思维（想完了、到了步数上限、被停下了……）；两条线的一轮只有不寻常的才有（到了每轮步数的上限，最后一步是收尾）
  // 结束的那几个字是大脑用它自己的语言写的（旧日志是中文），所以两种都认
  if (!turn.open && turn.ending) out.push(h('span', { class: `chip ${/想完了|finished/i.test(turn.ending) ? 'ok' : /出错|太长|用量|error|context|usage/i.test(turn.ending) ? 'bad' : 'warn'}`, title: turn.helper ? '' : _('This turn hit the step limit and was cut short. Wrap-up: {{hint}}', { hint: CLOSING_HINT }), text: turn.ending }))
  if (turn.errors > 0) out.push(h('span', { class: 'chip bad', text: turn.errors === 1 ? _('1 failure') : _('{{n}} failures', { n: turn.errors }) }))
  if (turn.open) out.push(live ? h('span', { class: 'chip live', 'data-since': turn.startedAt ?? turn.firstTime, 'data-label': IN_PROGRESS, text: IN_PROGRESS }) : h('span', { class: 'chip', title: _('No record of this turn ending: most likely the brain restarted in the middle of it'), text: _('No end record') }))
  return out
}

const chipEls = (chips) => chips.map((c) => h('span', { class: `tchip${c.bad ? ' bad' : ''}`, text: c.n > 1 ? `${c.name} ×${c.n}` : c.name }))

/**
 * 一轮决策里的一段。头一段带这一轮的头：收着时是一行汇总（被什么叫醒的、几步、多久、多少 token、依次调了哪些工具），点开是每一步。
 * 对话那条线上的一轮画得更省：它的起因就是上面那句话，头上只留几步、多久和调了什么。
 */
function renderWork(item, ctx) {
  const turn = item.turn
  const live = ctx.liveTurns.has(turn.id) && turn.open
  const quiet = item.lane === 'talk'
  const open = isOpen(`turn:${turn.key}`, defaultOpen(item, ctx))
  const el = h('div', { class: `turn${open ? ' open' : ''}${live ? ' live' : ''}${quiet ? ' quiet' : ''}${turn.errors > 0 ? ' has-error' : ''}` })
  if (item.index === 0) {
    const chips = toolChips(turn)
    const trigger = turn.hasStart ? h('span', { class: 'turn-trigger', text: turn.trigger || _('(what woke it was not recorded)') }) : h('span', { class: 'turn-trigger muted', text: _('(the start is in earlier records)') })
    const head = h(
      'button',
      { type: 'button', class: 'turn-head', 'aria-expanded': String(open), title: open ? _('Collapse this turn') : _('Expand to see each step') },
      h('span', { class: 'caret', 'aria-hidden': 'true' }),
      // 哪条线的：看条目自己（不看 /api/status：状态还没回来时画的这一行，状态来了不会重画）
      h('span', { class: `tag ${quiet ? 'talk' : 'model'}`, text: turnTag(item) }),
      h('span', { class: 'turn-title' }, h('span', { class: 'turn-n', text: turn.helper ? turn.helper : _('Turn {{turn}}', { turn: turn.id }) }), quiet ? h('span', { class: 'stats', title: statsText(turn), text: statsText(turn, !open) }) : trigger),
      time(turn.startedAt ?? turn.firstTime),
      h('span', { class: 'turn-meta' }, quiet ? (open ? [] : chipEls(chips)) : h('span', { class: 'stats', text: statsText(turn) }), turnFlags(turn, live)),
    )
    head.addEventListener('click', () => {
      openState.set(`turn:${turn.key}`, !open)
      ctx.rerender()
    })
    el.append(head)
    if (!open && !quiet) {
      const text = lastText(turn)
      if (chips.length > 0 || text) el.append(h('div', { class: 'turn-brief' }, chips.length > 0 ? h('div', { class: 'tool-chips' }, chipEls(chips)) : null, text ? h('div', { class: 'turn-said', title: _('The last text the model wrote in this turn'), text }) : null))
    }
  }
  if (open) {
    const body = h('div', { class: 'work-body' })
    if (item.index === 0) {
      if (quiet && turn.hasStart) body.append(h('div', { class: 'turn-model' }, h('span', { class: 'muted', text: _('Woken by:') }), turn.trigger || _('(not recorded)')))
      if (turn.model) body.append(h('div', { class: 'turn-model muted', text: _('Model used: {{model}}', { model: turn.model }) }))
      if (turn.helper && turn.task) body.append(fold(_('The task the talk line gave it (full text)'), turn.task, `seen:${turn.key}`))
      else if (turn.seen) body.append(fold(_('What the model was shown when this turn started'), turn.seen, `seen:${turn.key}`))
    }
    body.append(...item.notes.map(renderInlineNote), ...item.steps.map((s) => renderStep(s, live)))
    if (body.childElementCount > 0) el.append(body)
  } else if (item.index > 0) {
    // 收起来的一轮：汇总在头一段，后面几段不占地方
    el.classList.add('blank')
  }
  return el
}

// ── 它写的程序的一次运行 ──

const RECORDS_PAGE = 200
/** 新日志：一次运行的明细在后端（/api/runs/records）。这里记着每次运行已经读到哪了。 */
const runRecords = new Map()

function recordRow(rec) {
  if (rec.t === 'call') {
    const input = typeof rec.input === 'string' ? rec.input : JSON.stringify(rec.input ?? {})
    const first = String(rec.text ?? '').split('\n', 1)[0]
    const full = String(rec.text ?? '')
    const el = h(
      'details',
      { class: `tool ${rec.ok ? 'ok' : 'bad'}` },
      h('summary', null, h('span', { class: `dot ${rec.ok ? 'ok' : 'bad'}` }), h('span', { class: 'ms', text: `#${rec.n}` }), h('span', { class: 'tool-name', text: rec.tool }), argsEl(input, input), h('span', { class: `tool-result${rec.ok ? '' : ' bad'}`, text: `→ ${first}` }), h('span', { class: 'ms', text: duration(rec.ms) })),
    )
    el.addEventListener('toggle', () => {
      if (el.open && el.childElementCount === 1) {
        let pretty = input
        try {
          pretty = JSON.stringify(typeof rec.input === 'string' ? JSON.parse(rec.input) : rec.input, null, 2)
        } catch {
          /* 原样 */
        }
        el.append(h('div', { class: 'tool-body' }, h('div', { class: 'label', text: _('Arguments') }), h('pre', { class: 'code', text: pretty }), h('div', { class: 'label', text: rec.task ? _('Result (task {{task}})', { task: rec.task }) : _('Result') }), h('pre', { class: `code${rec.ok ? '' : ' bad'}`, text: full })))
      }
    })
    return el
  }
  if (rec.t === 'log') return h('div', { class: 'run-log' }, h('span', { class: 'chip', text: 'log' }), h('span', { text: rec.text }))
  // 例程自己等了一次（wait、setTimeout）；没让等、等到一半被停的写着为什么
  if (rec.t === 'wait') return h('div', { class: 'run-log' }, h('span', { class: 'chip', text: _('Wait') }), h('span', { text: rec.ok ? _('Waited {{seconds}} s', { seconds: Math.round((Number(rec.ms) || 0) / 100) / 10 }) : _('Did not wait: {{reason}}', { reason: rec.text ?? '' }) }))
  if (rec.t === 'end') {
    const end = { status: String(RUN_STATES[rec.status] ?? rec.status ?? ''), ending: String(rec.ending ?? ''), value: String(rec.value) }
    return h('div', { class: 'run-log' }, h('span', { class: 'chip', text: _('End') }), h('span', { text: rec.value !== undefined ? _('{{status}}: {{ending}}; returned {{value}}', end) : _('{{status}}: {{ending}}', end) }))
  }
  return null
}

/**
 * 新日志的明细：点开时去取。先给最后一页（最近的那些步），前面的点了再取；还在跑的每两秒接着读新追加的。
 * 每次运行记着读到了哪：{ from, next, total, rows }，rows 是第 from 行到第 next 行。
 */
function remoteCalls(item) {
  const run = item.run
  const id = run.file ?? run.id
  const box = h('div', { class: 'run-calls' })
  const before = h('div', { class: 'row' })
  const after = h('div', { class: 'row' })
  const data = runRecords.get(id) ?? { from: 0, next: 0, total: undefined, rows: [], error: null }
  runRecords.set(id, data)
  const q = run.file !== undefined ? `file=${encodeURIComponent(run.file)}` : `id=${encodeURIComponent(run.id)}`
  const fetchPage = (from, limit) => api('GET', `/runs/records?${q}&after=${from}&limit=${limit}`)
  const paint = (stick) => {
    put(box, ...data.rows.map(recordRow).filter(Boolean))
    if (stick) box.scrollTop = box.scrollHeight
    put(before)
    put(after)
    if (data.error) after.append(h('span', { class: 'bad', text: _('Could not get the details: {{error}}', { error: data.error }) }), button(_('Try again'), { class: 'small' }, (btn) => act(btn, first)))
    else if (data.total === undefined) after.append(h('span', { class: 'muted', text: _('Loading…') }))
    else if (data.rows.length === 0) after.append(h('span', { class: 'muted', text: _('No records.') }))
    if (data.from > 0) before.append(button(data.from === 1 ? _('1 earlier row; show it') : _('{{left}} earlier rows; show {{more}} more', { left: data.from, more: Math.min(data.from, RECORDS_PAGE) }), { class: 'small quiet' }, (btn) => act(btn, earlier)))
  }
  const guard = async (fn) => {
    data.error = null
    try {
      await fn()
    } catch (e) {
      data.error = e.status === 404 ? _('The records of this run are gone (only the last 300 runs are kept)') : e.message
    }
  }
  const first = () =>
    guard(async () => {
      let res = await fetchPage(0, RECORDS_PAGE)
      let from = 0
      // 不止一页：要最后那一页
      if (res.total > res.next) {
        from = Math.max(0, res.total - RECORDS_PAGE)
        res = await fetchPage(from, RECORDS_PAGE)
      }
      Object.assign(data, { from, next: res.next, total: res.total, rows: res.records ?? [] })
    }).then(() => paint(true))
  const earlier = () =>
    guard(async () => {
      const from = Math.max(0, data.from - RECORDS_PAGE)
      const res = await fetchPage(from, data.from - from)
      data.rows.unshift(...(res.records ?? []))
      data.from = from
    }).then(() => paint(false))
  const follow = () =>
    guard(async () => {
      const res = await fetchPage(data.next, RECORDS_PAGE)
      data.rows.push(...(res.records ?? []))
      data.next = res.next
      data.total = res.total
    }).then(() => paint(box.scrollHeight - box.scrollTop - box.clientHeight < 40))
  paint(false)
  if (data.total === undefined) first()
  else if (run.status === 'running' || data.next < (data.total ?? 0)) follow()
  // 还在跑：开着的时候每两秒接着读
  if (run.status === 'running') {
    const timer = setInterval(() => {
      if (!box.isConnected) clearInterval(timer)
      else if (data.total !== undefined && !data.error) follow()
    }, 2000)
  }
  return [before, box, after]
}

/** 旧日志的明细：每一步都在日志里。只画最后 60 步，再往前的点了才画。 */
function localCalls(item) {
  const SHOWN = 60
  const box = h('div', { class: 'run-calls' })
  let shown = SHOWN
  const paint = () => {
    const from = Math.max(0, item.calls.length - shown)
    put(box, 
      from > 0
        ? button(from === 1 ? _('1 earlier step; show it') : _('{{left}} earlier steps; show {{more}} more', { left: from, more: Math.min(from, 200) }), { class: 'small quiet' }, () => {
            shown += 200
            paint()
          })
        : '',
      ...item.calls.slice(from).flatMap(renderTool),
    )
  }
  paint()
  return [box]
}

function renderRun(item, nested = false) {
  const run = item.run
  const key = `run:${item.key}`
  const now = serverNow()
  const routine = run.kind !== 'program'
  const current = state.status?.agents?.some((a) => a.routine && a.routine.id === run.id && a.routine.status === 'running' && (a.routine.file === undefined || run.file === undefined || a.routine.file === run.file))
  // 旧日志里“在跑”是从条目里猜的：现在的状态说没有这个例程在跑，那它就是没有结束记录
  const running = run.status === 'running' && (!item.legacy || current)
  const status = run.status === 'running' && !running ? 'unknown' : run.status
  const bits = [run.calls === 1 ? _('1 call') : _('{{n}} calls', { n: run.calls })]
  if (routine) bits.push(run.tasks === 1 ? _('started 1 task') : _('started {{n}} tasks', { n: run.tasks }))
  // 例程自己等过的（wait、setTimeout）：几次、一共多久
  const waited = Math.round((Number(run.waitedMs) || 0) / 100) / 10
  if (run.waits > 0) bits.push(run.waits === 1 ? _('waited once, {{seconds}} s', { seconds: waited }) : _('waited {{n}} times, {{seconds}} s in all', { n: run.waits, seconds: waited }))
  bits.push(run.errors > 0 ? (run.errors === 1 ? _('1 failed') : _('{{n}} failed', { n: run.errors })) : _('no errors'))
  const span = run.endedAt !== undefined ? duration(run.endedAt - run.startedAt) : undefined
  const el = h('div', { class: `run ${status}${nested ? ' nested' : ''}` })
  el.append(
    h(
      'div',
      { class: 'run-head' },
      h('span', { class: `tag ${routine ? 'routine' : 'program'}`, text: routine ? _('Routine') : _('Program') }),
      h('span', { class: 'run-name' }, routine ? h('span', { class: 'mono', text: `${run.id} ` }) : null, run.name || (routine ? _('(no name)') : _('Tools called in run_program'))),
      h(
        'span',
        { class: 'turn-meta' },
        nested ? null : time(run.startedAt),
        h('span', { class: `chip ${RUN_TONES[status] ?? ''}`, ...(running ? { 'data-since': run.startedAt, 'data-label': RUNNING_FOR } : {}), text: status === 'unknown' ? _('No end record') : running ? `${RUNNING_FOR} ${duration(now - run.startedAt)}` : `${RUN_STATES[run.status] ?? run.status}${span ? ` · ${span}` : ''}` }),
        h('span', { class: 'stats', text: bits.join(' · ') }),
        running && current ? button(_('Stop this routine'), { class: 'small danger' }, (btn) => act(btn, actions.stopRoutine, _('Routine stopped'))) : null,
      ),
    ),
  )
  if (running && run.waiting) {
    // “withdraw_items {…}”：工具名，加上读得懂的参数
    const at = run.waiting.indexOf(' ')
    const raw = at > 0 ? run.waiting.slice(at + 1) : ''
    el.append(h('div', { class: 'run-wait' }, h('span', { class: 'label', text: _('Waiting for') }), h('span', { class: 'tool-name', text: at > 0 ? run.waiting.slice(0, at) : run.waiting }), argsEl(raw, raw)))
  }
  if (item.ending && !nested) el.append(h('div', { class: 'run-ending muted', text: item.ending }))
  if (item.legacy && item.calls.length > 0 && routine) {
    el.append(h('div', { class: 'tool-chips' }, toolHistogram(item.calls).map((t) => h('span', { class: 'tchip', text: `${t.name} ×${t.count}` }))))
  }
  if (item.summary) el.append(fold(_('Summary shown to the model at the end'), item.summary, `${key}:summary`))
  if (item.code) el.append(fold(_('The program it wrote'), item.code, `${key}:code`))
  if (item.failed.length > 0) {
    const failed = h('details', { class: 'fold', open: isOpen(`${key}:failed`, false) }, h('summary', { class: 'bad', text: item.failed.length === 1 ? _('1 failed step') : _('{{n}} failed steps', { n: item.failed.length }) }), h('div', { class: 'run-calls' }, item.failed.flatMap(renderTool)))
    failed.addEventListener('toggle', () => openState.set(`${key}:failed`, failed.open))
    el.append(failed)
  }
  if (item.calls.length > 0 || !item.legacy) {
    const holder = h('div')
    const all = h('details', { class: 'fold', open: isOpen(`${key}:calls`, false) }, h('summary', { text: run.calls === 1 ? _('Each step (1 call)') : _('Each step ({{n}} calls)', { n: run.calls }) }), holder)
    const fill = () => {
      if (all.open && holder.childElementCount === 0) holder.append(...(item.legacy ? localCalls(item) : remoteCalls(item)))
    }
    all.addEventListener('toggle', () => {
      openState.set(`${key}:calls`, all.open)
      fill()
    })
    fill()
    el.append(all)
  }
  return el
}

// ── 说明、报错、游戏事件 ──

function renderNote(item) {
  return h(
    'div',
    { class: `note ${item.tone}` },
    time(item.time),
    h('span', { class: `chip${item.tone === 'error' ? ' bad' : ''}`, text: item.label }),
    h('span', { class: 'note-text', text: item.text }),
    item.times > 1 ? h('span', { class: 'chip', title: _('{{n}} identical entries in a row; the last at {{time}}', { n: item.times, time: dateTime(item.lastTime) }), text: _('×{{n}}, last at {{time}}', { n: item.times, time: clock(item.lastTime) }) }) : null,
    item.detail ? fold(_('Details'), item.detail, `note:${item.id}`) : null,
  )
}

function renderEvents(item) {
  const line = (l) => h('div', { class: 'event' }, time(l.time), l.system ? h('span', { class: 'chip', text: _('System message') }) : null, h('span', { class: 'event-text', text: l.text }), l.detail ? h('span', { class: 'muted', text: _('({{detail}})', { detail: l.detail }) }) : null)
  if (item.lines.length <= 3) return h('div', { class: 'events' }, item.lines.map(line))
  const key = `events:${item.key}`
  const n = item.lines.length
  const system = item.lines.filter((l) => l.system).length
  const others = item.lines.filter((l) => !l.system)
  // 到这里至少有 4 条
  const head = system === 0 ? _('{{n}} game events', { n }) : system === 1 ? _('{{n}} game events, 1 of them a system message', { n }) : _('{{n}} game events, {{system}} of them system messages', { n, system })
  const sample = others.slice(0, 2).map((l) => l.text.slice(0, 24)).join(_('; '))
  const title = others.length === 0 ? head : others.length > 2 ? _('{{head}}: {{sample}}…', { head, sample }) : _('{{head}}: {{sample}}', { head, sample })
  const body = h('div')
  const el = h('details', { class: 'events fold', open: isOpen(key, false) }, h('summary', null, time(item.time), h('span', { text: title })), body)
  const fill = () => {
    if (el.open && body.childElementCount === 0) body.append(...item.lines.map(line))
  }
  el.addEventListener('toggle', () => {
    openState.set(key, el.open)
    fill()
  })
  fill()
  return el
}

function renderItem(item, prev, ctx) {
  if (item.type === 'msg') return renderMsg(item, prev)
  if (item.type === 'relay') return renderRelay(item, ctx.level === LEVEL.talk)
  if (item.type === 'work') return renderWork(item, ctx)
  if (item.type === 'run') return renderRun(item)
  if (item.type === 'note') return renderNote(item)
  return renderEvents(item)
}

/** 一样东西重画不重画，看这个：内容的版本，加上它的开合、是不是“正在进行”。 */
function itemRev(item, ctx) {
  if (item.type === 'work') {
    const key = item.turn.key
    return `${item.rev}:${isOpen(`turn:${key}`, defaultOpen(item, ctx)) ? 1 : 0}:${ctx.liveTurns.has(item.turn.id) ? 1 : 0}:${namesVersion}`
  }
  if (item.type === 'run') return `${item.rev}:${ctx.runningRoutine}:${namesVersion}`
  return String(item.rev)
}

/**
 * 在 container 里画时间线。返回 { update(timeline), setLevel(level) }。
 * level：1 只看对话，2 加上模型的决策，3 全部。
 */
export function createLogView(container, opts = {}) {
  let level = opts.level ?? LEVEL.work
  let timeline = { items: [], turns: new Map() }
  container.classList.add('timeline')

  const context = () => {
    const agents = state.status?.agents ?? []
    const liveTurns = new Set()
    for (const a of agents) {
      if (a.turn?.id !== undefined) liveTurns.add(a.turn.id)
      else if (a.model?.turn !== undefined) liveTurns.add(a.model.turn)
    }
    // 在想的子思维：它那一段的编号是 h:h3
    for (const r of state.status?.helpers?.running ?? []) liveTurns.add(`h:${r.id}`)
    // 不知道是哪一轮在跑（旧的后端）：忙着的时候，最后一轮没结束的就是它
    const busy = agents.some((a) => a.model?.state === 'thinking' || a.model?.state === 'tools')
    const latestTurns = new Set()
    const seenLanes = new Set()
    for (let i = timeline.items.length - 1; i >= 0 && seenLanes.size < 2; i--) {
      const item = timeline.items[i]
      if (item.type !== 'work' || seenLanes.has(item.lane)) continue
      seenLanes.add(item.lane)
      latestTurns.add(item.turn.key)
      if (busy && liveTurns.size === 0 && item.turn.open) liveTurns.add(item.turn.id)
    }
    const routine = agents.map((a) => a.routine).find((r) => r && r.status === 'running')
    return { liveTurns, latestTurns, level, runningRoutine: routine ? `${routine.id}/${routine.file ?? ''}` : '', rerender: paint }
  }

  function paint() {
    const ctx = context()
    const rows = layoutRows(timeline.items, level)
    let prevTime
    for (const row of rows) {
      const first = row.both ?? row.left[0] ?? row.right[0]
      row.day = prevTime === undefined || !sameDay(prevTime, first.time) ? first.time : undefined
      prevTime = first.time
      row.rev = `${row.day ?? ''}|${level}|${[...(row.both ? [row.both] : []), ...row.left, ...row.right].map((i) => `${i.key}=${itemRev(i, ctx)}`).join(',')}`
    }
    container.classList.toggle('talk-only', level === LEVEL.talk)
    reconcile(container, rows, {
      key: (row) => row.key,
      rev: (row) => row.rev,
      render: (row) => {
        const cell = (items, lane) => {
          const el = h('div', { class: `lane ${lane}` })
          let prev
          for (const item of items) {
            const child = renderItem(item, prev, ctx)
            if (child) el.append(child)
            prev = item
          }
          return el
        }
        const day = row.day !== undefined ? h('div', { class: 'day', text: dayLabel(row.day) }) : null
        if (row.both) return h('div', { class: 'trow span' }, day, h('div', { class: 'lane both' }, renderItem(row.both, undefined, ctx)))
        return h('div', { class: `trow${row.left.length === 0 ? ' no-talk' : ''}${row.right.length === 0 ? ' no-work' : ''}` }, day, cell(row.left, 'talk'), cell(row.right, 'work'))
      },
    })
    opts.onPaint?.(rows.length)
  }

  return {
    update(next) {
      timeline = next
      paint()
    },
    setLevel(next) {
      level = next
      paint()
    },
    repaint: paint,
    get level() {
      return level
    },
  }
}

/** “进行中”“在跑 12 秒”这类会跳的字：每秒按 data-since 重写一遍，不用为了改一个数重画整块。 */
export function tickClocks(root = document) {
  const now = serverNow()
  for (const el of root.querySelectorAll('[data-since]')) {
    const since = Number(el.dataset.since)
    if (Number.isFinite(since)) el.textContent = `${el.dataset.label ?? ''} ${duration(Math.max(0, now - since))}`.trim()
  }
}
