// Every suite runs with English as the fallback language and asserts the English text. A test whose subject is the
// Chinese output, catalogs or prompts sets Chinese for itself, and after each test English is back.
import { afterEach, onTestFinished } from 'vitest'
import { setFallbackLanguage } from '../src/i18n/index.ts'
import { useLocalNames } from '../src/tools/format.ts'
import { testEnd } from './helpers.ts'

setFallbackLanguage('eng')
// Brains that tests start as child processes inherit this.
process.env.AIPLAYER_LANGUAGE = 'eng'
testEnd.register = (clean) => onTestFinished(clean)
afterEach(() => {
  setFallbackLanguage('eng')
  useLocalNames(undefined)
})
