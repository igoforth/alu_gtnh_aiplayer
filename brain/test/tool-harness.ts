// What the tests of the model's tools share: the context a tool runs in (a fake game, real stores in a temporary
// directory), and checks of what a call answered, which show the whole answer when they fail.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { BridgeApi } from '../src/bridge/api.ts'
import { ManualStore } from '../src/store/manuals.ts'
import { MemoryStore } from '../src/store/memory.ts'
import type { ToolContext } from '../src/tools/index.ts'
import { DEFAULT_MANUALS_DIR } from './agent-harness.ts'
import type { AgentHarness, FakeGame } from './agent-harness.ts'

export const NOW = 1_800_000_000_000

/** A tool's context at NOW, with the default manuals and with memory and the owner's manuals in dir. */
export function toolContext<More extends Partial<ToolContext>>(game: FakeGame, dir: string, more = {} as More): ToolContext & { memory: MemoryStore; manuals: ManualStore } & More {
  return {
    botName: 'Alu',
    bridge: new BridgeApi(game),
    memory: new MemoryStore(dir, () => 300),
    manuals: new ManualStore(DEFAULT_MANUALS_DIR, path.join(dir, 'manuals')),
    reminders: { add: (dueAt) => ({ id: 'r1', dueAt }) },
    hooks: {},
    now: () => NOW,
    ...more,
  }
}

type Answer = { content: string; isError?: boolean | undefined }
/** A piece of the answer: text it contains, or a pattern it matches. */
type Piece = string | RegExp

const has = (content: string, piece: Piece): boolean => (typeof piece === 'string' ? content.includes(piece) : content.search(piece) >= 0)

/** For ok and fails: the answer has none of these. */
export function without(...absent: Piece[]): { absent: Piece[] } {
  return { absent }
}

async function answered(call: Answer | Promise<Answer>, failed: boolean, says: (Piece | ReturnType<typeof without>)[]): Promise<string> {
  const { content, isError } = await call
  assert.equal(isError === true, failed, content)
  for (const piece of says) {
    if (typeof piece === 'string' || piece instanceof RegExp) assert.ok(has(content, piece), `the answer lacks ${piece}:\n${content}`)
    else for (const absent of piece.absent) assert.ok(!has(content, absent), `the answer should not have ${absent}:\n${content}`)
  }
  return content
}

/** The call succeeded, and its answer has each piece. Returns the answer's text. */
export const ok = (call: Answer | Promise<Answer>, ...says: (Piece | ReturnType<typeof without>)[]): Promise<string> => answered(call, false, says)

/** The call failed (isError), and its answer has each piece. Returns the answer's text. */
export const fails = (call: Answer | Promise<Answer>, ...says: (Piece | ReturnType<typeof without>)[]): Promise<string> => answered(call, true, says)

/** A call of a tool, and what its task has beside the call's parameters (undefined: the task is without that one). */
type Sent = [tool: string, input: Record<string, unknown>, task: Record<string, unknown>]

/** What the tasks that walk about say about the way there when the call does not. */
export const WALK = { dig: false, climb: false, maxDrop: 3 }

/** Makes the calls in turn; each has to succeed and start its task and no other. Returns the answers' texts. */
export async function sends({ game, run }: { game: FakeGame; run(tool: string, input: unknown): Promise<Answer> }, ...calls: Sent[]): Promise<string[]> {
  const answers: string[] = []
  for (const [tool, input, task] of calls) {
    const before = game.callsOf('task.start').length
    answers.push(await ok(run(tool, input)))
    const { queue, ...sent } = Object.fromEntries(Object.entries({ ...input, ...task }).filter(([, value]) => value !== undefined))
    assert.deepEqual(game.callsOf('task.start').slice(before), [{ bot: 'Alu', task: sent, mode: queue ? 'append' : 'replace' }])
  }
  return answers
}

/** The agent is given these events, one right after the other, and finishes what they start. */
export async function hears(h: Pick<AgentHarness, 'agent'>, ...events: Parameters<AgentHarness['agent']['handleEvent']>[0][]): Promise<void> {
  for (const event of events) h.agent.handleEvent(event)
  await h.agent.whenIdle()
}

/** Writes packdata files into dir and returns it: handlers.json and meta.json as they are, the others a row per line. */
export function writePackdata(dir: string, files: { handlers?: unknown; meta?: unknown } & Partial<Record<'items' | 'recipes' | 'carving' | 'tooltips' | 'blocks', readonly unknown[]>>): string {
  fs.mkdirSync(dir, { recursive: true })
  for (const [name, what] of Object.entries(files)) {
    const [ext, text] = name === 'handlers' || name === 'meta' ? ['json', JSON.stringify(what)] : ['jsonl', (what as unknown[]).map((row) => `${JSON.stringify(row)}\n`).join('')]
    fs.writeFileSync(path.join(dir, `${name}.${ext}`), text)
  }
  return dir
}
