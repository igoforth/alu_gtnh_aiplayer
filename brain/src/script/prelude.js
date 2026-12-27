// The API programs can use (what docs/SCRIPTS.md lists). This file isn't imported: runner.mjs takes it as source,
// evaluates it in a brand-new vm context to get the function below, and calls that once to install the API on the
// context's global object.
//
// The code here runs in the same context as the program the model wrote, so the rules are:
//   - The host passes in a single function, hostCall(op, arg), which takes and returns only strings; it exists only
//     in the closure, where the program can't get at it.
//   - Anything unexpected from calling hostCall is replaced here by this context's own Error before being thrown, so
//     that no host object leaks in.
// This is plain JavaScript (not TypeScript): vm only understands JavaScript.
(function boot(hostCall, configJson) {
  'use strict'
  const config = JSON.parse(configJson)

  /** Asks the host for something. On failure the host returns a string starting with "E". */
  function host(op, arg) {
    let reply
    try {
      reply = hostCall(String(op), String(arg))
    } catch {
      throw new Error('the sandbox could not do that')
    }
    if (typeof reply !== 'string') throw new Error('the sandbox could not do that')
    if (reply[0] === 'E') throw new Error(reply.slice(1))
    return reply.slice(1)
  }

  // ── log ──

  /**
   * A value as the text shown in the log and in the result. JSON, with what JSON would lose written out: a Map as an
   * object (or as pairs when its keys aren't text), a Set and a typed array as a list, an Error as "Name: message",
   * and a value that contains itself as "[circular]".
   */
  function plain(value, strict = false) {
    const open = new Set()
    const refuse = (what) => {
      throw new TypeError(`${what} cannot be kept: a kept value is JSON`)
    }
    const walk = (v) => {
      if (v === undefined) return undefined
      if (typeof v === 'bigint') return strict ? refuse('a big integer (write it as a number or a text)') : `${v}n`
      if (typeof v === 'function') return strict ? refuse('a function') : `[function ${v.name || 'anonymous'}]`
      if (typeof v === 'symbol') return strict ? refuse('a symbol') : String(v)
      if (typeof v === 'number' && !Number.isFinite(v)) return strict ? refuse(String(v)) : String(v)
      if (v === null || typeof v !== 'object') return v
      if (v instanceof Error) return `${v.name}: ${v.message}`
      if (v instanceof Date) return Number.isNaN(v.getTime()) ? 'Invalid Date' : v.toISOString()
      if (v instanceof Promise) return strict ? refuse('a promise (await it first)') : '[promise: not awaited]'
      if (open.has(v)) return strict ? refuse('a value that contains itself') : '[circular]'
      open.add(v)
      let out
      if (v instanceof Map) {
        const keys = [...v.keys()]
        out = keys.every((k) => typeof k === 'string' || typeof k === 'number') ? Object.fromEntries(keys.map((k) => [k, walk(v.get(k))])) : keys.map((k) => [walk(k), walk(v.get(k))])
      } else if (v instanceof Set) out = [...v].map(walk)
      else if (ArrayBuffer.isView(v) && !(v instanceof DataView)) out = Array.from(v, walk)
      else if (Array.isArray(v)) out = v.map((x) => (x === undefined ? null : walk(x)))
      else if (typeof v.toJSON === 'function') out = walk(v.toJSON())
      else {
        out = {}
        for (const key of Object.keys(v)) {
          const x = walk(v[key])
          if (x !== undefined) out[key] = x
        }
      }
      open.delete(v)
      return out
    }
    return walk(value)
  }
  function show(value) {
    if (typeof value === 'string') return value
    try {
      const text = JSON.stringify(plain(value))
      return text === undefined ? String(value) : text
    } catch {
      return String(value)
    }
  }

  /**
   * What a value is made of, without its contents: each field with its type, a list by how long it is and what its
   * first entries look like. For finding out what a tool's data holds before writing the program that uses it.
   */
  function shape(value, depth = 4) {
    const levels = Number.isInteger(depth) && depth >= 0 ? Math.min(depth, 8) : 4
    const seen = new Set()
    const of = (v, left) => {
      if (v === null) return 'null'
      if (v === undefined) return 'undefined'
      if (typeof v === 'string') return v.length > 24 ? `string(${v.length})` : JSON.stringify(v)
      if (typeof v !== 'object') return typeof v === 'number' || typeof v === 'boolean' ? String(v) : typeof v
      if (v instanceof Promise) return 'promise (not awaited)'
      if (seen.has(v)) return 'circular'
      if (v instanceof Map) return `Map(${v.size})`
      if (v instanceof Set) return `Set(${v.size})`
      if (ArrayBuffer.isView(v)) return `${v.constructor.name}(${v.length ?? v.byteLength})`
      seen.add(v)
      let out
      if (Array.isArray(v)) {
        if (v.length === 0) out = '[]'
        else if (left <= 0) out = `[${v.length} entries]`
        else {
          // Entries of a list usually look alike: the fields of the first few are merged, and a field not in every one
          // of them is marked optional
          const sample = v.slice(0, 5)
          const objects = sample.every((x) => x !== null && typeof x === 'object' && !Array.isArray(x) && !(x instanceof Map) && !(x instanceof Set) && !(x instanceof Promise) && !ArrayBuffer.isView(x))
          if (objects) {
            const keys = []
            for (const x of sample) for (const k of Object.keys(x)) if (!keys.includes(k)) keys.push(k)
            const fields = keys.map((k) => {
              const holder = sample.find((x) => k in x)
              return `${k}${sample.every((x) => k in x) ? '' : '?'}: ${of(holder[k], left - 1)}`
            })
            out = `[${v.length} × { ${fields.join(', ')} }]`
          } else out = `[${v.length} × ${of(v[0], left - 1)}]`
        }
      } else {
        const keys = Object.keys(v)
        if (keys.length === 0) out = '{}'
        else if (left <= 0) out = `{ ${keys.length} fields }`
        else out = `{ ${keys.slice(0, 40).map((k) => `${k}: ${of(v[k], left - 1)}`).join(', ')}${keys.length > 40 ? `, … ${keys.length - 40} more fields` : ''} }`
      }
      seen.delete(v)
      return out
    }
    return of(value, levels)
  }
  function log(...values) {
    host('log', values.map(show).join(' '))
  }

  // ── How blocks are written ──

  const KIND = /^([^/\s][^/]*:[^/]*[^/\s])(?:\/(\d{1,2}))?$/
  /** 'minecraft:wool/14', { id, meta } → the canonical form "id" or "id/meta"; empty (null, 'air') → null. */
  function kindKey(block) {
    if (block === null || block === undefined || block === false || block === 'air' || block === 'minecraft:air') return null
    let id
    let meta = 0
    if (typeof block === 'string') {
      const m = KIND.exec(block)
      if (!m) throw new TypeError(`${JSON.stringify(block)} is not a block: write a registry name such as "minecraft:planks", or "minecraft:wool/14" for meta 14`)
      id = m[1]
      if (m[2] !== undefined) meta = Number(m[2])
    } else if (typeof block === 'object' && typeof block.id === 'string') {
      const m = KIND.exec(block.id)
      if (!m || m[2] !== undefined) throw new TypeError(`${JSON.stringify(block.id)} is not a block registry name`)
      id = block.id
      if (block.meta !== undefined && block.meta !== null) meta = block.meta
    } else {
      throw new TypeError(`${show(block)} is not a block: give a string such as "minecraft:wool/14", an object { id, meta }, or null for empty`)
    }
    if (!Number.isInteger(meta) || meta < 0 || meta > 15) throw new RangeError(`block meta must be a whole number from 0 to 15, not ${show(meta)}`)
    if (id === 'minecraft:air') return null
    return meta === 0 ? id : `${id}/${meta}`
  }

  // ── Blueprints ──

  const saved = new Map()

  function whole(value, what) {
    if (!Number.isInteger(value)) throw new TypeError(`${what} must be a whole number, not ${show(value)}`)
    return value
  }

  class Blueprint {
    #sx
    #sy
    #sz
    #cells
    #kinds = []
    #indexOf = new Map()

    constructor(width, height, length) {
      const max = config.limits.maxSide
      for (const [name, v] of [['width (x)', width], ['height (y)', height], ['length (z)', length]]) {
        whole(v, `the ${name} of a blueprint`)
        if (v < 1 || v > max) throw new RangeError(`the ${name} of a blueprint must be from 1 to ${max}, not ${v}`)
      }
      if (width * height * length > config.limits.maxCells) {
        throw new RangeError(`a blueprint of ${width}×${height}×${length} has ${width * height * length} cells; the most is ${config.limits.maxCells}`)
      }
      this.#sx = width
      this.#sy = height
      this.#sz = length
      this.#cells = new Uint16Array(width * height * length)
    }

    get width() {
      return this.#sx
    }
    get height() {
      return this.#sy
    }
    get length() {
      return this.#sz
    }
    get size() {
      return { x: this.#sx, y: this.#sy, z: this.#sz }
    }

    #index(block) {
      const key = typeof block === 'string' && this.#indexOf.has(block) ? block : kindKey(block)
      if (key === null) return 0
      let index = this.#indexOf.get(key)
      if (index === undefined) {
        if (this.#kinds.length >= config.limits.maxKinds) throw new RangeError(`a blueprint can use at most ${config.limits.maxKinds} kinds of block`)
        this.#kinds.push(key)
        index = this.#kinds.length
        this.#indexOf.set(key, index)
      }
      return index
    }

    #inside(x, y, z, what) {
      whole(x, `${what}: x`)
      whole(y, `${what}: y`)
      whole(z, `${what}: z`)
      if (x < 0 || x >= this.#sx) throw new RangeError(`${what}: x ${x} is outside the blueprint (x runs from 0 to ${this.#sx - 1})`)
      if (y < 0 || y >= this.#sy) throw new RangeError(`${what}: y ${y} is outside the blueprint (y runs from 0 to ${this.#sy - 1})`)
      if (z < 0 || z >= this.#sz) throw new RangeError(`${what}: z ${z} is outside the blueprint (z runs from 0 to ${this.#sz - 1})`)
    }

    /** Places a block; null as block clears the position. */
    set(x, y, z, block) {
      this.#inside(x, y, z, 'set')
      this.#cells[x + (y * this.#sz + z) * this.#sx] = this.#index(block)
      return this
    }

    /** What is at this position, written like 'minecraft:wool/14'; null when empty. */
    get(x, y, z) {
      this.#inside(x, y, z, 'get')
      const index = this.#cells[x + (y * this.#sz + z) * this.#sx]
      return index === 0 ? null : this.#kinds[index - 1]
    }

    /** Puts block at every matching position of the box. The two corners can be in any order. */
    #region(what, x1, y1, z1, x2, y2, z2, block, wanted) {
      this.#inside(x1, y1, z1, what)
      this.#inside(x2, y2, z2, what)
      const index = this.#index(block)
      const [ax, bx] = x1 <= x2 ? [x1, x2] : [x2, x1]
      const [ay, by] = y1 <= y2 ? [y1, y2] : [y2, y1]
      const [az, bz] = z1 <= z2 ? [z1, z2] : [z2, z1]
      for (let y = ay; y <= by; y++) {
        for (let z = az; z <= bz; z++) {
          for (let x = ax; x <= bx; x++) {
            if (wanted(x === ax || x === bx, y === ay || y === by, z === az || z === bz)) this.#cells[x + (y * this.#sz + z) * this.#sx] = index
          }
        }
      }
      return this
    }

    /** A solid box. */
    fill(x1, y1, z1, x2, y2, z2, block) {
      return this.#region('fill', x1, y1, z1, x2, y2, z2, block, () => true)
    }

    /** A hollow box: only the six faces. */
    box(x1, y1, z1, x2, y2, z2, block) {
      return this.#region('box', x1, y1, z1, x2, y2, z2, block, (onX, onY, onZ) => onX || onY || onZ)
    }

    /** Four walls, without floor and ceiling. */
    walls(x1, y1, z1, x2, y2, z2, block) {
      return this.#region('walls', x1, y1, z1, x2, y2, z2, block, (onX, _onY, onZ) => onX || onZ)
    }

    /** A straight line between two points. */
    line(x1, y1, z1, x2, y2, z2, block) {
      this.#inside(x1, y1, z1, 'line')
      this.#inside(x2, y2, z2, 'line')
      const index = this.#index(block)
      const steps = Math.max(Math.abs(x2 - x1), Math.abs(y2 - y1), Math.abs(z2 - z1))
      for (let i = 0; i <= steps; i++) {
        const t = steps === 0 ? 0 : i / steps
        const x = Math.round(x1 + (x2 - x1) * t)
        const y = Math.round(y1 + (y2 - y1) * t)
        const z = Math.round(z1 + (z2 - z1) * t)
        this.#cells[x + (y * this.#sz + z) * this.#sx] = index
      }
      return this
    }

    /**
     * Saves the current state as a draft (of two with the same name, the one saved later overwrites the earlier).
     * Drafts are on the brain's side, not in the game.
     */
    save(name) {
      if (typeof name !== 'string' || name.trim().length === 0) throw new TypeError('save(name): give the draft a name')
      if (!saved.has(name) && saved.size >= config.limits.maxDrafts) throw new RangeError(`one program can save at most ${config.limits.maxDrafts} drafts`)
      const runs = []
      const cells = this.#cells
      for (let i = 0; i < cells.length; ) {
        let j = i + 1
        while (j < cells.length && cells[j] === cells[i]) j++
        runs.push(cells[i], j - i)
        i = j
      }
      saved.set(name, { name, size: this.size, kinds: [...this.#kinds], runs })
      return this
    }
  }

  // ── Images ──

  function makeImage(name, width, height, pixels) {
    const inside = (x, y) => {
      whole(x, 'pixel: x')
      whole(y, 'pixel: y')
      if (x < 0 || x >= width || y < 0 || y >= height) throw new RangeError(`pixel (${x}, ${y}) is outside the image, which is ${width}×${height}`)
    }
    return Object.freeze({
      name,
      width,
      height,
      /** [red, green, blue, opacity], all 0–255; (0, 0) is the top left corner. */
      pixel(x, y) {
        inside(x, y)
        const o = (y * width + x) * 4
        return [pixels[o], pixels[o + 1], pixels[o + 2], pixels[o + 3]]
      },
      /**
       * Scales to a new w×h image (proportionally when h isn't given). When shrinking, each new pixel is the average
       * color of the area it covers.
       */
      resize(w, h) {
        whole(w, 'resize: width')
        if (h === undefined) h = Math.max(1, Math.round((height * w) / width))
        whole(h, 'resize: height')
        if (w < 1 || h < 1 || w * h > config.limits.maxPixels) throw new RangeError(`resize: ${w}×${h} is not a size an image can have here`)
        const out = new Uint8ClampedArray(w * h * 4)
        for (let ty = 0; ty < h; ty++) {
          const y0 = Math.floor((ty * height) / h)
          const y1 = Math.max(y0 + 1, Math.floor(((ty + 1) * height) / h))
          for (let tx = 0; tx < w; tx++) {
            const x0 = Math.floor((tx * width) / w)
            const x1 = Math.max(x0 + 1, Math.floor(((tx + 1) * width) / w))
            // Weight colors by opacity, so transparent pixels don't darken the edges
            let r = 0
            let g = 0
            let b = 0
            let a = 0
            for (let y = y0; y < y1; y++) {
              for (let x = x0; x < x1; x++) {
                const o = (y * width + x) * 4
                const alpha = pixels[o + 3]
                r += pixels[o] * alpha
                g += pixels[o + 1] * alpha
                b += pixels[o + 2] * alpha
                a += alpha
              }
            }
            const o = (ty * w + tx) * 4
            if (a > 0) {
              out[o] = Math.round(r / a)
              out[o + 1] = Math.round(g / a)
              out[o + 2] = Math.round(b / a)
            }
            out[o + 3] = Math.round(a / ((y1 - y0) * (x1 - x0)))
          }
        }
        return makeImage(name, w, h, out)
      },
    })
  }

  /** An image the owner uploaded on the panel. */
  function image(name) {
    const reply = host('image', name)
    const cut = reply.indexOf(';')
    const [width, height] = reply.slice(0, cut).split(',').map(Number)
    const pixels = new Uint8ClampedArray(width * height * 4)
    for (let i = 0; i < pixels.length; i++) pixels[i] = reply.charCodeAt(cut + 1 + i)
    return makeImage(String(name), width, height, pixels)
  }

  function images() {
    return config.images.map((i) => ({ name: i.name, width: i.width, height: i.height }))
  }

  // ── Block colors ──

  /**
   * How different two colors look: an RGB distance that weights the three components by the amount of red
   * ("redmean").
   * CIELAB and Oklab were tried: against a grayish color table like wool, the former matches pure blue to purple and
   * the latter yellow and pink to white; this one is the least off.
   */
  function distance(a, b) {
    const mean = (a[0] + b[0]) / 2
    const dr = a[0] - b[0]
    const dg = a[1] - b[1]
    const db = a[2] - b[2]
    return (2 + mean / 256) * dr * dr + 4 * dg * dg + (2 + (255 - mean) / 256) * db * db
  }

  const table = config.palette.map((p) => ({ id: p.id, meta: p.meta, name: p.name, color: p.color, key: p.meta === 0 ? p.id : `${p.id}/${p.meta}` }))
  const publicEntry = (e) => ({ id: e.id, meta: e.meta, ...(e.name ? { name: e.name } : {}), color: [...e.color] })

  /** The block color table: each kind of block with the average color of its texture. */
  function palette() {
    return table.map(publicEntry)
  }

  /** A spec in among → the matching entries of the color table. 'minecraft:wool' means all of its metas. */
  const subsets = new Map()
  function subset(among) {
    if (among === undefined || among === null) return table
    if (!Array.isArray(among)) throw new TypeError('nearestBlock: "among" must be a list of blocks, e.g. ["minecraft:wool"]')
    const wanted = among.map((b) => (typeof b === 'string' && !b.includes('/') ? `${b}/*` : kindKey(b)))
    const signature = wanted.join('\n')
    let list = subsets.get(signature)
    if (!list) {
      const exact = new Set(wanted)
      list = table.filter((e) => exact.has(e.key) || exact.has(`${e.id}/*`))
      if (list.length === 0) throw new Error('nearestBlock: none of the blocks in "among" is in the colour table (see palette())')
      subsets.set(signature, list)
    }
    return list
  }

  /**
   * The block closest in color. nearestBlock(r, g, b) or nearestBlock([r, g, b]), optionally followed by a list among
   * that limits which blocks to choose from.
   */
  function nearestBlock(r, g, b, among) {
    if (Array.isArray(r)) {
      among = g
      ;[r, g, b] = r
    }
    for (const v of [r, g, b]) if (typeof v !== 'number' || Number.isNaN(v)) throw new TypeError('nearestBlock: give a colour as r, g, b (0 to 255) or as [r, g, b]')
    const want = [r, g, b]
    let best
    let bestDistance = Infinity
    for (const e of subset(among)) {
      const d = distance(e.color, want)
      if (d < bestDistance) {
        bestDistance = d
        best = e
      }
    }
    return publicEntry(best)
  }

  // ── Local packdata ──

  const loaded = new Map()
  function dataset(key, parse) {
    if (!loaded.has(key)) loaded.set(key, parse(host('data', key)))
    return loaded.get(key)
  }
  const jsonLines = (text) =>
    text
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line))
  /**
   * An item as the tools write it, "mod:name/meta", read into the key the indexes below use; an id alone is meta 0.
   * The host writes every item this way before the data gets here, so nothing in this file writes an item id.
   */
  function itemAsked(what, id, rest) {
    if (typeof id !== 'string' || rest.length > 0) throw new TypeError(`${what}: give one item id, written "mod:name/meta"`)
    return itemKeyOf(id.trim())
  }
  const itemKeyOf = (id) => (/\/\d+$/.test(id) ? id : `${id}/0`)
  /** An item of a list is the id alone when the data says nothing else about it. */
  const itemEntry = (v) => (typeof v === 'string' ? { id: v } : v)

  let itemIndex
  const data = Object.freeze({
    /** The item table: [{ id, name, en?, ores? }], id as "mod:name/meta". */
    items: () => dataset('items', jsonLines),
    /** One kind of item by its id ("mod:name/meta"), or null when there is none. */
    item(id, ...rest) {
      const key = itemAsked('data.item', id, rest)
      if (!itemIndex) itemIndex = new Map(data.items().map((i) => [itemKeyOf(i.id), i]))
      return itemIndex.get(key) ?? null
    },
    /** All quests of the quest book (fields in docs/PACKDATA.md). */
    quests: () => dataset('quests', jsonLines),
    /** The chapters of the quest book. */
    questLines: () => dataset('questLines', (text) => JSON.parse(text).lines),
    /** Multiblock machines: [{ id, name, tiers }] (the controller as an item, and the tiers it has). */
    structures: () => [...structureIndex().values()].map((m) => ({ id: m.id, name: m.name, tiers: m.tiers })),
    /**
     * The structures of a multiblock machine at each tier. Give the controller's id ("mod:name/meta") or its name
     * (the display name, or its English name in the item table; it has to be exact, and when several share the name
     * an error lists the id of each). null when there is none.
     * Returns { id, name, tiers, info, structureInfo, rows, tier(n) }; each entry of rows is one way to build it:
     * { tiers, size: [x, y, z], controller: [x, y, z], blocks: [{ id, name?, en?, n }], palette, cells }, where
     * blocks are the items it takes, cells[(y * size[2] + z) * size[0] + x] is an index into palette (blocks as
     * { id, meta, name? }; 0 is empty) and the controller faces south (+z). tier(n) is the entry used for tier n.
     */
    structure(idOrName, ...rest) {
      if (rest.length > 0) throw new TypeError('data.structure: give the controller\'s id, written "mod:name/meta", or the machine\'s name')
      const index = structureIndex()
      const text = String(idOrName).trim()
      const byId = index.get(itemKeyOf(text))
      if (byId) return byId
      // The display name (from the structure data) or the English name (en of this controller in the item table,
      // ignoring case)
      const english = config.data.includes('items') ? text.toLowerCase() : undefined
      const named = [...index.values()].filter((m) => m.name === text || (english !== undefined && (data.item(m.id)?.en ?? '').toLowerCase() === english))
      if (named.length > 1) throw new Error(`${named.length} machines are named ${text}: use data.structure(id) with one of ${named.map((m) => m.id).join(', ')}`)
      return named[0] ?? null
    },
    /**
     * All groups of the chisel: [{ group, ore?, variants: [{ id, name? }] }]. Any variant can be turned into any
     * other in the same group with the chisel, one for one.
     */
    chiselGroups: () => carvingIndex().groups,
    /**
     * Which chisel groups a thing ("mod:name/meta") is in: [{ group, ore?, variants, member }], or [] when none.
     * member true means it is a variant of the group; false means it only carries the ore dictionary name the group
     * accepts (it can be carved into the group but isn't in it).
     */
    chiselGroupsOf(id, ...rest) {
      const key = itemAsked('data.chiselGroupsOf', id, rest)
      const index = carvingIndex()
      const found = (index.byItem.get(key) ?? []).map((g) => ({ ...g, member: true }))
      const ores = config.data.includes('items') ? (data.item(id)?.ores ?? []) : []
      for (const ore of ores) for (const g of index.byOre.get(ore) ?? []) if (!found.some((f) => f.group === g.group)) found.push({ ...g, member: false })
      return found
    },
    /** Which data is available now: some of ['items', 'quests', 'questLines', 'structures', 'carving']. */
    available: () => [...config.data],
  })

  let carving
  function carvingIndex() {
    if (carving) return carving
    // Lines that can't be recognized (no group name, no variants) are skipped, as when the brain reads this data
    // itself
    const groups = (config.data.includes('carving') ? dataset('carving', jsonLines) : [])
      .filter((g) => g && typeof g.group === 'string' && Array.isArray(g.variants) && g.variants.length > 0)
      .map((g) => ({ ...g, variants: g.variants.map(itemEntry) }))
    const byItem = new Map()
    const byOre = new Map()
    const add = (map, key, g) => {
      const list = map.get(key)
      if (!list) map.set(key, [g])
      else if (!list.includes(g)) list.push(g)
    }
    for (const g of groups) {
      for (const v of g.variants) add(byItem, itemKeyOf(v.id), g)
      if (g.ore) add(byOre, g.ore, g)
    }
    carving = { groups, byItem, byOre }
    return carving
  }

  let structures
  function structureIndex() {
    if (structures) return structures
    structures = new Map()
    for (const raw of dataset('structures', jsonLines)) {
      const key = itemKeyOf(raw.id)
      let machine = structures.get(key)
      if (!machine) {
        machine = { id: raw.id, name: raw.name, tiers: [], info: raw.info ?? [], structureInfo: raw.structureInfo ?? [], rows: [], tier: (n) => machine.rows.find((r) => r.tiers.includes(n)) ?? null }
        structures.set(key, machine)
      }
      const row = { tiers: raw.tiers, size: raw.size, controller: raw.controller, blocks: raw.blocks, palette: raw.palette }
      // One index per position, expanded only when needed (a large structure has two hundred thousand)
      let cells
      Object.defineProperty(row, 'cells', {
        enumerable: false,
        get() {
          if (!cells) {
            cells = new Array(raw.size[0] * raw.size[1] * raw.size[2]).fill(0)
            let at = 0
            for (let i = 0; i + 1 < raw.runs.length && at < cells.length; i += 2) {
              const count = Math.min(raw.runs[i + 1], cells.length - at)
              if (raw.runs[i] !== 0) cells.fill(raw.runs[i], at, at + count)
              at += count
            }
          }
          return cells
        },
      })
      machine.rows.push(row)
      machine.tiers.push(...raw.tiers)
    }
    for (const m of structures.values()) {
      m.rows.sort((a, b) => a.tiers[0] - b.tiers[0])
      m.tiers = [...new Set(m.tiers)].sort((a, b) => a - b)
    }
    return structures
  }

  // ── Calling tools ──
  // The program does await tool(name, arguments): the request goes through the host to the brain, which runs it by
  // the same path as when the model calls a tool itself, and the result is sent back.
  // While waiting for the result this process stands still, which doesn't count toward the computing limit. It
  // returns { ok, text, data }: ok is whether it succeeded, text is what the model would see, and data is the same
  // result as data (some tools have none).

  const waiting = new Map()
  /** The tool calls among them (the rest are waits). */
  const calling = new Set()
  let nextCall = 1
  function tool(name, input) {
    if (config.limits.tools !== true) return Promise.reject(new Error('this program cannot call tools'))
    if (typeof name !== 'string' || name.length === 0) return Promise.reject(new TypeError('tool: give the name of a tool or library function, e.g. tool("list_drawers", { x, y, z })'))
    let request
    const id = nextCall++
    try {
      request = JSON.stringify({ id, name, input: input === undefined || input === null ? {} : input })
    } catch {
      return Promise.reject(new TypeError('tool: the input cannot be written as JSON'))
    }
    const promise = new Promise((resolve) => {
      waiting.set(id, (message) => resolve(Object.freeze({ ok: message.ok === true, text: String(message.text ?? ''), data: message.data })))
      calling.add(id)
      host('call', request)
    })
    // The result is on what the promise resolves to: reading it off the promise itself is a forgotten await
    const unawaited = (field) => ({
      get() {
        throw new TypeError(`tool(${JSON.stringify(name)}) was not awaited: write const r = await tool(...) and read r.${field} from that`)
      },
    })
    return Object.defineProperties(promise, { ok: unawaited('ok'), text: unawaited('text'), data: unawaited('data') })
  }
  /** The host sends back a tool result (or "done waiting"), as a JSON string. */
  function deliver(text) {
    let message
    try {
      message = JSON.parse(text)
    } catch {
      return
    }
    const settle = waiting.get(message.id)
    if (!settle) return
    waiting.delete(message.id)
    calling.delete(message.id)
    settle(message)
  }

  // ── Waiting ──
  // Waiting for a while (say, for a machine to finish a batch before collecting it): it goes through the
  // host like a tool call, and the brain does the timing. This process stands still meanwhile, which doesn't count
  // toward the computing limit; it does count toward the program's total duration, and the brain refuses a single
  // wait longer than the time left on the spot, saying how much is left.

  const NO_WAIT = 'this program cannot wait'
  function hostWait(ms) {
    if (config.limits.waits !== true) return Promise.reject(new Error(NO_WAIT))
    const id = nextCall++
    // The refusal arrives later, from the host's side of the stack: the error takes the stack of the place that asked
    // to wait, so the result names the program's line
    const asked = new Error('wait')
    return new Promise((resolve, reject) => {
      waiting.set(id, (message) => {
        if (message.ok === true) return resolve()
        const error = new Error(String(message.text ?? 'the wait did not happen'))
        error.stack = `${error.name}: ${error.message}\n${String(asked.stack ?? '').split('\n').slice(1).join('\n')}`
        reject(error)
      })
      host('wait', JSON.stringify({ id, ms }))
    })
  }
  /** Waits this many seconds (fractions allowed). */
  function wait(seconds) {
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return Promise.reject(new TypeError(`wait(seconds): give a number of seconds, 0 or more, not ${show(seconds)}`))
    return hostWait(Math.round(seconds * 1000))
  }
  // setTimeout as written in JavaScript (ms), with the same waiting underneath: await new Promise((r) =>
  // setTimeout(r, 5000)), which models tend to write, works as it is.
  // What a callback throws (or a rejection of the promise it returns) counts as a program error and stops the
  // program, like an uncaught exception in Node.
  const timers = new Set()
  let nextTimer = 1
  function setTimeout(callback, ms, ...args) {
    if (typeof callback !== 'function') throw new TypeError('setTimeout: the first argument must be a function')
    if (config.limits.waits !== true) throw new Error(NO_WAIT)
    const handle = nextTimer++
    timers.add(handle)
    hostWait(Math.max(0, Math.round(Number(ms) || 0))).then(
      () => {
        if (!timers.delete(handle)) return
        try {
          const r = callback(...args)
          if (r !== null && typeof r === 'object' && typeof r.then === 'function') r.then(undefined, failed)
        } catch (e) {
          failed(e)
        }
      },
      (e) => {
        if (timers.delete(handle)) failed(e)
      },
    )
    return handle
  }
  function clearTimeout(handle) {
    timers.delete(handle)
  }
  function setInterval() {
    throw new Error('setInterval is not available here: repeat in a loop with await wait(seconds)')
  }

  // ── Values kept between programs ──
  // Each program starts from nothing; what one puts here the next finds (the brain keeps it in its data directory,
  // across restarts too). A value is kept as JSON. Every operation goes to the host at once, so what a program kept
  // stays kept when it fails afterwards.

  function storeKey(key) {
    if (typeof key !== 'string' || key.length === 0) throw new TypeError('store: the name must be a text, e.g. store.set("stock", items)')
    return key
  }
  const store = Object.freeze({
    /** The value kept under this name; undefined when there is none. */
    get(key) {
      const reply = host('store', JSON.stringify({ op: 'get', key: storeKey(key) }))
      return reply === '' ? undefined : JSON.parse(reply)
    },
    /** Keeps a value (anything JSON can hold) under this name, replacing what was there. */
    set(key, value) {
      if (value === undefined) throw new TypeError('store.set: undefined cannot be kept; store.delete(name) forgets a name')
      const text = JSON.stringify(plain(value, true))
      host('store', JSON.stringify({ op: 'set', key: storeKey(key), value: text }))
    },
    /** Forgets this name. true when there was something under it. */
    delete(key) {
      return host('store', JSON.stringify({ op: 'delete', key: storeKey(key) })) === 'true'
    },
    /** What is kept: [{ key, chars, savedAt }], savedAt in milliseconds as Date.now() gives them. */
    keys() {
      return JSON.parse(host('store', JSON.stringify({ op: 'keys' })))
    },
  })

  // ── Names from other JavaScript environments that aren't here ──
  // Calling one says what there is in its place, where a bare "is not defined" would leave the model guessing.

  const absent = (name, instead) => {
    const fn = () => {
      throw new Error(`${name} is not available in programs: ${instead}`)
    }
    Object.defineProperty(fn, 'name', { value: name })
    return fn
  }
  const NO_OUTSIDE = 'they have no files, network or modules. Look things up with await tool(name, input) and data.*'
  const absentNames = { require: absent('require', NO_OUTSIDE), fetch: absent('fetch', NO_OUTSIDE) }

  // ── Installing on the global object ──

  const outcome = { state: 'pending' }
  function describe(error) {
    if (error instanceof Error) return { name: String(error.name), message: String(error.message), stack: String(error.stack ?? '') }
    return { name: 'Thrown', message: show(error), stack: '' }
  }
  /**
   * The program failed outside its main body (in a setTimeout callback): it ends the same way as when the main body
   * fails.
   */
  function failed(error) {
    if (outcome.state !== 'pending') return
    outcome.state = 'failed'
    outcome.error = describe(error)
  }
  function finish(promise) {
    promise.then(
      (value) => {
        if (outcome.state !== 'pending') return
        outcome.state = 'done'
        if (value !== undefined) {
          // When too long only the beginning is handed over, with the original total length, so the other side can
          // say how much was cut
          const text = show(value)
          outcome.value = text.slice(0, config.limits.valueChars)
          if (text.length > outcome.value.length) outcome.valueLength = text.length
        }
        outcome.drafts = [...saved.values()]
      },
      failed,
    )
  }

  const api = { log, shape, blueprint: (width, height, length) => new Blueprint(width, height, length), image, images, palette, nearestBlock, data, store, tool, wait, setTimeout, clearTimeout, setInterval }
  for (const [name, value] of Object.entries(api)) Object.defineProperty(globalThis, name, { value, writable: false, configurable: false, enumerable: true })
  for (const [name, value] of Object.entries(absentNames)) Object.defineProperty(globalThis, name, { value, writable: false, configurable: false, enumerable: false })
  Object.defineProperty(globalThis, 'console', { value: Object.freeze({ log, info: log, warn: log, error: log, debug: log }), writable: false, configurable: false })
  Object.defineProperty(globalThis, config.finishName, { value: finish, writable: false, configurable: false })

  /**
   * The host comes for the result: a JSON string. With an argument, a tool result is delivered first.
   * waiting is how many tool calls and waits are still waiting for a result: when it isn't 0, an unfinished program is
   * normal, and the host goes on to wait for results. calling is how many of them are tool calls: when the program
   * has ended, those are calls it never awaited.
   */
  return (delivered) => {
    if (typeof delivered === 'string') deliver(delivered)
    return JSON.stringify({ ...outcome, waiting: waiting.size, calling: calling.size })
  }
})
