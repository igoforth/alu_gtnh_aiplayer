/**
 * Balanced, boundary-aware chat message chunker for Minecraft's fixed-width,
 * immutable chat packets (100 UTF-16 chars for public chat; `99 - commandPrefix`
 * for `/tell <player> ` whispers).
 *
 * Inspired by streaming output chunkers with explicit, validated limits and
 * prefix/suffix overhead accounting, adapted for Minecraft where:
 *   - Sent lines cannot be edited after the fact, and go out ~1.1 s apart.
 *   - The full message is already known upfront, so we can run a tiny whole-
 *     message dynamic program (Knuth–Plass-style raggedness minimization) rather
 *     than greedy backwards scanning that leaves orphan trailing words.
 */

export interface ChatChunkOptions {
  /** Hard maximum UTF-16 length of each emitted line, including the prefix. */
  limit: number
  /** Reserved string prepended outside each chunk (e.g. `"tell Steve "` for whisper). */
  prefix?: string
}

/** Break quality tiers (lower is better). */
const TIER_NEWLINE = 0
const TIER_SENTENCE = 1
const TIER_CLAUSE = 2
const TIER_SPACE = 3
const TIER_CJK_SOFT = 4
const TIER_HARD = 5

type BreakTier = 0 | 1 | 2 | 3 | 4 | 5

interface Atom {
  text: string
  /** Separator that precedes this atom when kept on the same line as the previous atom. */
  sepBefore: '' | ' ' | '\n'
  /** Quality of placing a line break immediately BEFORE this atom. */
  breakTier: BreakTier
}

/** Cost table calibrated on a 0–100 normalized line-slack scale. */
const COST_PER_LINE = 6000
/** What starting a line at a break costs, by its tier: a newline, sentence or clause end is a bonus. */
const TIER_COST = [-8000, -5000, -1800, 0, 350, 1200] as const
const PENALTY_SINGLE_WORD_ORPHAN = 6500
const PENALTY_SHORT_LINE_BASE = 2500
const PENALTY_SHORT_LINE_PER_CHAR = 350
const PENALTY_LEADING_SLASH = 1_000_000

const CLOSING_PUNCT = `"'”’)\\]）】」』`
/** A piece of a word up to and with sentence (group 1) or clause punctuation and what closes it, or the rest of the word. */
const INLINE_PART_RE = new RegExp(`[^]*?(?:([。！？]|…(?!…))|[；：，、）】」』])[${CLOSING_PUNCT}]*|[^]+$`, 'g')
const TRAILING_CLOSERS_RE = new RegExp(`[${CLOSING_PUNCT}]+$`)
const CLAUSE_END_RE = /[；：，、）】」』;:,)—–]$/
const SOFT_TOKEN_BREAK_AFTER = new Set(['/', '_', '-', ':', '.', ','])

/** Common abbreviations whose trailing `.` does not end a sentence. */
const ABBREVIATIONS = new Set([
  'e.g', 'i.e', 'etc', 'vs', 'approx', 'cf', 'al',
  'mr', 'mrs', 'ms', 'dr', 'prof', 'sr', 'jr', 'st', 'no', 'vol', 'fig',
])

const CJK_CHAR_RE = /[\u2e80-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u00a7]/g

/** Step back if `index` would cut a UTF-16 surrogate pair in half. */
function safeCutIndex(text: string, index: number): number {
  return /[\ud800-\udbff]/.test(text[index - 1] ?? '') && /[\udc00-\udfff]/.test(text[index] ?? '') ? index - 1 : index
}

/**
 * Normalizes chat text while preserving single `\n` breaks as candidate line
 * boundaries and stripping characters that Minecraft chat rejects or interprets.
 */
export function normalizeChatText(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(CONTROL_CHARS_RE, '')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter((line) => line.length > 0)
    .join('\n')
    .replace(/^\/+\s*/, '')
}

/** Collapses normalized multi-line text onto a single line. */
export function flattenChatText(normalized: string): string {
  return normalized.replace(/\s*\n\s*/g, ' ').trim()
}

function isSentenceEnd(word: string): boolean {
  // Strip trailing closing quotes/brackets (e.g. `done."` or `done!)`).
  const bare = word.replace(TRAILING_CLOSERS_RE, '')
  if (/[。！？!?]$/.test(bare)) return true
  // Ellipsis (`...`) is usually a pause, not a hard sentence end.
  if (!bare.endsWith('.') || bare.endsWith('..')) return false

  // Check abbreviations and single-letter initials (`e.g.`, `J.`).
  const stem = bare.slice(0, -1).replace(/^["'“‘(\[（【「『]+/, '').toLowerCase()
  return !/^[a-z]$/.test(stem) && !ABBREVIATIONS.has(stem)
}

function isStandaloneDash(word: string): boolean {
  return /^(?:[—–-]|--)$/.test(word)
}

/** Coordinates like "(172..195, 53, -618..-616)" or "172, 53, -618 to 195, 53, -616" highlight only when kept on one chat line. */
const COORD_AXIS_END_RE = /(?:\d|[)\]])$/
const COORD_COMMA_PRE_RE = /\d[,;]$/
const COORD_AXIS_NEXT_RE = /^(?:&[0-9a-fk-or]|&#[0-9a-f]{6})*[\[(]?(?:[xyz][:=]?)?-?\d/i
const COORD_RANGE_CONNECTOR_RE = /^(?:to|through|thru|\.\.\.?|[—–~-])$/i

function isInsideCoordSpan(prev: string, word: string, next: string | undefined): boolean {
  if (COORD_COMMA_PRE_RE.test(prev) && COORD_AXIS_NEXT_RE.test(word)) return true
  if (COORD_AXIS_END_RE.test(prev) && COORD_RANGE_CONNECTOR_RE.test(word) && next !== undefined && COORD_AXIS_NEXT_RE.test(next)) return true
  if (COORD_RANGE_CONNECTOR_RE.test(prev) && COORD_AXIS_NEXT_RE.test(word)) return true
  return false
}

/**
 * Splits a single token that exceeds `available` UTF-16 code units into
 * smaller atoms that each fit within `available`. Prefers breaking after
 * soft identifier delimiters (`/`, `_`, `-`, `:`, `.`, `,`) — notably after
 * `/` rather than before it so chunks never start with `/`.
 *
 * When there are no soft delimiters (e.g. a long unbroken CJK run), splits
 * evenly across `Math.ceil(len / available)` pieces to avoid a tiny tail.
 */
function splitOverlongToken(token: string, available: number): string[] {
  const parts: string[] = []
  let rest = token

  while (rest.length > available) {
    // Prefer a soft delimiter in the middle-to-end window so pieces stay substantial.
    let cut = -1
    const windowStart = Math.max(1, Math.floor(available * 0.35))
    for (let i = Math.min(available, rest.length - 1); i >= windowStart; i--) {
      if (SOFT_TOKEN_BREAK_AFTER.has(rest[i - 1]!) && rest[i] !== '/') {
        cut = i
        break
      }
    }

    if (cut < 0) {
      // No soft delimiter: split evenly across the minimum number of pieces.
      const pieceCount = Math.ceil(rest.length / available)
      const target = Math.ceil(rest.length / pieceCount)
      cut = safeCutIndex(rest, Math.min(available, Math.max(1, target)))
      // Avoid starting the next piece with '/' when we can step past it.
      if (rest[cut] === '/') {
        if (cut + 1 <= available && cut + 1 < rest.length) cut++
        else if (cut > 1) cut--
      }
    }

    cut = safeCutIndex(rest, cut)
    if (cut <= 0) {
      // Single surrogate pair or available === 1 edge case: take one full code point.
      cut = rest.codePointAt(0)! > 0xffff ? 2 : 1
    }
    parts.push(rest.slice(0, cut))
    rest = rest.slice(cut)
  }

  if (rest.length > 0) parts.push(rest)
  return parts
}

/**
 * Splits a whitespace-free token into sub-atoms at CJK punctuation boundaries
 * (`。`, `！`, `？`, `，`, `；`, `：`, `、`, etc.) while keeping ASCII runs intact.
 */
function splitInlineBoundaries(word: string): { text: string; breakAfter: BreakTier }[] {
  return [...word.matchAll(INLINE_PART_RE)].map((m) => ({ text: m[0], breakAfter: m[1] ? TIER_SENTENCE : TIER_CLAUSE }))
}

function tokenize(normalized: string, available: number): Atom[] {
  const atoms: Atom[] = []
  for (const [li, line] of normalized.split('\n').entries()) {
    const words = line.split(' ')
    for (const [wi, word] of words.entries()) {
      const prev = atoms.at(-1)?.text
      let sepBefore: Atom['sepBefore'] = ' '
      let breakTier: BreakTier | undefined = TIER_SPACE
      if (wi === 0 && li > 0) {
        sepBefore = '\n'
        breakTier = TIER_NEWLINE
      } else if (prev === undefined) sepBefore = ''
      else if (isInsideCoordSpan(prev, word, words[wi + 1])) breakTier = TIER_HARD
      else if (isSentenceEnd(prev)) breakTier = TIER_SENTENCE
      else if (CLAUSE_END_RE.test(prev) || isStandaloneDash(word)) breakTier = TIER_CLAUSE

      for (const part of splitInlineBoundaries(word)) {
        for (const text of splitOverlongToken(part.text, available)) {
          atoms.push({ text, sepBefore, breakTier: breakTier ?? (CJK_CHAR_RE.test(text[0]!) ? TIER_CJK_SOFT : TIER_HARD) })
          sepBefore = ''
          // The next piece of the same overlong run, if there is one
          breakTier = undefined
        }
        breakTier = part.breakAfter
      }
    }
  }
  return atoms
}

/** The atoms on one line; a newline kept inside a line is a space. */
function joinAtoms(atoms: Atom[]): string {
  return atoms.map((a, i) => (i === 0 ? '' : a.sepBefore === '\n' ? ' ' : a.sepBefore) + a.text).join('')
}

/** The lines with the least total cost, over every way to break the message. */
function balancedLines(atoms: Atom[], available: number): string[] {
  /** Minimum comfortable line length (in content chars) before the short-line orphan penalty applies on mid-sentence splits. */
  const minChunkChars = Math.max(1, Math.min(Math.floor(available / 2), Math.max(8, Math.min(20, Math.floor(available * 0.2)))))
  // best[k]: the cheapest way to lay out the first k atoms, and where its last line starts
  const best = [{ cost: 0, start: 0 }, ...atoms.map(() => ({ cost: Number.POSITIVE_INFINITY, start: 0 }))]

  for (const [i, first] of atoms.entries()) {
    const strongStart = i === 0 || first.breakTier <= TIER_SENTENCE
    let lineLen = 0
    for (let j = i; j < atoms.length; j++) {
      const atom = atoms[j]!
      lineLen += (j === i ? 0 : atom.sepBefore.length) + atom.text.length
      // A single code point wider than the line still goes out
      if (lineLen > available && j > i) break

      // Normalized raggedness (0–100 scale so bonuses match both `say` and shorter `whisper` rooms).
      const slack = ((available - lineLen) / available) * 100
      let cost = best[i]!.cost + COST_PER_LINE + slack * slack + (i === 0 ? 0 : TIER_COST[first.breakTier])
      // Minecraft's `sendChat` strips leading slashes from every outgoing line so chat can never run as a command.
      if (first.text.startsWith('/')) cost += PENALTY_LEADING_SLASH
      // Penalize short / single-word lines that are NOT cleanly separated by a sentence or newline break. For Latin-ish
      // text, a single word under 24 chars sitting alone on a split line reads as an orphan.
      if (!strongStart) {
        if (lineLen < minChunkChars) cost += PENALTY_SHORT_LINE_BASE + (minChunkChars - lineLen) * PENALTY_SHORT_LINE_PER_CHAR
        if (j === i && atom.text.length < 24 && !CJK_CHAR_RE.test(atom.text)) cost += PENALTY_SINGLE_WORD_ORPHAN
      }
      if (cost < best[j + 1]!.cost) best[j + 1] = { cost, start: i }
    }
  }

  const lines: string[] = []
  for (let end = atoms.length; end > 0; end = best[end]!.start) lines.unshift(joinAtoms(atoms.slice(best[end]!.start, end)))
  return lines
}

/**
 * Splits `text` into clean lines that each fit `limit` UTF-16 code units, the prefix included. Returns `[]` when
 * nothing remains after normalization.
 */
export function splitChatText(text: string, { limit, prefix = '' }: ChatChunkOptions): string[] {
  const available = limit - prefix.length
  if (!Number.isInteger(limit) || available < 1) throw new RangeError(`limit (${limit}) must be an integer >= prefix+1 (${prefix.length + 1})`)
  const normalized = normalizeChatText(text)
  const flat = flattenChatText(normalized)
  if (flat === '') return []
  return flat.length <= available ? [flat] : balancedLines(tokenize(normalized, available), available)
}
