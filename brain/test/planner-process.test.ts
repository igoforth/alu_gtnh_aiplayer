// Whole brain process + real HTTP model adapter + sandbox + native calculator.
// The owner's command reaches the talk line, which puts the job to ask; the helper it sends runs the program.
// The HTTP model is scripted, not a claim of autonomous model planning. No game connection or real key.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { it } from 'vitest'
import { ConfigStore } from '../src/store/config.ts'
import { panelOrigin, spawnBrain } from './brain-process.ts'
import { testEnd, tmpDir } from './helpers.ts'
import { MockLlm } from './mock-llm.ts'
import { panelClient } from './panel-harness.ts'

it('a real packaged-capable brain plans through a scripted HTTP model while the game is unconfigured', { timeout: 90_000 }, async () => {
  const tmp = tmpDir('planner-process-')
  const root = path.resolve(process.env.AIPLAYER_QA_BRAIN_ROOT ?? path.join(import.meta.dirname, '..'))
  const pack = path.resolve(process.env.AIPLAYER_QA_PACKDATA ?? path.join(tmp.dir, 'empty-packdata'))
  if (process.env.AIPLAYER_QA_PACKDATA) assert.ok(fs.statSync(pack).isDirectory())
  else fs.mkdirSync(pack, { recursive: true })
  const ref = process.env.AIPLAYER_QA_RECIPE_REF
  if (ref !== undefined) assert.match(ref, /^\d+$/)
  const config = new ConfigStore(tmp.dir)
  config.update(c => {
    c.panel.password = 'planner-process-only'
    c.bot.name = 'PlannerProcessQA'
    c.bot.wantOnline = false
    c.bridge.token = ''; c.bridge.tokenFile = ''; c.providers = []
  })
  const program = `
const contract = await tool('planner', {action:'reference',reference:'project',query:'interface FactoryProject'});
if (!contract.ok || !contract.data.total) throw new Error('Native contract not available: '+contract.text);
const d = await tool('planner', {action:'describe'${ref !== undefined ? `,refs:[${ref}]` : ''}});
if (!d.ok) throw new Error(d.text);
let p = ${ref !== undefined ? 'd.data.projectTemplate' : 'd.data.exampleProject'};
if (${ref !== undefined}) {
  const r=p.recipes[0], n=p.nodes[0], out=r.outputs[0];
  p.storages=[]; p.edges=[]; n.solvePin=100;
  const handle=(side,x)=>side+':'+x.kind+':'+encodeURIComponent(x.id);
  for (let i=0;i<r.inputs.length;i++) {
    const input=r.inputs[i]; if (input.consumed===false) continue;
    const id='supply-'+i;
    p.storages.push({id,kind:input.kind,resourceId:input.id,targetPerSecond:-input.amount/(out.amount*(out.chance??1)),targetMode:'at-most',position:{x:-200,y:i*100}});
    p.edges.push({id:'in-'+i,source:id,target:n.id,sourceHandle:handle('output',input),targetHandle:handle('input',input),resourceKind:input.kind,resourceId:input.id});
  }
  p.storages.push({id:'product',kind:out.kind,resourceId:out.id,targetPerSecond:1,targetMode:'at-least',drainMode:'product',position:{x:200,y:0}});
  p.edges.push({id:'out',source:n.id,target:'product',sourceHandle:handle('output',out),targetHandle:handle('input',out),resourceKind:out.kind,resourceId:out.id});
}
p.name='Brain process constructed this native plan';
const first=await tool('planner',{action:'solve',project:p});
if (!first.ok) throw new Error(first.text);
const saved=await tool('planner',{action:'read',id:first.data.id,section:'machines'});
if (!saved.ok) throw new Error(saved.text);
return {id:first.data.id,nativeContractFound:true,staticAnalysis:saved.data.summary.staticAnalysis,averageEuT:saved.data.summary.averageEuT,machines:saved.data.items};
`
  const HANDED_BACK = 'Scripted QA finished. This is a saved static analysis, not a world build.'
  let toolText = '', answer: string | undefined, indexVisible = false
  const llm = new MockLlm()
  llm.fallback = ({ body }) => {
    // The helper's request is the one that has run_program; the talk line's has ask
    const runProgram = body.tools.find((entry: { function?: { name?: string } }) => entry.function?.name === 'run_program')
    indexVisible ||= runProgram?.function.description.includes('planner') ?? false
    const result = body.messages.findLast((message: { role: string }) => message.role === 'tool')
    if (runProgram) {
      if (!result) return { toolCalls: [{ name: 'run_program', input: { code: program, timeout: 30 } }] }
      toolText = String(result.content)
      return { text: HANDED_BACK }
    }
    if (!result) return { toolCalls: [{ name: 'ask', input: { question: 'Run the offline native production planning QA program and hand back what it returns.' } }] }
    answer = String(result.content)
    return { text: 'The plan is saved.' }
  }
  await llm.start()
  testEnd.register(() => llm.stop())
  const { child, exited, output, diag, until } = spawnBrain({ AIPLAYER_DATA_DIR: tmp.dir, AIPLAYER_PACKDATA: pack, AIPLAYER_BRIDGE_PORT: '25682' }, { root, cwd: tmp.dir })
  const origin = await until('the panel address', () => panelOrigin(output()), 30_000)
  const panel = panelClient(() => origin, () => 'planner-process-only')
  const api = async (method: string, route: string, data?: unknown) => (await panel.ok(method, `/api${route}`, data)).json
  await panel.login()
  const { provider } = await api('POST', '/providers', { kind: 'openai-chat', label: 'Scripted QA only', baseUrl: llm.openaiBaseUrl, apiKey: 'scripted-not-a-real-key', model: 'scripted-planner' })
  await api('POST', '/models/use', { line: 'talk', providerId: provider.id, modelId: provider.models[0].id })
  await api('POST', '/command', { text: 'Run the offline native production planning QA. Do not connect to or act in the game.' })
  await until('the talk line receives what the helper handed back', () => answer !== undefined, 30_000)
  assert.ok(indexVisible, "the helper's actual model request must expose the production library")
  assert.equal(answer, HANDED_BACK)
  assert.match(toolText, /"staticAnalysis":true/, toolText)
  assert.match(toolText, /"nativeContractFound":true/, toolText)
  const list = await api('GET', '/production')
  assert.equal(list.total, 1, toolText)
  const record = await api('GET', `/production/export?id=${list.items[0].id}`)
  assert.equal(record.outcome, 'calculated')
  assert.equal(record.project.name, 'Brain process constructed this native plan')
  assert.equal(record.report.stale ?? false, false)
  assert.ok(record.explanation.machines.some((machine: { fractionalMachines: number }) => machine.fractionalMachines > 0))
  assert.ok(record.explanation.goals.every((goal: { met: boolean }) => goal.met))
  assert.ok(llm.requests.length >= 4)
  if (ref !== undefined) assert.ok(record.provenance.some((source: { status: string }) => source.status === 'local-current'))
  if (process.env.AIPLAYER_QA_RECEIPT) fs.writeFileSync(process.env.AIPLAYER_QA_RECEIPT, JSON.stringify({ root, calls: llm.requests.length, indexVisible, toolText, record }, null, 2))
  child.kill('SIGTERM')
  assert.equal(await exited, 0, `The brain must close cleanly${diag()}`)
})
