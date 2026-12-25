// The player's head (components/sprites.tsx): a face made from the name, or, given the bot's skin picture, the face
// that skin has in the game, drawn from the picture's head and hat fronts. jsdom draws nothing and loads no images, so
// the canvases get a context that writes down what is drawn, and Image is one that loads (or fails) when told to.

import assert from 'node:assert/strict'
import { act, render, waitFor } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, it, vi } from 'vitest'
import { PlayerHead } from '@/components/sprites'
import { useLanguage } from './catalog'

interface Drawn {
  op: 'clearRect' | 'fillRect' | 'drawImage'
  args: unknown[]
  /** fillRect: the fill; drawImage: whether smoothing was on. */
  how: string | boolean
}

/** What was drawn on each canvas. */
let drawn = new Map<HTMLCanvasElement, Drawn[]>()
/** The alpha of every pixel the canvases read back (the skin's hat half). */
let alpha = 0

function recordingContext(canvas: HTMLCanvasElement) {
  const log: Drawn[] = []
  drawn.set(canvas, log)
  const ctx = {
    canvas,
    fillStyle: '',
    imageSmoothingEnabled: true,
    clearRect: (...args: unknown[]) => log.push({ op: 'clearRect', args, how: '' }),
    fillRect: (...args: unknown[]) => log.push({ op: 'fillRect', args, how: ctx.fillStyle }),
    drawImage: (...args: unknown[]) => log.push({ op: 'drawImage', args, how: ctx.imageSmoothingEnabled }),
    getImageData: (_x: number, _y: number, w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4).fill(alpha) }),
  }
  return ctx
}

/** How the next pictures load: as a skin (64 wide, this high), or not at all. */
let loads: { width: number; height: number } | 'error' = { width: 64, height: 64 }
let images: FakeImage[] = []

class FakeImage {
  onload: (() => void) | null = null
  onerror: (() => void) | null = null
  naturalWidth = 0
  naturalHeight = 0
  private address = ''
  get src(): string {
    return this.address
  }
  set src(value: string) {
    this.address = value
    images.push(this)
    const outcome = loads
    queueMicrotask(() => {
      if (outcome === 'error') {
        this.onerror?.()
        return
      }
      this.naturalWidth = outcome.width
      this.naturalHeight = outcome.height
      this.onload?.()
    })
  }
}

beforeAll(() => useLanguage('eng'))
beforeEach(() => {
  drawn = new Map()
  alpha = 0
  loads = { width: 64, height: 64 }
  images = []
  const contexts = new WeakMap<HTMLCanvasElement, ReturnType<typeof recordingContext>>()
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement, kind: string) {
    if (kind !== '2d') return null
    let ctx = contexts.get(this)
    if (!ctx) {
      ctx = recordingContext(this)
      contexts.set(this, ctx)
    }
    return ctx as unknown as CanvasRenderingContext2D
  } as typeof HTMLCanvasElement.prototype.getContext)
  vi.stubGlobal('Image', FakeImage)
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function head(container: HTMLElement): HTMLCanvasElement {
  const canvas = container.querySelector('canvas.head')
  assert.ok(canvas instanceof HTMLCanvasElement, 'no canvas.head')
  return canvas
}
const ops = (canvas: HTMLCanvasElement): Drawn[] => drawn.get(canvas) ?? []
const pictureOps = (canvas: HTMLCanvasElement) => ops(canvas).filter((d) => d.op === 'drawImage')
/** The last picture drawn on the canvas: since its last clearRect. */
const lastPicture = (canvas: HTMLCanvasElement): Drawn[] => {
  const all = ops(canvas)
  return all.slice(all.map((d) => d.op).lastIndexOf('clearRect') + 1)
}

describe('the player head', () => {
  it('without a skin: the face made from the name, on the same canvas, and no picture is asked for', () => {
    const { container } = render(<PlayerHead name="Alu" scale={2} />)
    const canvas = head(container)
    assert.deepEqual(
      [canvas.width, canvas.height, canvas.style.width, canvas.getAttribute('role'), canvas.getAttribute('aria-label')],
      [16, 16, '16px', 'img', "Alu's avatar"],
    )
    const face = lastPicture(canvas)
    assert.equal(face.length > 64, true, 'a fillRect per pixel and more')
    assert.ok(face.every((d) => d.op === 'fillRect'))
    // The same name always has the same face
    const again = render(<PlayerHead name="Alu" scale={2} />)
    assert.deepEqual(lastPicture(head(again.container)), face)
    assert.deepEqual(images, [])
  })

  it("with a skin: the name's face while it loads, then the skin's face: the head's front, the hat's front over it, unsmoothed", async () => {
    const src = '/api/bot/skin.png?v=a1'
    const { container } = render(<PlayerHead name="Alu" skin={src} scale={2} />)
    const canvas = head(container)
    assert.ok(lastPicture(canvas).every((d) => d.op === 'fillRect'))
    await waitFor(() => assert.equal(pictureOps(canvas).length, 2))
    const image = images[0]
    assert.deepEqual(
      images.map((i) => i.src),
      [src],
    )
    assert.deepEqual(lastPicture(canvas), [
      { op: 'fillRect', args: [0, 0, 16, 16], how: '#000000' },
      { op: 'drawImage', args: [image, 8, 8, 8, 8, 0, 0, 16, 16], how: false },
      { op: 'drawImage', args: [image, 40, 8, 8, 8, 0, 0, 16, 16], how: false },
    ])
    // The canvas is the same element, with the same label
    assert.equal(head(container), canvas)
    assert.equal(canvas.getAttribute('aria-label'), "Alu's avatar")

    // Another head from the same picture draws it at once, without loading it again
    const side = render(<PlayerHead name="Alu" skin={src} scale={5} />)
    assert.deepEqual(
      pictureOps(head(side.container)).map((d) => d.args),
      [
        [image, 8, 8, 8, 8, 0, 0, 40, 40],
        [image, 40, 8, 8, 8, 0, 0, 40, 40],
      ],
    )
    assert.equal(images.length, 1)
  })

  it('an old skin whose hat half has no transparent pixel shows no hat, as in the game', async () => {
    alpha = 255
    loads = { width: 64, height: 32 }
    const { container } = render(<PlayerHead name="Alu" skin="/api/bot/skin.png?v=b2" scale={2} />)
    const canvas = head(container)
    await waitFor(() => assert.equal(pictureOps(canvas).length, 1))
    assert.deepEqual(
      pictureOps(canvas).map((d) => d.args.slice(1)),
      [[8, 8, 8, 8, 0, 0, 16, 16]],
    )
  })

  it('a 64×64 skin keeps its hat even when the hat half has no transparent pixel, as GTNH draws it', async () => {
    alpha = 255
    loads = { width: 64, height: 64 }
    const { container } = render(<PlayerHead name="Alu" skin="/api/bot/skin.png?v=b6" scale={2} />)
    const canvas = head(container)
    await waitFor(() => assert.equal(pictureOps(canvas).length, 2))
    assert.deepEqual(
      pictureOps(canvas).map((d) => d.args.slice(1)),
      [
        [8, 8, 8, 8, 0, 0, 16, 16],
        [40, 8, 8, 8, 0, 0, 16, 16],
      ],
    )
  })

  it('a picture that cannot be loaded, or is not a skin, leaves the face made from the name', async () => {
    for (const [outcome, src] of [
      ['error', '/api/bot/skin.png?v=c3'],
      [{ width: 128, height: 128 }, '/api/bot/skin.png?v=d4'],
    ] as const) {
      loads = outcome
      const { container } = render(<PlayerHead name="Alu" skin={src} scale={2} />)
      const canvas = head(container)
      await waitFor(() => assert.ok(images.some((i) => i.src === src)))
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
      assert.deepEqual(pictureOps(canvas), [], src)
      assert.ok(
        lastPicture(canvas).every((d) => d.op === 'fillRect'),
        src,
      )
    }
  })

  it('a new skin is loaded and drawn; taking it away goes back to the face made from the name', async () => {
    const view = render(<PlayerHead name="Alu" skin="/api/bot/skin.png?v=e5" scale={2} />)
    const canvas = head(view.container)
    await waitFor(() => assert.equal(pictureOps(canvas).length, 2))
    view.rerender(<PlayerHead name="Alu" skin="/api/bot/skin.png?v=f6" scale={2} />)
    await waitFor(() => assert.equal(pictureOps(canvas).length, 4))
    assert.deepEqual(
      images.map((i) => i.src),
      ['/api/bot/skin.png?v=e5', '/api/bot/skin.png?v=f6'],
    )
    assert.equal(pictureOps(canvas)[2]?.args[0], images[1])
    view.rerender(<PlayerHead name="Alu" skin={null} scale={2} />)
    assert.ok(lastPicture(canvas).every((d) => d.op === 'fillRect'))
  })

  it('a picture that could not be loaded is asked for again while the head is shown, and drawn once it loads', async () => {
    vi.useFakeTimers()
    try {
      loads = 'error'
      const src = '/api/bot/skin.png?bot=m1'
      const view = render(<PlayerHead name="Beta" skin={src} scale={2} />)
      const canvas = head(view.container)
      await act(() => vi.advanceTimersByTimeAsync(0))
      assert.equal(images.length, 1)
      assert.deepEqual(pictureOps(canvas), [])
      // The second failure doubles the wait
      await act(() => vi.advanceTimersByTimeAsync(2000))
      assert.equal(images.length, 2)
      await act(() => vi.advanceTimersByTimeAsync(2000))
      assert.equal(images.length, 2)
      loads = { width: 64, height: 64 }
      await act(() => vi.advanceTimersByTimeAsync(2000))
      assert.equal(images.length, 3)
      assert.equal(pictureOps(canvas).length, 2)
      // A head that is gone asks no more
      loads = 'error'
      const other = render(<PlayerHead name="Gamma" skin="/api/bot/skin.png?bot=m2" scale={2} />)
      await act(() => vi.advanceTimersByTimeAsync(0))
      other.unmount()
      await act(() => vi.advanceTimersByTimeAsync(120_000))
      assert.equal(images.length, 4)
    } finally {
      vi.useRealTimers()
    }
  })
})
