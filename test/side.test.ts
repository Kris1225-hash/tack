// /btw (a side question from the current context, off the record), the subagent registry
// behind /subagents, and agents messaging each other. a fake model client throughout
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { Agent } from '../src/agent.ts'
import { DEFAULTS } from '../src/config.ts'
import { createRuntime } from '../src/runtime.ts'
import { Transcript } from '../src/transcript.ts'
import { HeadlessUI } from '../src/ui/headless.ts'
import type { ToolSpec } from '../src/types.ts'
import { FakeClient, msg, text, toolUse } from './helpers/fake-client.ts'

const tmp = (p: string) => realpathSync(mkdtempSync(join(tmpdir(), `tack-side-${p}-`)))

function agentWith(client: FakeClient, tools: ToolSpec[] = []) {
  const dir = tmp('a')
  const config = { ...DEFAULTS, dataDir: dir, permissionMode: 'yolo' as const }
  const transcript = new Transcript({ kind: 'header', version: 1, sessionId: 's', agentId: 'main', createdAt: 'now', root: dir, model: config.model, system: [{ type: 'text', text: 'sys' }], tools: [] }, join(dir, 's.jsonl'))
  const agent = new Agent({
    id: 'main', client: client.asClient(), config, model: config.model, baseEffort: 'high', transcript, tools,
    files: { noteRead() {}, noteWrite() {}, noteDelete() {}, check: async () => null, externallyChanged: async () => [] },
    checkpoints: { available: false, snapshot: async () => null, list: async () => [], restore: async () => ({ restored: [], removed: [] }), changesSince: async () => [], diff: async () => '' },
    ui: { interactive: false, approve: async () => ({ kind: 'deny' }), ask: async () => null },
    policy: { decide: () => 'allow', remember() {} },
    root: dir, cwd: dir, sessionId: 's', scratchDir: join(dir, 'x'), emit: () => {},
  })
  return { agent, transcript }
}

type Req = { messages: Array<{ role: string; content: unknown }>; system: unknown; tools: unknown }
const lastUser = (r: Req) => r.messages.at(-1)!
const blocks = (c: unknown) => (typeof c === 'string' ? [{ type: 'text', text: c }] : (c as Array<{ type: string; text?: string; tool_use_id?: string; content?: unknown }>))

describe('/btw: a side question', () => {
  test('after a turn: same prefix as the main loop, the question appended, nothing kept', async () => {
    const client = new FakeClient([msg([text('the fix is in parse.ts')]), msg([text('it was the parser')])])
    const { agent, transcript } = agentWith(client)
    await agent.runTurn('fix the bug')
    const before = transcript.messages.length
    const r = await agent.sideQuestion('which file was it again?')
    assert.equal(r.text, 'it was the parser')
    assert.ok(r.costUsd > 0)
    assert.equal(transcript.messages.length, before, 'the transcript did not grow')
    const [main, side] = client.requests as unknown as Req[]
    assert.deepEqual(side.system, main.system)
    assert.deepEqual(side.tools, main.tools)
    // the conversation so far, then the question
    assert.deepEqual(side.messages.slice(0, -1), transcript.messages)
    assert.match(blocks(lastUser(side).content).at(-1)!.text!, /<side_question>[\s\S]*off the record[\s\S]*which file was it again\?/)
  })

  test('mid-turn: a tool that is still running gets a placeholder result, so the request is valid', async () => {
    let side: Awaited<ReturnType<Agent['sideQuestion']>> | null = null
    const slow: ToolSpec = {
      name: 'slow', description: 's', input_schema: { type: 'object' }, classify: () => ({ effect: 'read' }),
      run: async () => {
        side = await agentRef.sideQuestion('what are you doing?')
        return { content: 'done' }
      },
    }
    const client = new FakeClient([msg([toolUse('t1', 'slow', {})], 'tool_use'), msg([text('running the slow thing')]), msg([text('finished')])])
    const { agent } = agentWith(client, [slow])
    const agentRef = agent
    await agent.runTurn('go')
    assert.equal((side as unknown as { text: string }).text, 'running the slow thing')
    const req = client.requests[1] as unknown as Req
    const content = blocks(lastUser(req).content)
    assert.equal(content[0].type, 'tool_result')
    assert.equal(content[0].tool_use_id, 't1')
    assert.match(String(content[0].content), /still running/)
    assert.equal(content.at(-1)!.type, 'text')
    // the main turn carried on normally afterwards
    const third = client.requests[2] as unknown as Req
    assert.doesNotMatch(JSON.stringify(third.messages), /side_question/)
  })
})

describe('subagents: the registry behind /subagents, and messages between agents', () => {
  test('a subagent can see who is running, message main, and its steps are recorded', async () => {
    const client = new FakeClient([
      msg([toolUse('d1', 'delegate', { task: 'find the router\nand say where it is', kind: 'explore' })], 'tool_use'), // main
      msg([toolUse('m1', 'message', {})], 'tool_use'), // sub-1: who's around?
      msg([toolUse('m2', 'message', { to: 'main', text: 'heads up: there are two routers' })], 'tool_use'),
      msg([toolUse('m3', 'message', { to: 'sub-9', text: 'hi' })], 'tool_use'),
      msg([text('the router is src/router.ts')]), // sub-1's report
      msg([text('done')]), // main
    ])
    const ws = tmp('ws')
    const rt = await createRuntime({ cwd: ws, ui: new HeadlessUI({ json: false }), overrides: { dataDir: tmp('data'), webTools: false, includeGlobalInstructions: false, permissionMode: 'yolo' }, noMcp: true, client: client.asClient() })
    await rt.send('where is the router?')
    await rt.close()
    const [s] = rt.subagents()
    assert.equal(s.id, 'sub-1')
    assert.equal(s.kind, 'explore')
    assert.equal(s.status, 'done')
    assert.equal(s.tools, 3)
    assert.match(s.task, /^find the router/)
    assert.equal(s.report, 'the router is src/router.ts')
    assert.deepEqual(s.activity, ['✓ message: who is running', '→ main: heads up: there are two routers', '✓ message → main', "✗ message → sub-9: there's no agent \"sub-9\"."])
    const tr = (i: number) => JSON.stringify((client.requests[i] as unknown as Req).messages)
    assert.match(tr(2), /no other subagents are running now/)
    // main got the note at its next step
    assert.match(tr(5), /message from sub-1, another agent working on this task: heads up: there are two routers/)
    // the message tool is the subagent's only, not main's
    assert.ok(!(client.requests[0] as unknown as { tools: Array<{ name: string }> }).tools.some((t) => t.name === 'message'))
    assert.ok((client.requests[1] as unknown as { tools: Array<{ name: string }> }).tools.some((t) => t.name === 'message'))
    assert.match(rt.tellSubagent('sub-1', 'hey') ?? '', /has finished/)
    assert.match(rt.tellSubagent('sub-7', 'hey') ?? '', /no subagent sub-7/)
  })

  test('the user can tell a running subagent something; it arrives at its next step', async () => {
    let rtRef: Awaited<ReturnType<typeof createRuntime>> | null = null
    let told: string | null = 'unset'
    const client = new FakeClient([
      msg([toolUse('d1', 'delegate', { task: 'count the files', kind: 'explore' })], 'tool_use'),
      msg([toolUse('m1', 'message', {})], 'tool_use'), // sub-1 step 1
      msg([text('42 files')]), // sub-1 step 2 (should carry the user's note)
      msg([text('ok')]),
    ])
    client.onRequest = (n) => {
      // while sub-1 is mid-turn (its first request is out), the user sends it a note
      if (n === 1 && rtRef) told = rtRef.tellSubagent('sub-1', 'only count .ts files')
    }
    const rt = await createRuntime({ cwd: tmp('ws'), ui: new HeadlessUI({ json: false }), overrides: { dataDir: tmp('data'), webTools: false, includeGlobalInstructions: false, permissionMode: 'yolo' }, noMcp: true, client: client.asClient() })
    rtRef = rt
    await rt.send('count')
    await rt.close()
    assert.equal(told, null)
    assert.match(JSON.stringify((client.requests[2] as unknown as Req).messages), /from the user, directly to you\) only count \.ts files/)
    assert.ok(rt.subagents()[0].activity.includes('← you: only count .ts files'))
  })
})

describe('refusals', () => {
  test('a refusal says where it came from and how to carry on; the loop-harvesting one says why', async () => {
    const { refusalHint } = await import('../src/agent.ts')
    assert.match(refusalHint('reasoning_extraction'), /anthropic's[\s\S]*one move per call[\s\S]*keep going[\s\S]*write a script/)
    assert.match(refusalHint(undefined), /anthropic's api, not tack[\s\S]*keep going/)
  })
})
