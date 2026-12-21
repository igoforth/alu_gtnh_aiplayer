'use client'

// The two languages on the Player tab: the panel's (kept in this browser, applied by reloading the page) and the
// bot's own (bot.language: what it reads and says), saved with the rest of the player's settings.

import type { SubmitEvent } from 'react'
import { Field } from '@/components/ui'
import { LANGUAGES, setLanguage, useTranslation } from '@/i18n'
import { botStore, saveBot } from './bot'
import { dropDraft, useBusy, useDraft } from './forms'
import type { BotConfig } from './types'

const DRAFT = 'bot-language'

const languageOptions = LANGUAGES.map(([code, name]) => (
  <option key={code} value={code}>
    {name}
  </option>
))

export function LanguageCard({ bot }: { bot: BotConfig }) {
  const { _, lang } = useTranslation()
  const [v, edit] = useDraft(DRAFT, { spoken: bot.language ?? 'eng' })
  const [saving, run] = useBusy()
  const submit = async (ev: SubmitEvent) => {
    ev.preventDefault()
    const saved = await run(() => saveBot({ language: v.spoken }), _('Saved; takes effect from the next turn'))
    if (saved) {
      botStore.set(saved)
      dropDraft(DRAFT)
    }
  }
  return (
    <form className="card" onSubmit={(ev) => void submit(ev)}>
      <h2>{_('Language')}</h2>
      <div className="fields">
        <Field label={_('Panel language')} htmlFor="bf-panel-lang" hint={_('Only for this browser. Changing it reloads the page.')}>
          <select id="bf-panel-lang" value={lang} onChange={(ev) => setLanguage(ev.currentTarget.value === 'zho' ? 'zho' : 'eng')}>
            {languageOptions}
          </select>
        </Field>
        <Field
          label={_("{{name}}'s language", { name: bot.name })}
          htmlFor="bf-bot-lang"
          hint={_('What {{name}} reads and says: its prompts, manuals, tool results and game names.', { name: bot.name })}
        >
          <select id="bf-bot-lang" value={v.spoken} onChange={(ev) => edit({ spoken: ev.currentTarget.value })}>
            {languageOptions}
          </select>
        </Field>
      </div>
      <div className="row">
        <button type="submit" className="primary" disabled={saving}>
          {_('Save')}
        </button>
      </div>
    </form>
  )
}
