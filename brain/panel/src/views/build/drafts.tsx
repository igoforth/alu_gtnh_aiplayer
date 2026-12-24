'use client'

// Drafts: buildings it designed by writing programs, still only on the brain's side. View one (the 3D preview and the
// sketches), publish it to the game as a schematic, or delete it.

import { useEffect, useState } from 'react'
import { ActButton, Empty, LoadError } from '@/components/ui'
import { useTranslation } from '@/i18n'
import { act, api } from '@/lib/api'
import { num, when } from '@/lib/format'
import { toast } from '@/lib/toast'
import { type PaneProps, usePaneList } from './pane'
import { sizeText } from './text'
import type { DraftList, DraftSummary, DraftView } from './types'
import { ViewerBox, ViewerCard, draftPictureUrl } from './viewer'

function DraftRow({
  d,
  current,
  open,
  onList,
}: {
  d: DraftSummary
  current: boolean
  open: (name: string) => Promise<void>
  onList: (next: DraftList) => void
}) {
  const { _ } = useTranslation()
  // The thumbnail opens it too, and the View button is busy meanwhile either way
  const [opening, setOpening] = useState(false)
  const view = async () => {
    setOpening(true)
    await act(() => open(d.name))
    setOpening(false)
  }
  return (
    <li className={`items-center ${current ? 'current' : ''}`}>
      <img
        className="draft-thumb w-14 h-10 object-contain rounded-sm cursor-pointer flex-none"
        src={draftPictureUrl(d, { plain: '1', size: '96' })}
        alt=""
        loading="lazy"
        onClick={() => {
          void view()
        }}
      />
      <div className="grow">
        <span className="mono">{d.name}</span>
      </div>
      <span className="muted" title={_('East–west (x) × height (y) × north–south (z)')}>
        {d.blocks === 1
          ? _('{{size}}, 1 block, {{when}}', { size: sizeText(d.size), when: when(d.savedAt) })
          : _('{{size}}, {{n}} blocks, {{when}}', { size: sizeText(d.size), n: num(d.blocks), when: when(d.savedAt) })}
      </span>
      <button
        type="button"
        className="small"
        disabled={opening}
        onClick={() => {
          void view()
        }}
      >
        {_('View')}
      </button>
      <ActButton
        className="small"
        run={() =>
          confirm(
            _(
              'Publish the draft "{{name}}" as a schematic on the game server? A schematic with the same name will be overwritten. Once published, it can build from it.',
              {
                name: d.name,
              },
            ),
          )
            ? api<{ saved?: { name?: string } }>('POST', '/drafts/publish', { name: d.name })
            : undefined
        }
        after={(res) => {
          if (res) toast(_('Published as the schematic {{name}}', { name: res.saved?.name ?? d.name }))
        }}
      >
        {_('Publish to game')}
      </ActButton>
      <ActButton
        className="small danger"
        run={() =>
          confirm(_('Delete the draft "{{name}}"? Schematics already published to the game are not affected.', { name: d.name }))
            ? api<DraftList>('DELETE', '/drafts', { name: d.name })
            : undefined
        }
        ok={_('Deleted {{name}}', { name: d.name })}
        after={(next) => {
          if (next) onList(next)
        }}
      >
        {_('Delete')}
      </ActButton>
    </li>
  )
}

export function DraftsPane({ active, visit, viewer }: PaneProps) {
  const { _ } = useTranslation()
  const drafts = usePaneList<DraftList>('/drafts', active, visit)
  const { viewing, show, drop } = viewer
  const list = drafts.data?.drafts

  // The draft being viewed is gone (deleted here, or by it): close the viewer
  useEffect(() => {
    if (list) drop('draft', new Set(list.map((d) => d.name)))
  }, [list, drop])

  if (drafts.failed) return <LoadError message={_('Could not get the list of drafts: {{message}}', { message: drafts.failed.message })} retry={drafts.reload} />
  if (!drafts.data) return <p className="muted loading">{_('Loading…')}</p>
  const items = list ?? []
  const shown = viewing?.kind === 'draft' && items.some((d) => d.name === viewing.data.name) ? viewing : null
  const open = async (name: string) => show({ kind: 'draft', data: await api<DraftView>('GET', `/drafts/view?name=${encodeURIComponent(name)}`) })

  return (
    <>
      <div className="card">
        <h2>{_('Drafts ({{n}})', { n: items.length })}</h2>
        <p className="muted">
          {_(
            'Buildings it designed by writing programs. For now they are only on the brain side; nothing is in the game yet. If you like one, tell it, or click "Publish to game" here.',
          )}
        </p>
        {items.length === 0 ? (
          <Empty title={_('No drafts yet')} hint={_('You can ask it to "design a cute little hut", or upload an image for it to make pixel art from.')} />
        ) : (
          <ul className="plain">
            {items.map((d) => (
              <DraftRow key={d.name} d={d} current={shown?.data.name === d.name} open={open} onList={drafts.set} />
            ))}
          </ul>
        )}
        <p className="hint">
          {_('Up to {{max}} are kept. A draft stays after it is published; delete it when you no longer need it.', { max: drafts.data.max ?? 40 })}
        </p>
      </div>
      <ViewerBox id="draft-viewer" opened={shown ? String(shown.session) : null}>
        {shown ? <ViewerCard key={shown.session} v={shown} onSettings={viewer.change} onClose={viewer.close} /> : null}
      </ViewerBox>
    </>
  )
}
