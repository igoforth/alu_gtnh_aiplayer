'use client'

// Form fields tied to a form's values by name. A form is the pair useDraft() gives (views/settings/forms.ts): its values
// and what changes some of them; anything of that shape works.

import { type ChangeEvent, type ComponentProps, type ReactNode, type SubmitEvent, useState } from 'react'
import { useTranslation } from '@/i18n'
import { act } from '@/lib/api'
import { Field } from './ui'

export type Form<T> = readonly [values: T, edit: (patch: Partial<T>) => void, ...rest: unknown[]]

/** A form whose values live in the component only; the third is the way back to where it started. */
export function useFields<T extends object>(initial: T | (() => T)) {
  const [values, setValues] = useState(initial)
  return [values, (patch: Partial<T>) => setValues((was) => ({ ...was, ...patch })), () => setValues(initial)] as const
}

/**
 * A save or other action started from a form: `busy` while it runs (its button is disabled meanwhile), the result as
 * act() gives it (lib/api.ts: shows `ok` on success, the reason on failure, undefined when it failed).
 */
export function useBusy(): [boolean, <T>(fn: () => Promise<T>, ok?: string) => Promise<T | undefined>] {
  const [busy, setBusy] = useState(false)
  const run = async <T,>(fn: () => Promise<T>, ok?: string): Promise<T | undefined> => {
    setBusy(true)
    const result = await act(fn, ok)
    setBusy(false)
    return result
  }
  return [busy, run]
}

/** The names of T's values that are of type V. */
type Names<T, V> = { [K in keyof T]-?: T[K] extends V ? K : never }[keyof T]

interface FieldProps<T> {
  form: Form<T>
  name: Names<T, string>
  id: string
  label: ReactNode
  hint?: ReactNode
  /** It takes the whole width of the fields' grid. */
  wide?: boolean
  hidden?: boolean
}
type With<T, Tag extends 'input' | 'textarea' | 'select'> = FieldProps<T> & Omit<ComponentProps<Tag>, keyof FieldProps<T> | 'value' | 'onChange' | 'form'>

const bind = <T,>([values, edit]: Form<T>, name: Names<T, string>) => ({
  value: values[name] as string,
  onChange: (ev: ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => edit({ [name]: ev.currentTarget.value } as Partial<T>),
})

export function InputField<T>({ form, name, label, hint, wide, hidden, id, ...rest }: With<T, 'input'>) {
  return (
    <Field label={label} htmlFor={id} hint={hint} wide={wide} hidden={hidden}>
      <input id={id} type="text" {...rest} {...bind(form, name)} />
    </Field>
  )
}

export function TextField<T>({ form, name, label, hint, wide, hidden, id, ...rest }: With<T, 'textarea'>) {
  return (
    <Field label={label} htmlFor={id} hint={hint} wide={wide} hidden={hidden}>
      <textarea id={id} {...rest} {...bind(form, name)} />
    </Field>
  )
}

/** Its children are the options. */
export function SelectField<T>({ form, name, label, hint, wide, hidden, id, ...rest }: With<T, 'select'>) {
  return (
    <Field label={label} htmlFor={id} hint={hint} wide={wide} hidden={hidden}>
      <select id={id} {...rest} {...bind(form, name)} />
    </Field>
  )
}

/** The row of buttons under a form: the one that sends it, and what else goes beside it. */
export function SubmitRow({ busy, label, children }: { busy: boolean; label?: string | undefined; children?: ReactNode }) {
  const { _ } = useTranslation()
  return (
    <div className="row">
      <button type="submit" className="primary" disabled={busy}>
        {label ?? _('Save')}
      </button>
      {children}
    </div>
  )
}

/** A card that is a form: its title, the fields, and its save. */
export function FormCard({
  title,
  busy,
  submitLabel,
  aside,
  onSubmit,
  children,
}: {
  title: string
  busy: boolean
  submitLabel?: string
  /** What goes beside the save button. */
  aside?: ReactNode
  onSubmit: (ev: SubmitEvent) => Promise<void>
  children: ReactNode
}) {
  return (
    <form className="card" onSubmit={(ev) => void onSubmit(ev)}>
      <h2>{title}</h2>
      {children}
      <SubmitRow busy={busy} label={submitLabel}>
        {aside}
      </SubmitRow>
    </form>
  )
}
