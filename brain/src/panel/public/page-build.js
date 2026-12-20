// “建造”页：盖东西用的资料。
//   草稿         它自己写程序设计出来的建筑，还只在大脑这边；看过觉得行再发布成游戏里的图纸
//   图纸         游戏服务器上的 .schematic 文件（要连着游戏）：查看、上传、删除、看要用的材料
//   图片         你传给它做像素画、当参考的图
//   多方块结构   一台多方块机器每个等级怎么搭（游戏里那个“投影”）
// 草稿和图纸用同一个查看器：能拖着转的三维预览（viewer3d.js）和大脑画的四种简图（它自己用 view_draft 看到的就是那种）。
// 多方块结构也有三维预览。

import { _ } from './i18n.js'
import { act, api, badge, button, empty, field, fileSize, fileToBase64, h, loadError, num, put, subTabs, toast, when } from './ui.js'
import { createViewer } from './viewer3d.js'

const TABS = [
  { id: 'drafts', label: _('Drafts') },
  { id: 'blueprints', label: _('Schematics') },
  { id: 'images', label: _('Images') },
  { id: 'structures', label: _('Multiblock structures') },
]

let root = null
let current = 'drafts'

const pane = (id) => root?.querySelector(`[data-tab="${id}"]`)
const sizeText = (s) => (s ? `${s.x}×${s.y}×${s.z}` : '')
const rgb = (c, shade = 1) => `rgb(${Math.round(c[0] * shade)}, ${Math.round(c[1] * shade)}, ${Math.round(c[2] * shade)})`
/** How many kinds of block: “1 kind”, “12 kinds”. */
const kindsText = (n) => (n === 1 ? _('1 kind') : _('{{n}} kinds', { n }))

/**
 * A translated phrase with elements in it: the text around each {{name}} goes in a muted span, and nodes[name] in its
 * place. Leave those placeholders out of the vars, so they reach here as written.
 */
function phrase(text, nodes) {
  return text.split(/\{\{(\w+)\}\}/).map((part, n) => (n % 2 === 1 ? nodes[part] : part ? h('span', { class: 'muted', text: part }) : null))
}

// ════════ 查看器：草稿和图纸共用 ════════

/**
 * 正在看的那一张：kind 是 draft（大脑这边的草稿）或 blueprint（游戏服务器上的图纸）；data 是服务器给的内容；
 * 现在怎么看（哪种图、站在哪个角或哪一面、第几层），三维预览的数据取过就留着。同时只看一张。
 */
let viewing = null
/** 三维预览（同时只有一个）。换一种看法、换一张、收起时关掉，把 WebGL 画布还回去。 */
let viewer3d = null

function closeViewer3d() {
  viewer3d?.destroy()
  viewer3d = null
}

/** 草稿的图的地址。图是大脑画的，和它（模型）用 view_draft 要到的是同一种；带上存盘时间，草稿重存以后图跟着换。 */
function draftPictureUrl(draft, params) {
  const q = new URLSearchParams({ name: draft.name, t: String(draft.savedAt ?? 0), ...params })
  return `/api/drafts/picture?${q}`
}

/** 看的是图纸的哪一块（图纸里的位置，从 0 数）：查看时服务器给的 box，之后的图、三维数据都照它要。 */
const boxParams = (box) => (box ? { x1: box.x1, x2: box.x2, y1: box.y1, y2: box.y2, z1: box.z1, z2: box.z2 } : {})

/** 图纸的图的地址：和草稿的同一种图（它用 view_draft 加 blueprint 看到的也是这种），带着这一份的版本号。 */
function blueprintPictureUrl(data, params) {
  const q = new URLSearchParams({ name: data.name, ...(data.version ? { v: data.version } : {}), ...boxParams(data.box), ...params })
  return `/api/blueprints/picture?${q}`
}

/** 两种东西在查看器里不一样的地方。 */
const KINDS = {
  draft: {
    box: '#draft-viewer',
    title: (d) => _('Draft: {{name}}', { name: d.name }),
    picture: draftPictureUrl,
    model: (d) => `/drafts/model?name=${encodeURIComponent(d.name)}`,
    layers: (d) => [0, d.size.y - 1],
  },
  blueprint: {
    box: '#bp-viewer',
    title: (d) => _('Schematic: {{name}}', { name: d.name }),
    picture: blueprintPictureUrl,
    model: (d) => `/blueprints/model?${new URLSearchParams({ name: d.name, v: d.version ?? '', ...boxParams(d.box) })}`,
    layers: (d) => [d.box?.y1 ?? 0, d.box?.y2 ?? d.size.y - 1],
  },
}

function startViewing(kind, data) {
  closeViewer3d()
  // 另一边开着的查看器收起来（同时只看一张）
  if (viewing && viewing.kind !== kind) root?.querySelector(KINDS[viewing.kind].box)?.replaceChildren()
  const keep = viewing?.kind === kind && viewing.data.name === data.name ? viewing : null
  viewing = { kind, data, view: keep?.view ?? '3d', corner: keep?.corner ?? 0, side: keep?.side ?? 'south', layer: keep?.layer ?? KINDS[kind].layers(data)[0], model: null }
  renderViewer()
  root.querySelector(KINDS[kind].box)?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
}

async function openDraft(name) {
  startViewing('draft', await api('GET', `/drafts/view?name=${encodeURIComponent(name)}`))
}

/** 打开一张图纸：大脑这时去游戏里读它（大的分几次读）。part：要看的那一块的起点（太大、一次看不完的图纸）。 */
async function openBlueprint(name, part = {}) {
  startViewing('blueprint', await api('GET', `/blueprints/view?${new URLSearchParams({ name, ...part })}`))
}

/** 图纸读不出来时的话：没连上游戏要说清楚。 */
function blueprintProblem(e) {
  return e.status === 503 ? _('Not connected to the game; schematics are stored on the game server, so it cannot be read now. ({{message}})', { message: e.message }) : e.status === 404 ? _('This version of the brain cannot read the cells of a schematic yet.') : _('Could not read this schematic: {{message}}', { message: e.message })
}

/** 点了“查看”读不出来：原因留在查看器的位置上（不是一闪而过的提示），可以重试。 */
async function tryOpenBlueprint(name, btn, part = {}) {
  if (btn) btn.disabled = true
  try {
    await openBlueprint(name, part)
  } catch (e) {
    if (e.status === 401) return
    closeViewer3d()
    if (viewing?.kind === 'blueprint') viewing = null
    const box = root?.querySelector('#bp-viewer')
    if (box) {
      put(box, h('div', { class: 'card' }, h('h2', { text: _('Schematic: {{name}}', { name }) }), loadError(blueprintProblem(e), (retry) => tryOpenBlueprint(name, retry, part))))
      box.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
    } else {
      toast(blueprintProblem(e), true)
    }
  } finally {
    if (btn) btn.disabled = false
  }
}

const VIEWS = { '3d': _('3D (drag to rotate)'), iso: _('Isometric'), top: _('Top view'), side: _('Elevation'), layer: _('Layer by layer') }
const ISO_CORNERS = [
  { from: 'southeast', label: _('From the southeast corner: the south side is on the left, the east side on the right') },
  { from: 'southwest', label: _('From the southwest corner: the west side is on the left, the south side on the right') },
  { from: 'northwest', label: _('From the northwest corner: the north side is on the left, the west side on the right') },
  { from: 'northeast', label: _('From the northeast corner: the east side is on the left, the north side on the right') },
]
const SIDE_VIEWS = { south: _('From the south (facing north)'), west: _('From the west (facing east)'), north: _('From the north (facing south)'), east: _('From the east (facing west)') }

function swatch(color, title = '') {
  const dot = h('span', { class: 'swatch-dot', title })
  dot.style.backgroundColor = rgb(color)
  return dot
}

/** 一张太大、一次只看得了一块的图纸：写明看的是哪一块，能换一块。 */
function partChooser(data) {
  const { box, size, maxSide } = data
  const start = (axis) => h('input', { type: 'number', min: 0, max: size[axis] - 1, step: 1, value: box[`${axis}1`], 'aria-label': _('First {{axis}} cell', { axis }), class: 'narrow' })
  const x = start('x')
  const z = start('z')
  const go = button(_('View this part'), { class: 'small' }, (btn) => tryOpenBlueprint(data.name, btn, { x1: String(Math.max(0, Number(x.value) || 0)), z1: String(Math.max(0, Number(z.value) || 0)) }))
  return h(
    'div',
    { class: 'notice' },
    h('p', { text: _('This schematic is {{x}} cells east–west and {{z}} cells north–south, and at most {{maxSide}} per side can be viewed at once. This is the part x {{x1}}–{{x2}}, y {{y1}}–{{y2}}, z {{z1}}–{{z2}} (counted from 0 at the lowest corner of the schematic). The blocks and counts below are for this part only.', { x: size.x, z: size.z, maxSide, x1: box.x1, x2: box.x2, y1: box.y1, y2: box.y2, z1: box.z1, z2: box.z2 }) }),
    h('div', { class: 'row' }, phrase(_('Another part: from x {{x}}, z {{z}}, {{maxSide}} cells east and south', { maxSide }), { x, z }), go),
  )
}

/** Blocks it leaves for people to place: how many kinds, and why. */
function byHandHint(n) {
  if (n === 0) return null
  return h('p', { class: 'hint', text: n === 1 ? _('It leaves 1 kind of block for people to place (blocks with contents or a facing: chests, stairs, machines and the like). Hover over it to see why.') : _('It leaves {{n}} kinds of block for people to place (blocks with contents or a facing: chests, stairs, machines and the like). Hover over them to see why.', { n }) })
}

function renderViewer() {
  const v0 = viewing
  if (!v0) return
  const kind = KINDS[v0.kind]
  const box = root?.querySelector(kind.box)
  if (!box) return
  const { data } = v0
  const size = data.size
  const [lowest, highest] = kind.layers(data)
  v0.layer = Math.max(lowest, Math.min(highest, v0.layer))

  const materials = [...data.kinds].sort((a, b) => b.count - a.count)
  const unknown = materials.filter((k) => !k.colorKnown).length
  const byHand = materials.filter((k) => k.byHand)

  closeViewer3d()
  const stage3d = h('div')
  // 图是大脑画的：换一种看法就是换一个地址
  const picture = h('img', { class: 'draft-picture', alt: _('Picture of {{title}}', { title: kind.title(data) }), hidden: v0.view === '3d' })
  const failed = h('p', { class: 'error', hidden: true })
  picture.addEventListener('error', async () => {
    // 图没出来：问一下原因（没连上游戏、图纸没了……），照实写出来
    failed.hidden = false
    failed.textContent = _('This picture could not be drawn; try another view or reload the page.')
    try {
      const res = await fetch(picture.src, { credentials: 'same-origin' })
      const why = (await res.json().catch(() => null))?.error?.message
      if (why) failed.textContent = _('This picture could not be drawn: {{reason}}', { reason: why })
    } catch {
      /* 连不上大脑：上面那句就够了 */
    }
  })
  picture.addEventListener('load', () => (failed.hidden = true))
  const controls = h('div', { class: 'row' })
  const show = async () => {
    const v = viewing
    if (v !== v0) return
    if (v.view === '3d') {
      // 方块数据取一次就够了，换别的看法再回来不用重取
      try {
        v.model ??= await api('GET', kind.model(data))
      } catch (e) {
        put(stage3d, h('p', { class: 'error', text: _('Could not load the 3D preview data: {{message}}', { message: v.kind === 'blueprint' ? blueprintProblem(e) : e.message }) }))
        return
      }
      if (viewing !== v || v.view !== '3d' || !stage3d.isConnected) return
      viewer3d = createViewer(stage3d, v.model, _)
      return
    }
    const params = { view: v.view }
    if (v.view === 'iso') params.from = ISO_CORNERS[v.corner].from
    if (v.view === 'side') params.from = v.side
    if (v.view === 'layer') params.layer = v.layer
    picture.src = kind.picture(data, params)
  }
  const viewSelect = h('select', { 'aria-label': _('How to view') }, Object.entries(VIEWS).map(([key, label]) => h('option', { value: key, text: label, selected: key === v0.view })))
  viewSelect.addEventListener('change', () => {
    v0.view = viewSelect.value
    renderViewer()
  })
  controls.append(viewSelect)
  if (v0.view === '3d') {
    controls.append(h('span', { class: 'muted', text: _('Uses the game textures (for blocks that have them). The other views are sketches the brain draws, which is what it sees itself.') }))
  } else if (v0.view === 'iso') {
    const facing = h('span', { class: 'muted', text: ISO_CORNERS[v0.corner].label })
    controls.append(
      button(_('Rotate'), { class: 'small' }, () => {
        v0.corner = (v0.corner + 1) % ISO_CORNERS.length
        facing.textContent = ISO_CORNERS[v0.corner].label
        show()
      }),
      facing,
    )
  } else if (v0.view === 'side') {
    const sideSelect = h('select', { 'aria-label': _('Which side to view from') }, Object.entries(SIDE_VIEWS).map(([key, label]) => h('option', { value: key, text: label, selected: key === v0.side })))
    sideSelect.addEventListener('change', () => {
      v0.side = sideSelect.value
      show()
    })
    controls.append(sideSelect, h('span', { class: 'muted', text: _('Farther parts are darker.') }))
  } else if (v0.view === 'layer') {
    const where = h('span', { class: 'muted' })
    const slider = h('input', { type: 'range', min: lowest, max: highest, step: 1, value: v0.layer, 'aria-label': _('Which layer to view') })
    const label = () =>
      (where.textContent =
        lowest > 0
          ? _('Layer {{layer}} of {{layers}} (counting from the bottom; y={{y}} in the schematic). North is up, south down, west left, east right.', { layer: v0.layer - lowest + 1, layers: highest - lowest + 1, y: v0.layer })
          : _('Layer {{layer}} of {{layers}} (counting from the bottom). North is up, south down, west left, east right.', { layer: v0.layer - lowest + 1, layers: highest - lowest + 1 }))
    // 拖的时候只改字，松手才换图（一层一张图）
    slider.addEventListener('input', () => {
      v0.layer = Number(slider.value)
      label()
    })
    slider.addEventListener('change', show)
    label()
    controls.append(slider, where)
  } else {
    controls.append(h('span', { class: 'muted', text: _('From straight above: north is up, south down, west left, east right; higher places are brighter.') }))
  }
  const closeBtn = button(_('Close'), { class: 'small quiet' }, () => {
    closeViewer3d()
    viewing = null
    put(box)
    // 列表里“正在看”的那一行不再高亮
    for (const li of root.querySelectorAll('li.current')) li.classList.remove('current')
  })
  const facts =
    data.blocks === 1
      ? _('{{x}} east–west × {{y}} high × {{z}} north–south, 1 block', { x: size.x, y: size.y, z: size.z })
      : _('{{x}} east–west × {{y}} high × {{z}} north–south, {{n}} blocks', { x: size.x, y: size.y, z: size.z, n: num(data.blocks) })
  const onServer = _('{{facts}}, {{kinds}}. On the game server; read from the game when opened.', { facts, kinds: kindsText((data.materials ?? data.kinds).length) })
  const about =
    v0.kind === 'draft'
      ? _('{{facts}}, {{kinds}}. Saved {{when}}.', { facts, kinds: kindsText(data.kinds.length), when: when(data.savedAt) })
      : data.reads > 1
        ? _('{{about}} The whole schematic is {{cells}} cells; the game gives at most {{readMax}} at a time, so it was read in {{reads}} passes.', { about: onServer, cells: num(data.cells), readMax: num(data.readMax), reads: data.reads })
        : onServer
  put(
    box,
    h(
      'div',
      { class: 'card' },
      h('div', { class: 'row' }, h('h2', { class: 'fill', text: kind.title(data) }), v0.kind === 'blueprint' ? button(_('Read again'), { class: 'small quiet', title: _('Read it again when the schematic has changed in the game') }, (btn) => tryOpenBlueprint(data.name, btn, data.part ? { x1: String(data.box.x1), z1: String(data.box.z1) } : {})) : null, closeBtn),
      h('p', { class: 'muted', text: about }),
      data.part ? partChooser(data) : null,
      controls,
      stage3d,
      picture,
      failed,
      v0.view === '3d' ? null : h('p', { class: 'hint', text: _('This is a sketch drawn by block color, not how it looks in the game: no textures, and stairs, fences and the like are just drawn smaller. It sees this kind of picture too (when its model can see images).') }),
      h('h4', { text: data.part ? _('Blocks in this part') : _('Materials needed') }),
      h(
        'div',
        { class: 'items' },
        materials.map((k) =>
          h(
            'span',
            { class: `item${k.byHand ? ' by-hand' : ''}`, title: k.byHand ? _('{{block}}\nIt does not place this; left for people: {{reason}}', { block: k.key, reason: k.byHand }) : k.key },
            swatch(k.color, k.colorKnown ? '' : _('This block is not in the color table; the color only tells it apart')),
            ` ${k.name ?? k.key} × ${num(k.count)}`,
            k.byHand ? h('span', { class: 'warn', text: ` ${_('Place by hand')}` }) : null,
          ),
        ),
      ),
      byHandHint(byHand.length),
      unknown > 0 ? h('p', { class: 'hint', text: unknown === 1 ? _('1 kind of block is not in the color table; its color in the picture only tells it apart and is not its real color.') : _('{{n}} kinds of block are not in the color table; the colors given to them in the picture only tell them apart and are not their real colors.', { n: unknown }) }) : null,
      data.program ? h('details', { class: 'fold' }, h('summary', { text: _('The program that generated it') }), h('pre', { class: 'code', text: data.program })) : null,
    ),
  )
  // 放进页面以后再画：三维预览要量画布的大小
  show()
}

// ════════ 草稿（它自己设计的，还没发到游戏里）════════

async function loadDrafts() {
  try {
    renderDrafts(await api('GET', '/drafts'))
  } catch (e) {
    if (e.status !== 401) put(pane('drafts'), loadError(_('Could not get the list of drafts: {{message}}', { message: e.message }), loadDrafts))
  }
}

function renderDrafts(data) {
  const el = pane('drafts')
  if (!el) return
  const list = data.drafts ?? []
  const row = (d) => {
    const viewBtn = button(_('View'), { class: 'small' }, () => act(viewBtn, () => openDraft(d.name)))
    const publishBtn = button(_('Publish to game'), { class: 'small' }, async () => {
      if (!confirm(_('Publish the draft "{{name}}" as a schematic on the game server? A schematic with the same name will be overwritten. Once published, it can build from it.', { name: d.name }))) return
      const res = await act(publishBtn, () => api('POST', '/drafts/publish', { name: d.name }))
      if (res) toast(_('Published as the schematic {{name}}', { name: res.saved?.name ?? d.name }))
    })
    const delBtn = button(_('Delete'), { class: 'small danger' }, async () => {
      if (!confirm(_('Delete the draft "{{name}}"? Schematics already published to the game are not affected.', { name: d.name }))) return
      const next = await act(delBtn, () => api('DELETE', '/drafts', { name: d.name }), _('Deleted {{name}}', { name: d.name }))
      if (next) renderDrafts(next)
    })
    const thumb = h('img', { class: 'draft-thumb', src: draftPictureUrl(d, { plain: 1, size: 96 }), alt: '', loading: 'lazy' })
    thumb.addEventListener('click', () => act(viewBtn, () => openDraft(d.name)))
    return h(
      'li',
      { class: `with-thumb${viewing?.kind === 'draft' && viewing.data.name === d.name ? ' current' : ''}` },
      thumb,
      h('div', { class: 'grow' }, h('span', { class: 'mono', text: d.name })),
      h('span', { class: 'muted', title: _('East–west (x) × height (y) × north–south (z)'), text: d.blocks === 1 ? _('{{size}}, 1 block, {{when}}', { size: sizeText(d.size), when: when(d.savedAt) }) : _('{{size}}, {{n}} blocks, {{when}}', { size: sizeText(d.size), n: num(d.blocks), when: when(d.savedAt) }) }),
      viewBtn,
      publishBtn,
      delBtn,
    )
  }
  // 整块重画：先把开着的三维预览关掉，把 WebGL 画布还回去
  closeViewer3d()
  put(
    el,
    h(
      'div',
      { class: 'card' },
      h('h2', { text: _('Drafts ({{n}})', { n: list.length }) }),
      h('p', { class: 'muted', text: _('Buildings it designed by writing programs. For now they are only on the brain side; nothing is in the game yet. If you like one, tell it, or click "Publish to game" here.') }),
      list.length === 0 ? empty(_('No drafts yet'), _('You can ask it to "design a cute little hut", or upload an image for it to make pixel art from.')) : h('ul', { class: 'plain' }, list.map(row)),
      h('p', { class: 'hint', text: _('Up to {{max}} are kept. A draft stays after it is published; delete it when you no longer need it.', { max: data.max ?? 40 }) }),
    ),
    h('div', { id: 'draft-viewer' }),
  )
  if (viewing?.kind !== 'draft') return
  if (list.some((d) => d.name === viewing.data.name)) renderViewer()
  else viewing = null
}

// ════════ 图纸：游戏服务器上的 ════════

async function loadBlueprints() {
  try {
    renderBlueprints(await api('GET', '/blueprints'))
  } catch (e) {
    // 图纸存在游戏服务器上，没连上游戏就看不到：把原因留在页面上，而不是一闪而过
    if (e.status !== 401) {
      closeViewer3d()
      if (viewing?.kind === 'blueprint') viewing = null
      put(pane('blueprints'), h('div', { class: 'card' }, loadError(_('Could not get the list of schematics: {{message}}', { message: e.message }), loadBlueprints), h('p', { class: 'hint', text: _('Schematics are stored on the game server, so viewing and uploading them needs a game connection. Drafts and images are on the brain side and do not.') })))
    }
  }
}

/** 一张图纸要用的材料（/api/blueprints/read）。旧的后端没有这个接口时照实说。 */
async function showMaterials(name, box, btn) {
  if (box.childElementCount > 0) {
    put(box)
    btn.textContent = _('View materials')
    return
  }
  let data
  try {
    data = await api('GET', `/blueprints/read?name=${encodeURIComponent(name)}&draft=0&cells=0`)
  } catch (e) {
    put(box, h('p', { class: 'error', text: e.status === 404 ? _('This version of the brain cannot read the contents of a schematic yet.') : _('Could not read this schematic: {{message}}', { message: e.message }) }))
    return
  }
  btn.textContent = _('Hide materials')
  const materials = data.materials ?? []
  const byHand = materials.filter((m) => m.byHand)
  put(
    box,
    h('p', { class: 'muted', text: data.blocks === 1 ? _('{{size}}, 1 block, {{kinds}}.', { size: sizeText(data.size), kinds: kindsText(materials.length) }) : _('{{size}}, {{n}} blocks, {{kinds}}.', { size: sizeText(data.size), n: num(data.blocks), kinds: kindsText(materials.length) }) }),
    h('div', { class: 'items' }, materials.map((m) => {
      const id = `${m.id}${m.meta ? `/${m.meta}` : ''}`
      return h('span', { class: `item${m.byHand ? ' by-hand' : ''}`, title: m.byHand ? _('{{block}}\nIt does not place this; left for people: {{reason}}', { block: id, reason: m.byHand }) : id }, `${m.name ?? m.id} × ${num(m.count)}`, m.byHand ? h('span', { class: 'warn', text: ` ${_('Place by hand')}` }) : null)
    })),
    byHandHint(byHand.length),
  )
}

function renderBlueprints(data) {
  const el = pane('blueprints')
  if (!el) return
  const list = data.blueprints ?? []
  const maxBytes = data.maxBytes ?? 2 * 1024 * 1024
  /** 一次最多看每边多少格（和草稿一样）；更宽的图纸查看时先看一块，没有小图。 */
  const maxSide = 256
  /** 游戏一次最多读多少格：读一次读不完的大图纸不画小图（读图纸占着游戏的主线程），点“查看”才读。 */
  const readMax = 262144

  // 上传
  const file = h('input', { id: 'bp-file', type: 'file', accept: '.schematic' })
  const name = h('input', { id: 'bp-name', type: 'text', maxLength: 80, placeholder: _('Filled in when you choose a file; you can change it'), spellcheck: false })
  const note = h('p', { class: 'hint', text: _('No file chosen yet.') })
  const uploadBtn = h('button', { type: 'submit', class: 'primary', text: _('Upload'), disabled: true })
  file.addEventListener('change', () => {
    const chosen = file.files?.[0]
    if (!chosen) {
      note.className = 'hint'
      note.textContent = _('No file chosen yet.')
      uploadBtn.disabled = true
      return
    }
    name.value = chosen.name.replace(/\.schematic$/i, '')
    const problem = chosen.size === 0 ? _('This file is empty.') : chosen.size > maxBytes ? _('This file is {{size}}; a schematic can be at most {{max}}.', { size: fileSize(chosen.size), max: fileSize(maxBytes) }) : ''
    note.className = problem ? 'error' : 'hint'
    note.textContent = problem || _('{{name}}, {{size}}.', { name: chosen.name, size: fileSize(chosen.size) })
    uploadBtn.disabled = problem !== ''
  })
  const form = h('form', { class: 'card' })
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault()
    const chosen = file.files?.[0]
    const wanted = name.value.trim()
    if (!chosen || !wanted) {
      toast(_('First choose a .schematic file and give it a name'), true)
      return
    }
    if (list.some((b) => b.name === wanted) && !confirm(_('The server already has a schematic called "{{name}}". Overwrite it with this file?', { name: wanted }))) return
    uploadBtn.disabled = true
    try {
      const next = await api('POST', '/blueprints', { name: wanted, data: await fileToBase64(chosen) })
      const saved = next.saved ?? {}
      const what = saved.name ?? wanted
      toast(!saved.size ? _('Uploaded {{name}}', { name: what }) : saved.blocks === 1 ? _('Uploaded {{name}} ({{size}}, 1 block)', { name: what, size: sizeText(saved.size) }) : _('Uploaded {{name}} ({{size}}, {{n}} blocks)', { name: what, size: sizeText(saved.size), n: num(saved.blocks) }))
      renderBlueprints(next)
      // 正看着的那张被换掉了：重新读一遍，别留着旧的样子
      if (viewing?.kind === 'blueprint' && viewing.data.name === (saved.name ?? wanted)) tryOpenBlueprint(viewing.data.name)
    } catch (e) {
      // 文件不是能用的图纸时，原因留在表单上，而不是一闪而过的提示
      note.className = 'error'
      note.textContent = _('Upload failed: {{message}}', { message: e.message })
      uploadBtn.disabled = false
    }
  })
  form.append(
    h('h2', { text: _('Upload a schematic') }),
    h('p', { class: 'muted', text: _('A .schematic file exported by Schematica, at most {{max}}. Once it is uploaded, it can build from it; one with the same name as an existing schematic overwrites it.', { max: fileSize(maxBytes) }) }),
    h('div', { class: 'fields' }, h('div', null, h('label', { for: 'bp-file', text: _('File') }), file, note), field(_('Schematic name'), name, _('You and it both refer to the schematic by this name.'))),
    h('div', { class: 'row' }, uploadBtn),
  )

  // 已有的
  const row = (b) => {
    const usable = b.error === undefined && b.size
    const materials = h('div', { class: 'field-wide' })
    const open = (btn) => tryOpenBlueprint(b.name, btn)
    const viewBtn = usable ? button(_('View'), { class: 'small' }, open) : null
    const materialsBtn = usable ? button(_('View materials'), { class: 'small' }, (btn) => act(btn, () => showMaterials(b.name, materials, btn))) : null
    const delBtn = button(_('Delete'), { class: 'small danger' }, async () => {
      if (!confirm(_('Delete the schematic "{{name}}" from the game server?', { name: b.name }))) return
      const next = await act(delBtn, () => api('DELETE', '/blueprints', { name: b.name }), _('Deleted {{name}}', { name: b.name }))
      if (next) renderBlueprints(next)
    })
    // 小图：大脑去游戏里读一次这张图纸画的，之后留在大脑的内存里；地址里带着尺寸和方块数，列表上这两样变了才重新读。
    // 一次读不完的大图纸、比 256 格宽的不画小图（开页面不该去读它们），写明点“查看”才读
    const big = usable && b.size.x * b.size.y * b.size.z > readMax
    const wide = usable && !big && Math.max(b.size.x, b.size.z) > maxSide
    let thumb = h('span', { class: 'draft-thumb' })
    if (usable && !big && !wide) {
      thumb = h('img', { class: 'draft-thumb', alt: '', loading: 'lazy', src: `/api/blueprints/picture?${new URLSearchParams({ name: b.name, plain: '1', size: '96', t: `${sizeText(b.size)}-${b.blocks}` })}` })
      thumb.addEventListener('click', () => open(viewBtn))
      // 小图没出来（游戏断了、图纸读不出来）：空着就好，点“查看”会说原因
      thumb.addEventListener('error', () => (thumb.style.visibility = 'hidden'))
    }
    return h(
      'li',
      { class: `wrap with-thumb${viewing?.kind === 'blueprint' && viewing.data.name === b.name ? ' current' : ''}` },
      thumb,
      h('div', { class: 'grow' }, h('span', { class: 'mono', text: b.name }), usable ? null : h('div', { class: 'error', text: _('Cannot be read: {{reason}}', { reason: b.error ?? _('the game side gave no size') }) })),
      big ? h('span', { class: 'hint', title: _('{{cells}} cells; the game reads at most {{readMax}} at a time', { cells: num(b.size.x * b.size.y * b.size.z), readMax: num(readMax) }), text: _('Large schematic, read only when you click "View"') }) : null,
      wide ? h('span', { class: 'hint', text: _('Wider than {{maxSide}} cells; click "View" to see it part by part', { maxSide }) }) : null,
      usable ? h('span', { class: 'muted', title: _('East–west (x) × height (y) × north–south (z)'), text: b.blocks === 1 ? _('{{size}}, 1 block', { size: sizeText(b.size) }) : _('{{size}}, {{n}} blocks', { size: sizeText(b.size), n: num(b.blocks) }) }) : badge(_('Unreadable'), 'bad'),
      viewBtn,
      materialsBtn,
      delBtn,
      materials,
    )
  }
  // 整块重画：先把开着的三维预览关掉，把 WebGL 画布还回去
  closeViewer3d()
  put(
    el,
    h(
      'div',
      { class: 'stack' },
      h(
        'div',
        { class: 'card' },
        h('h2', { text: _('Schematics on the server ({{n}})', { n: list.length }) }),
        list.length === 0 ? empty(_('No schematics yet'), _('Upload a .schematic file below, or publish one of its drafts here.')) : h('ul', { class: 'plain' }, list.map(row)),
        h('p', {
          class: 'hint',
          text: data.folder
            ? _('Sizes are east–west (x) × height (y) × north–south (z). When you click "View", the brain reads the schematic from the game, for the 3D view you can rotate and the sketches it draws (with view_draft it sees a schematic as this kind of picture too). The files are in {{folder}} on the game server; you can also put them there directly, with no restart. It builds without rotating or mirroring.', { folder: data.folder })
            : _('Sizes are east–west (x) × height (y) × north–south (z). When you click "View", the brain reads the schematic from the game, for the 3D view you can rotate and the sketches it draws (with view_draft it sees a schematic as this kind of picture too). It builds without rotating or mirroring.'),
        }),
      ),
      h('div', { id: 'bp-viewer' }),
      form,
    ),
  )
  if (viewing?.kind !== 'blueprint') return
  if (list.some((b) => b.name === viewing.data.name)) renderViewer()
  else viewing = null
}

// ════════ 图片（给它做像素画、当参考）════════

async function loadImages() {
  try {
    renderImages(await api('GET', '/images'))
  } catch (e) {
    if (e.status !== 401) put(pane('images'), loadError(_('Could not get the list of images: {{message}}', { message: e.message }), loadImages))
  }
}

/** 浏览器这边把图缩到最长边不超过 maxSide，转成 PNG。本来就够小的原样画上去，不重新采样（像素图不会糊）。 */
async function shrinkToPng(file, maxSide) {
  let bitmap
  try {
    bitmap = await createImageBitmap(file)
  } catch {
    throw new Error(_('The browser does not recognize this file as an image'))
  }
  const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height))
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(bitmap.width * scale))
  canvas.height = Math.max(1, Math.round(bitmap.height * scale))
  const ctx = canvas.getContext('2d')
  ctx.imageSmoothingEnabled = scale < 1
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
  const from = `${bitmap.width}×${bitmap.height}`
  bitmap.close?.()
  const url = canvas.toDataURL('image/png')
  return { data: url.slice(url.indexOf(',') + 1), width: canvas.width, height: canvas.height, from }
}

function renderImages(data) {
  const el = pane('images')
  if (!el) return
  const list = data.images ?? []
  const maxSide = data.maxSide ?? 256

  const file = h('input', { id: 'img-file', type: 'file', accept: 'image/*' })
  const name = h('input', { id: 'img-name', type: 'text', maxLength: 40, placeholder: _('Filled in when you choose a file; you can change it'), spellcheck: false })
  const note = h('p', { class: 'hint', text: _('No file chosen yet.') })
  const uploadBtn = h('button', { type: 'submit', class: 'primary', text: _('Upload'), disabled: true })
  let ready = null
  file.addEventListener('change', async () => {
    const chosen = file.files?.[0]
    ready = null
    uploadBtn.disabled = true
    if (!chosen) {
      note.className = 'hint'
      note.textContent = _('No file chosen yet.')
      return
    }
    // 名字里只留字母、数字、汉字、下划线和连字符
    name.value = chosen.name.replace(/\.[^.]*$/, '').replace(/[^\p{L}\p{N}_-]+/gu, '_').replace(/^[_-]+/, '').slice(0, 40) || 'image'
    try {
      ready = await shrinkToPng(chosen, maxSide)
      note.className = 'hint'
      note.textContent =
        ready.from === `${ready.width}×${ready.height}`
          ? _('{{name}}, {{width}}×{{height}} pixels.', { name: chosen.name, width: ready.width, height: ready.height })
          : _('{{name}}, originally {{from}}; it will be scaled to {{width}}×{{height}} pixels before uploading.', { name: chosen.name, from: ready.from, width: ready.width, height: ready.height })
      uploadBtn.disabled = false
    } catch (e) {
      note.className = 'error'
      note.textContent = e.message
    }
  })
  const form = h('form', { class: 'card' })
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault()
    const wanted = name.value.trim()
    if (!ready || !wanted) {
      toast(_('First choose an image and give it a name'), true)
      return
    }
    if (list.some((i) => i.name === wanted) && !confirm(_('There is already an image called "{{name}}". Overwrite it with this one?', { name: wanted }))) return
    uploadBtn.disabled = true
    try {
      const next = await api('POST', '/images', { name: wanted, data: ready.data })
      toast(_('Uploaded {{name}}', { name: next.saved?.name ?? wanted }))
      renderImages(next)
    } catch (e) {
      note.className = 'error'
      note.textContent = _('Upload failed: {{message}}', { message: e.message })
      uploadBtn.disabled = false
    }
  })
  form.append(
    h('h2', { text: _('Upload an image') }),
    h('p', { class: 'muted', text: _("Images for it to make pixel art from or to use as a reference. Any format works: the browser first scales the image to at most {{maxSide}} pixels on the longest side, then sends it to the brain. In chat, just tell it the image's name.", { maxSide }) }),
    h('div', { class: 'fields' }, h('div', null, h('label', { for: 'img-file', text: _('File') }), file, note), field(_('Image name'), name, _('Letters, digits, Chinese characters, underscores and hyphens. You and it both refer to the image by this name.'))),
    h('div', { class: 'row' }, uploadBtn),
  )

  const row = (i) => {
    const delBtn = button(_('Delete'), { class: 'small danger' }, async () => {
      if (!confirm(_('Delete the image "{{name}}"?', { name: i.name }))) return
      const next = await act(delBtn, () => api('DELETE', '/images', { name: i.name }), _('Deleted {{name}}', { name: i.name }))
      if (next) renderImages(next)
    })
    return h(
      'li',
      { class: 'with-thumb' },
      h('img', { class: 'thumb', alt: '', loading: 'lazy', src: `/api/images/file?name=${encodeURIComponent(i.name)}&t=${i.uploadedAt}` }),
      h('div', { class: 'grow' }, h('span', { class: 'mono', text: i.name })),
      h('span', { class: 'muted', text: _('{{width}}×{{height}} pixels, {{size}}, {{when}}', { width: i.width, height: i.height, size: fileSize(i.bytes), when: when(i.uploadedAt) }) }),
      delBtn,
    )
  }
  put(el, 
    h(
      'div',
      { class: 'stack' },
      h('div', { class: 'card' }, h('h2', { text: _('Images ({{n}})', { n: list.length }) }), list.length === 0 ? empty(_('No images yet'), _('Upload one below, then tell it "make pixel art from the image xx".')) : h('ul', { class: 'plain' }, list.map(row)), h('p', { class: 'hint', text: _("Up to {{max}} are kept, in the brain's data directory.", { max: data.max ?? 30 }) })),
      form,
    ),
  )
}

// ════════ 多方块结构（游戏里那个“投影”：一台多方块机器每个等级怎么搭）════════

/** 正在看的那台机器的三维预览。 */
let structureViewer = null

async function loadStructures(query = '') {
  const el = pane('structures')
  let data
  try {
    data = await api('GET', `/structures?q=${encodeURIComponent(query)}`)
  } catch (e) {
    if (e.status !== 401) put(el, loadError(_('Could not get the list of multiblock structures: {{message}}', { message: e.message }), () => loadStructures(query)))
    return
  }
  structureViewer?.destroy()
  structureViewer = null
  // The example is a machine name from the packdata (game data), so it stays as written
  const search = h('input', { type: 'search', placeholder: _('Machine name, e.g. {{example}}', { example: '蒸汽离心机' }), value: query, 'aria-label': _('Search multiblock machines') })
  const go = button(_('Search'), {}, () => loadStructures(search.value))
  search.addEventListener('keydown', (e) => e.key === 'Enter' && loadStructures(search.value))
  const detail = h('div', { class: 'stack' })
  const list = h('div', { class: 'row machines' })
  for (const m of data.machines) {
    const b = button(m.tiers.length > 1 ? _('{{name}} ({{tiers}} tiers)', { name: m.name, tiers: m.tiers.length }) : m.name, { class: 'small' }, () => {
      for (const other of list.children) other.setAttribute('aria-pressed', String(other === b))
      showStructure(detail, m, m.tiers[0])
    })
    list.append(b)
  }
  const hint = !data.available
    ? _('The brain does not have this data (packdata/structures.jsonl).')
    : data.machines.length === 0
      ? _('No multiblock machine has these words in its name.')
      : data.total > data.machines.length
        ? _('{{total}} multiblock machines; the first {{shown}} are listed here, so search by name to narrow it down. Click one to see how it is built.', { total: data.total, shown: data.machines.length })
        : data.total === 1
          ? _('1 multiblock machine. Click it to see how it is built.')
          : _('{{total}} multiblock machines. Click one to see how it is built.', { total: data.total })
  put(el, h('div', { class: 'card' }, h('h2', { text: _('Multiblock structures') }), h('p', { class: 'muted', text: hint }), data.available ? h('div', { class: 'row nowrap' }, h('div', { class: 'fill' }, search), go) : null, list, detail))
}

async function showStructure(detail, machine, tier) {
  let data
  try {
    data = await api('GET', `/structures/model?id=${encodeURIComponent(machine.id)}&meta=${machine.meta}&tier=${tier}`)
  } catch (e) {
    put(detail, h('p', { class: 'error', text: _("Could not load this machine's structure: {{message}}", { message: e.message }) }))
    return
  }
  structureViewer?.destroy()
  const tiers = h('div', { class: 'row' })
  for (const t of data.tiers) tiers.append(button(_('Tier {{tier}}', { tier: t }), { class: 'small', 'aria-pressed': String(t === data.tier) }, () => showStructure(detail, machine, t)))
  const stage = h('div')
  const notes = [...data.info, ...data.structureInfo].filter((line) => !/^-{5,}$/.test(line.trim()))
  put(detail, 
    h('h3', { text: _('{{name}}, tier {{tier}} ({{size}}, controller facing south)', { name: data.name, tier: data.tier, size: sizeText(data.size) }) }),
    data.tiers.length > 1 ? tiers : null,
    h('h4', { text: _('Materials') }),
    h('div', { class: 'items' }, data.blocks.map((b) => h('span', { class: 'item', title: b.id, text: `${b.name ?? b.id} × ${num(b.n)}` }))),
    stage,
    notes.length > 0 ? h('details', { class: 'fold' }, h('summary', { text: _("The machine's own description") }), h('pre', { class: 'code', text: notes.join('\n') })) : null,
  )
  structureViewer = createViewer(stage, data, _)
}

// ════════ 进出这一页 ════════

function show(tab) {
  current = tab
  // 头一次进这一块：数据到之前先写一句，不留白
  const target = root.querySelector(`[data-tab="${tab}"]`)
  if (target && target.childElementCount === 0) put(target, h('p', { class: 'muted loading', text: _('Loading…') }))
  for (const p of root.querySelectorAll('[data-tab]')) p.hidden = p.dataset.tab !== tab
  for (const b of root.querySelectorAll('.subtabs button')) b.setAttribute('aria-selected', String(b.dataset.id === tab))
  if (tab === 'drafts') loadDrafts()
  else if (tab === 'blueprints') loadBlueprints()
  else if (tab === 'images') loadImages()
  else if (!pane('structures').querySelector('.card')) loadStructures()
}

export function enter(el, sub) {
  root = el
  if (el.childElementCount === 0) {
    el.append(h('h1', { class: 'page-title', text: _('Build') }), subTabs(TABS, current, (id) => (location.hash = `#build/${id}`)), ...TABS.map((t) => h('div', { 'data-tab': t.id, hidden: true })))
  }
  show(TABS.some((t) => t.id === sub) ? sub : current)
}

export function leave() {
  // 离开这一页：把 WebGL 画布还回去（浏览器能开的有限）
  closeViewer3d()
  root?.querySelector('#draft-viewer')?.replaceChildren()
  root?.querySelector('#bp-viewer')?.replaceChildren()
  viewing = null
}
