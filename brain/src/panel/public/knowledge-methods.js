// “知识 → 基地的做法”：这个基地怎么做东西的记录（GET/PUT/DELETE /api/methods）。主人在这里教它：
// 一类零件用哪种做法、什么当现成的不往下做、两种做法用料一样时用哪种、一样东西用哪条配方、
// 没有更具体的规矩时几种做法谁先谁后、哪台机器专门干什么。
// 它自己定过的也在这里，标着“它自己定的”。几种分开列；后端以后再加的种类，这里认不得也照样列出来（用后端给的那一行）。
// 写错的（做法名认不出、配方做不出那样东西）后端会拒，原话照实显示在表单下面。

import { _ } from './i18n.js'
import { act, api, badge, button, dateTime, empty, h, loadError, put, segmented, when } from './ui.js'

/** 矿辞前缀给人看的名字（GregTech 物品的中文名里去掉材料那一半）。 */
const PREFIX_NAMES = {
  ingot: _('Ingot'), ingotHot: _('Hot ingot'), plate: _('Plate'), plateDouble: _('Double plate'), plateTriple: _('Triple plate'), plateDense: _('Dense plate'), plateSuperdense: _('Superdense plate'),
  stick: _('Rod'), stickLong: _('Long rod'), screw: _('Screw'), bolt: _('Bolt'), ring: _('Ring'), round: _('Round'), rotor: _('Rotor'), gearGt: _('Gear'), gearGtSmall: _('Small gear'),
  spring: _('Spring'), springSmall: _('Small spring'), foil: _('Foil'), wireFine: _('Fine wire'), wireGt01: _('1x wire'), wireGt02: _('2x wire'), cableGt01: _('1x cable'),
  dust: _('Dust'), dustSmall: _('Small pile of dust'), dustTiny: _('Tiny pile of dust'), nugget: _('Nugget'), block: _('Storage block'), gem: _('Gem'), lens: _('Lens'), frameGt: _('Frame box'),
  pipeTiny: _('Tiny pipe'), pipeSmall: _('Small pipe'), pipeMedium: _('Pipe'), pipeLarge: _('Large pipe'), itemCasing: _('Casing'), turbineBlade: _('Turbine blade'),
}
const prefixLabel = (prefix) => PREFIX_NAMES[prefix] ?? prefix

/** Recipe page names as the recipe book has them, for the form's examples. They are game data, so they stay as written. */
const WAYS = { plateBender: '卷板机', lathe: '车床', shaped: '有序合成', assembler: '组装机' }
const WAY_EXAMPLES = [WAYS.plateBender, WAYS.lathe, WAYS.shaped]

/**
 * A translated phrase with elements in it: the text around each {{name}} goes in a muted span, and nodes[name] in its
 * place. Leave those placeholders out of the vars, so they reach here as written.
 */
function phrase(text, nodes) {
  return text.split(/\{\{(\w+)\}\}/).map((part, n) => (n % 2 === 1 ? nodes[part] : part ? h('span', { class: 'muted', text: part }) : null))
}

/** 认得的几种：标题、说明、怎么画、怎么改。 */
const KINDS = [
  { kind: 'part', title: _('A class of parts'), hint: _('By ore dictionary prefix: which method this class of parts uses and which material it comes from. An entry for one material takes priority over one for the whole class.') },
  { kind: 'ready', title: _('Taken ready-made'), hint: _('These are used as they are and not made from below: working out materials stops at them and does not expand their ingredients. It can be a class of parts (an ore dictionary prefix: ingot is every ingot), an ore dictionary name (ingotSteel), or one item.') },
  { kind: 'same', title: _('When two cost the same'), hint: _('Which method to use when two methods make the same thing from the same materials (tools do not count as materials). It can be limited to when the one used needs no tools.') },
  { kind: 'order', title: _('Overall order'), hint: _('Which methods come first when no more specific rule applies. There is only one of these.') },
  { kind: 'thing', title: _('Specific things'), hint: _('Which recipe to use for a thing. Recipe numbers change when the recipe book is re-exported, so it records what the recipe looks like and matches it back to the current number when it is used; ones that no longer match are marked stale.') },
  { kind: 'machine', title: _('Machine uses'), hint: _('What a machine is dedicated to, where its input and output chests are, and what about it to leave alone.') },
]
const KNOWN = new Set(KINDS.map((k) => k.kind))

/** 这一块的状态：后端给的、筛的条件、正在改哪一条（key；'new:<kind>' 是新加一条）、表单上的错。 */
const view = { data: null, who: '', query: '', editing: null, error: '' }
let el = null

export async function showMethods(pane) {
  el = pane
  await load()
}

async function load() {
  try {
    view.data = await api('GET', '/methods')
    render()
  } catch (e) {
    if (e.status !== 401) put(el, loadError(_('Could not load the base methods: {{message}}', { message: e.message }), load))
  }
}

/**
 * 这一条说的东西现在还找不找得到（配方册、物品表重新导出以后）：后端判断好了给 stale；
 * 没有配方册时后端不判断，这时看那一行里的英文说明（具体东西写 NO LONGER IN THE RECIPE BOOK，别的写 [NOT FOUND ANY MORE …]）。
 */
function staleOf(m) {
  if (typeof m.stale === 'boolean') return m.stale
  if (m.kind === 'thing' && m.recipeNow === null) return true
  return /NO LONGER IN THE RECIPE BOOK|\[NOT FOUND ANY MORE/.test(m.line ?? '')
}

/** 失效的那一条，找不到的是什么。 */
const STALE_WHAT = {
  thing: _('This recipe is no longer in the recipe book'),
  part: _('This method is no longer in the current recipe book'),
  same: _('One of the methods is no longer in the current recipe book'),
  order: _('Some of the methods are no longer in the current recipe book'),
  ready: _('It is no longer in the item table'),
}
const staleBadge = (m) => badge(_('Stale: {{what}}', { what: STALE_WHAT[m.kind] ?? _('It is no longer in the current data') }), 'bad')

/** 矿辞名拆成前缀和材料：ingotSteel → [ingot, Steel]。 */
function splitOre(ore) {
  const m = /^([a-z][a-zA-Z]*?)([A-Z0-9].*)$/.exec(ore)
  if (!m) return [ore, '']
  // 前缀表里最长的那个（plateDense 不是 plate + DenseSteel）
  const known = Object.keys(PREFIX_NAMES).filter((p) => ore.startsWith(p) && /[A-Z0-9]/.test(ore.charAt(p.length))).sort((a, b) => b.length - a.length)[0]
  return known ? [known, ore.slice(known.length)] : [m[1], m[2]]
}
/** 现在对回的编号（不知道时用记下那时的）。 */
const recipeRefOf = (m) => (typeof m.recipeNow === 'number' ? m.recipeNow : m.recipe?.ref)

const posText = (p) => (p ? `(${p.x}, ${p.y}, ${p.z})` : '')

// ── 画 ──

function render() {
  if (!el || !view.data) return
  const data = view.data
  if (!data.available) return put(el, empty(_('This brain has no base methods'), _('The backend does not provide this store.')))
  const all = data.entries ?? []
  const q = view.query.trim().toLowerCase()
  const shown = all.filter((m) => (!view.who || m.by === view.who) && (!q || textOf(m).toLowerCase().includes(q)))
  const stale = all.filter(staleOf)
  const who = segmented(
    [
      { value: '', label: _('All') },
      { value: 'owner', label: _('Set by you') },
      { value: 'self', label: _('Set by itself') },
    ],
    view.who,
    (v) => {
      view.who = v
      render()
    },
    _('Who set it'),
  )
  const search = h('input', { id: 'methods-q', type: 'search', value: view.query, placeholder: _('Search: methods, parts, things, coordinates, reasons…'), 'aria-label': _('Search the base methods') })
  search.addEventListener('input', () => {
    view.query = search.value
    const at = search.selectionStart
    render()
    const again = el.querySelector('#methods-q')
    again?.focus()
    again?.setSelectionRange(at, at)
  })
  const kinds = [...KINDS, ...[...new Set(all.map((m) => m.kind))].filter((k) => !KNOWN.has(k)).map((k) => ({ kind: k, title: k, hint: _('The panel does not know this kind yet: it is listed as the brain gives it and can only be removed.'), unknown: true }))]
  put(
    el,
    h('p', { class: 'muted', text: _('Records of how this base makes things: what you taught it and what it decided itself, {{n}} in all. It follows them when working out how much material a thing needs (what plates are made with, what is taken ready-made instead of being made, which recipe steel rods use, which machine is dedicated to what), and it also sees the relevant entry when looking up methods or machines. Entries added or changed here count as set by you, and the next use follows the new version.', { n: all.length }) }),
    stale.length > 0 ? h('div', { class: 'notice warn', role: 'note' }, h('strong', { text: stale.length === 1 ? _('1 entry no longer matches') : _('{{n}} entries no longer match', { n: stale.length }) }), h('span', { text: _(': the recipes, methods or items they mention cannot be found in the current recipe book or item table (most likely they were re-exported). When it uses one, it says plainly that the entry is stale; you can change them or remove them. They are the ones marked red below.') })) : null,
    h('div', { class: 'row filters' }, who.el, search),
    kinds.map((k) => section(k, shown.filter((m) => m.kind === k.kind), all.filter((m) => m.kind === k.kind).length)),
  )
}

/** 一条里能拿来搜的字。 */
function textOf(m) {
  return [m.line, m.why, m.prefix && prefixLabel(m.prefix), m.prefix, m.material, m.way, m.from && prefixLabel(m.from), m.name, m.thing, m.text, m.use, m.over, m.kind === 'ready' && m.match !== 'item' ? prefixLabel(splitOre(m.text)[0]) : '', m.recipe?.wayName, m.recipe?.text, m.does, m.keep, ...(m.ways ?? []), m.x !== undefined ? `${m.x},${m.y},${m.z}` : ''].filter(Boolean).join(' ')
}

function section(k, list, total) {
  const adding = view.editing === `new:${k.kind}`
  const canAdd = !k.unknown && !(k.kind === 'order' && total > 0)
  const addBtn = canAdd && !adding ? button(k.kind === 'order' ? _('Write one') : _('Add one'), { class: 'small' }, () => edit(`new:${k.kind}`)) : null
  return h(
    'section',
    { class: 'card methods', 'aria-label': k.title },
    h('div', { class: 'card-head' }, h('h2', null, k.title, h('span', { class: 'muted count-note', text: ` ${total}` })), addBtn),
    h('p', { class: 'hint', text: k.hint }),
    adding ? form(k.kind, null) : null,
    list.length === 0
      ? h('p', { class: 'muted', text: total === 0 ? (k.kind === 'order' ? _('Not set yet.') : _('None yet.')) : _('Filtered out.') })
      : h('ul', { class: 'mlist' }, list.map((m) => h('li', { class: `method${staleOf(m) ? ' stale' : ''}` }, view.editing === m.key ? form(k.kind, m) : entryView(m, k)))),
  )
}

async function edit(key) {
  const m = view.data?.entries?.find((x) => x.key === key)
  // 记的是一类东西（ore:plateSteel）的：在配方的产物里找名字对得上的那一样，表单里先填上它的 id
  if (m?.kind === 'thing' && /^(ore|any):/.test(m.thing) && !m.pickedItem) {
    const outs = (m.recipe?.out ?? []).map(([k]) => k)
    try {
      const names = (await api('GET', `/items/names?q=${encodeURIComponent(outs.join(','))}`)).names ?? {}
      m.pickedItem = outs.find((k) => names[k] === m.name) ?? outs[0]
    } catch {
      m.pickedItem = outs[0]
    }
  }
  view.editing = key
  view.error = ''
  render()
  el.querySelector('.method-form input, .method-form textarea')?.focus()
}

function entryView(m, k) {
  const views = { part: partView, ready: readyView, same: sameView, order: orderView, thing: thingView, machine: machineView }
  const main = views[m.kind]?.(m) ?? h('div', { class: 'm-main mono', text: m.line ?? m.key })
  const editBtn = k.unknown ? null : button(_('Change'), { class: 'small', disabled: view.editing !== null }, () => edit(m.key))
  const delBtn = button(_('Remove…'), { class: 'small danger', disabled: view.editing !== null }, async (btn) => {
    if (!confirm(_('Remove this entry from the base methods?\n{{summary}}', { summary: summaryOf(m) }))) return
    const res = await act(btn, () => api('DELETE', '/methods', { key: m.key }), _('Removed'))
    if (res) load()
  })
  return [
    main,
    h(
      'div',
      { class: 'm-meta' },
      m.by === 'owner' ? badge(_('Set by you'), 'ok') : h('span', { class: 'badge self', text: _('Set by itself') }),
      h('span', { class: 'muted', title: dateTime(m.at), text: m.at ? when(m.at) : '' }),
      m.why ? h('span', { class: 'm-why' }, h('span', { class: 'muted', text: _('Reason: ') }), m.why) : h('span', { class: 'faint', text: _('No reason given') }),
    ),
    h('div', { class: 'm-actions' }, editBtn, delBtn),
  ]
}

function partView(m) {
  return h(
    'div',
    { class: 'm-main' },
    h('strong', { text: prefixLabel(m.prefix) }),
    h('span', { class: 'mono faint', text: ` ${m.prefix}` }),
    m.material ? phrase(_(', only for {{material}}'), { material: h('span', { class: 'mono', text: m.material }) }) : h('span', { class: 'muted', text: _(' (all materials)') }),
    h('span', { class: 'arrow', text: ' ← ' }),
    h('span', { class: 'm-way', text: m.way }),
    m.from ? phrase(_(', from {{from}}{{prefix}}'), { from: h('strong', { text: prefixLabel(m.from) }), prefix: h('span', { class: 'mono faint', text: ` ${m.from}` }) }) : null,
    staleOf(m) ? [' ', staleBadge(m)] : null,
  )
}

function orderView(m) {
  return h('div', { class: 'm-main m-order' }, m.ways.map((w, n) => [n > 0 ? h('span', { class: 'faint', text: ' › ' }) : null, h('span', { class: 'm-way', text: w })]), staleOf(m) ? staleBadge(m) : null)
}

/** 当现成的：一类零件（前缀）、一个矿辞名、一样物品。 */
function readyView(m) {
  let what
  if (m.match === 'prefix') what = [h('strong', { text: `${prefixLabel(m.text)}` }), h('span', { class: 'mono faint', text: ` ${m.text}` }), h('span', { class: 'muted', text: _(' (the whole class)') })]
  else if (m.match === 'ore') {
    const [prefix, material] = splitOre(m.text)
    what = [h('strong', { class: 'mono', text: m.text }), h('span', { class: 'muted', text: material ? _(' ({{part}}, material {{material}}; an ore dictionary name)', { part: prefixLabel(prefix), material }) : _(' ({{part}}; an ore dictionary name)', { part: prefixLabel(prefix) }) })]
  } else what = [h('strong', { text: m.name ?? m.text }), h('span', { class: 'mono faint', text: ` ${m.text}${m.meta !== undefined ? `/${m.meta}` : _(' (any meta)')}` })]
  return h('div', { class: 'm-main' }, what, h('span', { class: 'arrow', text: ' → ' }), h('span', { class: 'm-ready', text: _('taken ready-made, not made from its ingredients') }), staleOf(m) ? [' ', staleBadge(m)] : null)
}

/** 同料时用哪种：用 use，不用 over。 */
function sameView(m) {
  return h(
    'div',
    { class: 'm-main' },
    phrase(_('With the same materials, use {{use}}, not {{over}}'), { use: h('span', { class: 'm-way', text: m.use }), over: h('span', { class: 'm-way over', text: m.over }) }),
    m.noTools ? h('span', { class: 'chip', title: _('When the {{way}} recipe needs tools (hammers, files and the like), this does not count and the other rules apply', { way: m.use }), text: _('Only when {{way}} needs no tools', { way: m.use }) }) : null,
    staleOf(m) ? [' ', staleBadge(m)] : null,
  )
}

function thingView(m) {
  const stale = staleOf(m)
  const r = m.recipe ?? {}
  return h(
    'div',
    { class: 'm-main' },
    h('strong', { text: m.name || m.thing }),
    h('span', { class: 'mono faint', title: _('How this thing is written in the record'), text: ` ${m.thing}` }),
    h('span', { class: 'arrow', text: ' ← ' }),
    h('span', { class: 'm-way', text: r.wayName ?? r.way }),
    stale ? staleBadge(m) : h('span', { class: 'mono muted', title: typeof m.recipeNow === 'number' && m.recipeNow !== r.ref ? _('It was #{{ref}} when recorded', { ref: r.ref }) : _('Recipe number'), text: ` #${recipeRefOf(m)}` }),
    h('div', { class: 'm-recipe' }, stale ? h('span', { class: 'muted', text: _('When recorded it was #{{ref}}: ', { ref: r.ref }) }) : null, r.text),
  )
}

function machineView(m) {
  const rows = [
    m.feed ? [_('Fed from'), posText(m.feed)] : null,
    m.collect ? [_('Collected into'), posText(m.collect)] : null,
    m.keep ? [_('Leave alone'), m.keep] : null,
  ].filter(Boolean)
  return h(
    'div',
    { class: 'm-main' },
    h('strong', { text: m.name ?? _('Machine') }),
    h('span', { class: 'mono muted', text: ` ${posText(m)}${m.dim !== undefined && m.dim !== 0 ? ` ${_('dimension {{dim}}', { dim: m.dim })}` : ''}` }),
    h('div', { class: 'm-does', text: m.does }),
    rows.length > 0 ? h('div', { class: 'm-sub' }, rows.map(([k, v]) => h('span', null, h('span', { class: 'muted', text: `${k} ` }), v))) : null,
  )
}

/** 删之前问的那一句里写的。 */
function summaryOf(m) {
  if (m.kind === 'part') return m.material ? _('{{part}} ({{material}}) ← {{way}}', { part: prefixLabel(m.prefix), material: m.material, way: m.way }) : `${prefixLabel(m.prefix)} ← ${m.way}`
  if (m.kind === 'ready') return _('{{what}} taken ready-made', { what: m.match === 'item' ? (m.name ?? m.text) : m.text })
  if (m.kind === 'same') return m.noTools ? _('Same materials: use {{use}}, not {{over}} (only when {{use}} needs no tools)', { use: m.use, over: m.over }) : _('Same materials: use {{use}}, not {{over}}', { use: m.use, over: m.over })
  if (m.kind === 'order') return m.ways.join(' › ')
  if (m.kind === 'thing') return `${m.name} ← ${m.recipe?.wayName ?? ''} ${m.recipe?.text ?? ''}`
  if (m.kind === 'machine') return _('{{machine}} {{pos}}: {{does}}', { machine: m.name ?? _('Machine'), pos: posText(m), does: m.does })
  return m.line ?? m.key
}

// ── 改一条、加一条 ──

const input = (id, value, attrs = {}) => h('input', { id, type: 'text', value: value ?? '', autocomplete: 'off', spellcheck: false, ...attrs })
const fieldOf = (label, control, hint, wide) => h('div', { class: wide ? 'field-wide' : 'field' }, h('label', { for: control.id, text: label }), control, hint ? h('p', { class: 'hint', text: hint }) : null)

/** "x y z" 或 "x, y, z" → {x,y,z}；空的是 undefined；写错是 null。 */
function parsePos(text) {
  const t = text.trim()
  if (!t) return undefined
  const nums = t.replace(/[()（）]/g, '').split(/[\s,，]+/).filter(Boolean).map(Number)
  return nums.length === 3 && nums.every(Number.isInteger) ? { x: nums[0], y: nums[1], z: nums[2] } : null
}

function form(kind, m) {
  const isNew = m === null
  const why = h('textarea', { id: 'mf-why', rows: 2, maxLength: 200, value: m?.why ?? '', placeholder: _('Why it is set this way (one sentence; it can see this)') })
  let fields
  let body
  if (kind === 'part') {
    const prefix = input('mf-prefix', m?.prefix, { required: true, placeholder: 'plate' })
    const material = input('mf-material', m?.material, { placeholder: _('Empty = all materials') })
    const way = input('mf-way', m?.way, { required: true, placeholder: WAYS.plateBender })
    const from = input('mf-from', m?.from, { placeholder: 'ingot' })
    const named = h('span', { class: 'muted' })
    const paint = () => (named.textContent = prefix.value.trim() ? `= ${prefixLabel(prefix.value.trim())}` : '')
    prefix.addEventListener('input', paint)
    paint()
    fields = [
      h('div', { class: 'field' }, h('label', { for: 'mf-prefix' }, `${_('Which class of parts (ore dictionary prefix)')} `, named), prefix, h('p', { class: 'hint', text: _('The part of an ore dictionary name before the material: the plate in plateSteel, stick, screw, wireGt01.') })),
      fieldOf(_('Only for which material'), material, _('The second half of the ore dictionary name, such as Steel. Leave it empty for the whole class.')),
      fieldOf(_('Which method'), way, _('The recipe page name, as in NEI: {{examples}}…', { examples: WAY_EXAMPLES.join(_(', ')) })),
      fieldOf(_('From which material'), from, _('Another ore dictionary prefix, such as ingot. Leave it empty to use the first recipe this method lists.')),
    ]
    body = () => ({ part: prefix.value.trim(), way: way.value.trim(), ...(material.value.trim() ? { material: material.value.trim() } : {}), ...(from.value.trim() ? { from: from.value.trim() } : {}) })
  } else if (kind === 'ready') {
    const text = input('mf-ready', m ? `${m.text}${m.meta !== undefined ? `/${m.meta}` : ''}` : '', { required: true, placeholder: _('ingot, ingotSteel or minecraft:stone/0') })
    fields = [fieldOf(_('What to take ready-made'), text, _('An ore dictionary prefix (ingot: every ingot), an ore dictionary name (ingotSteel: steel ingot) or an item id (minecraft:stone/0; without /meta it means any meta). Click a slot in the inventory to see its id.'), true)]
    body = () => ({ ready: text.value.trim() })
  } else if (kind === 'same') {
    const use = input('mf-use', m?.use, { required: true, placeholder: WAYS.shaped })
    const over = input('mf-over', m?.over, { required: true, placeholder: WAYS.assembler })
    const noTools = h('input', { id: 'mf-notools', type: 'checkbox', checked: m?.noTools === true })
    const label = h('span')
    const paint = () => (label.textContent = ` ${_('Only when the recipe for {{way}} needs no tools', { way: use.value.trim() || _('the one used') })}`)
    use.addEventListener('input', paint)
    paint()
    fields = [
      fieldOf(_('Use this one'), use, _('The recipe page name, as in NEI.')),
      fieldOf(_('Instead of this one'), over, _('The name of the other method.')),
      h('div', { class: 'field-wide' }, h('label', { class: 'check' }, noTools, label), h('p', { class: 'hint', text: _('Tools are things like hammers, files and wrenches that are not used up. When this is checked, the entry does not count when the one used needs tools.') })),
    ]
    body = () => ({ use: use.value.trim(), over: over.value.trim(), ...(noTools.checked ? { noTools: true } : {}) })
  } else if (kind === 'order') {
    const ways = h('textarea', { id: 'mf-ways', rows: 4, required: true, value: (m?.ways ?? []).join('\n'), placeholder: WAY_EXAMPLES.join('\n') })
    fields = [fieldOf(_('Methods, first choice first'), ways, _('One per line, by recipe page name.'), true)]
    body = () => ({ order: ways.value.split(/[\n›>]+/).map((w) => w.trim()).filter(Boolean) })
  } else if (kind === 'thing') {
    // 记录里的东西可能是一类（ore:plateSteel）：改的时候拿配方的第一样产物当它
    const [id0, meta0] = thingItem(m)
    const isFluid = m?.thing?.startsWith('fluid:')
    const what = h('select', { id: 'mf-what' }, h('option', { value: 'item', text: _('Item'), selected: !isFluid }), h('option', { value: 'fluid', text: _('Fluid'), selected: isFluid }))
    const id = input('mf-id', isFluid ? '' : id0, { placeholder: 'gregtech:gt.metaitem.01' })
    const meta = h('input', { id: 'mf-meta', type: 'number', min: 0, value: isFluid ? '' : (meta0 ?? ''), placeholder: '0' })
    const fluid = input('mf-fluid', isFluid ? m.thing.slice(6) : '', { placeholder: 'molten.steel' })
    const recipe = h('input', { id: 'mf-recipe', type: 'number', min: 0, required: true, value: m && !staleOf(m) ? (recipeRefOf(m) ?? '') : '', placeholder: _('Recipe number') })
    const itemBox = h('div', { class: 'fields' }, fieldOf(_('Item id'), id, _('Click that slot in the inventory to see its id.')), fieldOf(_('Damage value (meta)'), meta, _('Empty means 0.')))
    const fluidBox = fieldOf(_('Fluid'), fluid, _('The fluid registry name (the one in brackets), or its name.'))
    const swap = () => {
      itemBox.hidden = what.value !== 'item'
      fluidBox.hidden = what.value !== 'fluid'
    }
    what.addEventListener('change', swap)
    swap()
    fields = [
      fieldOf(_('Item or fluid'), what),
      h('div', { class: 'field-wide' }, itemBox, fluidBox),
      fieldOf(_('Which recipe (number)'), recipe, m && staleOf(m) ? _('The old one (#{{ref}}) can no longer be found: {{recipe}}. Use the current number.', { ref: m.recipe.ref, recipe: m.recipe.text }) : _('The #number before each recipe when it looks up methods (as find_recipes gives it). Numbers change when the recipe book is re-exported; what is recorded is what the recipe looks like.')),
    ]
    body = () => (what.value === 'fluid' ? { fluid: fluid.value.trim(), recipe: Number(recipe.value) } : { id: id.value.trim(), ...(meta.value !== '' ? { meta: Number(meta.value) } : {}), recipe: Number(recipe.value) })
  } else {
    const at = input('mf-at', m ? `${m.x} ${m.y} ${m.z}` : '', { required: true, placeholder: '-510 70 84' })
    const does = input('mf-does', m?.does, { required: true, maxLength: 300, placeholder: _('Only makes steel plates') })
    const feed = input('mf-feed', m?.feed ? `${m.feed.x} ${m.feed.y} ${m.feed.z}` : '', { placeholder: _('Input chest') })
    const collect = input('mf-collect', m?.collect ? `${m.collect.x} ${m.collect.y} ${m.collect.z}` : '', { placeholder: _('Output chest') })
    const keep = input('mf-keep', m?.keep, { maxLength: 300, placeholder: _('Do not remove the covers on the sides') })
    fields = [
      fieldOf(_('Where the machine is (x y z)'), at),
      fieldOf(_('What it is dedicated to'), does, undefined),
      fieldOf(_('Input container (x y z)'), feed, _('Optional.')),
      fieldOf(_('Output container (x y z)'), collect, _('Optional.')),
      fieldOf(_('What about it to leave alone'), keep, _('Optional.'), true),
    ]
    body = () => {
      const machine = parsePos(at.value)
      const f = parsePos(feed.value)
      const c = parsePos(collect.value)
      if (!machine || f === null || c === null) throw new Error(_('Write coordinates as three integers, for example -510 70 84'))
      return { machine, does: does.value.trim(), ...(f ? { feed: f } : {}), ...(c ? { collect: c } : {}), ...(keep.value.trim() ? { keep: keep.value.trim() } : {}) }
    }
  }
  const save = h('button', { type: 'submit', class: 'primary', text: isNew ? _('Record it') : _('Save') })
  const cancel = button(_('Cancel'), {}, () => {
    view.editing = null
    view.error = ''
    render()
  })
  const error = h('p', { class: 'error', role: 'alert', hidden: !view.error, text: view.error })
  const f = h('form', { class: 'method-form' }, h('div', { class: 'fields' }, fields, fieldOf(_('Why'), why, m && m.by === 'self' ? _('It set this entry itself; once you save it, it counts as set by you.') : '', true)), error, h('div', { class: 'row' }, save, cancel))
  f.addEventListener('submit', async (ev) => {
    ev.preventDefault()
    let payload
    try {
      payload = { ...body(), why: why.value.trim() }
    } catch (e) {
      error.textContent = e.message
      error.hidden = false
      return
    }
    save.disabled = true
    try {
      const res = await api('PUT', '/methods', payload)
      // 改了它的键（换了前缀、材料、坐标、东西）：新的记下了，旧的那条删掉
      if (m && res.entry?.key && res.entry.key !== m.key) await api('DELETE', '/methods', { key: m.key })
      view.editing = null
      view.error = ''
      await load()
    } catch (e) {
      if (e.status === 401) return
      // 后端的原话（和它用工具时看到的是同一句，英文）
      view.error = _('Could not record it: {{message}}', { message: e.message })
      error.textContent = view.error
      error.hidden = false
    } finally {
      save.disabled = false
    }
  })
  return f
}

/** 一条“具体的东西”记的是哪样物品：键是 id/meta 的就是它；是一类（ore:…）的，拿配方的第一样产物。 */
function thingItem(m) {
  if (!m?.thing) return ['', '']
  const key = m.thing.startsWith('ore:') || m.thing.startsWith('any:') ? (m.pickedItem ?? m.recipe?.out?.[0]?.[0] ?? '') : m.thing
  const cut = key.lastIndexOf('/')
  return cut > 0 ? [key.slice(0, cut), key.slice(cut + 1)] : [key, '']
}
