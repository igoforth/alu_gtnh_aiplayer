// i18n-domain: panel
// 3D preview: draws a box (which block is at each position) as a 3D view that can be dragged around, zoomed with the
// wheel and cut open layer by layer.
// Handwritten WebGL without any library. The data comes from the brain (/api/drafts/model, /api/pictures/model,
// format in src/render/scene.ts): each kind of block has either a texture (a cell of the atlas) or just a color;
// glass and water are semi-transparent; blocks that aren't full, such as stairs and fences, are simply drawn smaller.
//
// It has two halves: buildMesh turns the box into triangles (pure computation, covered by test/viewer3d.test.ts);
// createViewer handles the canvas, the camera and the few buttons.
// A plain ES module with no imports, so it runs as it is in three places: the web panel bundles it (panel/), the
// vision renderer serves it to its headless Chrome (src/vision/renderer.ts), and the tests load it under Node.

/**
 * A vertex is 10 numbers: position x y z, texture coordinates u v (-1 without a texture), color r g b a (0–1),
 * brightness.
 */
export const FLOATS_PER_VERTEX = 10
/** No more faces are added beyond this many (6 vertices each): an amount browsers can still rotate smoothly. */
export const MAX_FACES = 500000

/** "Palette index, run length" → one index per position. x runs fastest, then z, then y. */
export function expandRuns(scene) {
  const { x, y, z } = scene.size
  const cells = new Uint16Array(x * y * z)
  let at = 0
  for (let i = 0; i + 1 < scene.runs.length && at < cells.length; i += 2) {
    const count = Math.min(scene.runs[i + 1], cells.length - at)
    if (scene.runs[i] !== 0) cells.fill(scene.runs[i], at, at + count)
    at += count
  }
  return cells
}

// The six faces: which way each faces, its four corners (seen from outside: bottom left, bottom right, top right, top
// left), and brightness. The top is brightest, then the north and south faces, then east and west, and the bottom is
// darkest, in the same manner as the brain's rough pictures.
const FACES = [
  { o: [1, 0, 0], c: [[1, 0, 1], [1, 0, 0], [1, 1, 0], [1, 1, 1]], light: 0.62 },
  { o: [-1, 0, 0], c: [[0, 0, 0], [0, 0, 1], [0, 1, 1], [0, 1, 0]], light: 0.62 },
  { o: [0, 1, 0], c: [[0, 1, 1], [1, 1, 1], [1, 1, 0], [0, 1, 0]], light: 1 },
  { o: [0, -1, 0], c: [[0, 0, 0], [1, 0, 0], [1, 0, 1], [0, 0, 1]], light: 0.5 },
  { o: [0, 0, 1], c: [[0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]], light: 0.8 },
  { o: [0, 0, -1], c: [[1, 0, 0], [0, 0, 0], [0, 1, 0], [1, 1, 0]], light: 0.8 },
]

/**
 * The space taken within a position by blocks that aren't full: [x0, y0, z0, x1, y1, z1]. The same as used for rough
 * pictures in src/render/views.ts.
 */
const BOXES = {
  full: [0, 0, 0, 1, 1, 1],
  slab: [0, 0, 0, 1, 0.5, 1],
  small: [0.25, 0, 0.25, 0.75, 0.5, 0.75],
  flat: [0, 0, 0, 1, 0.125, 1],
  post: [0.3, 0, 0.3, 0.7, 1, 0.7],
}

/** Texture coordinates are pulled slightly inward so the edge of the neighboring texture isn't sampled. */
const TILE_INSET = 0.02

/** A Float32Array that grows by itself: there are many vertices, and an ordinary array would take too much space. */
class Vertices {
  constructor() {
    this.data = new Float32Array(1 << 14)
    this.length = 0
  }
  room(count) {
    if (this.length + count <= this.data.length) return
    const bigger = new Float32Array(Math.max(this.data.length * 2, this.length + count))
    bigger.set(this.data.subarray(0, this.length))
    this.data = bigger
  }
  done() {
    return this.data.subarray(0, this.length)
  }
}

/**
 * Turns the box into triangles. opts.cut: draw only up to this layer (counted from 0, to the top by default);
 * opts.only: draw only the layer cut.
 * Faces hidden by opaque full blocks aren't drawn; when cut open, the tops of the exposed layer are.
 * Returns the opaque and the semi-transparent vertices (the latter have to be drawn after), the number of faces, the
 * number of visible blocks, and whether there were too many faces to draw everything.
 */
export function buildMesh(scene, cells, opts = {}) {
  const { x: sx, y: sy, z: sz } = scene.size
  const cut = Math.max(0, Math.min(sy - 1, opts.cut ?? sy - 1))
  const only = opts.only === true
  const maxFaces = opts.maxFaces ?? MAX_FACES
  const kinds = scene.kinds
  const solid = kinds.map((k) => k !== null && k.shape === 'full' && k.alpha >= 1 && !k.cutout)
  const atlas = scene.atlas
  const shown = (y) => y <= cut && (!only || y === cut)
  const at = (x, y, z) => (x < 0 || y < 0 || z < 0 || x >= sx || y >= sy || z >= sz || !shown(y) ? 0 : cells[(y * sz + z) * sx + x])
  const opaque = new Vertices()
  const transparent = new Vertices()
  let faces = 0
  let blocks = 0
  let truncated = false
  const corner = [0, 0, 0]

  const quad = (x, y, z, kind, face, box) => {
    if (faces >= maxFaces) {
      truncated = true
      return
    }
    faces++
    const up = face.o[1] === 1
    const glass = kind.alpha < 1
    // The top uses its own texture if it has one; the bottom and sides use the same one
    const tile = atlas ? (up ? (kind.texTop ?? kind.tex) : kind.tex) : undefined
    const flat = up ? kind.top : kind.side
    const tint = up && kind.texTop !== undefined ? kind.tintTop : up ? (kind.tintTop ?? kind.tint) : kind.tint
    // With a texture: the color is the tint for the texture (white when untinted); a semi-transparent block carries
    // its own color, which shows where the texture has holes. Without a texture: simply the color of this face
    const color = tile === undefined || glass ? flat : (tint ?? [255, 255, 255])
    const out = glass ? transparent : opaque
    out.room(6 * FLOATS_PER_VERTEX)
    const quadStart = out.length
    for (let n = 0; n < 4; n++) {
      const c = face.c[n]
      for (let axis = 0; axis < 3; axis++) corner[axis] = box[axis] + c[axis] * (box[axis + 3] - box[axis])
      let u = -1
      let v = -1
      if (tile !== undefined) {
        // Orientation of the texture on this face: seen from outside, up is up, and left and right aren't mirrored
        const across = face.o[0] === 1 ? 1 - corner[2] : face.o[0] === -1 ? corner[2] : face.o[2] === -1 ? 1 - corner[0] : corner[0]
        const down = face.o[1] === 1 ? corner[2] : face.o[1] === -1 ? 1 - corner[2] : 1 - corner[1]
        u = ((tile % atlas.columns) + TILE_INSET + across * (1 - 2 * TILE_INSET)) / atlas.columns
        v = (Math.floor(tile / atlas.columns) + TILE_INSET + down * (1 - 2 * TILE_INSET)) / atlas.rows
      }
      const d = out.data
      let o = quadStart + n * FLOATS_PER_VERTEX
      d[o++] = x + corner[0]
      d[o++] = y + corner[1]
      d[o++] = z + corner[2]
      d[o++] = u
      d[o++] = v
      d[o++] = color[0] / 255
      d[o++] = color[1] / 255
      d[o++] = color[2] / 255
      d[o++] = kind.alpha
      d[o] = face.light
    }
    // Four corners → two triangles (0 1 2, 0 2 3): copy one more of each of corners 2 and 3
    const d = out.data
    d.copyWithin(quadStart + 4 * FLOATS_PER_VERTEX, quadStart + 2 * FLOATS_PER_VERTEX, quadStart + 4 * FLOATS_PER_VERTEX)
    d.copyWithin(quadStart + 3 * FLOATS_PER_VERTEX, quadStart, quadStart + FLOATS_PER_VERTEX)
    out.length = quadStart + 6 * FLOATS_PER_VERTEX
  }

  for (let y = 0; y <= cut; y++) {
    if (!shown(y)) continue
    for (let z = 0; z < sz; z++) {
      for (let x = 0; x < sx; x++) {
        const cell = cells[(y * sz + z) * sx + x]
        const kind = cell === 0 ? null : kinds[cell]
        if (!kind) continue
        blocks++
        const box = BOXES[kind.shape] ?? BOXES.full
        if (box !== BOXES.full) {
          for (const face of FACES) quad(x, y, z, kind, face, box)
          continue
        }
        for (const face of FACES) {
          const neighbor = at(x + face.o[0], y + face.o[1], z + face.o[2])
          // The other side is an opaque full block, or the same kind of semi-transparent block (a face inside a pool
          // of water): this face can't be seen
          if (neighbor !== 0 && (solid[neighbor] || (neighbor === cell && !kind.cutout))) continue
          quad(x, y, z, kind, face, box)
        }
      }
    }
  }
  return { opaque: opaque.done(), transparent: transparent.done(), faces, blocks, truncated }
}

// The drawing order is 0 1 2 0 2 3: above, 0 1 2 3 was written first, and is then moved into 0 1 2 | 0 2 3
// (The first copyWithin moves 2 and 3 to positions 4 and 5, the second copies 0 to position 3.)

// ── Camera ──

function multiply(a, b) {
  const out = new Float32Array(16)
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) out[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k]
  return out
}

function normalize(v) {
  const length = Math.hypot(v[0], v[1], v[2]) || 1
  return [v[0] / length, v[1] / length, v[2] / length]
}

const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]

/**
 * A camera orbiting target: angle is the horizontal rotation (0 is to the east, π/2 to the south), elevation how high
 * it is raised, distance how far away it is.
 */
export function cameraMatrix(camera, aspect) {
  const near = 0.3
  const far = 4000
  const f = 1 / Math.tan(0.7 / 2)
  const projection = new Float32Array([f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) / (near - far), -1, 0, 0, (2 * far * near) / (near - far), 0])
  const t = camera.target
  const flat = Math.cos(camera.elevation) * camera.distance
  const eye = [t[0] + flat * Math.cos(camera.angle), t[1] + Math.sin(camera.elevation) * camera.distance, t[2] + flat * Math.sin(camera.angle)]
  const z = normalize([eye[0] - t[0], eye[1] - t[1], eye[2] - t[2]])
  const x = normalize(cross([0, 1, 0], z))
  const y = cross(z, x)
  const view = new Float32Array([x[0], y[0], z[0], 0, x[1], y[1], z[1], 0, x[2], y[2], z[2], 0, -dot(x, eye), -dot(y, eye), -dot(z, eye), 1])
  return multiply(projection, view)
}

/** First-person view: coordinates relative to scene.origin, real server look vector, vertical FOV in degrees. */
export function firstPersonMatrix(eye, look, aspect, fov = 70, yaw) {
  const near = 0.05, far = 128
  const f = 1 / Math.tan(fov * Math.PI / 360)
  const projection = new Float32Array([f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) / (near - far), -1, 0, 0, 2 * far * near / (near - far), 0])
  const z = normalize(look.map((v) => -v))
  // Minecraft yaw fixes screen-right even at a vertical look. Switching an arbitrary
  // world-up vector near the poles causes a sudden 180° roll. Old callers without yaw
  // keep their horizontal bearing (and use yaw 0 only when looking exactly vertically).
  const heading = yaw === undefined ? Math.atan2(-look[0], look[2]) : yaw * Math.PI / 180
  const right = [-Math.cos(heading), 0, -Math.sin(heading)]
  const along = dot(right, z)
  let perpendicular = right.map((v, i) => v - along * z[i])
  if (Math.hypot(...perpendicular) < 1e-9) perpendicular = cross([0, 1, 0], z)
  const x = normalize(perpendicular)
  const y = cross(z, x)
  const view = new Float32Array([x[0], y[0], z[0], 0, x[1], y[1], z[1], 0, x[2], y[2], z[2], 0, -dot(x, eye), -dot(y, eye), -dot(z, eye), 1])
  return multiply(projection, view)
}

// ── Drawing ──

export const VERTEX_SHADER = `
attribute vec3 p; attribute vec2 uv; attribute vec4 c; attribute float l;
uniform mat4 m;
varying vec2 vUv; varying vec4 vC; varying float vL;
void main() { gl_Position = m * vec4(p, 1.0); vUv = uv; vC = c; vL = l; }`

// Opaque: texture times tint, with a slightly darker base color where the texture has holes. Semi-transparent: the
// texture where there is any, and the block's own color elsewhere.
export const FRAGMENT_SHADER = `
precision mediump float;
uniform sampler2D atlas; uniform float glass; uniform float cutout;
varying vec2 vUv; varying vec4 vC; varying float vL;
void main() {
  vec3 rgb = vC.rgb; float a = vC.a;
  if (vUv.x >= 0.0) {
    vec4 t = texture2D(atlas, vUv);
    if (glass > 0.5) { rgb = mix(vC.rgb, t.rgb, t.a); a = mix(vC.a, 0.92, t.a); }
    else {
      if (cutout > 0.5 && t.a < 0.5) discard;
      rgb = cutout > 0.5 ? t.rgb * vC.rgb : mix(vC.rgb * 0.55, t.rgb * vC.rgb, t.a);
    }
  }
  gl_FragColor = vec4(rgb * vL, glass > 0.5 ? a : 1.0);
}`

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag)
  for (const [key, value] of Object.entries(props)) {
    if (key === 'class') node.className = value
    else if (key === 'text') node.textContent = value
    else node[key] = value
  }
  node.append(...children)
  return node
}

/** English text with its {{placeholders}} filled: what the viewer says when its caller gives it no translator. */
const english = (key, vars = {}) => key.replace(/\{\{(\w+)\}\}/g, (whole, name) => (name in vars ? String(vars[name]) : whole))

/**
 * Puts a 3D preview into root. scene is the data from the brain. Returns { destroy() }; returns null when the browser
 * can't open WebGL (with the reason written in root).
 * _ is the panel's translator (panel/src/i18n.ts). This file stays free of imports because the vision renderer and
 * the tests load it on its own, so the panel hands its translator in.
 */
export function createViewer(root, scene, _ = english) {
  const canvas = el('canvas', { class: 'viewer3d' })
  const gl = canvas.getContext('webgl', { antialias: true })
  if (!gl) {
    root.replaceChildren(el('p', { class: 'muted', text: _("This browser cannot run WebGL, so the 3D preview is unavailable; see the brain's pictures below.") }))
    return null
  }
  const { x: W, y: H, z: L } = scene.size
  const cells = expandRuns(scene)
  // Draw in color until the atlas image arrives and then switch to textures (otherwise it flashes white first)
  const flat = { ...scene, atlas: undefined }
  let model = flat
  const state = { cut: H - 1, only: false }
  const camera = { angle: Math.PI / 4, elevation: 0.6, distance: 10, target: [W / 2, H / 2, L / 2] }
  // How far away the whole box just fits in view (the field of view is about 40 degrees)
  const fit = () => Math.max(Math.max(W, L) * 1.5 + 4, H * 2 + 4)
  camera.distance = fit()

  // Shaders
  const compile = (type, source) => {
    const shader = gl.createShader(type)
    gl.shaderSource(shader, source)
    gl.compileShader(shader)
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader) ?? 'shader failed')
    return shader
  }
  const program = gl.createProgram()
  gl.attachShader(program, compile(gl.VERTEX_SHADER, VERTEX_SHADER))
  gl.attachShader(program, compile(gl.FRAGMENT_SHADER, FRAGMENT_SHADER))
  gl.linkProgram(program)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program) ?? 'link failed')
  gl.useProgram(program)
  const attributes = [
    ['p', 3, 0],
    ['uv', 2, 3],
    ['c', 4, 5],
    ['l', 1, 9],
  ].map(([name, size, offset]) => ({ at: gl.getAttribLocation(program, name), size, offset }))
  const matrixAt = gl.getUniformLocation(program, 'm')
  const glassAt = gl.getUniformLocation(program, 'glass')

  // Texture: a single white pixel at first, replaced when the atlas arrives
  const texture = gl.createTexture()
  gl.bindTexture(gl.TEXTURE_2D, texture)
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 255, 255, 255]))
  for (const [name, value] of [
    [gl.TEXTURE_MIN_FILTER, gl.NEAREST],
    [gl.TEXTURE_MAG_FILTER, gl.NEAREST],
    [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE],
    [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE],
  ]) {
    gl.texParameteri(gl.TEXTURE_2D, name, value)
  }

  let destroyed = false
  let opaque
  let transparent
  // Two lines on the ground: red to the east (+x), blue to the south (+z), starting from the northwest corner
  const axes = gl.createBuffer()
  const line = (x, z, r, g, b) => [-0.3, 0, -0.3, -1, -1, r, g, b, 1, 1, x, 0, z, -1, -1, r, g, b, 1, 1]
  gl.bindBuffer(gl.ARRAY_BUFFER, axes)
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([...line(W + 1.5, -0.3, 0.86, 0.15, 0.15), ...line(-0.3, L + 1.5, 0.15, 0.3, 0.9)]), gl.STATIC_DRAW)

  const upload = (old, data) => {
    if (old) gl.deleteBuffer(old.buffer)
    const buffer = gl.createBuffer()
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW)
    return { buffer, count: data.length / FLOATS_PER_VERTEX }
  }
  const bind = (buffer) => {
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
    for (const a of attributes) {
      gl.enableVertexAttribArray(a.at)
      gl.vertexAttribPointer(a.at, a.size, gl.FLOAT, false, FLOATS_PER_VERTEX * 4, a.offset * 4)
    }
  }

  const draw = () => {
    if (destroyed || !opaque) return
    const scale = Math.min(window.devicePixelRatio || 1, 2)
    const width = Math.max(1, Math.round(canvas.clientWidth * scale))
    const height = Math.max(1, Math.round(canvas.clientHeight * scale))
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width
      canvas.height = height
    }
    gl.viewport(0, 0, width, height)
    gl.clearColor(0.93, 0.95, 0.97, 1)
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)
    gl.enable(gl.DEPTH_TEST)
    gl.uniformMatrix4fv(matrixAt, false, cameraMatrix(camera, width / height))
    gl.disable(gl.BLEND)
    gl.depthMask(true)
    gl.uniform1f(glassAt, 0)
    bind(opaque.buffer)
    gl.drawArrays(gl.TRIANGLES, 0, opaque.count)
    bind(axes)
    gl.drawArrays(gl.LINES, 0, 4)
    // Semi-transparent faces are drawn last without writing depth: what is behind the glass has already been drawn
    gl.enable(gl.BLEND)
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)
    gl.depthMask(false)
    gl.uniform1f(glassAt, 1)
    bind(transparent.buffer)
    gl.drawArrays(gl.TRIANGLES, 0, transparent.count)
    gl.depthMask(true)
  }

  // Toolbar
  const status = el('span', { class: 'muted' })
  const where = el('span', { class: 'muted' })
  const slider = el('input', { type: 'range', min: 0, max: H - 1, step: 1, value: H - 1 })
  slider.setAttribute('aria-label', _('Show up to layer'))
  const onlyBox = el('input', { type: 'checkbox' })
  const rebuild = () => {
    const mesh = buildMesh(model, cells, state)
    opaque = upload(opaque, mesh.opaque)
    transparent = upload(transparent, mesh.transparent)
    const y = scene.origin.y + state.cut
    const layer = state.only ? _('Only layer {{layer}} of {{layers}}', { layer: state.cut + 1, layers: H }) : _('Up to layer {{layer}} of {{layers}}', { layer: state.cut + 1, layers: H })
    where.textContent = scene.origin.y !== 0 ? _('{{layer}} (y={{y}})', { layer, y }) : layer
    const blocks = mesh.blocks.toLocaleString('zh-CN')
    status.textContent = mesh.truncated
      ? _('{{n}} blocks visible; too many faces to draw them all, so lower the layer', { n: blocks })
      : mesh.blocks === 1
        ? _('1 block visible')
        : _('{{n}} blocks visible', { n: blocks })
    draw()
  }
  slider.addEventListener('input', () => {
    state.cut = Number(slider.value)
    rebuild()
  })
  onlyBox.addEventListener('change', () => {
    state.only = onlyBox.checked
    rebuild()
  })
  const preset = (label, apply) => {
    const button = el('button', { type: 'button', class: 'small', text: label })
    button.addEventListener('click', () => {
      state.only = false
      onlyBox.checked = false
      camera.angle = Math.PI / 4
      camera.distance = fit()
      apply()
      slider.value = String(state.cut)
      rebuild()
    })
    return button
  }
  const toolbar = el(
    'div',
    { class: 'row' },
    preset(_('Full exterior'), () => {
      state.cut = H - 1
      camera.elevation = 0.6
    }),
    preset(_('Cut open to see inside'), () => {
      // Remove the upper half and raise the camera a little to look inside
      state.cut = Math.max(0, Math.ceil(H / 2) - 1)
      camera.elevation = 1.0
    }),
    preset(_('View from straight above'), () => {
      state.cut = H - 1
      camera.angle = Math.PI / 2
      camera.elevation = 1.5
    }),
    slider,
    where,
    el('label', { class: 'check' }, onlyBox, ` ${_('Only this layer')}`),
    status,
  )
  const hintText = (textured) =>
    textured
      ? _('Drag to rotate, scroll to zoom. The red line on the ground points east, the blue one south. Blocks that are not full blocks (stairs, fences, torches…) are just drawn smaller.')
      : _('Drag to rotate, scroll to zoom. The red line on the ground points east, the blue one south. There are no block textures, so blocks are drawn in their colors. Blocks that are not full blocks (stairs, fences, torches…) are just drawn smaller.')
  const hint = el('p', { class: 'hint', text: hintText(scene.atlas !== undefined) })
  root.replaceChildren(toolbar, canvas, hint)

  // Dragging, wheel
  let last = null
  canvas.addEventListener('pointerdown', (ev) => {
    last = [ev.clientX, ev.clientY]
    canvas.setPointerCapture(ev.pointerId)
  })
  canvas.addEventListener('pointermove', (ev) => {
    if (!last) return
    camera.angle -= (ev.clientX - last[0]) * 0.008
    camera.elevation = Math.max(0.05, Math.min(1.5, camera.elevation + (ev.clientY - last[1]) * 0.006))
    last = [ev.clientX, ev.clientY]
    draw()
  })
  const release = () => (last = null)
  canvas.addEventListener('pointerup', release)
  canvas.addEventListener('pointercancel', release)
  canvas.addEventListener(
    'wheel',
    (ev) => {
      ev.preventDefault()
      camera.distance = Math.max(3, Math.min(2000, camera.distance * Math.exp(ev.deltaY * 0.001)))
      draw()
    },
    { passive: false },
  )
  const resized = new ResizeObserver(draw)
  resized.observe(canvas)

  // When the atlas arrives, switch to textures and draw again; if it never does, colors stay in use
  if (scene.atlas) {
    const image = new Image()
    image.onload = () => {
      if (destroyed) return
      gl.bindTexture(gl.TEXTURE_2D, texture)
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image)
      model = scene
      rebuild()
    }
    image.onerror = () => {
      if (!destroyed) hint.textContent = hintText(false)
    }
    image.src = scene.atlas.url
  }
  rebuild()

  return {
    destroy() {
      destroyed = true
      resized.disconnect()
      gl.getExtension('WEBGL_lose_context')?.loseContext()
    },
  }
}
