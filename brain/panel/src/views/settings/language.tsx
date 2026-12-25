'use client'

// The two languages on the Player tab: the panel's (kept in this browser, applied by reloading the page) and the
// bot's own (bot.language: what it reads and says), saved with the rest of the player's settings.

import { Fields, FormCard } from '@/components/form'
import { Field } from '@/components/ui'
import { LANGUAGES, setLanguage, useTranslation } from '@/i18n'
import { useBotForm } from './bot'
import type { BotConfig } from './types'

const languageOptions = LANGUAGES.map(([code, name]) => (
  <option key={code} value={code}>
    {name}
  </option>
))

export function LanguageCard({ bot }: { bot: BotConfig }) {
  const { _, lang } = useTranslation()
  const { form, v, saving, save } = useBotForm('bot-language', { spoken: bot.language ?? 'eng' }, _('Saved; takes effect from the next turn'))
  return (
    <FormCard title={_('Language')} busy={saving} onSubmit={(ev) => save(ev, { language: v.spoken })}>
      <Fields
        form={form}
        ids="bf-"
        fields={[
          <Field key="panel" label={_('Panel language')} htmlFor="bf-panel-lang" hint={_('Only for this browser. Changing it reloads the page.')}>
            <select id="bf-panel-lang" value={lang} onChange={(ev) => setLanguage(ev.currentTarget.value === 'zho' ? 'zho' : 'eng')}>
              {languageOptions}
            </select>
          </Field>,
          {
            control: 'select',
            name: 'spoken',
            id: 'bf-bot-lang',
            label: _("{{name}}'s language", { name: bot.name }),
            hint: _('What {{name}} reads and says: its prompts, manuals, tool results and game names.', { name: bot.name }),
            children: languageOptions,
          },
        ]}
      />
    </FormCard>
  )
}
