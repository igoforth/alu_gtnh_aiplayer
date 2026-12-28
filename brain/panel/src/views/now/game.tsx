'use client'

// The right of the "Now" page: it in the game. Hearts and drumsticks, position and facing, the inventory (the game's
// own grid), the screen it has open, the picked slot's details, other players, and a top-down map of the ground
// around it.

import { useEffect, useRef, useState } from 'react'
import { FoodBar, Hearts } from '@/components/sprites'
import { InventoryPanel, ItemTip, ScreenPanel, SlotDetail, type SlotPick, pickedSlot } from '@/components/items'
import { ActButton, Empty, Kv } from '@/components/ui'
import { _, useTranslation } from '@/i18n'
import { api } from '@/lib/api'
import { actions, presenceOf, refresh, usePanel } from '@/lib/data'
import { bearing, dimName, facing, gameClock, pos } from '@/lib/game'
import { aboutBot, createStore } from '@/lib/store'
import type { LiveGame, MiniMap, PlayerView, ThreatView } from './types'

/** Which way it faces, and whether it is looking down or up. */
function headText(live: LiveGame): string {
  const way = facing(live.yaw) || '?'
  if (typeof live.pitch !== 'number' || Math.abs(live.pitch) <= 30) return way
  return live.pitch > 0 ? _('{{facing}}, looking down', { facing: way }) : _('{{facing}}, looking up', { facing: way })
}

function Hud({ live }: { live: LiveGame }) {
  const { _ } = useTranslation()
  const world = live.world
  const facts: string[] = []
  if (live.onGround === false && !live.inWater) facts.push(_('in the air'))
  if (live.inWater) facts.push(_('in water'))
  return (
    <div className="hud">
      <div className="flex justify-between items-center mb-1.5">
        <Hearts health={live.health} max={live.maxHealth} />
        <FoodBar food={live.food} />
      </div>
      <div className="hud-facts flex flex-wrap gap-x-3 gap-y-1 items-center text-sm text-muted mb-2 tabular-nums">
        <span title={_('Health')}>{_('HP {{health}}/{{max}}', { health: live.health == null ? '?' : Math.ceil(live.health), max: live.maxHealth ?? 20 })}</span>
        <span title={_('Food level')}>{_('Food {{food}}/20', { food: live.food ?? '?' })}</span>
        {live.xpLevel != null ? (
          <span className="text-[#8fd94a]" title={_('Experience level')}>
            {_('Level {{level}}', { level: live.xpLevel })}
          </span>
        ) : null}
        {live.settings?.invulnerable ? (
          <span className="chip" title={_('Takes no damage. Change it in Settings → Player')}>
            {_('Invulnerable')}
          </span>
        ) : (
          <span className="chip warn" title={_('Can be hurt and can die. Change it in Settings → Player')}>
            {_('Can be hurt')}
          </span>
        )}
        {live.settings?.hunger ? (
          <span className="chip warn" title={_('Its food level drops. Change it in Settings → Player')}>
            {_('Gets hungry')}
          </span>
        ) : null}
        {live.settings?.invulnerable !== true && live.settings?.defends === false ? (
          <span className="chip warn" title={_('It does nothing by itself about creatures that come after it. Change it in Settings → Player')}>
            {_('Does not defend itself')}
          </span>
        ) : null}
      </div>
      {live.threat ? <Threat threat={live.threat} /> : null}
      <Kv
        pairs={[
          [
            _('Position'),
            <span key="pos">
              <span className="mono">{pos(live.block ?? live.pos)}</span>
              {` · ${dimName(live.dim)}`}
            </span>,
          ],
          [_('Facing'), `${headText(live)}${facts.length > 0 ? ` · ${facts.join(_(', '))}` : ''}`],
          world
            ? [
                _('World'),
                `${world.isDay === false ? _('Night') : _('Day')} ${gameClock(world.dayTime)}${world.raining ? ` · ${_('raining')}` : ''}${world.tps != null ? ` · TPS ${world.tps}` : ''}`,
              ]
            : null,
        ]}
      />
    </div>
  )
}

/** How far another player is, in which direction, and how much higher or lower. */
function whereIs(p: PlayerView): string {
  const dist = p.dist ?? 0
  const n = dist < 10 ? dist : Math.round(dist)
  const far = n === 1 ? _('1 block') : _('{{n}} blocks', { n })
  const direction = bearing(p.dx ?? 0, p.dz ?? 0) || _('Same spot')
  const dy = p.dy ?? 0
  if (Math.abs(dy) < 3) return `${far} · ${direction}`
  return `${far} · ${dy > 0 ? _('{{direction}}, {{n}} up', { direction, n: dy }) : _('{{direction}}, {{n}} down', { direction, n: -dy })}`
}

function Players({ live }: { live: LiveGame }) {
  const { _ } = useTranslation()
  const players = live.players ?? []
  return (
    <div className="card near">
      <div className="card-head">
        <h3>{_('Other players')}</h3>
        <span className="muted">{players.length === 0 ? '' : _('{{n}} online', { n: players.length })}</span>
      </div>
      {players.length === 0 ? (
        <p className="muted">{_('Nobody else is on the server right now.')}</p>
      ) : (
        <ul className="plain">
          {players.map((p) => (
            <li key={p.name}>
              <span className="grow">
                {p.name}
                {p.isBot ? <span className="chip">bot</span> : null}
              </span>
              <span className="muted">{p.dist !== null ? whereIs(p) : live.online ? dimName(p.dim) : ''}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

// ── The top-down map ──

/** How often the map is asked for again. */
const MAP_EVERY_MS = 10_000

/** The last map (kept between visits) and when it was asked for. */
const mapStore = createStore<MiniMap | null>(null)
let lastMapAt = 0
aboutBot(() => {
  lastMapAt = 0
})

const NO_MAP: MiniMap = {
  available: false,
  x1: 0,
  z1: 0,
  width: 0,
  depth: 0,
  palette: [],
  tops: [],
  heights: [],
  unloaded: 0,
  self: { x: 0, z: 0, yaw: null },
  players: [],
}

async function pollMap(): Promise<void> {
  lastMapAt = Date.now()
  try {
    mapStore.set(await api<MiniMap>('GET', '/minimap'))
  } catch (e) {
    const err = e as { status?: number; message?: string }
    if (err.status === 401) return
    mapStore.set({ ...NO_MAP, reason: err.message ?? String(e) })
  }
}

/** The map's pixels per block: as big as fits 344 pixels, at least 2. */
const mapScale = (data: MiniMap): number => Math.max(2, Math.floor(344 / Math.max(data.width, data.depth)))

function drawMap(ctx: CanvasRenderingContext2D, data: MiniMap, scale: number): void {
  const width = data.width * scale
  const height = data.depth * scale
  ctx.fillStyle = '#17191c'
  ctx.fillRect(0, 0, width, height)
  for (let z = 0; z < data.depth; z++) {
    for (let x = 0; x < data.width; x++) {
      const i = z * data.width + x
      const top = data.tops[i] ?? -1
      const y = data.heights[i] ?? -1
      const kind = data.palette[top]
      if (!kind || y < 0) continue
      // Shaded the way the game's map is: lighter than the block to the north when higher, darker when lower
      const north = z > 0 ? (data.heights[i - data.width] ?? y) : y
      const shade = kind.liquid ? 1 : y > north ? 1.14 : y < north ? 0.8 : 1
      const [r = 0, g = 0, b = 0] = kind.color
      ctx.fillStyle = `rgb(${Math.min(255, Math.round(r * shade))},${Math.min(255, Math.round(g * shade))},${Math.min(255, Math.round(b * shade))})`
      ctx.fillRect(x * scale, z * scale, scale, scale)
    }
  }
  const mark = (px: number, pz: number, color: string, size: number) => {
    ctx.fillStyle = '#000'
    ctx.fillRect(px - size / 2 - 1, pz - size / 2 - 1, size + 2, size + 2)
    ctx.fillStyle = color
    ctx.fillRect(px - size / 2, pz - size / 2, size, size)
  }
  ctx.font = '11px system-ui, sans-serif'
  ctx.textBaseline = 'middle'
  for (const p of data.players) {
    const px = (p.x - data.x1) * scale
    const pz = (p.z - data.z1) * scale
    mark(px, pz, p.isBot ? '#9aa4ad' : '#ffd84a', 6)
    ctx.fillStyle = 'rgba(0,0,0,0.7)'
    ctx.fillRect(px + 6, pz - 7, ctx.measureText(p.name).width + 6, 14)
    ctx.fillStyle = '#fff'
    ctx.fillText(p.name, px + 9, pz)
  }
  // It: an arrow pointing the way it faces
  const sx = (data.self.x - data.x1) * scale
  const sz = (data.self.z - data.z1) * scale
  ctx.save()
  ctx.translate(sx, sz)
  // yaw 0 faces south (down the canvas), 90 west
  ctx.rotate(((data.self.yaw ?? 180) * Math.PI) / 180)
  ctx.beginPath()
  ctx.moveTo(0, 8)
  ctx.lineTo(-6, -6)
  ctx.lineTo(0, -2)
  ctx.lineTo(6, -6)
  ctx.closePath()
  ctx.fillStyle = '#fff'
  ctx.strokeStyle = '#000'
  ctx.lineWidth = 2
  ctx.stroke()
  ctx.fill()
  ctx.restore()
}

function MapCanvas({ data }: { data: MiniMap }) {
  const { _ } = useTranslation()
  const ref = useRef<HTMLCanvasElement>(null)
  // What the pointer is over, for this map (a new map puts the note back)
  const [hover, setHover] = useState<{ data: MiniMap; text: string } | null>(null)
  const scale = mapScale(data)
  const width = data.width * scale
  const height = data.depth * scale
  useEffect(() => {
    const ctx = ref.current?.getContext('2d')
    if (ctx) drawMap(ctx, data, scale)
  }, [data, scale])
  return (
    <>
      <canvas
        ref={ref}
        className="block [image-rendering:pixelated] border-2 border-black rounded-[2px] mx-auto max-w-full"
        role="img"
        aria-label={_('Top-down view of the ground around it')}
        width={width}
        height={height}
        data-scale={scale}
        style={{ width: `${width}px`, height: `${height}px` }}
        onMouseMove={(ev) => {
          const rect = ev.currentTarget.getBoundingClientRect()
          const x = Math.floor((ev.clientX - rect.left) / scale)
          const z = Math.floor((ev.clientY - rect.top) / scale)
          const i = z * data.width + x
          const kind = data.palette[data.tops[i] ?? -1]
          setHover({
            data,
            text: kind
              ? `${_('{{block}} ({{x}}, {{y}}, {{z}})', { block: kind.name ?? kind.id, x: data.x1 + x, y: data.heights[i], z: data.z1 + z })}${kind.known ? '' : ` · ${_('not in the color table; the color only tells it apart')}`}`
              : _('({{x}}, {{z}}) no surface, or the chunk is not loaded', { x: data.x1 + x, z: data.z1 + z }),
          })
        }}
      />
      <p className="hint min-h-[2.6em]">
        {hover?.data === data ? hover.text : _('The white arrow is it (pointing the way it faces); yellow dots are players. Hover to see what block is there.')}
      </p>
      {data.unloaded > 0 ? (
        <p className="hint">
          {data.unloaded === 1
            ? _('1 column is in an unloaded chunk and is drawn dark.')
            : _('{{n}} columns are in unloaded chunks and are drawn dark.', { n: data.unloaded })}
        </p>
      ) : null}
    </>
  )
}

/**
 * The map. It is asked for only while it is in view and the page is in the foreground (one world.scan looks at over two
 * thousand columns), every ten seconds.
 */
function MapBlock() {
  const { _ } = useTranslation()
  const data = mapStore.use()
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    let visible = false
    const poll = () => {
      if (visible && !document.hidden) void pollMap()
    }
    const seen = new IntersectionObserver((entries) => {
      visible = entries.some((e) => e.isIntersecting)
      if (Date.now() - lastMapAt > MAP_EVERY_MS) poll()
    })
    seen.observe(el)
    const timer = setInterval(poll, MAP_EVERY_MS)
    return () => {
      seen.disconnect()
      clearInterval(timer)
    }
  }, [])
  return (
    <div ref={ref} className="card map">
      <div className="card-head">
        <h3>{_('Top-down map')}</h3>
        <span className="muted">{data?.available ? _('{{width}}×{{depth}} blocks, north up', { width: data.width, depth: data.depth }) : ''}</span>
      </div>
      {!data ? (
        <p className="muted">{_('Looking…')}</p>
      ) : !data.available ? (
        <p className="muted">{_('Cannot see: {{reason}}', { reason: data.reason })}</p>
      ) : (
        <MapCanvas data={data} />
      )}
    </div>
  )
}

// ── The column ──

/** The slot picked last, kept between visits. */
const pickStore = createStore<SlotPick | null>(null)

function Online({ live }: { live: LiveGame }) {
  const pick = pickStore.use()
  const onPick = (picked: SlotPick) => pickStore.set(picked)
  return (
    <>
      <div className="card game">
        <Hud live={live} />
      </div>
      <div className="flex flex-col gap-2.5 items-center">
        <InventoryPanel live={live} onPick={onPick} />
        {live.screen ? <ScreenPanel screen={live.screen} looks={live.looks} onPick={onPick} /> : null}
        <div className="w-88 max-w-full">
          <SlotDetail slot={pickedSlot(live, pick)} />
        </div>
      </div>
      <Players live={live} />
      <MapBlock />
      <ItemTip />
    </>
  )
}

/** How many of each kind: "2× Zombie, Skeleton". */
export function threatKinds(threat: ThreatView): string {
  const kinds = new Map<string, number>()
  for (const t of threat.threats ?? []) kinds.set(t.kind, (kinds.get(t.kind) ?? 0) + 1)
  return [...kinds].map(([kind, count]) => (count > 1 ? `${count}× ${kind}` : kind)).join(_(', '))
}

/** What its body is doing about what is after it, in a word. */
export function threatWord(state: string | undefined): string {
  return state === 'fight' ? _('Fighting') : state === 'evade' ? _('Getting away') : state === 'cornered' ? _('Cornered') : _('Under threat')
}

/** Creatures are after it: what its body is doing, what they are, and the odds it weighed. */
function Threat({ threat }: { threat: ThreatView }) {
  const { _ } = useTranslation()
  const w = threat.weighing
  const them = threatKinds(threat)
  return (
    <div className="flex flex-wrap gap-x-3 gap-y-1 items-center text-sm mb-2 tabular-nums" data-threat={threat.state}>
      <span
        className={`chip ${threat.state === 'fight' ? 'warn' : 'bad'}`}
        title={_('Its body deals with creatures that come after it by itself; its task waits meanwhile')}
      >
        {threatWord(threat.state)}
      </span>
      <span>{threat.more ? _('{{them}} and {{more}} more', { them, more: threat.more }) : them}</span>
      {w?.secondsToKillThem != null && w.secondsToBeKilled != null ? (
        <span
          className="text-muted"
          title={_('How long it needs to kill them with {{weapon}}, and how long they need to kill it', { weapon: w.weapon ?? '?' })}
        >
          {_('kills them in {{kill}} s · dies in {{die}} s', { kill: w.secondsToKillThem, die: w.secondsToBeKilled })}
        </span>
      ) : null}
      {threat.task ? <span className="text-muted">{_('task {{task}} waits', { task: threat.task })}</span> : null}
    </div>
  )
}

export function Game() {
  const { _ } = useTranslation()
  const s = usePanel()
  const live = s.live as LiveGame | null
  if (!live) {
    return (
      <div className="card">
        <p className="muted">{_('Looking at it in the game…')}</p>
      </div>
    )
  }
  if (live.online) return <Online live={live} />
  const connected = live.connected
  return (
    <>
      <div className="card">
        {connected && presenceOf(s).why === 'idle' ? (
          <Empty
            title={_('Nobody around, so it went offline by itself')}
            hint={_(
              'Automatic presence is on: with no real players on the server and nothing on its hands, it went offline. It comes back by itself when a real player joins, you send an instruction here, or one of its reminders is due; you can also click “Bring online” now.',
            )}
          />
        ) : (
          <Empty
            title={connected ? _('{{name}} is not online', { name: live.name }) : _('Not connected to the game')}
            hint={
              connected
                ? _(
                    'It is not in the game, so its health, position and inventory cannot be seen. Click “Bring online” at the top left to bring it into the game.',
                  )
                : _('{{reason}}. Set up the connection in Settings → Game connection.', { reason: live.reason ?? '' })
            }
          />
        )}
        {connected ? (
          <div className="row center">
            <ActButton className="primary" run={actions.spawn} ok={_('Brought it online')} after={() => void refresh()}>
              {_('Bring online')}
            </ActButton>
          </div>
        ) : (
          <div className="row center">
            <a className="button" href="#settings/game">
              {_('Open settings')}
            </a>
          </div>
        )}
      </div>
      {connected && (live.players ?? []).length > 0 ? <Players live={live} /> : null}
    </>
  )
}
