// Every suite runs with Chinese as the fallback language: the tests were written against the Chinese text, so
// they check that the English-keyed code still says exactly what it said, through the zho catalogs.
import { setFallbackLanguage } from '../src/i18n/index.ts'

setFallbackLanguage('eng')
// Brains that tests start as child processes inherit this.
process.env.AIPLAYER_LANGUAGE = 'eng'
