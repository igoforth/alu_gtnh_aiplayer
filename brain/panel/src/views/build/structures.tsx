'use client'

// Multiblock structures: how a multiblock machine is built at each tier (the game's hologram projector), from the
// packdata's structures.jsonl. Search by name; each tier has its materials and a 3D preview.

import { useCallback, useEffect, useRef, useState } from 'react'
import { LoadError } from '@/components/ui'
import { Viewer3D } from '@/components/viewer3d'
import { useTranslation } from '@/i18n'
import { api, errorText, sessionLost } from '@/lib/api'
import { num } from '@/lib/format'
import { sizeText, structureProblem } from './text'
import type { Machine, StructureList, StructureModel } from './types'
import { aboutBot } from '@/lib/store'

/** The machine shown under the list: its structure at one tier, or why it did not load. */
type Detail = { machine: Machine; model: StructureModel } | { error: string }

interface Shown {
  /** The search the list answers. */
  query: string
  list: StructureList
  /** The machine clicked (id/meta). */
  picked?: string | undefined
  detail?: Detail | undefined
}

/** The list does not change while the brain runs: it is loaded once, and kept with the machine shown while the page is left. */
let kept: Shown | undefined
aboutBot(() => {
  kept = undefined
})

const machineKey = (m: Machine): string => `${m.id}/${m.meta}`

function StructureDetail({ machine, model, pick }: { machine: Machine; model: StructureModel; pick: (machine: Machine, tier: number) => void }) {
  const { _ } = useTranslation()
  const notes = [...model.info, ...model.structureInfo].filter((line) => !/^-{5,}$/.test(line.trim()))
  return (
    <>
      <h3>{_('{{name}}, tier {{tier}} ({{size}}, controller facing south)', { name: model.name, tier: model.tier, size: sizeText(model.size) })}</h3>
      {model.tiers.length > 1 ? (
        <div className="row">
          {model.tiers.map((tier) => (
            <button key={tier} type="button" className="small" aria-pressed={tier === model.tier} onClick={() => pick(machine, tier)}>
              {_('Tier {{tier}}', { tier })}
            </button>
          ))}
        </div>
      ) : null}
      <h4>{_('Materials')}</h4>
      <div className="items">
        {model.blocks.map((b) => (
          <span key={b.id} className="item bg-raised rounded-sm py-0.25 px-1.75 text-sm [&.by-hand]:[outline:1px_dashed_#6a531d]" title={b.id}>
            {`${b.name ?? b.id} × ${num(b.n)}`}
          </span>
        ))}
      </div>
      <Viewer3D scene={model} />
      {notes.length > 0 ? (
        <details className="fold">
          <summary>{_("The machine's own description")}</summary>
          <pre className="code">{notes.join('\n')}</pre>
        </details>
      ) : null}
    </>
  )
}

export function StructuresPane({ active, visit }: { active: boolean; visit: unknown }) {
  const { _ } = useTranslation()
  const [shown, setShown] = useState<Shown | undefined>(kept)
  const [failed, setFailed] = useState<{ query: string; message: string } | null>(null)
  const [search, setSearch] = useState(kept?.query ?? '')
  // The newest search and the newest machine clicked: older answers are dropped
  const searches = useRef(0)
  const picks = useRef(0)

  useEffect(() => {
    kept = shown
  }, [shown])

  const load = useCallback(async (query: string) => {
    const n = ++searches.current
    try {
      const list = await api<StructureList>('GET', `/structures?q=${encodeURIComponent(query)}`)
      if (n !== searches.current) return
      picks.current += 1
      setShown({ query, list })
      setFailed(null)
    } catch (e) {
      if (n !== searches.current || sessionLost(e)) return
      setShown(undefined)
      setFailed({ query, message: errorText(e) })
    }
  }, [])

  // Loaded the first time the tab is shown, and again on a later visit only if it did not load
  const loaded = useRef(shown !== undefined)
  useEffect(() => {
    loaded.current = shown !== undefined
  }, [shown])
  // biome-ignore lint/correctness/useExhaustiveDependencies: visit is the trigger: every arrival at the tab checks again
  useEffect(() => {
    if (active && !loaded.current) void load('')
  }, [active, visit, load])

  const pick = useCallback(async (machine: Machine, tier: number | undefined) => {
    const n = ++picks.current
    setShown((s) => s && { ...s, picked: machineKey(machine) })
    let detail: Detail
    try {
      const model = await api<StructureModel>('GET', `/structures/model?id=${encodeURIComponent(machine.id)}&meta=${machine.meta}&tier=${tier ?? ''}`)
      detail = { machine, model }
    } catch (e) {
      detail = { error: structureProblem(e) }
    }
    if (n === picks.current) setShown((s) => s && { ...s, detail })
  }, [])

  if (failed)
    return (
      <LoadError
        message={_('Could not get the list of multiblock structures: {{message}}', { message: failed.message })}
        retry={() => void load(failed.query)}
      />
    )
  if (!shown) return <p className="muted loading">{_('Loading…')}</p>
  const { list, picked, detail } = shown
  const hint = !list.available
    ? _('The brain does not have this data.')
    : list.machines.length === 0
      ? _('No multiblock machine has these words in its name.')
      : list.total > list.machines.length
        ? _('{{total}} multiblock machines; the first {{shown}} are listed here, so search by name to narrow it down. Click one to see how it is built.', {
            total: list.total,
            shown: list.machines.length,
          })
        : list.total === 1
          ? _('1 multiblock machine. Click it to see how it is built.')
          : _('{{total}} multiblock machines. Click one to see how it is built.', { total: list.total })

  return (
    <div className="card">
      <h2>{_('Multiblock structures')}</h2>
      <p className="muted">{hint}</p>
      {list.available ? (
        <div className="row nowrap">
          <div className="fill">
            <input
              type="search"
              // The example is a machine's name as the game has it in the viewer's language
              placeholder={_('Machine name, e.g. {{example}}', { example: _('Steam Centrifuge') })}
              value={search}
              aria-label={_('Search multiblock machines')}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void load(search)
              }}
            />
          </div>
          <button type="button" onClick={() => void load(search)}>
            {_('Search')}
          </button>
        </div>
      ) : null}
      <div className="row machines my-2.5 max-h-55 overflow-y-auto">
        {list.machines.map((m) => (
          <button
            key={machineKey(m)}
            type="button"
            className="small"
            // Nothing is pressed until one is clicked
            aria-pressed={picked === undefined ? undefined : picked === machineKey(m)}
            onClick={() => void pick(m, m.tiers[0])}
          >
            {m.tiers.length > 1 ? _('{{name}} ({{tiers}} tiers)', { name: m.name, tiers: m.tiers.length }) : m.name}
          </button>
        ))}
      </div>
      <div className="stack">
        {detail === undefined ? null : 'error' in detail ? (
          <p className="error">{detail.error}</p>
        ) : (
          <StructureDetail machine={detail.machine} model={detail.model} pick={(machine, tier) => void pick(machine, tier)} />
        )}
      </div>
    </div>
  )
}
