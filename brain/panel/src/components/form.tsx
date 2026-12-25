'use client'

// Form fields tied to a form's values by name. A form is the pair useDraft() gives (views/settings/forms.ts): its values
// and what changes some of them; anything of that shape works.

import { type ComponentProps, type ElementType, type ReactElement, type ReactNode, type SubmitEvent, isValidElement, useState } from 'react'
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
type Names<T, V> = { [K in keyof T]-?: T[K] extends V ? K : never }[keyof T] & string

interface FieldBasics<T> {
  name: Names<T, string>
  /** Its name after the form's `ids` when not given. */
  id?: string
  label: ReactNode
  hint?: ReactNode
  /** It takes the whole width of the fields' grid. */
  wide?: boolean
  hidden?: boolean
}
type Attributes<Tag extends 'input' | 'textarea' | 'select'> = Omit<ComponentProps<Tag>, keyof FieldBasics<never> | 'value' | 'onChange' | 'form'>

/** One field of a form: which of its values it edits, its label and hint, and the control's own attributes (a select's options are its `children`). */
export type FieldSpec<T> = FieldBasics<T> &
  ((Attributes<'input'> & { control?: 'input' }) | (Attributes<'textarea'> & { control: 'textarea' }) | (Attributes<'select'> & { control: 'select' }))

/** One field. */
export function FormField<T>({ form: [values, edit], ...spec }: { form: Form<T> } & FieldSpec<T>) {
  const { control: Control = 'input', name, label, hint, wide, hidden, id = name, ...rest }: { control?: ElementType } & FieldBasics<T> = spec
  return (
    <Field label={label} htmlFor={id} hint={hint} wide={wide} hidden={hidden}>
      <Control
        id={id}
        type={Control === 'input' ? 'text' : undefined}
        {...rest}
        value={values[name] as string}
        onChange={(ev: { currentTarget: { value: string } }) => edit({ [name]: ev.currentTarget.value } as Partial<T>)}
      />
    </Field>
  )
}

/** What goes in a form's grid: a field, any other element (with its key), or false for one that does not apply. */
export type FieldList<T> = readonly (FieldSpec<T> | ReactElement | false)[]

/** The grid of a form's fields, from their descriptions. */
export function Fields<T>({ form, ids = '', fields, hidden }: { form: Form<T>; ids?: string; fields: FieldList<T>; hidden?: boolean }) {
  return (
    <div className="fields" hidden={hidden}>
      {fields.map((field) =>
        field === false || isValidElement(field) ? field : <FormField key={field.name} form={form} id={`${ids}${field.name}`} {...field} />,
      )}
    </div>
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
