'use client'

// The form the Build page's uploads share: a file, what was found out about it, and the name to keep it under.

import type { ReactNode } from 'react'
import { Field } from '@/components/ui'
import { useTranslation } from '@/i18n'

/** What is known of the chosen file; `bad`: why it cannot be used. */
export interface FileNote {
  text: string
  bad: boolean
}

interface UploadCardProps {
  /** The start of the inputs' ids. */
  id: string
  title: string
  about: string
  accept: string
  /** The viewer chose a file, or took the choice back. */
  onFile: (file: File | undefined) => void
  note: FileNote | null
  nameLabel: string
  nameHint: ReactNode
  maxLength: number
  name: string
  onName: (name: string) => void
  ready: boolean
  onSubmit: () => Promise<void>
}

export function UploadCard({ id, title, about, accept, onFile, note, nameLabel, nameHint, maxLength, name, onName, ready, onSubmit }: UploadCardProps) {
  const { _ } = useTranslation()
  return (
    <form
      className="card"
      onSubmit={(ev) => {
        ev.preventDefault()
        void onSubmit()
      }}
    >
      <h2>{title}</h2>
      <p className="muted">{about}</p>
      <div className="fields">
        <div>
          <label htmlFor={`${id}-file`}>{_('File')}</label>
          <input id={`${id}-file`} type="file" accept={accept} onChange={(ev) => onFile(ev.target.files?.[0])} />
          <p className={note?.bad ? 'error' : 'hint'}>{note ? note.text : _('No file chosen yet.')}</p>
        </div>
        <Field label={nameLabel} htmlFor={`${id}-name`} hint={nameHint}>
          <input
            id={`${id}-name`}
            type="text"
            maxLength={maxLength}
            placeholder={_('Filled in when you choose a file; you can change it')}
            spellCheck={false}
            value={name}
            onChange={(ev) => onName(ev.target.value)}
          />
        </Field>
      </div>
      <div className="row">
        <button type="submit" className="primary" disabled={!ready}>
          {_('Upload')}
        </button>
      </div>
    </form>
  )
}
