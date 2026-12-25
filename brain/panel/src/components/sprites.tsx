'use client'

// Pixel art drawn on a canvas from pixel tables: hearts, drumsticks and a player's head (the bot's from its skin picture).
// Scaled up by whole numbers and never smoothed (image-rendering: pixelated in the stylesheet).

import { useEffect, useReducer, useRef } from 'react'
import { useTranslation } from '@/i18n'

const HEART = ['.XX...XX.', 'XRRX.XRRX', 'XRHRXRRRX', 'XRRRRRRRX', 'XRRRRRRRX', '.XRRRRRX.', '..XRRRX..', '...XRX...', '....X....']
const FOOD = ['.....XXX.', '....XBBBX', '...XBBLBX', '...XBBBBX', '...XBBBX.', '..XDBBX..', '.XWXDX...', 'XWWX.....', '.XX......']
const HEART_COLORS: Record<string, string> = { X: '#1a0e0e', R: '#e8262b', H: '#ff9c9c', E: '#4a4346' }
const FOOD_COLORS: Record<string, string> = { X: '#1a120a', B: '#c0762c', L: '#e3a558', D: '#8a4d18', W: '#efe6cf', E: '#4a4346' }

type Draw = (ctx: CanvasRenderingContext2D) => void

/** A canvas of a fixed pixel size that draws itself once it is on the page (and again when `draw` changes). */
function PixelCanvas({
  className,
  width,
  height,
  label,
  draw,
  drawKey,
}: {
  className: string
  width: number
  height: number
  label: string
  draw: Draw
  drawKey: string
}) {
  const ref = useRef<HTMLCanvasElement>(null)
  // biome-ignore lint/correctness/useExhaustiveDependencies: drawKey says when the picture changes; draw is a new function every render
  useEffect(() => {
    const ctx = ref.current?.getContext('2d')
    if (!ctx) return
    ctx.clearRect(0, 0, width, height)
    draw(ctx)
  }, [drawKey, width, height])
  return (
    <canvas
      ref={ref}
      className={className}
      role="img"
      aria-label={label}
      width={width}
      height={height}
      style={{ width: `${width}px`, height: `${height}px` }}
    />
  )
}

function drawSprite(ctx: CanvasRenderingContext2D, rows: string[], colors: Record<string, string>, x0: number, scale: number, fill: 0 | 0.5 | 1): void {
  // fill: 1 whole, 0.5 half (the left half colored), 0 empty
  for (let y = 0; y < rows.length; y++) {
    const row = rows[y] ?? ''
    for (let x = 0; x < row.length; x++) {
      const c = row[x] ?? '.'
      if (c === '.') continue
      let color = colors[c] ?? '#000'
      if (c !== 'X' && (fill === 0 || (fill === 0.5 && x >= 5))) color = colors.E ?? color
      ctx.fillStyle = color
      ctx.fillRect(x0 + x * scale, y * scale, scale, scale)
    }
  }
}

/** A row of hearts or drumsticks. value is 0–max points (two points an icon). */
function Pips({
  rows,
  colors,
  value,
  max,
  scale,
  label,
}: {
  rows: string[]
  colors: Record<string, string>
  value: number
  max: number
  scale: number
  label: string
}) {
  const n = Math.max(1, Math.ceil(max / 2))
  return (
    <PixelCanvas
      className="in-[.pcard-vitals]:mr-0 [image-rendering:pixelated] block flex-none"
      width={(n * 8 + 1) * scale}
      height={9 * scale}
      label={label}
      drawKey={`${value}/${max}/${scale}`}
      draw={(ctx) => {
        for (let i = 0; i < n; i++) {
          const left = value - i * 2
          drawSprite(ctx, rows, colors, i * 8 * scale, scale, left >= 2 ? 1 : left >= 1 ? 0.5 : 0)
        }
      }}
    />
  )
}

export function Hearts({ health, max = 20, scale = 2 }: { health: number | null | undefined; max?: number | null | undefined; scale?: number }) {
  const { _ } = useTranslation()
  return (
    <Pips
      rows={HEART}
      colors={HEART_COLORS}
      value={Math.ceil(health ?? 0)}
      max={Math.min(40, max ?? 20)}
      scale={scale}
      label={_('Health {{health}} / {{max}}', { health: health ?? '?', max: max ?? 20 })}
    />
  )
}

export function FoodBar({ food, scale = 2 }: { food: number | null | undefined; scale?: number }) {
  const { _ } = useTranslation()
  return <Pips rows={FOOD} colors={FOOD_COLORS} value={food ?? 0} max={20} scale={scale} label={_('Hunger {{food}} / 20', { food: food ?? '?' })} />
}

/** One small heart (in front of the number in the status area). */
export function HeartIcon({ scale = 1 }: { scale?: number }) {
  const { _ } = useTranslation()
  return <Pips rows={HEART} colors={HEART_COLORS} value={2} max={2} scale={scale} label={_('Health')} />
}

/** One small drumstick. */
export function FoodIcon({ scale = 1 }: { scale?: number }) {
  const { _ } = useTranslation()
  return <Pips rows={FOOD} colors={FOOD_COLORS} value={2} max={2} scale={scale} label={_('Hunger')} />
}

function hash(text: string): number {
  let x = 2166136261
  for (let i = 0; i < text.length; i++) x = Math.imul(x ^ text.charCodeAt(i), 16777619)
  return x >>> 0
}

const SKIN = ['#f2c9a0', '#e0ac7e', '#c68e5f', '#a8703f', '#8a5a33']
const HAIR = ['#3b2414', '#5a3a1e', '#2a2a2e', '#7a4a22', '#c9a15a', '#8c8c94', '#a8482c']
const EYES = ['#3b6fd4', '#3f9a57', '#6b4423', '#5a5fb0', '#2e8f9c']

/** A face whose hair, skin and eye colors come from the name, so a name always has the same one. */
function drawNameFace(ctx: CanvasRenderingContext2D, name: string, scale: number): void {
  const seed = hash(String(name))
  const skin = SKIN[seed % SKIN.length] ?? '#f2c9a0'
  const hair = HAIR[(seed >>> 4) % HAIR.length] ?? '#3b2414'
  const eye = EYES[(seed >>> 9) % EYES.length] ?? '#3b6fd4'
  const fringe = (seed >>> 13) % 3
  const px = (x: number, y: number, color: string) => {
    ctx.fillStyle = color
    ctx.fillRect(x * scale, y * scale, scale, scale)
  }
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) px(x, y, skin)
  for (let x = 0; x < 8; x++) {
    px(x, 0, hair)
    px(x, 1, hair)
  }
  // The fringe: three kinds
  const side = fringe === 0 ? [0, 7] : fringe === 1 ? [0, 1, 7] : [0, 6, 7]
  for (const x of side) px(x, 2, hair)
  px(0, 3, hair)
  px(7, 3, hair)
  for (const x of [1, 6]) px(x, 4, '#ffffff')
  for (const x of [2, 5]) px(x, 4, eye)
  const shade = 'rgba(0,0,0,0.22)'
  px(3, 5, shade)
  px(4, 5, shade)
  for (const x of [2, 3, 4, 5]) px(x, 6, 'rgba(90,30,20,0.45)')
}

/** A skin picture that has loaded, and whether the game draws its hat layer. */
interface SkinFace {
  image: HTMLImageElement
  hat: boolean
}

/** Loaded skin pictures by address: the bot's head is on the page many times over, all from the same picture. */
const skinFaces = new Map<string, SkinFace>()
const skinLoads = new Map<string, Promise<void>>()
/**
 * Pictures that failed to load: when, and how many times in a row. One is asked for again after a wait that doubles
 * from SKIN_RETRY_MS to SKIN_RETRY_MAX_MS: a bot that has just joined has its picture seconds later.
 */
const skinFailures = new Map<string, { at: number; times: number }>()
const SKIN_RETRY_MS = 2000
const SKIN_RETRY_MAX_MS = 60_000

/** How long until a picture that failed is asked for again; 0 for one that has not failed. */
function skinRetryIn(src: string): number {
  const failure = skinFailures.get(src)
  if (!failure) return 0
  return Math.max(0, failure.at + Math.min(SKIN_RETRY_MAX_MS, SKIN_RETRY_MS * 2 ** (failure.times - 1)) - Date.now())
}

const skinFailed = (src: string): void => void skinFailures.set(src, { at: Date.now(), times: (skinFailures.get(src)?.times ?? 0) + 1 })

/**
 * Whether the game draws an old 64×32 skin's hat layer. When no pixel of that skin's right half (x 32–64, y 0–32) is
 * less than half opaque, the game takes it for a filled background and clears it. A 64×64 skin keeps its hat as drawn
 * (GTNH's SimpleSkinBackport applies this only to 64×32 skins, as Minecraft 1.8 does).
 */
function hatShows(image: HTMLImageElement): boolean {
  const canvas = document.createElement('canvas')
  canvas.width = 32
  canvas.height = 32
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) return true
  try {
    ctx.drawImage(image, 32, 0, 32, 32, 0, 0, 32, 32)
    const pixels = ctx.getImageData(0, 0, 32, 32).data
    for (let i = 3; i < pixels.length; i += 4) if ((pixels[i] ?? 0) < 128) return true
    return false
  } catch {
    return true
  }
}

function loadSkin(src: string): Promise<void> {
  if (skinRetryIn(src) > 0) return Promise.resolve()
  const loading = skinLoads.get(src)
  if (loading !== undefined) return loading
  const load = new Promise<void>((resolve) => {
    const image = new Image()
    image.onload = () => {
      // A skin is 64 wide and 64 high (32 for an old one)
      if (image.naturalWidth === 64 && (image.naturalHeight === 64 || image.naturalHeight === 32)) {
        skinFaces.set(src, { image, hat: image.naturalHeight === 32 ? hatShows(image) : true })
        skinFailures.delete(src)
      } else skinFailed(src)
      resolve()
    }
    image.onerror = () => {
      skinFailed(src)
      resolve()
    }
    image.src = src
  }).finally(() => skinLoads.delete(src))
  skinLoads.set(src, load)
  return load
}

/**
 * The loaded skin picture at src; null while it loads, without one, or when it could not be loaded. One that could not
 * is asked for again for as long as a head shows it.
 */
function useSkinFace(src: string | null | undefined): SkinFace | null {
  const [, loaded] = useReducer((n: number) => n + 1, 0)
  const face = src ? skinFaces.get(src) : undefined
  useEffect(() => {
    if (!src || face) return
    let mounted = true
    let retry: ReturnType<typeof setTimeout> | undefined
    const load = (): void =>
      void loadSkin(src).then(() => {
        if (!mounted) return
        if (skinFaces.has(src)) loaded()
        else retry = setTimeout(load, Math.max(skinRetryIn(src), 250))
      })
    load()
    return () => {
      mounted = false
      clearTimeout(retry)
    }
  }, [src, face])
  return face ?? null
}

/** The face as the game draws it: the head's front (x 8–16, y 8–16) made opaque, and the hat's front (x 40–48, y 8–16) over it. */
function drawSkinFace(ctx: CanvasRenderingContext2D, face: SkinFace, scale: number): void {
  const side = 8 * scale
  ctx.imageSmoothingEnabled = false
  ctx.fillStyle = '#000000'
  ctx.fillRect(0, 0, side, side)
  ctx.drawImage(face.image, 8, 8, 8, 8, 0, 0, side, side)
  if (face.hat) ctx.drawImage(face.image, 40, 8, 8, 8, 0, 0, side, side)
}

/**
 * A pixel head (8×8, scaled up). With `skin`, the address of a skin picture (the bot's own: /api/bot/skin.png), the
 * face that skin has in the game; while it loads, without one, or when it cannot be loaded, a face made from the name.
 */
export function PlayerHead({ name, skin, scale = 5 }: { name: string; skin?: string | null | undefined; scale?: number }) {
  const { _ } = useTranslation()
  const face = useSkinFace(skin)
  return (
    <PixelCanvas
      className="head [image-rendering:pixelated] rounded-sm flex-none"
      width={8 * scale}
      height={8 * scale}
      label={_("{{name}}'s avatar", { name })}
      drawKey={`${name}/${scale}/${face ? skin : ''}`}
      draw={(ctx) => (face ? drawSkinFace(ctx, face, scale) : drawNameFace(ctx, name, scale))}
    />
  )
}
