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
  /** Hard maximum UTF-16 length of each emitted line, including prefix and suffix. */
  limit: number
  /** Reserved string prepended outside each chunk (e.g. `"tell Steve "` for whisper). */
  prefix?: string
  /** Reserved string appended outside each chunk (e.g. a continuation marker). */
  suffix?: string
  /** Use balanced whole-message DP (default: true). When false, uses priority greedy breaking. */
  balance?: boolean
  /**
   * Minimum comfortable line length (in content chars) before the short-line
   * orphan penalty applies on mid-sentence splits.
   * Defaults to `Math.max(8, Math.min(20, Math.floor(available * 0.2)))`.
   */
  minChunkChars?: number
  /**
   * Penalize chunks that start with `/` (Minecraft's `sendChat` strips leading
   * slashes from every outgoing line so chat can never run as a command).
   * Default: true.
   */
  avoidLeadingSlash?: boolean
}

export interface ChatChunkConfig {
  readonly limit: number
  readonly prefix: string
  readonly suffix: string
  readonly available: number
  readonly balance: boolean
  readonly minChunkChars: number
  readonly avoidLeadingSlash: boolean
}

/** Break quality tiers (lower is better). */
const TIER_NEWLINE = 0
const TIER_SENTENCE = 1
const TIER_CLAUSE = 2
const TIER_SPACE = 3
const TIER_CJK_SOFT = 4
const TIER_HARD = 5

type BreakTier =
  | typeof TIER_NEWLINE
  | typeof TIER_SENTENCE
  | typeof TIER_CLAUSE
  | typeof TIER_SPACE
  | typeof TIER_CJK_SOFT
  | typeof TIER_HARD

interface Atom {
  text: string
  /** Separator that precedes this atom when kept on the same line as the previous atom. */
  sepBefore: '' | ' ' | '\n'
  /** Quality of placing a line break immediately BEFORE this atom. */
  breakTier: BreakTier
}

/** Cost table calibrated on a 0–100 normalized line-slack scale. */
const COST_PER_LINE = 6000
const BONUS_NEWLINE = -8000
const BONUS_SENTENCE = -5000
const BONUS_CLAUSE = -1800
const PENALTY_CJK_SOFT = 350
const PENALTY_HARD = 1200
const PENALTY_SINGLE_WORD_ORPHAN = 6500
const PENALTY_SHORT_LINE_BASE = 2500
const PENALTY_SHORT_LINE_PER_CHAR = 350
const PENALTY_LEADING_SLASH = 1_000_000

const CJK_SENTENCE_END = new Set(['。', '！', '？'])
const CJK_CLAUSE_END = new Set(['；', '：', '，', '、', '）', '】', '」', '』'])
const CLOSING_PUNCT = new Set(['"', "'", '”', '’', ')', ']', '）', '】', '」', '』'])
const ASCII_SENTENCE_END = new Set(['.', '!', '?'])
const ASCII_CLAUSE_END = new Set([';', ':', ',', ')'])
const SOFT_TOKEN_BREAK_AFTER = new Set(['/', '_', '-', ':', '.', ','])

/** Common abbreviations whose trailing `.` does not end a sentence. */
const ABBREVIATIONS = new Set([
  'e.g', 'i.e', 'etc', 'vs', 'approx', 'cf', 'al',
  'mr', 'mrs', 'ms', 'dr', 'prof', 'sr', 'jr', 'st', 'no', 'vol', 'fig',
])

const CJK_CHAR_RE = /[\u2e80-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u00a7]/g

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}

/** Step back if `index` would cut a UTF-16 surrogate pair in half. */
function safeCutIndex(text: string, index: number): number {
  if (index <= 0 || index >= text.length) return index
  if (isHighSurrogate(text.charCodeAt(index - 1)) && isLowSurrogate(text.charCodeAt(index))) {
    return index - 1
  }
  return index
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
  if (word.length === 0) return false
  // Strip trailing closing quotes/brackets (e.g. `done."` or `done!)`).
  let end = word.length
  while (end > 0 && CLOSING_PUNCT.has(word[end - 1]!)) end--
  if (end === 0) return false

  const last = word[end - 1]!
  if (CJK_SENTENCE_END.has(last)) return true
  if (!ASCII_SENTENCE_END.has(last)) return false

  // Ellipsis (`...`) is usually a pause, not a hard sentence end.
  if (last === '.' && end >= 2 && word[end - 2] === '.') return false
  if (last !== '.') return true

  // Check abbreviations and single-letter initials (`e.g.`, `J.`).
  const stem = word.slice(0, end - 1).replace(/^["'“‘(\[（【「『]+/, '').toLowerCase()
  if (stem.length === 1 && /[a-z]/.test(stem)) return false
  if (ABBREVIATIONS.has(stem)) return false
  return true
}

function isClauseEnd(word: string): boolean {
  if (word.length === 0) return false
  const last = word[word.length - 1]!
  if (CJK_CLAUSE_END.has(last) || ASCII_CLAUSE_END.has(last)) return true
  if (last === '—' || last === '–') return true
  return false
}

function isStandaloneDash(word: string): boolean {
  return word === '—' || word === '–' || word === '-' || word === '--'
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
function splitOverlongToken(token: string, available: number, avoidLeadingSlash: boolean): string[] {
  const parts: string[] = []
  let rest = token

  while (rest.length > available) {
    // Prefer a soft delimiter in the middle-to-end window so pieces stay substantial.
    let cut = -1
    const windowStart = Math.max(1, Math.floor(available * 0.35))
    for (let i = Math.min(available, rest.length - 1); i >= windowStart; i--) {
      const prev = rest[i - 1]!
      const next = rest[i]!
      if (SOFT_TOKEN_BREAK_AFTER.has(prev) && !(avoidLeadingSlash && next === '/')) {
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
      if (avoidLeadingSlash && rest[cut] === '/') {
        if (cut + 1 <= available && cut + 1 < rest.length) cut++
        else if (cut > 1) cut--
      }
    }

    cut = safeCutIndex(rest, cut)
    if (cut <= 0) {
      // Single surrogate pair or available === 1 edge case: take one full code point.
      const cp = rest.codePointAt(0)
      cut = cp !== undefined && cp > 0xffff ? 2 : 1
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
function splitInlineBoundaries(word: string): Array<{ text: string; breakAfter: BreakTier }> {
  const out: Array<{ text: string; breakAfter: BreakTier }> = []
  let start = 0
  let i = 0

  while (i < word.length) {
    const ch = word[i]!
    const isCjkSentence = CJK_SENTENCE_END.has(ch)
    const isCjkClause = CJK_CLAUSE_END.has(ch)
    const isEllipsisBreak = ch === '…' && word[i + 1] !== '…'

    if (isCjkSentence || isCjkClause || isEllipsisBreak) {
      // Keep any immediately following closing quote/bracket attached to the punctuation.
      let end = i + 1
      while (end < word.length && CLOSING_PUNCT.has(word[end]!)) end++
      if (end < word.length) {
        out.push({
          text: word.slice(start, end),
          breakAfter: isCjkSentence || isEllipsisBreak ? TIER_SENTENCE : TIER_CLAUSE,
        })
        start = end
        i = end
        continue
      }
    }
    i++
  }

  if (start < word.length) {
    out.push({ text: word.slice(start), breakAfter: TIER_SPACE })
  }
  return out
}

function tokenize(normalized: string, available: number, avoidLeadingSlash: boolean): Atom[] {
  const atoms: Atom[] = []
  const lines = normalized.split('\n')

  for (let li = 0; li < lines.length; li++) {
    const line = lines[li]!
    const words = line.split(' ').filter((w) => w.length > 0)

    for (let wi = 0; wi < words.length; wi++) {
      const word = words[wi]!
      const sepBefore: '' | ' ' | '\n' = wi === 0 ? (li === 0 ? '' : '\n') : ' '
      const prevAtom = atoms[atoms.length - 1]
      let firstTier: BreakTier = TIER_SPACE
      if (sepBefore === '\n') {
        firstTier = TIER_NEWLINE
      } else if (prevAtom) {
        if (isSentenceEnd(prevAtom.text)) firstTier = TIER_SENTENCE
        else if (isClauseEnd(prevAtom.text) || isStandaloneDash(word)) firstTier = TIER_CLAUSE
        else firstTier = TIER_SPACE
      }

      const inlineParts = splitInlineBoundaries(word)
      for (let pi = 0; pi < inlineParts.length; pi++) {
        const part = inlineParts[pi]!
        const partSep: '' | ' ' | '\n' = pi === 0 ? sepBefore : ''
        const partTier: BreakTier = pi === 0 ? firstTier : inlineParts[pi - 1]!.breakAfter

        if (part.text.length <= available) {
          atoms.push({ text: part.text, sepBefore: partSep, breakTier: partTier })
        } else {
          const subParts = splitOverlongToken(part.text, available, avoidLeadingSlash)
          for (let si = 0; si < subParts.length; si++) {
            const sub = subParts[si]!
            const isCjk = CJK_CHAR_RE.test(sub[0] ?? '')
            atoms.push({
              text: sub,
              sepBefore: si === 0 ? partSep : '',
              breakTier: si === 0 ? partTier : isCjk ? TIER_CJK_SOFT : TIER_HARD,
            })
          }
        }
      }
    }
  }

  return atoms
}

function tierCost(tier: BreakTier): number {
  switch (tier) {
    case TIER_NEWLINE:
      return BONUS_NEWLINE
    case TIER_SENTENCE:
      return BONUS_SENTENCE
    case TIER_CLAUSE:
      return BONUS_CLAUSE
    case TIER_SPACE:
      return 0
    case TIER_CJK_SOFT:
      return PENALTY_CJK_SOFT
    case TIER_HARD:
      return PENALTY_HARD
  }
}

function hasWhitespace(text: string): boolean {
  return text.includes(' ')
}

function isSingleShortWord(text: string, hasCjk: boolean): boolean {
  if (hasWhitespace(text)) return false
  // For Latin-ish text, a single word under 24 chars sitting alone on a split line reads as an orphan.
  return !hasCjk && text.length < 24
}

/**
 * Reusable, config-validated chat chunker.
 *
 * Encapsulates line-limit validation and prefix/suffix overhead accounting so
 * callers (`say`, `whisper`, etc.) share the exact same splitting rules.
 */
export class ChatChunker {
  readonly config: ChatChunkConfig

  constructor(options: ChatChunkOptions) {
    const prefix = options.prefix ?? ''
    const suffix = options.suffix ?? ''
    const overhead = prefix.length + suffix.length
    if (!Number.isInteger(options.limit) || options.limit < overhead + 1) {
      throw new RangeError(
        `limit (${options.limit}) must be an integer >= prefix+suffix+1 (${overhead + 1})`,
      )
    }
    const available = options.limit - overhead
    const defaultMin = Math.max(8, Math.min(20, Math.floor(available * 0.2)))
    const minChunkChars = Math.max(
      1,
      Math.min(Math.floor(available / 2), options.minChunkChars ?? defaultMin),
    )

    this.config = {
      limit: options.limit,
      prefix,
      suffix,
      available,
      balance: options.balance ?? true,
      minChunkChars,
      avoidLeadingSlash: options.avoidLeadingSlash ?? true,
    }
  }

  get available(): number {
    return this.config.available
  }

  /**
   * Splits `text` into clean lines that each fit within `config.available`
   * UTF-16 code units. Returns `[]` when nothing remains after normalization.
   */
  chunk(text: string): string[] {
    const normalized = normalizeChatText(text)
    if (normalized.length === 0) return []

    const flat = flattenChatText(normalized)
    if (flat.length <= this.config.available) return [flat]

    const atoms = tokenize(normalized, this.config.available, this.config.avoidLeadingSlash)
    if (atoms.length === 0) return []

    return this.config.balance ? this.chunkBalanced(atoms) : this.chunkGreedy(atoms)
  }

  private joinRange(atoms: Atom[], start: number, end: number): string {
    let out = atoms[start]!.text
    for (let i = start + 1; i < end; i++) {
      const a = atoms[i]!
      out += (a.sepBefore === '\n' ? ' ' : a.sepBefore) + a.text
    }
    return out
  }

  private chunkBalanced(atoms: Atom[]): string[] {
    const n = atoms.length
    const { available, minChunkChars, avoidLeadingSlash } = this.config
    const dp = new Array<number>(n + 1).fill(Number.POSITIVE_INFINITY)
    const prev = new Array<number>(n + 1).fill(-1)
    dp[0] = 0

    for (let i = 0; i < n; i++) {
      if (!Number.isFinite(dp[i]!)) continue
      const breakTierBefore = i === 0 ? TIER_NEWLINE : atoms[i]!.breakTier
      const breakBonus = i === 0 ? 0 : tierCost(breakTierBefore)
      const startsWithSlash = avoidLeadingSlash && atoms[i]!.text.startsWith('/')

      let lineLen = 0
      let lineHasSpace = false
      let lineHasCjk = false

      for (let j = i; j < n; j++) {
        const atom = atoms[j]!
        const sepLen = j === i ? 0 : atom.sepBefore === '' ? 0 : 1
        const nextLen = lineLen + sepLen + atom.text.length
        if (nextLen > available) break

        lineLen = nextLen
        if (sepLen > 0) lineHasSpace = true
        if (!lineHasCjk && CJK_CHAR_RE.test(atom.text)) lineHasCjk = true

        // Normalized raggedness (0–100 scale so bonuses match both `say` and shorter `whisper` rooms).
        const slack = ((available - lineLen) / available) * 100
        let cost = dp[i]! + COST_PER_LINE + slack * slack + breakBonus

        if (startsWithSlash) cost += PENALTY_LEADING_SLASH

        // Penalize short / single-word lines that are NOT cleanly separated by a sentence or newline break.
        const strongStart = breakTierBefore === TIER_NEWLINE || breakTierBefore === TIER_SENTENCE
        if (!strongStart) {
          if (lineLen < minChunkChars) {
            cost += PENALTY_SHORT_LINE_BASE + (minChunkChars - lineLen) * PENALTY_SHORT_LINE_PER_CHAR
          }
          if (!lineHasSpace && isSingleShortWord(atom.text, lineHasCjk) && j === i) {
            cost += PENALTY_SINGLE_WORD_ORPHAN
          }
        }

        const nextIdx = j + 1
        if (cost < dp[nextIdx]!) {
          dp[nextIdx] = cost
          prev[nextIdx] = i
        }
      }
    }

    // Reconstruct chosen line ranges.
    const lines: string[] = []
    let cursor = n
    while (cursor > 0) {
      const start = prev[cursor]!
      if (start < 0) return this.chunkGreedy(atoms)
      lines.push(this.joinRange(atoms, start, cursor))
      cursor = start
    }
    lines.reverse()
    return lines
  }

  private chunkGreedy(atoms: Atom[]): string[] {
    const { available } = this.config
    const out: string[] = []
    let i = 0

    while (i < atoms.length) {
      let lineLen = atoms[i]!.text.length
      let bestEnd = i + 1
      let bestTier = TIER_HARD + 1

      let j = i + 1
      while (j < atoms.length) {
        const atom = atoms[j]!
        const sepLen = atom.sepBefore === '' ? 0 : 1
        if (lineLen + sepLen + atom.text.length > available) break
        lineLen += sepLen + atom.text.length
        j++
        if (j === atoms.length) {
          bestEnd = j
          break
        }
        const nextTier = atoms[j]!.breakTier
        if (nextTier <= bestTier && nextTier <= TIER_CLAUSE) {
          bestTier = nextTier
          bestEnd = j
        }
      }

      if (bestEnd === i + 1 && j > i + 1) bestEnd = j
      out.push(this.joinRange(atoms, i, bestEnd))
      i = bestEnd
    }

    return out
  }
}

/** Splits chat text using a validated `ChatChunker`. */
export function splitChatText(text: string, options: ChatChunkOptions): string[] {
  return new ChatChunker(options).chunk(text)
}
