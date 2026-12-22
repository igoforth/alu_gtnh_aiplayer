// 这条线的对话里已经给模型看过什么：系统提示词里的手册目录、基地的做法、记忆，和工作清单。
//
// 提示词缓存按前缀认：系统提示词在整段对话前面，那几节改一个字，后面几十万字的历史就得全部重新写一遍缓存。
// 所以系统提示词写好以后不动，后来改了什么写在下一轮开头；工作清单也一样，给过一次整张，之后只给变了的。
// 历史被整个换过（压缩、清空：HistoryStore.generation 变了）时缓存反正作废，前面给过的也不一定还在，从头给一遍。
// 只在内存里：重启以后头一轮从头给。

import { _ } from '../i18n/agent.ts'
import type { TodoItem } from '../store/todo.ts'
import { todoChangesText, todoLine, todoStateText } from '../tools/todo.ts'
import { buildSystemPrompt, knowledgeOf } from './prompt.ts'
import type { Knowledge, PromptInput } from './prompt.ts'

/** 和给过的比，现在多了、改了的几行，和没有了的那几条的键。 */
function difference(told: ReadonlyMap<string, string>, now: ReadonlyMap<string, string>): { lines: string[]; gone: string[] } {
  return {
    lines: [...now].filter(([key, line]) => told.get(key) !== line).map(([, line]) => line),
    gone: [...told.keys()].filter((key) => !now.has(key)),
  }
}

/** 记忆、手册目录、基地的做法和给过的比变了什么；没变时是 undefined。 */
function knowledgeChanges(told: Knowledge, now: Knowledge): string | undefined {
  const parts: string[] = []
  const add = (what: { changed: string; gone: string }, d: { lines: string[]; gone: string[] }): void => {
    if (d.lines.length > 0) parts.push(`${what.changed}\n${d.lines.join('\n')}`)
    if (d.gone.length > 0) parts.push(`${what.gone}\n${d.gone.map((key) => (key.startsWith('- ') ? key : `- ${key}`)).join('\n')}`)
  }
  add({ changed: _('Memory, new or changed:'), gone: _('Memory, deleted:') }, difference(told.memory, now.memory))
  add({ changed: _('Manuals, new or changed:'), gone: _('Manuals, deleted:') }, difference(told.manuals, now.manuals))
  add({ changed: _('Base methods, new or changed:'), gone: _('Base methods, no longer true:') }, difference(told.methods, now.methods))
  if (parts.length === 0) return undefined
  return `${_('[Changed in your memory, manuals and base methods]')}\n${parts.join('\n')}`
}

export class Shown {
  private generation: number | undefined
  /** 现在用着的系统提示词，和写它时别的几节（名字、主人、这个服务器……）是什么样。 */
  private base: { frame: string; system: string } | undefined
  /** 历史里已经说到的。 */
  private told: Knowledge | undefined
  private todo: ReadonlyMap<number, string> | undefined
  /** 正在跑的这一轮里给了的：这一轮记进历史（commit）才算数。 */
  private turnTold: Knowledge | undefined
  private turnTodo: Map<number, string> | undefined

  /** 一轮开头：generation 是历史现在的代数。 */
  begin(generation: number): void {
    this.turnTold = undefined
    this.turnTodo = undefined
    if (generation === this.generation) return
    this.generation = generation
    this.base = undefined
    this.told = undefined
    this.todo = undefined
  }

  /** 这一轮用的系统提示词，和要写在这一轮开头的那几处改动。 */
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

  /** “当前状态”里工作清单那几行：这段对话里没给过就是整张，给过了只写变了的。 */
  todoText(items: readonly TodoItem[], now: number): string {
    this.turnTodo = new Map(items.map((i) => [i.id, JSON.stringify(i)]))
    if (!this.todo) return todoStateText(items, now)
    const seen = this.todo
    const changed = items.filter((i) => seen.get(i.id) !== JSON.stringify(i))
    const gone = [...seen.keys()].filter((id) => !this.turnTodo?.has(id))
    return todoChangesText(items, changed, gone, now)
  }

  /** 这一轮里它调了 todo：结果里写着的那几条它看过了，下一轮不用再说。 */
  sawTodo(content: string, items: readonly TodoItem[], now: number): void {
    if (!this.turnTodo) return
    const ids = new Set(items.map((i) => i.id))
    // 没有了的：结果里说到了才算它知道（可能是另一条线、主人这时候删的）
    for (const id of [...this.turnTodo.keys()]) if (!ids.has(id) && new RegExp(`#${id}(?!\\d)`).test(content)) this.turnTodo.delete(id)
    for (const i of items) if (content.includes(todoLine(i, now))) this.turnTodo.set(i.id, JSON.stringify(i))
  }

  /** 这一轮记进历史了。 */
  commit(): void {
    if (this.turnTold) this.told = this.turnTold
    if (this.turnTodo) this.todo = this.turnTodo
    this.turnTold = undefined
    this.turnTodo = undefined
  }
}
