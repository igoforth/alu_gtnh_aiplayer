// Log entries → the timeline (pure functions). Only this file knows what entries look like; it reads both the old
// shapes and the new ones.

import { N_ } from '@/i18n'

/** The lines' names, as keys: show them with t(). */
export const LINE_NAMES: Record<string, string> = { talk: N_('Talk line'), work: N_('Work line'), helper: N_('Helper') }

/** What the last step of a turn at the step limit is (a key: show it with t()). */
export const CLOSING_HINT = N_(
  'One extra step given after the per-turn step limit: on the talk line only say and whisper run (what it writes is shown only to you); the work line and helpers cannot call tools. The turn ends after this step',
)

/** Whether a turn is at its step limit, on the wrap-up step. */
export const closingNow = (turn: { maxSteps?: number; steps?: number } | null | undefined): boolean =>
  typeof turn?.maxSteps === 'number' && (turn.steps ?? 0) >= turn.maxSteps
