// What the model has already been shown in this line's conversation: the manuals' table of contents, base methods and
// memory in the system prompt, and the to-do list.
//
// The prompt cache matches by prefix: the system prompt precedes the whole conversation, so changing one character in
// those sections means writing hundreds of thousands of characters of history to the cache again.
// So the system prompt stays fixed once written, and later changes go at the start of the next turn. The to-do list
// works the same way: given in full once, after that only what changed.
// When the history has been replaced as a whole (compacted, cleared: HistoryStore.generation changed) the cache is
// void anyway and what was given before may be gone, so everything is given afresh.
// Kept in memory only: the first turn after a restart gives everything afresh.

import { _ } from '../i18n/agent.ts'
import type { TodoItem } from '../store/todo.ts'
import { todoChangesText, todoLine, todoStateText } from '../tools/todo.ts'
import { buildSystemPrompt, knowledgeOf } from './prompt.ts'
import type { Knowledge, PromptInput } from './prompt.ts'

/** Compared with what was given: the lines added or changed, and the keys of the entries that are gone. */
function difference(told: ReadonlyMap<string, string>, now: ReadonlyMap<string, string>): { lines: string[]; gone: string[] } {
  return {
    lines: [...now].filter(([key, line]) => told.get(key) !== line).map(([, line]) => line),
    gone: [...told.keys()].filter((key) => !now.has(key)),
  }
}

/**
 * What changed in memory, the manuals' table of contents and base methods compared with what was given; undefined
 * when nothing did.
 */
function knowledgeChanges(told: Knowledge, now: Knowledge): string | undefined {
  const sections = [
    { of: 'memory', changed: _('Memory, new or changed:'), gone: _('Memory, deleted:') },
    { of: 'manuals', changed: _('Manuals, new or changed:'), gone: _('Manuals, deleted:') },
    { of: 'methods', changed: _('Base methods, new or changed:'), gone: _('Base methods, no longer true:') },
  ] as const
  const lines = sections.flatMap(({ of, changed, gone }) => {
    const d = difference(told[of], now[of])
    return [...(d.lines.length > 0 ? [changed, ...d.lines] : []), ...(d.gone.length > 0 ? [gone, ...d.gone.map((key) => (key.startsWith('- ') ? key : `- ${key}`))] : [])]
  })
  return lines.length === 0 ? undefined : [_('[Changed in your memory, manuals and base methods]'), ...lines].join('\n')
}

export class Shown {
  private generation: number | undefined
  /**
   * The system prompt in use, and what the other sections (name, owners, this server, …) looked like when it was
   * written.
   */
  private base: { frame: string; system: string } | undefined
  /** What the history already says. */
  private told: Knowledge | undefined
  private todo: ReadonlyMap<number, string> | undefined
  private sections = new Map<string, { text: string | undefined; age: number }>()
  /** What was given in the running turn: it counts only once the turn is recorded in the history (commit). */
  private turnTold: Knowledge | undefined
  private turnTodo: Map<number, string> | undefined
  private turnSections: Map<string, { text: string | undefined; age: number }> | undefined

  /** Start of a turn: generation is the history's current generation. */
  begin(generation: number): void {
    this.turnTold = undefined
    this.turnTodo = undefined
    this.turnSections = new Map()
    if (generation === this.generation) return
    this.generation = generation
    this.base = undefined
    this.told = undefined
    this.todo = undefined
    this.sections.clear()
  }

  /** The system prompt for this turn, and the changes to write at its start. */
  system(input: PromptInput): { system: string; changes: string | undefined } {
    const now = knowledgeOf(input)
    const frame = buildSystemPrompt({ ...input, memory: [], manuals: [], methods: [] })
    if (!this.base || !this.told || this.base.frame !== frame) {
      this.base = { frame, system: buildSystemPrompt(input) }
      this.told = now
      return { system: this.base.system, changes: undefined }
    }
    this.turnTold = now
    return { system: this.base.system, changes: knowledgeChanges(this.told, now) }
  }

  /**
   * The to-do list lines in "current state": the whole list if this conversation hasn't had it yet, otherwise only
   * what changed.
   */
  todoText(items: readonly TodoItem[], now: number): string {
    this.turnTodo = new Map(items.map((i) => [i.id, JSON.stringify(i)]))
    if (!this.todo) return todoStateText(items, now)
    const seen = this.todo
    const changed = items.filter((i) => seen.get(i.id) !== JSON.stringify(i))
    const gone = [...seen.keys()].filter((id) => !this.turnTodo?.has(id))
    return todoChangesText(items, changed, gone, now)
  }

  /** It called todo in this turn: it has seen the items written in the result, so the next turn needn't repeat them. */
  sawTodo(content: string, items: readonly TodoItem[], now: number): void {
    if (!this.turnTodo) return
    const ids = new Set(items.map((i) => i.id))
    // Items that are gone: it knows only if the result mentioned them (the other line or the owner may have deleted
    // them just now)
    for (const id of [...this.turnTodo.keys()]) if (!ids.has(id) && new RegExp(`#${id}(?!\\d)`).test(content)) this.turnTodo.delete(id)
    for (const i of items) if (content.includes(todoLine(i, now))) this.turnTodo.set(i.id, JSON.stringify(i))
  }

  /**
   * A section of "current state" shown once per history generation and omitted while unchanged, optionally re-anchored
   * every `everyTurns` turns so long uncompacted stretches keep it within reach.
   */
  section(key: string, line: string | undefined, opts?: { everyTurns?: number }): string | undefined {
    const current = line && line.length > 0 ? line : undefined
    const target = (this.turnSections ??= new Map())
    const prev = this.sections.get(key)
    if (!prev || prev.text !== current) {
      target.set(key, { text: current, age: 1 })
      return current
    }
    if (current !== undefined && opts?.everyTurns !== undefined && prev.age >= opts.everyTurns) {
      target.set(key, { text: current, age: 1 })
      return current
    }
    target.set(key, { text: current, age: prev.age + 1 })
    return undefined
  }

  /** This turn has been recorded in the history. */
  commit(): void {
    if (this.turnTold) this.told = this.turnTold
    if (this.turnTodo) this.todo = this.turnTodo
    if (this.turnSections) for (const [k, v] of this.turnSections) this.sections.set(k, v)
    this.turnTold = undefined
    this.turnTodo = undefined
    this.turnSections = undefined
  }
}
