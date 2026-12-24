'use client'

// Images: pictures you give it to make pixel art from or to use as a reference, kept in the brain's data directory.

import { type ChangeEvent, type SyntheticEvent, useRef, useState } from 'react'
import { ActButton, Empty, Field, LoadError } from '@/components/ui'
import { useTranslation } from '@/i18n'
import { apiUrl } from '@/lib/bot'
import { api } from '@/lib/api'
import { fileSize, when } from '@/lib/format'
import { toast } from '@/lib/toast'
import { type PaneProps, usePaneList } from './pane'
import { type Shrunk, shrinkToPng } from './shrink'
import { errorMessage } from './text'
import type { ImageInfo, ImageList, ImageUpload } from './types'

/** The name a file suggests: only letters, digits, Chinese characters, underscores and hyphens. */
const nameOf = (file: string): string =>
  file
    .replace(/\.[^.]*$/, '')
    .replace(/[^\p{L}\p{N}_-]+/gu, '_')
    .replace(/^[_-]+/, '')
    .slice(0, 40) || 'image'

function UploadForm({ list, maxSide, onSaved }: { list: ImageInfo[]; maxSide: number; onSaved: (next: ImageUpload) => void }) {
  const { _ } = useTranslation()
  const [name, setName] = useState('')
  const [note, setNote] = useState<{ text: string; bad: boolean } | null>(null)
  // The image, scaled and ready to send; the upload button waits for it
  const [ready, setReady] = useState<Shrunk | null>(null)
  const [sending, setSending] = useState(false)
  // A file chosen while the last one was still being scaled wins
  const picks = useRef(0)

  const chose = async (ev: ChangeEvent<HTMLInputElement>) => {
    const chosen = ev.target.files?.[0]
    const pick = ++picks.current
    setReady(null)
    if (!chosen) {
      setNote(null)
      return
    }
    setName(nameOf(chosen.name))
    try {
      const shrunk = await shrinkToPng(chosen, maxSide)
      if (pick !== picks.current) return
      setNote({
        text:
          shrunk.from === `${shrunk.width}×${shrunk.height}`
            ? _('{{name}}, {{width}}×{{height}} pixels.', { name: chosen.name, width: shrunk.width, height: shrunk.height })
            : _('{{name}}, originally {{from}}; it will be scaled to {{width}}×{{height}} pixels before uploading.', {
                name: chosen.name,
                from: shrunk.from,
                width: shrunk.width,
                height: shrunk.height,
              }),
        bad: false,
      })
      setReady(shrunk)
    } catch (e) {
      if (pick === picks.current) setNote({ text: errorMessage(e), bad: true })
    }
  }

  const submit = async (ev: SyntheticEvent<HTMLFormElement>) => {
    ev.preventDefault()
    const wanted = name.trim()
    if (!ready || !wanted) {
      toast(_('First choose an image and give it a name'), true)
      return
    }
    if (list.some((i) => i.name === wanted) && !confirm(_('There is already an image called "{{name}}". Overwrite it with this one?', { name: wanted }))) return
    setSending(true)
    try {
      const next = await api<ImageUpload>('POST', '/images', { name: wanted, data: ready.data })
      toast(_('Uploaded {{name}}', { name: next.saved?.name ?? wanted }))
      onSaved(next)
    } catch (e) {
      setNote({ text: _('Upload failed: {{message}}', { message: errorMessage(e) }), bad: true })
      setSending(false)
    }
  }

  return (
    <form
      className="card"
      onSubmit={(ev) => {
        void submit(ev)
      }}
    >
      <h2>{_('Upload an image')}</h2>
      <p className="muted">
        {_(
          "Images for it to make pixel art from or to use as a reference. Any format works: the browser first scales the image to at most {{maxSide}} pixels on the longest side, then sends it to the brain. In chat, just tell it the image's name.",
          { maxSide },
        )}
      </p>
      <div className="fields">
        <div>
          <label htmlFor="img-file">{_('File')}</label>
          <input
            id="img-file"
            type="file"
            accept="image/*"
            onChange={(ev) => {
              void chose(ev)
            }}
          />
          <p className={note?.bad ? 'error' : 'hint'}>{note ? note.text : _('No file chosen yet.')}</p>
        </div>
        <Field
          label={_('Image name')}
          htmlFor="img-name"
          hint={_('Letters, digits, Chinese characters, underscores and hyphens. You and it both refer to the image by this name.')}
        >
          <input
            id="img-name"
            type="text"
            maxLength={40}
            placeholder={_('Filled in when you choose a file; you can change it')}
            spellCheck={false}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </Field>
      </div>
      <div className="row">
        <button type="submit" className="primary" disabled={ready === null || sending}>
          {_('Upload')}
        </button>
      </div>
    </form>
  )
}

export function ImagesPane({ active, visit }: Omit<PaneProps, 'viewer'>) {
  const { _ } = useTranslation()
  const images = usePaneList<ImageList>('/images', active, visit)
  // Each upload starts a fresh form
  const [forms, setForms] = useState(0)

  if (images.failed) return <LoadError message={_('Could not get the list of images: {{message}}', { message: images.failed.message })} retry={images.reload} />
  if (!images.data) return <p className="muted loading">{_('Loading…')}</p>
  const data = images.data
  const list = data.images ?? []

  return (
    <div className="stack">
      <div className="card">
        <h2>{_('Images ({{n}})', { n: list.length })}</h2>
        {list.length === 0 ? (
          <Empty title={_('No images yet')} hint={_('Upload one below, then tell it "make pixel art from the image xx".')} />
        ) : (
          <ul className="plain">
            {list.map((i) => (
              <li key={i.name} className="items-center">
                <img
                  className="thumb size-11 object-contain bg-raised rounded-sm [image-rendering:pixelated] self-center"
                  alt=""
                  loading="lazy"
                  src={apiUrl(`/images/file?name=${encodeURIComponent(i.name)}&t=${i.uploadedAt}`)}
                />
                <div className="grow">
                  <span className="mono">{i.name}</span>
                </div>
                <span className="muted">
                  {_('{{width}}×{{height}} pixels, {{size}}, {{when}}', {
                    width: i.width,
                    height: i.height,
                    size: fileSize(i.bytes),
                    when: when(i.uploadedAt),
                  })}
                </span>
                <ActButton
                  className="small danger"
                  run={() => (confirm(_('Delete the image "{{name}}"?', { name: i.name })) ? api<ImageList>('DELETE', '/images', { name: i.name }) : undefined)}
                  ok={_('Deleted {{name}}', { name: i.name })}
                  after={(next) => {
                    if (next) images.set(next)
                  }}
                >
                  {_('Delete')}
                </ActButton>
              </li>
            ))}
          </ul>
        )}
        <p className="hint">{_("Up to {{max}} are kept, in the brain's data directory.", { max: data.max ?? 30 })}</p>
      </div>
      <UploadForm
        key={forms}
        list={list}
        maxSide={data.maxSide ?? 256}
        onSaved={(next) => {
          images.set(next)
          setForms((n) => n + 1)
        }}
      />
    </div>
  )
}
