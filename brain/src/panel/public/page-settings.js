// “设置”页：偶尔才来的地方。分几块：
//   模型       每条线用哪个模型；模型服务商（接口类型、地址、key）和它下面的模型的增删改测
//   玩家       这个服务器（名字、这里的规矩）；游戏里的它（上线下线、无敌、会饿）；自动上下线；名字、别名、主人名单、什么时候回应；人设提示词
//   上限       每轮步数、每日 token、历史压缩、记忆、工具结果、例程时长
//   游戏连接   bridge 的端口和口令文件
//   面板口令
//   历史和提醒 它记得的对话历史（可以清空）、今日用量、定时提醒

import { LANG, LANGUAGES, _, setLanguage } from './i18n.js'
import { actions, agentLabel, envTone, presenceOf, refresh, serverNow, state } from './data.js'
import { act, api, ApiError, badge, bus, button, clock, dateTime, dimName, duration, empty, field, h, kv, num, pos, put, subTabs, toast, when } from './ui.js'

const TABS = [
  { id: 'models', label: _('Models') },
  { id: 'player', label: _('Player') },
  { id: 'limits', label: _('Limits') },
  { id: 'game', label: _('Game connection') },
  { id: 'panel', label: _('Panel password') },
  { id: 'records', label: _('History and reminders') },
]

let root = null
let current = 'models'
let unsubscribe = []

// ════════ 模型 ════════
// 服务商（接口类型、地址、key）和它下面的模型分开：一个服务商可以有好几个模型，各有各的设置；哪条线用哪一个随时能换。

let providerState = { providers: [], activeProviderId: '', activeModelId: '', adapters: [] }
/** 正在填的表单：null 没在填；{ provider: 'new' | id } 在填服务商；{ provider: id, model: 'new' | id, from? } 在填它下面的一个模型。 */
let editingModels = null
const testResults = new Map()

function parseJsonField(text, label) {
  const trimmed = text.trim()
  if (!trimmed) return undefined
  let value
  try {
    value = JSON.parse(trimmed)
  } catch {
    throw new Error(_('{{label}} is not valid JSON', { label }))
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(_('{{label}} must be a JSON object, for example {"a": 1}', { label }))
  return value
}

const modelLabel = (m) => m.label || m.name

/** 哪几条线各用哪个模型：[{ agent, label, providerId, modelId }]。只有一条线的后端就是一项。子思维不在这里（见 helperChoice）。 */
function lineChoices() {
  const agents = state.status?.agents ?? []
  const lines = providerState.lines
  if (agents.length > 1 || lines) {
    const ids = agents.length > 1 ? agents.map((a) => a.agent) : Object.keys(lines ?? {}).filter((id) => id !== 'helper')
    return ids.map((id) => {
      const a = agents.find((x) => x.agent === id)
      // 这条线现在用的：后端的清单里写着就用它；状态里带着 id 的用状态里的；只有显示名的按显示名对；都没有就是那个“当前模型”
      const byLabel = () => {
        const provider = providerState.providers.find((p) => p.label === a?.model?.provider)
        const model = provider?.models.find((m) => modelLabel(m) === a?.model?.model)
        return provider && model ? { providerId: provider.id, modelId: model.id } : undefined
      }
      const picked = lines?.[id] ?? (a?.model?.providerId ? { providerId: a.model.providerId, modelId: a.model.modelId } : (byLabel() ?? { providerId: providerState.activeProviderId, modelId: providerState.activeModelId }))
      return { agent: id, label: agentLabel(a ?? id), ...picked }
    })
  }
  // The only line of a one-line backend: `single` marks it, so messages leave out its name.
  return [{ agent: agents[0]?.agent ?? 'main', label: _('It'), single: true, providerId: providerState.activeProviderId, modelId: providerState.activeModelId }]
}

function applyProviderState(next) {
  providerState = next
  editingModels = null
  renderModels()
  refresh()
}

/**
 * 对话线派出去的子思维用哪个：后端的清单里有 lines.helper 才有这一项。followsTalk：主人没给它单独选，用的是对话线那个（对话线换了它跟着换）。
 */
function helperChoice() {
  const helper = providerState.lines?.helper
  if (!helper) return null
  return { agent: 'helper', label: _('Helpers'), providerId: helper.providerId, modelId: helper.modelId, followsTalk: helper.followsTalk !== false && !helper.providerId }
}

async function useModel(line, providerId, modelId, control, what) {
  const done =
    line.agent === 'helper'
      ? _('Helpers now use {{model}}, starting with the next one sent out', { model: what })
      : line.single
        ? _('Switched to {{model}}; takes effect from the next turn', { model: what })
        : _('{{line}} switched to {{model}}; takes effect from the next turn', { line: line.label, model: what })
  const next = await act(control, () => actions.useModel(line.agent, providerId, modelId), done)
  if (next) applyProviderState(next)
}

/** 适配器的开关画成表单项。scope 是 provider 或 model：只画跟着它走的那些。返回一个读出当前值的函数。 */
function optionFields(box, kind, scope, currentOptions) {
  const adapter = providerState.adapters.find((a) => a.kind === kind)
  const readers = new Map()
  put(box,
    ...(adapter?.options ?? [])
      .filter((opt) => (opt.scope ?? 'model') === scope)
      .map((opt) => {
        const value = currentOptions && opt.key in currentOptions ? currentOptions[opt.key] : opt.default
        if (opt.type === 'boolean') {
          const input = h('input', { type: 'checkbox', checked: value === true })
          readers.set(opt.key, () => input.checked)
          return h('div', null, h('label', { class: 'check' }, input, ` ${opt.key}`), h('p', { class: 'hint', text: opt.description }))
        }
        const input = h('select', null, (opt.values ?? []).map((v) => h('option', { value: v, text: v, selected: v === value })))
        readers.set(opt.key, () => input.value)
        return h('div', null, h('label', { text: opt.key }), input, h('p', { class: 'hint', text: opt.description }))
      }),
  )
  return () => Object.fromEntries([...readers.entries()].map(([key, read]) => [key, read()]))
}

/** The kind of an API error, with its HTTP status when there is one. */
const errorKind = (error) => (error.status ? _('{{kind}}, HTTP {{status}}', { kind: error.kind, status: error.status }) : error.kind)

/**
 * 模型名的输入框，带一个“从接口拉取”：拉到了就能在输入框里挑，拉不到写明原因，照样可以手填。
 * providerDraft() 给出问哪一家：已保存的给 { id }，正在填的给整份草稿。
 */
function modelNameField(id, value, providerDraft) {
  const list = h('datalist', { id: `${id}-list` })
  const input = h('input', { id, type: 'text', value: value ?? '', placeholder: _("Model name, as in the provider's docs, or fetched from the API"), spellcheck: false, autocomplete: 'off', list: list.id })
  const note = h('p', { class: 'hint', text: _('The model name sent to the API.') })
  const fetchBtn = button(_('Fetch from the API'), { class: 'small' }, async () => {
    note.className = 'hint'
    note.textContent = _('Asking the API which models it has…')
    let draft
    try {
      draft = providerDraft()
    } catch (e) {
      note.className = 'error'
      note.textContent = e.message
      return
    }
    const res = await act(fetchBtn, () => api('POST', '/providers/remote-models', draft))
    if (!res) {
      note.textContent = _('The model name sent to the API.')
    } else if (res.ok) {
      put(list, ...res.models.map((m) => h('option', { value: m.id, label: m.label ?? '' })))
      note.textContent =
        res.models.length === 0
          ? _('The API returned an empty list; type the name in by hand.')
          : res.models.length === 1
            ? _('The API lists 1 model: click the box to pick it, or type a few letters to filter.')
            : _('The API lists {{count}} models: click the box to pick one, or type a few letters to filter.', { count: res.models.length })
    } else {
      note.className = 'error'
      note.textContent = _('Could not fetch them ({{why}}): {{message}}. You can type the model name by hand.', { why: errorKind(res.error), message: res.error.message })
    }
  })
  return { input, node: h('div', null, h('label', { for: id, text: _('Model name') }), h('div', { class: 'row nowrap' }, h('div', { class: 'fill' }, input), fetchBtn), list, note) }
}

function testResultBox(res) {
  if (res.ok) {
    const vars = { seconds: (res.durationMs / 1000).toFixed(1), model: res.model, reply: res.reply }
    return h('div', {
      class: 'test-result ok',
      text: res.withPicture ? _('Connection works: {{seconds}} s, model {{model}}, reply “{{reply}}”. The request carried a small picture, and the API accepted it', vars) : _('Connection works: {{seconds}} s, model {{model}}, reply “{{reply}}”', vars),
    })
  }
  const vars = { why: errorKind(res.error), message: res.error.message }
  return h('div', {
    class: 'test-result bad',
    text: res.withPicture
      ? _('Connection failed ({{why}}): {{message}}. This request carried a small picture (the model is marked as able to see pictures): if it does not actually accept pictures, untick “This model can see pictures” and try again', vars)
      : _('Connection failed ({{why}}): {{message}}', vars),
  })
}

/** 服务商的表单：接口类型、地址、key 这些一家只有一份的东西。新建时可以顺手填上第一个模型。 */
function providerForm(provider) {
  const isNew = !provider
  const adapters = providerState.adapters
  const p = provider ?? { kind: adapters[0]?.kind, label: '', baseUrl: '', options: {} }
  const form = h('form', { class: 'stack' })
  const kind = h('select', { id: 'pf-kind' }, adapters.map((a) => h('option', { value: a.kind, text: a.label, selected: a.kind === p.kind })))
  const label = h('input', { id: 'pf-label', type: 'text', value: p.label ?? '', placeholder: _('A name for yourself, for example “Official API”') })
  const baseUrl = h('input', { id: 'pf-url', type: 'url', value: p.baseUrl ?? '', required: true })
  const apiKey = h('input', { id: 'pf-key', type: 'password', autocomplete: 'off', placeholder: p.apiKeySet ? _('Set ({{masked}}); leave empty to keep it', { masked: p.apiKeyMasked }) : _('Not set yet') })
  const headers = h('textarea', { id: 'pf-headers', class: 'mono', rows: 2, placeholder: '{"anthropic-beta": "…"}', value: p.extraHeaders ? JSON.stringify(p.extraHeaders, null, 2) : '' })
  const optionsBox = h('div', { class: 'fields field-wide' })
  let readOptions = () => ({})
  const renderOptions = () => {
    const adapter = adapters.find((a) => a.kind === kind.value)
    baseUrl.placeholder = adapter ? _('For example {{example}}', { example: adapter.baseUrlExample }) : ''
    // 本机的接口（Claude Code）没有地址和 key：用的是这台机器上登录的 Claude 订阅
    const local = adapter?.local === true
    baseUrl.required = !local
    for (const node of [urlField, keyField, headersField]) if (node) node.hidden = local
    if (localHint) localHint.hidden = !local
    readOptions = optionFields(optionsBox, kind.value, 'provider', kind.value === p.kind ? p.options : undefined)
  }
  const urlField = h('div', { class: 'field-wide' }, h('label', { for: 'pf-url', text: _('Base URL') }), baseUrl)
  const keyField = field('API key', apiKey, _('Write-only: once saved, only a mask is shown here.'))
  const headersField = h('div', { class: 'field-wide' }, h('label', { for: 'pf-headers', text: _('Extra request headers (JSON object, optional)') }), headers)
  const localHint = h('p', {
    class: 'hint field-wide',
    text: _('No URL or key needed: the brain calls the model through Claude Code on this machine, using the Claude subscription that the system user running the brain is signed in with (run claude auth login as that user first).'),
  })
  kind.addEventListener('change', renderOptions)
  renderOptions()

  const collect = () => {
    const out = { kind: kind.value, label: label.value.trim(), baseUrl: baseUrl.value.trim(), apiKey: apiKey.value, options: readOptions() } // key 留空 = 不修改
    const eh = parseJsonField(headers.value, _('Extra request headers'))
    if (eh) out.extraHeaders = eh
    return out
  }
  // 新建时顺手填第一个模型（可以空着，之后再加）
  const first = isNew ? modelNameField('pf-model', '', collect) : null

  const saveBtn = h('button', { type: 'submit', class: 'primary', text: isNew ? _('Add') : _('Save') })
  const cancelBtn = button(_('Cancel'), {}, () => {
    editingModels = null
    renderModels()
  })
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault()
    const saved = await act(
      saveBtn,
      () => {
        const body = collect()
        if (first && first.input.value.trim()) body.model = first.input.value.trim()
        return isNew ? api('POST', '/providers', body) : api('PUT', `/providers/${provider.id}`, body)
      },
      _('Saved'),
    )
    if (saved) applyProviderState(saved)
  })

  form.append(
    h(
      'div',
      { class: 'fields' },
      field(_('API type'), kind),
      field(_('Display name'), label),
      urlField,
      keyField,
      localHint,
      first ? first.node : null,
      optionsBox,
      headersField,
    ),
    ...(isNew ? [h('p', { class: 'hint', text: _('Output limit, temperature and thinking settings belong to each model: set them on the model after adding it.') })] : []),
    h('div', { class: 'row' }, saveBtn, cancelBtn),
  )
  return form
}

/** 一个模型的表单：模型名，和跟着这个模型走的设置。 */
function modelForm(provider, model, isNew) {
  const m = model ?? { name: '', label: '', options: {} }
  const form = h('form', { class: 'stack' })
  const name = modelNameField('mf2-name', m.name, () => ({ id: provider.id }))
  name.input.required = true
  const label = h('input', { id: 'mf2-label', type: 'text', value: m.label ?? '', maxLength: 60, placeholder: _('Optional; when empty, the model name is shown') })
  const maxOut = h('input', { id: 'mf2-max', type: 'number', min: 1, value: m.maxOutputTokens ?? '', placeholder: _('Empty uses the API default') })
  const temp = h('input', { id: 'mf2-temp', type: 'number', min: 0, max: 2, step: 0.1, value: m.temperature ?? '', placeholder: _('Empty uses the API default') })
  const timeout = h('input', { id: 'mf2-timeout', type: 'number', min: 1, value: m.timeoutMs ? Math.round(m.timeoutMs / 1000) : '', placeholder: _('Default 120') })
  const extraBody = h('textarea', { id: 'mf2-body', class: 'mono', rows: 3, placeholder: '{"reasoning_effort": "low"}', value: m.extraBody ? JSON.stringify(m.extraBody, null, 2) : '' })
  const optionsBox = h('div', { class: 'fields field-wide' })
  const readOptions = optionFields(optionsBox, provider.kind, 'model', m.options)
  const vision = h('input', { id: 'mf2-vision', type: 'checkbox', checked: m.vision === true })

  const collect = () => {
    const out = { name: name.input.value.trim(), label: label.value.trim(), options: readOptions(), vision: vision.checked }
    if (maxOut.value !== '') out.maxOutputTokens = Number(maxOut.value)
    if (temp.value !== '') out.temperature = Number(temp.value)
    if (timeout.value !== '') out.timeoutMs = Number(timeout.value) * 1000
    const eb = parseJsonField(extraBody.value, _('Extra request parameters'))
    if (eb) out.extraBody = eb
    return out
  }

  const result = h('div')
  const testBtn = button(_('Test connection'), {}, async () => {
    put(result, h('p', { class: 'muted', text: _('Testing…') }))
    const res = await act(testBtn, () => api('POST', '/providers/test', { id: provider.id, ...collect() }))
    put(result, res ? testResultBox(res) : '')
  })
  const saveBtn = h('button', { type: 'submit', class: 'primary', text: isNew ? _('Add') : _('Save') })
  const cancelBtn = button(_('Cancel'), {}, () => {
    editingModels = null
    renderModels()
  })
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault()
    const saved = await act(saveBtn, () => (isNew ? api('POST', `/providers/${provider.id}/models`, collect()) : api('PUT', `/providers/${provider.id}/models/${model.id}`, collect())), _('Saved'))
    if (saved) applyProviderState(saved)
  })
  form.append(
    h(
      'div',
      { class: 'fields' },
      name.node,
      field(_('Display name'), label, _('To keep two sets of settings for the same model (say, with thinking on and off) and compare them, tell them apart by this name.')),
      field(_('Output limit (tokens)'), maxOut),
      field(_('Temperature'), temp),
      field(_('Timeout (seconds)'), timeout, _('Give models that think for a long time more.')),
      h(
        'div',
        null,
        h('label', { class: 'check' }, vision, ` ${_('This model can see pictures')}`),
        h('p', {
          class: 'hint',
          text: _('On: the pictures it looks at (sketches of the world and of drafts, pictures you upload) are really sent to it. Off: it gets only text descriptions. Pictures cost much more than text; if the model does not actually accept pictures, “Test connection” reports it.'),
        }),
      ),
      optionsBox,
      h(
        'div',
        { class: 'field-wide' },
        h('label', { for: 'mf2-body', text: _('Extra request parameters (JSON object, shallow-merged into the request body, optional)') }),
        extraBody,
        h('p', { class: 'hint', text: _("Put thinking settings here, written as the provider's docs say, for example {\"reasoning_effort\": \"high\"} or {\"thinking\": {\"type\": \"enabled\", \"budget_tokens\": 2048}}.") }),
      ),
    ),
    h('div', { class: 'row' }, saveBtn, testBtn, cancelBtn),
    result,
  )
  return form
}

/** 一句话说明一个模型的设置。 */
function modelSummary(m) {
  const parts = []
  if (m.label && m.label !== m.name) parts.push(m.name)
  if (m.vision) parts.push(_('Sees pictures'))
  if (m.maxOutputTokens) parts.push(_('Output limit {{tokens}}', { tokens: num(m.maxOutputTokens) }))
  if (m.temperature !== undefined) parts.push(_('Temperature {{value}}', { value: m.temperature }))
  if (m.extraBody) parts.push(_('Extra parameters {{keys}}', { keys: Object.keys(m.extraBody).join(_(', ')) }))
  return parts.join(' · ')
}

/** 子思维用哪个模型：第一项是“和对话线一样”（不单独选），往下是全部模型。 */
function helperSelect(helper, options) {
  const talk = lineChoices().find((line) => line.agent === 'talk')
  const talkText = options.find((o) => o.value === `${talk?.providerId}/${talk?.modelId}`)?.text
  const value = helper.followsTalk ? '' : `${helper.providerId}/${helper.modelId}`
  const select = h(
    'select',
    { id: 'line-model-helper' },
    h('option', { value: '', text: talkText ? _('Same as the talk line (now {{model}})', { model: talkText }) : _('Same as the talk line'), selected: value === '' }),
    options.map((o) => h('option', { value: o.value, text: o.text, selected: o.value === value })),
  )
  select.addEventListener('change', () => {
    const [providerId, modelId] = select.value.split('/')
    const what = select.value ? (select.selectedOptions[0]?.textContent ?? '') : _('the same model as the talk line')
    useModel(helper, providerId ?? '', modelId ?? '', select, what)
  })
  return field(
    _('Helpers'),
    select,
    _('The part of its mind the talk line sends off to think about one thing (looking things up, designing a building); up to 3 think at once. With “Same as the talk line” they follow whatever the talk line uses. A change applies from the next helper sent out.'),
  )
}

/** 最上面那块：每条线现在用哪个模型，直接换。 */
function linesCard(lines) {
  const options = providerState.providers.flatMap((p) => p.models.map((m) => ({ value: `${p.id}/${m.id}`, text: `${p.label} / ${modelLabel(m)}` })))
  const many = lines.length > 1
  const helper = helperChoice()
  return h(
    'div',
    { class: 'card' },
    h('h2', { text: many ? (helper ? _('Which model each line and the helpers use') : _('Which model each line uses')) : _('Which model it uses') }),
    h('p', {
      class: 'muted',
      text: many
        ? _('The talk line should answer fast and the work line should think deeply: pick a model for each, or the same one for both. A change applies from the next turn, with no restart. You can also switch on the cards in the status area on the left.')
        : _('A change applies from the next turn, with no restart. You can also switch on the cards in the status area on the left.'),
    }),
    options.length === 0
      ? h('p', { class: 'error', text: _('No models to choose from yet: add a provider and a model for it below. Until then it cannot think.') })
      : h(
          'div',
          { class: 'fields' },
          lines.map((line) => {
            const value = `${line.providerId}/${line.modelId}`
            const select = h('select', { id: `line-model-${line.agent}` }, options.some((o) => o.value === value) ? null : h('option', { value: '', text: _('Not chosen yet'), selected: true }), options.map((o) => h('option', { value: o.value, text: o.text, selected: o.value === value })))
            select.addEventListener('change', () => {
              const [providerId, modelId] = select.value.split('/')
              if (providerId && modelId) useModel(line, providerId, modelId, select, select.selectedOptions[0]?.textContent ?? '')
            })
            return field(many ? line.label : _('Current model'), select)
          }),
          helper ? helperSelect(helper, options) : null,
        ),
  )
}

function renderModels() {
  const el = root?.querySelector('[data-tab="models"]')
  if (!el) return
  const { providers, adapters } = providerState
  const lines = lineChoices()
  const kindLabel = (kind) => adapters.find((a) => a.kind === kind)?.label ?? kind
  const isLocalKind = (kind) => adapters.find((a) => a.kind === kind)?.local === true
  const busy = editingModels !== null
  const addBtn = button(_('Add provider'), { class: 'primary', disabled: busy }, () => {
    editingModels = { provider: 'new' }
    renderModels()
  })

  const modelRow = (p, m) => {
    const key = `${p.id}/${m.id}`
    if (editingModels?.provider === p.id && editingModels.model === m.id) return h('li', { class: 'block' }, h('h3', { text: _('Edit model: {{model}}', { model: modelLabel(m) }) }), modelForm(p, m, false))
    const users = lines.filter((line) => line.providerId === p.id && line.modelId === m.id)
    // 子思维单独选了这个才算它在用（“和对话线一样”时对话线那一项已经标着）
    const helper = helperChoice()
    const helperUses = helper && !helper.followsTalk && helper.providerId === p.id && helper.modelId === m.id
    const result = h('div', { class: 'field-wide' })
    if (testResults.has(key)) result.append(testResultBox(testResults.get(key)))
    const what = `${p.label} / ${modelLabel(m)}`
    const useBtns = lines.map((line) => button(lines.length > 1 ? _('{{line}}: use this', { line: line.label }) : _('Use this'), { class: 'small', disabled: users.includes(line) }, (btn) => useModel(line, p.id, m.id, btn, what)))
    const testBtn = button(_('Test'), { class: 'small' }, async () => {
      put(result, h('p', { class: 'muted', text: _('Testing…') }))
      const res = await act(testBtn, () => api('POST', '/providers/test', { id: p.id, modelId: m.id }))
      if (res) testResults.set(key, res)
      put(result, res ? testResultBox(res) : '')
    })
    const editBtn = button(_('Edit'), { class: 'small', disabled: busy }, () => {
      editingModels = { provider: p.id, model: m.id }
      renderModels()
    })
    // 复制一份：同一个模型换一组设置来对比
    const copyBtn = button(_('Copy'), { class: 'small', disabled: busy }, () => {
      editingModels = { provider: p.id, model: 'new', from: { ...m, label: _('{{model}} (copy)', { model: modelLabel(m) }) } }
      renderModels()
    })
    const delBtn = button(_('Delete'), { class: 'small danger' }, async () => {
      if (!confirm(_('Delete the model “{{model}}” from “{{provider}}”?', { model: modelLabel(m), provider: p.label }))) return
      const next = await act(delBtn, () => api('DELETE', `/providers/${p.id}/models/${m.id}`, {}), _('Deleted'))
      if (next) {
        testResults.delete(key)
        applyProviderState(next)
      }
    })
    return h(
      'li',
      { class: 'wrap' },
      users.map((line) => badge(lines.length > 1 ? _('{{line}}: in use', { line: line.label }) : _('In use'), 'ok')),
      helperUses ? badge(_('Helpers: in use'), 'ok') : null,
      h('div', { class: 'grow' }, h('span', { class: 'mono', text: modelLabel(m) }), modelSummary(m) ? h('span', { class: 'muted', text: `  ${modelSummary(m)}` }) : null),
      useBtns,
      testBtn,
      editBtn,
      copyBtn,
      delBtn,
      result,
    )
  }

  const cards = providers.map((p) => {
    if (editingModels?.provider === p.id && editingModels.model === undefined) return h('div', { class: 'card' }, h('h2', { text: _('Edit provider: {{provider}}', { provider: p.label }) }), providerForm(p))
    const editBtn = button(_('Edit'), { class: 'small', disabled: busy }, () => {
      editingModels = { provider: p.id }
      renderModels()
    })
    const delBtn = button(_('Delete'), { class: 'small danger' }, async () => {
      const question =
        p.models.length === 1
          ? _('Delete the provider “{{provider}}”? Its API key and its 1 model are deleted with it.', { provider: p.label })
          : _('Delete the provider “{{provider}}”? Its API key and its {{count}} models are deleted with it.', { provider: p.label, count: p.models.length })
      if (!confirm(question)) return
      const next = await act(delBtn, () => api('DELETE', `/providers/${p.id}`, {}), _('Deleted'))
      if (next) applyProviderState(next)
    })
    const addModelBtn = button(_('Add model'), { class: 'small', disabled: busy }, () => {
      editingModels = { provider: p.id, model: 'new' }
      renderModels()
    })
    const adding = editingModels?.provider === p.id && editingModels.model === 'new'
    return h(
      'div',
      { class: 'card' },
      h('div', { class: 'provider-head' }, h('span', { class: 'name', text: p.label }), badge(kindLabel(p.kind)), h('span', { class: 'spacer' }), editBtn, delBtn),
      isLocalKind(p.kind)
        ? kv([[_('Sign-in'), h('span', { text: _('The Claude subscription of Claude Code on this machine') })]])
        : kv([
            [_('Base URL'), h('span', { class: 'mono', text: p.baseUrl })],
            ['API key', p.apiKeySet ? h('span', { class: 'mono', text: _('Set {{masked}}', { masked: p.apiKeyMasked }) }) : h('span', { class: 'error', text: _('Not set') })],
          ]),
      h('div', { class: 'row models-head' }, h('h3', { class: 'spacer', text: _('Models ({{count}})', { count: p.models.length }) }), addModelBtn),
      p.models.length === 0 && !adding ? h('p', { class: 'muted', text: _('This provider has no models yet.') }) : h('ul', { class: 'plain' }, p.models.map((m) => modelRow(p, m))),
      adding ? h('div', null, h('h3', { text: _('Add model') }), modelForm(p, editingModels.from ?? null, true)) : null,
    )
  })

  put(el,
    h(
      'div',
      { class: 'stack' },
      linesCard(lines),
      h('div', { class: 'row' }, h('div', { class: 'fill' }, h('h2', { text: _('Model providers') }), h('p', { class: 'muted', text: _('A provider (API address and key) can hold several models. Keys are write-only: once saved, only a mask is shown anywhere.') })), addBtn),
      editingModels?.provider === 'new' ? h('div', { class: 'card' }, h('h2', { text: _('Add provider') }), providerForm(null)) : null,
      providers.length === 0 && editingModels?.provider !== 'new' ? h('div', { class: 'card' }, empty(_('No model provider yet'), _('Click “Add provider” and fill in the API address and key. Without one it cannot think.'))) : null,
      cards,
    ),
  )
}

async function loadModels() {
  if (editingModels !== null) return // 正在填表，别把表单冲掉
  const data = await act(null, () => api('GET', '/providers'))
  if (data) {
    providerState = data
    renderModels()
  }
}

// ════════ 玩家、上限 ════════

let botData = null
let playerDirty = false
let limitsDirty = false

async function loadBot(force = false) {
  if (!force && (playerDirty || limitsDirty) && botData) return
  const data = await act(null, () => api('GET', '/bot'))
  if (data) {
    botData = data
    renderPlayer()
    renderLimits()
  }
}

/** 上线、下线、无敌、会饿：直接作用于游戏里的它。 */
function liveCard() {
  const o = state.overview
  const bot = botData.bot
  const st = o?.bot?.status
  const connected = o?.bridge?.state === 'connected'
  const spawnBtn = button(_('Go online'), { disabled: !connected || st?.online === true }, (btn) => act(btn, actions.spawn, _('Brought it online')).then(refresh))
  const despawnBtn = button(_('Go offline'), { disabled: !connected || !st?.online }, (btn) => act(btn, actions.despawn, _('Took it offline')).then(refresh))
  const toggle = (key, text) => {
    const input = h('input', { type: 'checkbox', checked: st?.settings?.[key] === true, disabled: !st?.online })
    input.addEventListener('change', async () => {
      const ok = await act(input, () => api('POST', '/bot/configure', { [key]: input.checked }), _('Setting applied'))
      if (!ok) input.checked = !input.checked
      refresh()
    })
    return h('label', { class: 'check' }, input, ` ${text}`)
  }
  const why = presenceOf().why
  const offline =
    why === 'idle'
      ? _('Offline: nobody was around, so it went offline by itself (“Automatic presence” is on). It comes back when someone joins, you send an instruction, or a reminder is due.')
      : why === 'owner'
        ? _('Offline: you took it offline. It does not come back by itself when someone joins.')
        : _('Offline')
  return h(
    'div',
    { class: 'card', 'data-live': '' },
    h('h2', { text: _('{{name}} in the game', { name: bot.name }) }),
    h('p', { class: connected ? '' : 'error', text: !connected ? _('Not connected to the game; the buttons below cannot be used for now.') : st?.online ? _('Online at {{pos}} ({{dimension}})', { pos: pos(st.block ?? st.pos), dimension: dimName(st.dim) }) : offline }),
    h('div', { class: 'row' }, spawnBtn, despawnBtn, toggle('invulnerable', _('Invulnerable')), toggle('hunger', _('Gets hungry'))),
    h('p', {
      class: 'error',
      text: _('Be careful with “Gets hungry” on: it can eat the food it carries, but it only eats when it is woken and sees its hunger is low; if nobody wakes it and it carries no food, it still starves once the hunger bar runs out. Keep it off unless you have a reason.'),
    }),
    h('p', {
      class: 'hint',
      text: _("Your “Go online” and “Go offline” are remembered: when the brain reconnects to the game, it brings it in or not by your last choice. If it is kicked, it only comes back when you click “Go online” here. Going offline through “Automatic presence” below is different: it comes back by itself when someone arrives. By default it is invulnerable and does not lose hunger; with invulnerability off it can get hurt and die, drops items by the server's rules and respawns automatically."),
    }),
  )
}

/** 这个服务器：名字（状态区最上面那条、浏览器标签页上都显示）和主人给这里写的规矩（每一轮都给两条线看）。 */
function environmentForm(dirty) {
  const env = botData.bot.environment ?? { name: '', rules: '' }
  const name = h('input', { id: 'bf-env-name', type: 'text', value: env.name, maxLength: 40, placeholder: _('For example: Test server, Production server') })
  const rules = h('textarea', { id: 'bf-env-rules', rows: 4, value: env.rules, maxLength: 4000, placeholder: _('For example: This is the test server. Use materials freely; taking things apart to try them is fine.') })
  const preview = h('span', { class: 'env-preview' })
  const paint = () => {
    const tone = envTone(name.value.trim())
    preview.className = `env-band ${tone}`
    preview.textContent = tone === 'none' ? _('No name yet') : name.value.trim()
  }
  name.addEventListener('input', paint)
  paint()
  const save = h('button', { type: 'submit', class: 'primary', text: _('Save') })
  const form = h('form', { class: 'card' })
  form.addEventListener('input', dirty)
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault()
    const saved = await act(save, () => api('PUT', '/bot', { environment: { name: name.value, rules: rules.value } }), _('Saved; it sees the new version from the next turn'))
    if (saved) {
      playerDirty = false
      botData = saved
      await refresh()
      renderPlayer()
    }
  })
  form.append(
    h('h2', { text: _('This server') }),
    h('p', {
      class: 'muted',
      text: _('Which server this brain is connected to. With two panels open at once (say one for the test server and one for production), this is how you tell them apart: the name shows at the top left and on the browser tab; a name with “prod” in it is red, one with “test” in it is green.'),
    }),
    h(
      'div',
      { class: 'fields' },
      h('div', { class: 'field' }, h('label', { for: 'bf-env-name', text: _('Name') }), name, h('p', { class: 'hint' }, _('At the top left it will look like this: '), preview)),
      h(
        'div',
        { class: 'field-wide' },
        h('label', { for: 'bf-env-rules', text: _('House rules') }),
        rules,
        h('p', {
          class: 'hint',
          text: _("Written for it: the text goes word for word into both lines' prompt every turn (before “Your memory”), marked as settings you wrote for this server, not something it noted down. It belongs to this server, not to its memory: it does not carry over to another server. Up to 4000 characters."),
        }),
      ),
    ),
    h('div', { class: 'row' }, save),
  )
  return form
}

/** 自动上下线：没人在、它手上没事，过一阵自己下线；有人来再上来。 */
function presenceForm(dirty) {
  const p = botData.bot.presence ?? { idleOffline: false, idleMinutes: 5 }
  const on = h('input', { id: 'bf-idle-on', type: 'checkbox', checked: p.idleOffline === true })
  const minutes = h('input', { id: 'bf-idle-minutes', class: 'narrow', type: 'number', min: 0.05, max: 1440, step: 'any', value: p.idleMinutes, disabled: p.idleOffline !== true, 'aria-label': _('Minutes before going offline'), title: _('Decimals allowed, 0.05 to 1440') })
  on.addEventListener('change', () => (minutes.disabled = !on.checked))
  const save = h('button', { type: 'submit', class: 'primary', text: _('Save') })
  const form = h('form', { class: 'card' })
  form.addEventListener('input', dirty)
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault()
    const saved = await act(save, () => api('PUT', '/bot', { presence: { idleOffline: on.checked, idleMinutes: Number(minutes.value) } }), _('Saved; takes effect now'))
    if (saved) {
      playerDirty = false
      botData = saved
      await refresh()
      renderPlayer()
    }
  })
  const away = presenceOf().why === 'idle'
  form.append(
    h('h2', { text: _('Automatic presence') }),
    h('div', { class: 'row' }, h('label', { class: 'check' }, on, ` ${_('Go offline by itself when nobody is around and it has nothing to do')}`), h('span', { class: 'muted', text: _('after') }), minutes, h('span', { class: 'muted', text: _('minutes (decimals allowed)') })),
    h('p', {
      class: 'hint',
      text: _('When on: once there have been no real players on the server (other bots do not count) and nothing on its hands (neither line thinking, nothing queued, no tasks or routines) for this many minutes, it goes offline by itself. When a real player joins, you send an instruction from the panel, or one of its reminders is due, it comes back by itself and handles that as usual. Clicking “Go offline” yourself is different: it stays offline even when someone arrives, until you click “Go online”.'),
    }),
    ...(away ? [h('p', { class: 'ok', text: _('Now: nobody is around, and it has gone offline by itself.') })] : []),
    h('div', { class: 'row' }, save),
  )
  return form
}

/** Languages: the panel's (kept in this browser, applied by reloading) and the bot's own (bot.language: what it reads and says). */
function languageForm(dirty) {
  const bot = botData.bot
  const options = (selected) => LANGUAGES.map(([code, name]) => h('option', { value: code, text: name, selected: code === selected }))
  const panel = h('select', { id: 'bf-panel-lang' }, options(LANG))
  panel.addEventListener('change', () => setLanguage(panel.value))
  const spoken = h('select', { id: 'bf-bot-lang' }, options(bot.language ?? 'eng'))
  spoken.addEventListener('input', dirty)
  const save = h('button', { type: 'submit', class: 'primary', text: _('Save') })
  const form = h('form', { class: 'card' })
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault()
    const saved = await act(save, () => api('PUT', '/bot', { language: spoken.value }), _('Saved; takes effect from the next turn'))
    if (saved) {
      playerDirty = false
      botData = saved
      renderPlayer()
    }
  })
  form.append(
    h('h2', { text: _('Language') }),
    h(
      'div',
      { class: 'fields' },
      field(_('Panel language'), panel, _('Only for this browser. Changing it reloads the page.')),
      field(_("{{name}}'s language", { name: bot.name }), spoken, _('What {{name}} reads and says: its prompts, manuals, tool results and game names.', { name: bot.name })),
    ),
    h('div', { class: 'row' }, save),
  )
  return form
}

function renderPlayer() {
  const el = root?.querySelector('[data-tab="player"]')
  if (!el || !botData) return
  const bot = botData.bot
  const two = (state.status?.agents?.length ?? 0) > 1
  const dirty = () => (playerDirty = true)

  const name = h('input', { id: 'bf-name', type: 'text', value: bot.name, maxLength: 16, required: true })
  const aliases = h('input', { id: 'bf-aliases', type: 'text', value: bot.aliases.join(' '), placeholder: _('Separated by spaces, for example: alu lulu') })
  const owners = h('input', { id: 'bf-owners', type: 'text', value: bot.owners.join(' '), placeholder: _('Empty = anyone can give it work') })
  const mode = h('select', { id: 'bf-mode' }, h('option', { value: 'mention', text: _('When its name is called, or someone just talked to it'), selected: bot.wake.mode === 'mention' }), h('option', { value: 'all', text: _('Every chat message (uses tokens)'), selected: bot.wake.mode === 'all' }))
  const windowSec = h('input', { id: 'bf-window', type: 'number', min: 0, max: 3600, value: bot.wake.conversationWindowSec })
  const saveId = h('button', { type: 'submit', class: 'primary', text: _('Save') })
  const idForm = h('form', { class: 'card' })
  idForm.addEventListener('input', dirty)
  idForm.addEventListener('submit', async (ev) => {
    ev.preventDefault()
    const saved = await act(saveId, () => api('PUT', '/bot', { name: name.value.trim(), aliases: aliases.value, owners: owners.value, wake: { mode: mode.value, conversationWindowSec: Number(windowSec.value) } }), _('Saved; takes effect now'))
    if (saved) {
      playerDirty = false
      botData = saved
      await refresh()
      renderPlayer()
    }
  })
  idForm.append(
    h('h2', { text: _('Identity and who it listens to') }),
    h(
      'div',
      { class: 'fields' },
      field(_('Name (player name in the game)'), name, _('Renaming means a different player: the one with the old name stays in the game, so take it offline first.')),
      field(_('Aliases'), aliases, _('Mentioning any of these in chat also counts as calling it.')),
      field(_('Owners'), owners, _("When not empty, only players on the list can give it orders; anyone else's words are only background to it.")),
      field(
        _('When it answers chat'),
        mode,
        _('“When its name is called”: a public chat message wakes it only if it mentions its name or an alias; within the conversation window, follow-ups need no name. A message after the window without its name does not wake it and is only background (it sees it the next time it wakes; on the Chat page, the message notes why it did not wake). Whispers to it and messages from the panel always wake it.'),
      ),
      field(_('Conversation window (seconds)'), windowSec, _("After someone's message wakes it, or after it speaks in that turn, that person can keep talking for this long without calling its name again; after that they must call it again.")),
    ),
    h('div', { class: 'row' }, saveId),
  )

  const usingDefault = bot.systemPrompt.trim() === ''
  const persona = h('textarea', { id: 'bf-persona', class: 'tall', value: usingDefault ? botData.defaultPersona : bot.systemPrompt, 'aria-label': _('Persona prompt') })
  const personaState = h('span', { class: 'muted', text: usingDefault ? _('Using the default prompt') : _('Using a custom prompt') })
  const resetBtn = button(_('Restore default'), { class: 'small' }, () => {
    persona.value = botData.defaultPersona
    personaState.textContent = _('Default prompt filled back in; it takes effect once saved')
    dirty()
  })
  const savePersona = h('button', { type: 'submit', class: 'primary', text: _('Save') })
  const personaForm = h('form', { class: 'card' })
  personaForm.addEventListener('input', dirty)
  personaForm.addEventListener('submit', async (ev) => {
    ev.preventDefault()
    const saved = await act(savePersona, () => api('PUT', '/bot', { systemPrompt: persona.value }), _('Saved; takes effect from the next turn'))
    if (saved) {
      playerDirty = false
      botData = saved
      renderPlayer()
    }
  })
  // The hints show {{name}} literally: with no value given, i18next leaves the placeholder as written.
  personaForm.append(
    h('h2', { text: two ? _('How the talk line speaks') : _('Persona prompt') }),
    h('div', { class: 'row' }, personaState, h('span', { class: 'spacer' }), resetBtn),
    persona,
    h('p', {
      class: 'hint',
      text: two
        ? _('Who it is, how it talks, its boundaries. The work line does not talk to players and has no use for this part. How to do each kind of job goes in “Knowledge → Manuals”. {{name}} in the prompt is replaced with its name.')
        : _('Write here only what applies at all times: who it is, how it talks, its boundaries. How to do each kind of job goes in “Knowledge → Manuals”, which it looks up when it does that kind of work. {{name}} in the prompt is replaced with its name; the manual index, name, aliases, owner list and memory are appended by the program, so leave them out.'),
    }),
    h('div', { class: 'row' }, savePersona),
  )

  put(el, h('div', { class: 'stack' }, environmentForm(dirty), liveCard(), presenceForm(dirty), idForm, languageForm(dirty), personaForm))
}

function renderLimits() {
  const el = root?.querySelector('[data-tab="limits"]')
  if (!el || !botData) return
  const L = botData.bot.limits
  const input = (id, key, attrs) => h('input', { id, type: 'number', value: L[key], ...attrs })
  const two = L.talkMaxSteps !== undefined
  const fieldsOf = [
    [
      'maxSteps',
      field(
        two ? _('Work line: max model calls per turn') : _('Max model calls per turn'),
        input('lf-steps', 'maxSteps', { min: 1, max: 500 }),
        _('Each time it is woken is one turn; at this many calls the turn is cut off. Multi-step goals like looking up recipes or finding materials often take dozens; messages that arrive while it works join the same turn. Default 60, at most 500.'),
      ),
    ],
    two ? ['talkMaxSteps', field(_('Talk line: max model calls per turn'), input('lf-talk-steps', 'talkMaxSteps', { min: 1, max: 500 }), _('The talk line only talks and looks things up, so its turns are short anyway. Default 20.'))] : null,
    L.helperMaxSteps !== undefined
      ? [
          'helperMaxSteps',
          field(
            _('Max model calls per helper'),
            input('lf-helper-steps', 'helperMaxSteps', { min: 1, max: 500 }),
            _('The part of its mind the talk line sends off to think about one thing. At this many calls it gets one more, without tools, to write up what it found as the reply it hands back. Tracing recipes layer by layer or designing a building takes twenty or thirty steps. Default 40.'),
          ),
        ]
      : null,
    ['dailyTokenLimit', field(_('Daily token limit'), input('lf-daily', 'dailyTokenLimit', { min: 0 }), two ? _('Input plus output, for both lines and the helpers together. 0 means no limit.') : _('Input plus output. 0 means no limit.'))],
    ['historyTokenThreshold', field(two ? _('Work line: compact the history above (tokens)') : _('Compact the history above (tokens)'), input('lf-history', 'historyTokenThreshold', { min: 2000 }), _('Default 240000. How it is measured and compacted is explained below.'))],
    two ? ['talkHistoryTokenThreshold', field(_('Talk line: compact the history above (tokens)'), input('lf-talk-history', 'talkHistoryTokenThreshold', { min: 2000 }), _("Default 120000. The talk line's history is short anyway; a lower value makes its replies faster."))] : null,
    ['memoryMaxChars', field(_('Max total memory length (characters)'), input('lf-memory', 'memoryMaxChars', { min: 200 }))],
    ['toolResultMaxChars', field(_('Max length of one tool result (characters)'), input('lf-result', 'toolResultMaxChars', { min: 500 }), _('The values its programs return are cut to this length too.'))],
    L.routineMinutes !== undefined
      ? [
          'routineMinutes',
          field(
            _('Default routine time limit (minutes)'),
            input('lf-routine', 'routineMinutes', { min: 1, max: 10080 }),
            _('A routine is a program it writes that calls tools step by step in the background. The number of tool calls is not limited; it is kept in check by this time limit, by stopping after repeated errors, and by the stop button at any time. Default 120.'),
          ),
        ]
      : null,
    L.routineMaxMinutes !== undefined ? ['routineMaxMinutes', field(_('Longest time a routine can ask for (minutes)'), input('lf-routine-max', 'routineMaxMinutes', { min: 1, max: 10080 }), _('When it starts a routine it can ask for more time, up to this. Default 720 (12 hours).'))] : null,
  ].filter(Boolean)
  const save = h('button', { type: 'submit', class: 'primary', text: _('Save') })
  const form = h('form', { class: 'card' })
  form.addEventListener('input', () => (limitsDirty = true))
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault()
    const limits = Object.fromEntries(fieldsOf.map(([key, node]) => [key, Number(node.querySelector('input').value)]))
    const saved = await act(save, () => api('PUT', '/bot', { limits }), _('Saved; takes effect now'))
    if (saved) {
      limitsDirty = false
      botData = saved
      renderLimits()
      refresh()
    }
  })
  form.append(
    h('h2', { text: _('Limits') }),
    h('p', { class: 'muted', text: _('Safeguards against it running away or spending too much. Changes apply at once, with no restart.') }),
    h('div', { class: 'fields' }, fieldsOf.map(([, node]) => node)),
    h('p', {
      class: 'hint',
      text: _('History compaction: what counts is roughly how many tokens the whole request will be the next time this line calls the model (the current figure is under “History and reminders”). It is checked at the end of each turn. When over, it first cuts overlong tool results in earlier turns and drops stale state, without calling the model; if it is still over 70%, it calls the model once to write the earlier events into a handoff note, keeping the latest quarter as it is. Writing the note takes a minute or two and tens of thousands of tokens, so do not set the threshold too low.'),
    }),
    h('div', { class: 'row' }, save),
  )
  put(el, form)
}

// ════════ 游戏连接、面板口令 ════════

let gameDirty = false

async function loadGame(force = false) {
  if (gameDirty && !force) return
  const data = await act(null, () => api('GET', '/settings'))
  if (data) renderGame(data)
}

function renderGame(data) {
  const el = root?.querySelector('[data-tab="game"]')
  if (!el) return
  const ov = data.overridden
  const eff = data.effective
  const st = data.status
  const o = state.overview
  const connected = st.state === 'connected'
  const stateText = connected ? _('Connected') : st.state === 'unconfigured' ? _('No token file configured yet, so not connecting') : st.state === 'connecting' ? _('Connecting') : _('Not connected; retrying automatically')
  const statusCard = h(
    'div',
    { class: 'card' },
    h('h2', { text: _('Current connection') }),
    kv([
      [_('State'), h('span', { class: `state ${connected ? 'ok' : st.state === 'connecting' ? 'warn' : 'bad'}`, text: stateText })],
      [_('Address'), h('span', { class: 'mono', text: st.address || '–' })],
      connected && st.hello ? [_('Body version'), _('mod {{mod}} / MC {{mc}} / protocol {{protocol}}', { mod: st.hello.modVersion ?? '?', mc: st.hello.mcVersion ?? '?', protocol: st.hello.protocol })] : null,
      connected && st.connectedAt ? [_('Connected at'), when(st.connectedAt)] : null,
      !connected && st.lastError ? [_('Reason'), h('span', { class: 'error', text: st.lastError })] : null,
      o?.server
        ? [
            _('Server'),
            [`TPS ${o.server.tps ?? '?'}`, o.server.isDay === false ? _('night') : _('day'), o.server.raining ? _('raining') : ''].filter(Boolean).reduce((a, b) => _('{{earlier}}, {{next}}', { earlier: a, next: b })),
          ]
        : null,
      o?.server ? [_('Players online'), (o.server.players ?? []).map((p) => (p.isBot ? _('{{name}} (bot)', { name: p.name }) : p.name)).join(_(', ')) || _('Nobody')] : null,
    ]),
  )

  const port = h('input', { id: 'sf-port', type: 'number', min: 1, max: 65535, value: data.bridge.port, required: true })
  const tokenFile = h('input', { id: 'sf-token-file', type: 'text', value: data.bridge.tokenFile, placeholder: _('For example {{example}}', { example: '/srv/gtnh/config/aiplayer/bridge-token.txt' }), spellcheck: false })
  const saveBridge = h('button', { type: 'submit', class: 'primary', text: _('Save and reconnect') })
  const form = h('form', { class: 'card' })
  form.addEventListener('input', () => (gameDirty = true))
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault()
    const saved = await act(saveBridge, () => api('PUT', '/settings/bridge', { port: Number(port.value), tokenFile: tokenFile.value }), _('Saved; connecting with the new settings'))
    if (saved) {
      gameDirty = false
      // 给它一点时间去连，再把结果显示出来
      setTimeout(async () => {
        await refresh()
        if (!gameDirty) loadGame(true)
      }, 1200)
    }
  })
  const overrideNote = (on, envName, value) => (on ? h('p', { class: 'error', text: _('The value in use comes from the environment variable {{name}}: {{value}}. A value changed here only takes effect once that variable is removed.', { name: envName, value }) }) : null)
  form.append(
    h('h2', { text: _('How to reach the game (bridge)') }),
    h(
      'div',
      { class: 'fields' },
      h(
        'div',
        null,
        h('label', { for: 'sf-port', text: _('Port') }),
        port,
        h('p', { class: 'hint', text: _('The port the body (mod) listens on, set in config/aiplayer/aiplayer.json on the game server (bridgePort). The default on a production server is 25590.') }),
        overrideNote(ov.bridgePort, 'AIPLAYER_BRIDGE_PORT', eff.port),
      ),
      h(
        'div',
        { class: 'field-wide' },
        h('label', { for: 'sf-token-file', text: _('Token file path') }),
        tokenFile,
        h('p', { class: 'hint', text: _('config/aiplayer/bridge-token.txt under the game server directory, created when the mod first starts. Use an absolute path; a relative path is relative to the brain/ directory. Leave it empty to not connect to the game.') }),
        overrideNote(ov.bridgeTokenFile, 'AIPLAYER_BRIDGE_TOKEN_FILE', eff.tokenFile),
        ov.bridgeToken ? h('p', { class: 'error', text: _('The token currently comes straight from the environment variable AIPLAYER_BRIDGE_TOKEN; the token file is not used.') }) : null,
      ),
    ),
    h('p', { class: 'hint', text: _('The host it connects to is {{host}}; it can only be changed in config.json or an environment variable.', { host: eff.host }) }),
    h('div', { class: 'row' }, saveBridge),
  )
  put(el, h('div', { class: 'stack' }, statusCard, form))
}

function renderPassword() {
  const el = root?.querySelector('[data-tab="panel"]')
  if (!el || el.querySelector('form')) return
  const currentPw = h('input', { id: 'sf-pw-current', type: 'password', autocomplete: 'current-password', required: true })
  const next = h('input', { id: 'sf-pw-next', type: 'password', autocomplete: 'new-password', required: true, minLength: 8 })
  const repeat = h('input', { id: 'sf-pw-repeat', type: 'password', autocomplete: 'new-password', required: true, minLength: 8 })
  const savePw = h('button', { type: 'submit', class: 'primary', text: _('Change password') })
  const form = h('form', { class: 'card' })
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault()
    if (next.value !== repeat.value) {
      toast(_('The two new passwords do not match'), true)
      return
    }
    const ok = await act(savePw, () => api('PUT', '/settings/password', { current: currentPw.value, next: next.value }), _('Password changed; sign-ins elsewhere are no longer valid'))
    if (ok) form.reset()
  })
  form.append(
    h('h2', { text: _('Panel password') }),
    h('input', { type: 'text', name: 'username', autocomplete: 'username', value: 'owner', hidden: true }),
    h('div', { class: 'fields' }, field(_('Current password'), currentPw), field(_('New password (at least 8 characters)'), next), field(_('New password again'), repeat)),
    h('p', { class: 'hint', text: _('The password is kept in config.json in the data directory. If you forget it, edit panel.password in that file and restart the brain. After a change, sign-ins in all other browsers stop working; this browser stays signed in.') }),
    h('p', { class: 'hint', text: _('The panel is plain HTTP: fine on a home LAN. To reach it over a network you do not trust, use an SSH tunnel or a reverse proxy with HTTPS; do not expose this port to the internet.') }),
    h('div', { class: 'row' }, savePw),
  )
  put(el, form)
}

// ════════ 历史和提醒 ════════

let recordsKey = ''
/**
 * 每条线上一次“马上压缩 / 试写”：{ dryRun, startedAt, result?, error? }（还没回来时只有前两项）。
 * 写一份要一两分钟，这段时间里页面照常重画，结果留在这里，回来了再画上。
 */
const compactRuns = new Map()

async function compactNow(line, label, dryRun) {
  if (
    !dryRun &&
    !confirm(_("{{line}}: compact its history now?\nThe turns before the latest stretch are replaced with a handoff note (the original text stays in the log on the Chat page). This uses the line's own model and takes a minute or two and tens of thousands of tokens.", { line: label }))
  )
    return
  compactRuns.set(line, { dryRun, startedAt: serverNow() })
  renderRecords(true)
  try {
    const result = await api('POST', '/history/compact', { line, ...(dryRun ? { dryRun: true } : {}) })
    compactRuns.set(line, { dryRun, startedAt: compactRuns.get(line).startedAt, result })
    if (!dryRun) refresh()
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) return
    compactRuns.set(line, { dryRun, startedAt: compactRuns.get(line).startedAt, error: e.message })
  }
  renderRecords(true)
}

const COMPACT_ACTIONS = {
  summarized: (dry) => (dry ? _('Written. This was a trial: nothing was saved and the history is unchanged.') : _('Written and swapped into the history.')),
  nothing: () => _('Nothing to replace: there are no turns before the latest stretch.'),
  truncated: () => _('No handoff note was written: there were no turns to replace before the latest stretch, or no part of it got written (only overlong tool results in earlier turns were tidied).'),
  dropped: (dry) => (dry ? _('Not written; a real compaction would drop those turns and leave a sentence in the note saying so.') : _('Not written; those turns were dropped (the note says so in one sentence).')),
}

/** 一条线上一次压缩 / 试写的结果：回来的是什么照实列出来，交接记录全文能展开看。 */
function compactResultBox(line, label) {
  const run = compactRuns.get(line)
  if (!run) return null
  if (!run.result && !run.error) {
    const since = _('for')
    return h(
      'div',
      { class: 'compact-box running' },
      h('strong', { text: run.dryRun ? _('{{line}}: writing a trial handoff note', { line: label }) : _('{{line}}: compacting into a handoff note', { line: label }) }),
      h('span', { class: 'muted', 'data-since': run.startedAt, 'data-label': since, text: `${since} ${duration(Math.max(0, serverNow() - run.startedAt))}` }),
      h('p', { class: 'hint', text: _('It returns only once the model finishes writing, usually in a minute or two. You can go to another page meanwhile; the result stays here.') }),
    )
  }
  if (run.error) return h('div', { class: 'compact-box bad' }, h('strong', { text: run.dryRun ? _('{{line}}: the trial write failed', { line: label }) : _('{{line}}: compaction failed', { line: label }) }), h('p', { class: 'error', text: run.error }))
  const r = run.result
  const close = button(_('Dismiss'), { class: 'small quiet' }, () => {
    compactRuns.delete(line)
    renderRecords(true)
  })
  const started = { line: label, time: clock(run.startedAt) }
  const tokens = { before: num(r.tokensBefore), after: num(r.tokensAfter) }
  const writing = { chars: num(r.inputChars), input: num(r.usage?.inputTokens), output: num(r.usage?.outputTokens), time: duration(r.ms ?? 0) }
  return h(
    'div',
    { class: `compact-box${r.error ? ' warn' : ''}` },
    h('div', { class: 'row' }, h('strong', { class: 'fill', text: run.dryRun ? _('{{line}}: trial result (started {{time}})', started) : _('{{line}}: compaction result (started {{time}})', started) }), r.applied ? badge(_('History changed'), 'warn') : badge(_('History unchanged')), close),
    h('p', { text: (COMPACT_ACTIONS[r.action] ?? (() => r.action))(run.dryRun) }),
    kv([
      [
        _('Replaced with the note'),
        r.turns
          ? r.turns.count === 1
            ? _("1 turn (this line's, between turns {{from}}–{{to}}; the two lines share turn numbers)", { from: r.turns.from, to: r.turns.to })
            : _("{{count}} turns (this line's, between turns {{from}}–{{to}}; the two lines share turn numbers)", { count: r.turns.count, from: r.turns.from, to: r.turns.to })
          : _('None'),
      ],
      [_('Kept as is'), r.kept === 1 ? _('1 turn') : _('{{count}} turns', { count: num(r.kept) })],
      [_('Context'), run.dryRun ? _('About {{before}} → {{after}} tokens (trial: this is how it would be after a real compaction)', tokens) : _('About {{before}} → {{after}} tokens', tokens)],
      [
        _('Writing the note'),
        r.calls === 1
          ? _('1 model call, {{chars}} characters shown to it, the API reported {{input}} input and {{output}} output tokens, waited {{time}}', writing)
          : _('{{calls}} model calls, {{chars}} characters shown to it, the API reported {{input}} input and {{output}} output tokens, waited {{time}}', { ...writing, calls: num(r.calls) }),
      ],
      [_('Note length'), r.capChars ? _('{{chars}} characters (limit {{cap}}, stated only in the prompt; going over is not cut)', { chars: num(r.summaryChars), cap: num(r.capChars) }) : _('{{chars}} characters', { chars: num(r.summaryChars) })],
      r.tidied
        ? [
            _('Tidied first'),
            _('Tool results cut: {{results}}; stale state blocks removed: {{states}}; history {{before}} → {{after}} characters', { results: num(r.tidied.results), states: num(r.tidied.states), before: num(r.tidied.charsBefore), after: num(r.tidied.charsAfter) }),
          ]
        : null,
      r.error ? [_('One part was not written'), h('span', { class: 'warn', text: r.error })] : null,
    ].filter(Boolean)),
    r.summary ? h('details', { class: 'fold', open: true }, h('summary', { text: _('Full handoff note ({{chars}} characters)', { chars: num(r.summary.length) }) }), h('pre', { class: 'manual-text', text: r.summary })) : null,
    r.analysis ? h('details', { class: 'fold' }, h('summary', { text: _('The draft it made before writing the note') }), h('pre', { class: 'manual-text', text: r.analysis })) : null,
  )
}

/** One line's history in a sentence: how many turns, how big, when it compacts, what is already in a handoff note. */
function historyText(x) {
  let text = x.turns === 1 ? _('1 turn, context about {{tokens}} tokens', { tokens: num(x.estimatedTokens) }) : _('{{count}} turns, context about {{tokens}} tokens', { count: x.turns, tokens: num(x.estimatedTokens) })
  if (x.threshold) text = _('{{text}} (compacts at {{threshold}})', { text, threshold: num(x.threshold) })
  if (x.summaryOf) {
    const range = { text, from: x.summaryOf.from, to: x.summaryOf.to }
    text = x.summaryOf.turns === 1 ? _('{{text}}; the 1 earlier turn (between turns {{from}}–{{to}}) is in a handoff note', range) : _('{{text}}; the {{count}} earlier turns (between turns {{from}}–{{to}}) are in a handoff note', { ...range, count: x.summaryOf.turns })
  } else if (x.hasSummary) {
    text = _('{{text}}; earlier turns are in a handoff note', { text })
  }
  return text
}

function renderRecords(force = false) {
  const el = root?.querySelector('[data-tab="records"]')
  const o = state.overview
  if (!el || !o) return
  const key = JSON.stringify([o.history, o.histories, o.reminders, o.usage])
  if (!force && key === recordsKey) return
  recordsKey = key
  const histories = o.histories ? Object.entries(o.histories).map(([line, h0]) => ({ line, label: agentLabel(state.status?.agents?.find((a) => a.agent === line) ?? line), ...h0 })) : [{ line: undefined, label: '', ...o.history }]
  const clear = (line, label) =>
    button(label, { class: 'small danger' }, (btn) => {
      if (!confirm(_('{{action}}? Memory is not affected. Once cleared, it does not remember what was said before or how far it got.', { action: label }))) return
      act(btn, () => api('POST', '/history/clear', line ? { line } : {}), _('Cleared')).then(refresh)
    })
  const busy = (line) => {
    const run = compactRuns.get(line)
    return run !== undefined && !run.result && !run.error
  }
  const compactButtons = (x) =>
    x.line
      ? [
          button(_('Trial write'), { class: 'small', disabled: busy(x.line), title: _('Write without swapping it in: the history stays as it is, and you see what it would write') }, () => compactNow(x.line, x.label, true)),
          button(_('Compact now'), { class: 'small', disabled: busy(x.line), title: _('Replace the turns before the latest stretch with a handoff note now') }, () => compactNow(x.line, x.label, false)),
        ]
      : null
  const historyCard = h(
    'div',
    { class: 'card' },
    h('div', { class: 'card-head' }, h('h2', { text: _('The conversation history it remembers') }), clear(undefined, histories.length > 1 ? _('Clear both lines') : _('Clear conversation history'))),
    h('p', {
      class: 'muted',
      text: _('What the model saw each turn, which tools it called and what came back are all kept in the history and used again the next turn. When it gets too long, the earlier part is written into a handoff note automatically (the original record stays in the log on the Chat page). If the API keeps returning errors after you switch providers, try clearing it.'),
    }),
    h(
      'ul',
      { class: 'plain' },
      histories.map((x) => h('li', null, h('span', { class: 'grow' }, x.label ? h('strong', { text: `${x.label}　` }) : null, historyText(x)), compactButtons(x), x.line ? clear(x.line, _('Clear {{line}}', { line: x.label })) : null)),
    ),
    histories.some((x) => x.line)
      ? h('p', {
          class: 'hint',
          text: _("Compact now: without waiting for the threshold, write the turns before this line's latest stretch (a quarter of the threshold, at least 2 turns) into a handoff note now, replacing them in the history (the original text stays in the log on the Chat page). It uses this line's own model, takes a minute or two and tens of thousands of tokens, and cannot run while this line is in the middle of a turn. Trial write: writes the same way but only shows it to you; nothing is saved and the history stays as it is."),
        })
      : null,
    histories.map((x) => (x.line ? compactResultBox(x.line, x.label) : null)),
  )
  const u = o.usage.today
  const limit = o.usage.dailyTokenLimit
  const usageCard = h(
    'div',
    { class: 'card' },
    h('h2', { text: _('Usage today') }),
    kv([
      [_('Calls'), num(u.calls)],
      [_('Input tokens'), u.cacheReadTokens > 0 ? _('{{tokens}} ({{cached}} from cache)', { tokens: num(u.inputTokens), cached: num(u.cacheReadTokens) }) : num(u.inputTokens)],
      [_('Output tokens'), num(u.outputTokens)],
      [_('Daily limit'), limit > 0 ? `${num(u.inputTokens + u.outputTokens)} / ${num(limit)}` : _('No limit (set under “Limits”)')],
    ]),
  )
  const reminders = o.reminders ?? []
  const two = (state.status?.agents?.length ?? 0) > 1
  const remindersCard = h(
    'div',
    { class: 'card' },
    h('h2', { text: _('Reminders ({{count}})', { count: reminders.length }) }),
    h('p', {
      class: 'muted',
      text: two ? _('Alarms it set itself: when one is due, it wakes the line that set it, with the note it wrote at the time. They survive a brain restart.') : _('Alarms it set itself: when one is due, it is woken with the note it wrote at the time. They survive a brain restart.'),
    }),
    reminders.length === 0
      ? h('p', { class: 'muted', text: _('No reminders right now.') })
      : h(
          'ul',
          { class: 'plain' },
          reminders.map((r) =>
            h(
              'li',
              null,
              h('span', { class: 'muted', text: dateTime(r.dueAt) }),
              two ? h('span', { class: 'badge', title: r.line === 'work' ? _('Wakes the work line when due') : _('Wakes the talk line when due'), text: r.line === 'work' ? _('Set by the work line') : _('Set by the talk line') }) : null,
              h('span', { class: 'grow', text: r.note }),
              button(_('Remove'), { class: 'small danger' }, (btn) => {
                if (!confirm(_('Remove this reminder?\n{{note}}', { note: r.note }))) return
                act(btn, () => api('DELETE', '/reminders', { id: r.id }), _('Removed')).then(refresh)
              }),
            ),
          ),
        ),
  )
  put(el, h('div', { class: 'stack' }, historyCard, usageCard, remindersCard))
}

// ════════ 进出这一页 ════════

function show(tab) {
  current = tab
  // 头一次进这一块：数据到之前先写一句，不留白
  const target = root.querySelector(`[data-tab="${tab}"]`)
  if (target && target.childElementCount === 0) put(target, h('p', { class: 'muted loading', text: _('Loading…') }))
  for (const pane of root.querySelectorAll('[data-tab]')) pane.hidden = pane.dataset.tab !== tab
  for (const b of root.querySelectorAll('.subtabs button')) b.setAttribute('aria-selected', String(b.dataset.id === tab))
  if (tab === 'models') loadModels()
  else if (tab === 'player' || tab === 'limits') loadBot()
  else if (tab === 'game') loadGame()
  else if (tab === 'panel') renderPassword()
  else if (tab === 'records') renderRecords(true)
}

export function enter(el, sub) {
  root = el
  // 同一页里换一块也会再进来一次：先把上一次接的通知退掉
  for (const off of unsubscribe) off()
  unsubscribe = []
  if (el.childElementCount === 0) {
    el.append(
      h('h1', { class: 'page-title', text: _('Settings') }),
      subTabs(TABS, current, (id) => (location.hash = `#settings/${id}`)),
      ...TABS.map((t) => h('div', { 'data-tab': t.id, hidden: true })),
    )
  }
  show(TABS.some((t) => t.id === sub) ? sub : current)
  unsubscribe = [
    bus.on('overview', () => {
      if (current === 'records') renderRecords()
      // “游戏里的它”那张卡跟着在线状态变；表单不动
      if (current === 'player' && botData && !playerDirty) {
        const old = root.querySelector('[data-live]')
        if (old) old.replaceWith(liveCard())
      }
    }),
    bus.on('status', () => {
      // 线从一条变两条（或者反过来）时，模型那块的选项要跟着变
      if (current === 'models' && editingModels === null && !root.contains(document.activeElement?.closest?.('select') ?? null)) {
        const n = state.status?.agents?.length ?? 0
        if (n !== renderModels.lines) {
          renderModels.lines = n
          renderModels()
        }
      }
    }),
  ]
}

export function leave() {
  for (const off of unsubscribe) off()
  unsubscribe = []
}
