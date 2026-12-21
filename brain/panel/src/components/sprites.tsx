'use client'

// Pixel art drawn on a canvas from pixel tables, no image files: hearts, drumsticks and a player's head.
// Scaled up by whole numbers and never smoothed (image-rendering: pixelated in the stylesheet).

import { useEffect, useRef } from 'react'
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
      className="pips"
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

/** A pixel head (8×8, scaled up): hair, skin and eye colors come from the name, so a name always has the same face. Not the game's skin. */
export function PlayerHead({ name, scale = 5 }: { name: string; scale?: number }) {
  const { _ } = useTranslation()
  return (
    <PixelCanvas
      className="head"
      width={8 * scale}
      height={8 * scale}
      label={_("{{name}}'s avatar", { name })}
      drawKey={`${name}/${scale}`}
      draw={(ctx) => {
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
      }}
    />
  )
}
