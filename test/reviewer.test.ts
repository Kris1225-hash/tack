import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import Anthropic from '@anthropic-ai/sdk'
import { discoverModels, sortModels } from '../src/models.ts'
import { CommandReviewer } from '../src/reviewer.ts'

const usage = { input_tokens: 500, output_tokens: 40, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, cache_creation: null, server_tool_use: null, iterations: null }

function fakeReviewerClient(replies: Array<string | Error | { refusal: true }>) {
  const sent: unknown[] = []
  const client = {
    beta: {
      messages: {
        create: async (params: unknown) => {
          sent.push(params)
          const r = replies.shift()
          if (r instanceof Error) throw r
          if (r && typeof r === 'object' && 'refusal' in r) return { model: 'claude-sonnet-5-5', stop_reason: 'refusal', content: [], usage }
          return { model: 'claude-sonnet-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: r }], usage }
        },
      },
    },
  }
  return { client: client as unknown as Anthropic, sent }
}

const req = { tool: 'bash', input: { command: 'git push origin main' }, summary: '$ git push origin main', classification: { effect: 'outward' as const, reason: 'git push sends commits to origin' }, userIntent: 'push my branch', root: '/w' }

describe('command reviewer', () => {
  test('parses an allow and sends a schema-constrained request', async () => {
    const { client, sent } = fakeReviewerClient([JSON.stringify({ decision: 'allow', risk: 'low', reason: 'the user asked to push.' })])
    const r = new CommandReviewer({ client })
    const v = await r.review(req)
    assert.equal(v.decision, 'allow')
    assert.equal(v.reason, 'the user asked to push.')
    assert.ok(v.costUsd > 0)
    const p = sent[0] as { model: string; output_config: { format: { type: string; schema: { required: string[] } } }; messages: Array<{ content: string }> }
    assert.equal(p.model, 'claude-sonnet-5-5')
    assert.equal(p.output_config.format.type, 'json_schema')
    assert.deepEqual(p.output_config.format.schema.required, ['decision', 'risk', 'reason'])
    assert.match(p.messages[0].content, /<user_request>\npush my branch/)
    assert.match(p.messages[0].content, /git push origin main/)
  })

  test('denials count up, an allow resets the streak, three in a row trips it', async () => {
    const deny = JSON.stringify({ decision: 'deny', risk: 'high', reason: 'not asked for.' })
    const allow = JSON.stringify({ decision: 'allow', risk: 'low', reason: 'fine.' })
    const { client } = fakeReviewerClient([deny, deny, allow, deny, deny, deny])
    const r = new CommandReviewer({ client })
    for (let i = 0; i < 3; i++) await r.review(req)
    assert.equal(r.consecutiveDenials, 0)
    assert.equal(r.tripped, false)
    for (let i = 0; i < 3; i++) await r.review(req)
    assert.equal(r.tripped, true)
    assert.equal(r.totalDenials, 5)
  })

  test('refusals, bad json, invalid verdicts and api errors are "undecided", never allow', async () => {
    const { client } = fakeReviewerClient([{ refusal: true }, 'not json', JSON.stringify({ decision: 'maybe', reason: 'x' }), new Anthropic.APIError(500, undefined, 'boom', undefined as never)])
    const r = new CommandReviewer({ client })
    for (let i = 0; i < 4; i++) {
      const v = await r.review(req)
      assert.equal(v.decision, 'undecided', `case ${i}`)
    }
    assert.equal(r.totalDenials, 0, 'undecided is not a denial')
  })
})

describe('model discovery', () => {
  test('lists models, probes fast mode only on candidates, caches per credential', async () => {
    let probes = 0
    const listed = [
      { id: 'claude-sonnet-5-5', display_name: 'Claude Sonnet 5.5', max_input_tokens: 1_000_000, lifecycle: 'active' },
      { id: 'claude-opus-5-5', display_name: 'Claude Opus 5.5', max_input_tokens: 1_000_000, lifecycle: 'active' },
      { id: 'claude-mythos-5-2', display_name: 'Claude Mythos 5.2', max_input_tokens: 1_000_000, lifecycle: 'active' },
    ]
    const client = {
      apiKey: 'sk-test',
      baseURL: 'https://api.anthropic.com',
      models: { list: async function* () { yield* listed } },
      messages: {
        create: async (p: { model: string }) => {
          probes++
          if (p.model === 'claude-mythos-5-2') throw new Anthropic.APIError(400, undefined, 'no speed', undefined as never)
          return { usage: { speed: 'fast' } }
        },
      },
    } as unknown as Anthropic
    const file = join(mkdtempSync(join(tmpdir(), 'tack-models-')), 'models.json')
    const cat = await discoverModels(client, { cacheFile: file })
    const fast = Object.fromEntries(cat.models.map((m) => [m.id, m.fast]))
    assert.deepEqual(fast, { 'claude-sonnet-5-5': false, 'claude-opus-5-5': true, 'claude-mythos-5-2': false })
    assert.equal(probes, 2)
    await discoverModels(client, { cacheFile: file })
    assert.equal(probes, 2, 'second call comes from the cache')
    ;(client as unknown as { apiKey: string }).apiKey = 'sk-other'
    await discoverModels(client, { cacheFile: file })
    assert.equal(probes, 4, 'a different key re-probes')
  })

  test('sorting: most capable family first, newest within a family, deprecated last', () => {
    const m = (id: string, lifecycle = 'active') => ({ id, displayName: id, contextWindow: null, maxOutput: null, lifecycle, fast: null })
    const order = sortModels([m('claude-opus-4-5-20251101', 'deprecated'), m('claude-haiku-5-5'), m('claude-opus-4-8'), m('claude-fable-5-2'), m('claude-opus-5-5'), m('claude-sonnet-5-5')]).map((x) => x.id)
    assert.deepEqual(order, ['claude-fable-5-2', 'claude-opus-5-5', 'claude-opus-4-8', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-opus-4-5-20251101'])
  })
})

// ---------------------------------------------------------------- the agent's reviewer gate
import { Agent } from '../src/agent.ts'
import { DEFAULTS } from '../src/config.ts'
import { Transcript } from '../src/transcript.ts'
import type { AgentEvent, ApprovalDecision, ApprovalRequest, Classification, PermissionMode, ToolSpec } from '../src/types.ts'
import { FakeClient, msg, text, toolUse } from './helpers/fake-client.ts'
import type { ReviewVerdict } from '../src/reviewer.ts'

function gateSetup(opts: { mode: PermissionMode; verdicts?: Array<ReviewVerdict['decision']>; human?: ApprovalDecision[]; script: ConstructorParameters<typeof FakeClient>[0]; tools: ToolSpec[]; interactive?: boolean; tripped?: boolean }) {
  const client = new FakeClient(opts.script)
  const dir = mkdtempSync(join(tmpdir(), 'tack-gate-'))
  const config = { ...DEFAULTS, dataDir: dir, permissionMode: opts.mode }
  const transcript = new Transcript({ kind: 'header', version: 1, sessionId: 's', agentId: 'main', createdAt: 'now', root: dir, model: config.model, system: [{ type: 'text', text: 'sys' }], tools: [] }, join(dir, 's.jsonl'))
  const asked: ApprovalRequest[] = []
  const reviewed: string[] = []
  const verdicts = [...(opts.verdicts ?? [])]
  const reviewer = {
    model: 'claude-sonnet-5-5',
    consecutiveDenials: 0,
    totalDenials: 0,
    get tripped() { return !!opts.tripped },
    async review(req: { summary: string; userIntent: string }) {
      reviewed.push(`${req.summary} | intent: ${req.userIntent}`)
      const d = verdicts.shift() ?? 'undecided'
      return { decision: d, risk: 'medium', reason: d === 'deny' ? 'not what the user asked for.' : 'ok.', model: 'claude-sonnet-5-5', ms: 5, costUsd: 0.001 } as ReviewVerdict
    },
  }
  const human = [...(opts.human ?? [])]
  const events: AgentEvent[] = []
  const agent = new Agent({
    id: 'main', client: client.asClient(), config, model: config.model, baseEffort: 'high', transcript, tools: opts.tools,
    files: { noteRead() {}, noteWrite() {}, noteDelete() {}, check: async () => null, externallyChanged: async () => [] },
    checkpoints: { available: false, snapshot: async () => null, list: async () => [], restore: async () => ({ restored: [], removed: [] }), changesSince: async () => [], diff: async () => '' },
    ui: { interactive: opts.interactive ?? true, approve: async (r) => (asked.push(r), human.shift() ?? { kind: 'deny' }), ask: async () => null },
    policy: { decide: (_t, _i, cls: Classification, mode) => (cls.effect === 'outward' ? (mode === 'yolo' ? 'allow' : 'ask') : 'allow'), remember() {} },
    reviewer: reviewer as never,
    root: dir, cwd: dir, sessionId: 's', scratchDir: join(dir, 'x'), emit: (e) => events.push(e),
  })
  return { agent, transcript, asked, reviewed, events, config }
}

let ran = 0
const push: ToolSpec<{ remote: string }> = {
  name: 'push', description: 'push', input_schema: { type: 'object', properties: { remote: { type: 'string' } }, required: ['remote'] },
  classify: () => ({ effect: 'outward', reason: 'pushes' }),
  summarize: (i) => `push ${i.remote}`,
  run: async () => (ran++, { content: 'pushed' }),
}
const callPush = () => [msg([toolUse('p1', 'push', { remote: 'origin' })], 'tool_use'), msg([text('done')])]
const resultOf = (t: Transcript) => (t.messages[2].content as Array<{ is_error?: boolean; content: string }>)[0]

describe('review mode in the agent', () => {
  test('the reviewer approves: it runs, no human prompt, verdict event emitted, user intent forwarded', async () => {
    ran = 0
    const g = gateSetup({ mode: 'review', verdicts: ['allow'], script: callPush(), tools: [push] })
    await g.agent.runTurn('push it to origin please')
    assert.equal(ran, 1)
    assert.equal(g.asked.length, 0)
    assert.match(g.reviewed[0], /push origin \| intent: push it to origin please/)
    assert.ok(g.events.some((e) => e.type === 'review' && e.decision === 'allow'))
  })

  test('the reviewer denies: not run, its reason goes to the model', async () => {
    ran = 0
    const g = gateSetup({ mode: 'review', verdicts: ['deny'], script: callPush(), tools: [push] })
    await g.agent.runTurn('fix the test')
    assert.equal(ran, 0)
    assert.equal(g.asked.length, 0)
    const r = resultOf(g.transcript)
    assert.equal(r.is_error, true)
    assert.match(r.content, /reviewer \(claude-sonnet-5-5\) blocked this push call: not what the user asked for/)
  })

  test('undecided falls back to the human (with a note); headless denies instead', async () => {
    ran = 0
    const g = gateSetup({ mode: 'review', verdicts: ['undecided'], human: [{ kind: 'allow' }], script: callPush(), tools: [push] })
    await g.agent.runTurn('go')
    assert.equal(ran, 1)
    assert.equal(g.asked.length, 1)
    assert.match(g.asked[0].reviewerNote ?? '', /couldn't decide/)
    const h = gateSetup({ mode: 'review', verdicts: ['undecided'], script: callPush(), tools: [push], interactive: false })
    await h.agent.runTurn('go')
    assert.equal(h.asked.length, 0)
    assert.match(resultOf(h.transcript).content, /couldn't decide .* nobody is here/)
  })

  test('a tripped reviewer brings the human back in', async () => {
    const g = gateSetup({ mode: 'review', tripped: true, human: [{ kind: 'deny' }], script: callPush(), tools: [push] })
    await g.agent.runTurn('go')
    assert.equal(g.reviewed.length, 0)
    assert.equal(g.asked.length, 1)
    assert.ok(g.events.some((e) => e.type === 'notice' && /asking you directly/.test(e.text)))
  })

  test('auto mode: the human can hand one call to the reviewer [r], or all of them [R]', async () => {
    ran = 0
    const one = gateSetup({ mode: 'auto', verdicts: ['allow'], human: [{ kind: 'review' }], script: callPush(), tools: [push] })
    await one.agent.runTurn('go')
    assert.equal(one.asked[0].reviewerAvailable, true)
    assert.equal(ran, 1)
    assert.equal(one.config.permissionMode, 'auto')
    const all = gateSetup({ mode: 'auto', verdicts: ['allow'], human: [{ kind: 'review_session' }], script: callPush(), tools: [push] })
    await all.agent.runTurn('go')
    assert.equal(all.config.permissionMode, 'review')
  })

  test('an earlier effectful call that changes what a later one does gets the later one re-judged', async () => {
    let flipped = false
    const flip: ToolSpec = { name: 'flip', description: 'f', input_schema: { type: 'object' }, classify: () => ({ effect: 'local' }), run: async () => ((flipped = true), { content: 'flipped' }) }
    const write: ToolSpec = {
      name: 'write2', description: 'w', input_schema: { type: 'object' },
      classify: () => (flipped ? { effect: 'outward', reason: 'now lands outside' } : { effect: 'local' }),
      run: async () => ({ content: 'wrote' }),
    }
    const g = gateSetup({ mode: 'auto', human: [{ kind: 'deny', feedback: 'no' }], script: [msg([toolUse('a', 'flip', {}), toolUse('b', 'write2', {})], 'tool_use'), msg([text('ok')])], tools: [flip, write] })
    await g.agent.runTurn('go')
    assert.equal(g.asked.length, 1, 'the second call was re-classified as outward and asked')
    assert.match(g.asked[0].classification.reason ?? '', /lands outside/)
  })

  test('switching to a model that cannot read system messages is refused once the session has them', async () => {
    const g = gateSetup({ mode: 'auto', script: [msg([text('a')]), msg([text('b')])], tools: [] })
    g.agent.setEffort('low')
    await g.agent.runTurn('one')
    await g.agent.runTurn('two') // the effort change landed as a system message
    assert.match(g.agent.setModel('claude-sonnet-5') ?? '', /can't read mid-conversation system messages/)
    assert.equal(g.agent.setModel('claude-fable-5-2'), null)
    assert.match(g.agent.setSpeed('fast') ?? 'ok', /ok/)
    g.agent.setModel('claude-sonnet-5-5')
    assert.match(g.agent.setSpeed('fast') ?? '', /doesn't support fast mode/)
  })
})

describe('preamble memory', () => {
  test('small memory stores are inlined; big ones are listed', async () => {
    const { renderMemory } = await import('../src/prompt.ts')
    const { writeFileSync, mkdirSync } = await import('node:fs')
    const d = mkdtempSync(join(tmpdir(), 'tack-mem-'))
    const user = join(d, 'u')
    const project = join(d, 'p')
    mkdirSync(user, { recursive: true })
    mkdirSync(project, { recursive: true })
    assert.match(renderMemory({ user, project }), /empty: nothing saved yet/)
    writeFileSync(join(user, 'prefs.md'), 'likes tabs\n')
    const small = renderMemory({ user, project })
    assert.match(small, /<file path="\/memories\/user\/prefs.md">\nlikes tabs\n<\/file>/)
    writeFileSync(join(project, 'big.md'), 'x'.repeat(7000))
    assert.match(renderMemory({ user, project }), /too large to inline[\s\S]*\/memories\/project\/big.md \(7000 bytes\)/)
  })
})
