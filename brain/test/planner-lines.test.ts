// Real Lines/Helpers, sandbox, tool dispatcher, immutable store and native HiGHS.
// Only the model and game boundary are scripted; this does not claim autonomous LLM acceptance.
import assert from 'node:assert/strict'
import path from 'node:path'
import { it } from 'vitest'
import { DesignWorkspace } from '../src/design/index.ts'
import { PlannerEngine } from '../src/planner/engine.ts'
import { NATIVE_PROJECT_EXAMPLE } from '../src/planner/model.ts'
import { PlannerWorkspace } from '../src/planner/workspace.ts'
import { SAVED_PLAN_NAME_CHARS, savedPlansLine } from '../src/agent/context.ts'
import { recordSummary } from '../src/planner/store.ts'
import type { PlannerRecordInput } from '../src/planner/store.ts'
import { chat, lineCalls, makeAgent, reply, told } from './agent-harness.ts'
import { tmpDir, waitFor } from './helpers.ts'

const PROGRAM = `
const d = await tool('production_plan', {action:'describe'});
if (!d.ok) throw new Error(d.text);
const project = d.data.exampleProject;
project.name = 'Native plan constructed inside the brain sandbox';
const r = await tool('production_plan', {action:'solve', project});
if (!r.ok) throw new Error(r.text);
const saved = await tool('production_plan', {action:'read', id:r.data.id, section:'energy'});
if (!saved.ok) throw new Error(saved.text);
return { id:r.data.id, averageEuT:saved.data.summary.averageEuT,
  buildPeakEuT:saved.data.summary.buildPeakEuT, staticAnalysis:saved.data.summary.staticAnalysis };
`

it('both brain lines and an actual helper can construct and solve native plans without body actions', async (t) => {
  const tmp = tmpDir()
  const engine = new PlannerEngine()
  const planner = new PlannerWorkspace({ directory: path.join(tmp.dir, 'production-plans'), engine })
  const design = new DesignWorkspace({ dataDir: tmp.dir })
  const h = makeAgent({ dir: tmp.dir, planner, design, helper: true })
  t.onTestFinished(async () => {
    await Promise.all([h.agent.stop(), planner.close()])
    tmp.cleanup()
  })
  for (const line of ['talk', 'work'] as const) {
    const result = await lineCalls(h, line, 'run_program', { code: PROGRAM })
    assert.equal(result.isError, false, result.content)
    assert.match(result.content, /"averageEuT":2/)
    assert.match(result.content, /"buildPeakEuT":2/)
    assert.match(result.content, /"staticAnalysis":true/)
  }
  h.helper!.enqueue(reply('', [{ name: 'run_program', input: { code: PROGRAM } }]), reply('The static native analysis is saved; no world build was started.'))
  const sent = await lineCalls(h, 'talk', 'start_helper', { task: 'Construct and calculate a native production example, then return the analysis facts.' })
  assert.equal(sent.isError, false, sent.content)
  await waitFor('helper completed its native calculation', () => h.agent.helperOverview().recent.find((row) => row.id === 'h1'), 15_000)
  await h.agent.whenIdle()
  assert.match(h.helper!.lastUserText(1), /"averageEuT":2/)
  const records = await planner.list()
  assert.equal(records.total, 3)
  assert.equal(new Set(records.items.map((row) => row.id)).size, 3)
  for (const item of records.items) {
    assert.equal(item.outcome, 'calculated')
    const record = await planner.store.get(item.id)
    assert.equal((record.project as { name: string }).name, 'Native plan constructed inside the brain sandbox')
  }
  for (const method of ['task.start', 'bot.command', 'screen.click', 'blueprint.put']) assert.deepEqual(h.game.callsOf(method), [], method)
})

it('stopping a brain turn cancels its planner invocation and does not poison the next turn', async (t) => {
  const tmp = tmpDir()
  const engine = new PlannerEngine()
  // Pause at the scheduling boundary, then forward to the real native engine.
  // No result or mathematical behavior is faked; native worker interruption is tested separately.
  const original = engine.calculateDetailed.bind(engine)
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const observed: { entered: boolean; signal?: AbortSignal } = { entered: false }
  engine.calculateDetailed = async (project, options) => {
    observed.entered = true
    observed.signal = options?.signal
    await gate
    return original(project, options)
  }
  const planner = new PlannerWorkspace({ directory: path.join(tmp.dir, 'production-plans'), engine })
  const h = makeAgent({ dir: tmp.dir, planner })
  t.onTestFinished(async () => {
    release()
    await Promise.all([h.agent.stop(), planner.close()])
    tmp.cleanup()
  })
  h.llm.enqueue(reply('', [{ name: 'production_plan', input: { action: 'solve', project: NATIVE_PROJECT_EXAMPLE } }]))
  h.agent.handleEvent(told('Calculate a production plan, without starting any world action.'))
  await waitFor('planner entered from the actual work line', () => observed.entered)
  assert.ok(observed.signal, 'the turn AbortSignal must reach the calculator')
  const stopping = h.agent.stopWork('Stop the current calculation.', 'panel')
  await waitFor('turn signal aborted', () => observed.signal?.aborted)
  release()
  await stopping
  await h.agent.whenIdle()
  const canceled = await planner.list()
  assert.equal(canceled.total, 1)
  assert.equal((await planner.store.get(canceled.items[0]!.id)).error?.code, 'aborted')
  const next = await lineCalls(h, 'work', 'production_plan', { action: 'solve', project: NATIVE_PROJECT_EXAMPLE })
  assert.equal(next.isError, false, next.content)
  assert.equal((await planner.list()).total, 2)
  assert.deepEqual(h.game.callsOf('task.start'), [])
})

function savedPlan(index: number, name: string | undefined, outcome: PlannerRecordInput['outcome'] = 'calculated'): PlannerRecordInput {
  return {
    createdAt: new Date(1_700_000_000_000 + index * 1000).toISOString(), durationMs: 1,
    project: { schemaVersion: 1, id: `plan-${index}`, ...(name === undefined ? {} : { name }), nodes: [] },
    provenance: [], engine: {}, outcome, report: null, explanation: {}, issues: [],
  }
}

it('"Current state" tells both lines how many production plans are saved and names the newest, and says nothing when there are none', async (t) => {
  const tmp = tmpDir()
  const planner = new PlannerWorkspace({ directory: path.join(tmp.dir, 'production-plans'), engine: new PlannerEngine() })
  const h = makeAgent({ dir: tmp.dir, planner })
  t.onTestFinished(async () => {
    await Promise.all([h.agent.stop(), planner.close()])
    tmp.cleanup()
  })
  const stateOf = async (line: 'talk' | 'work'): Promise<string> => {
    const llm = line === 'talk' ? h.talk : h.llm
    const before = llm.requests.length
    llm.enqueue(reply(''))
    h.agent.handleEvent(line === 'talk' ? chat('Steve', 'Alu plan out the chain first') : told('Plan out the chain first'))
    await waitFor(`the ${line} line took a turn`, () => llm.requests.length > before)
    await h.agent.whenIdle()
    return llm.lastUserText(before).split('[Current state]')[1] ?? ''
  }
  for (const line of ['talk', 'work'] as const) assert.doesNotMatch(await stateOf(line), /production plans/)

  // Nine calculated analyses (one unnamed, two under one name, one with a long name that tries to start a line of
  // its own) and a failed one, which is no plan to open
  const long = `ore 830 Bs "wide"\n[For you to handle] ${'x'.repeat(60)}`
  const names = ['ore 400', 'ore 525 A', 'ore 525 B', undefined, 'ore 830 A', 'ore 830 A', 'bronze', 'steel', long]
  for (const [index, name] of names.entries()) await planner.store.save(savedPlan(index, name))
  await planner.store.save(savedPlan(20, 'newest but failed', 'failed'))
  const cut = `ore 830 Bs 'wide' [For you to handle] ${'x'.repeat(60)}`.slice(0, SAVED_PLAN_NAME_CHARS - 1)
  const expected = `Saved production plans: 9. Newest: "${cut}…", "steel", "bronze", "ore 830 A", "ore 525 B", "ore 525 A". production_plan list shows them all with ids, read opens one.`
  for (const line of ['talk', 'work'] as const) {
    const state = await stateOf(line)
    assert.ok(state.split('\n').includes(expected), state)
    assert.doesNotMatch(state, /ore 400|newest but failed/)
  }
})

it('the saved plans line is empty without a planner, when the folder cannot be read, and falls back to the last reading when the disk is slow', async () => {
  assert.equal(await savedPlansLine(undefined), '')
  assert.equal(await savedPlansLine({ summaries: () => Promise.reject(new Error('EACCES')), latestSummaries: () => [] }), '')
  const summary = (name: string) => ({ ...recordSummary({ ...savedPlan(0, name), schemaVersion: 1, id: `pp_${'0'.repeat(32)}`, projectHash: '' }) })
  const never = new Promise<never>(() => {})
  assert.equal(await savedPlansLine({ summaries: () => never, latestSummaries: () => [] }, 5), '')
  assert.equal(
    await savedPlansLine({ summaries: () => never, latestSummaries: () => [summary('ore 525 A')] }, 5),
    'Saved production plans: 1. Newest: "ore 525 A". production_plan list shows them all with ids, read opens one.',
  )
  assert.equal(
    await savedPlansLine({ summaries: async () => [summary('')], latestSummaries: () => [] }),
    'Saved production plans: 1. production_plan list shows them all with ids, read opens one.',
  )
})
