// Every suite runs with English as the fallback language and asserts the English text. A test whose subject is the
// Chinese output, catalogs or prompts sets Chinese for itself.
import { setFallbackLanguage } from '../src/i18n/index.ts'

setFallbackLanguage('eng')
// Brains that tests start as child processes inherit this.
process.env.AIPLAYER_LANGUAGE = 'eng'
