import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { Agent } from '../src/agent.ts'
import { DEFAULTS } from '../src/config.ts'
import { Transcript } from '../src/transcript.ts'
import type { AgentEvent, ApprovalDecision, Checkpointer, Classification, FileLedger, PermissionMode, Policy, ToolSpec, UIBridge, Verdict } from '../src/types.ts'
import { FakeClient, msg, text, toolUse } from './helpers/fake-client.ts'

const ledger: FileLedger = {
  noteRead() {},
  noteWrite() {},
  noteDelete() {},
  check: async () => null,
  externallyChanged: async () => [],
}
const noCheckpoints: Checkpointer = {
  available: false,
  snapshot: async () => null,
  list: async () => [],
  restore: async () => ({ restored: [], removed: [] }),
  changesSince: async () => [],
  diff: async () => '',
}

function setup(opts: {
  script: ConstructorParameters<typeof FakeClient>[0]
  tools?: ToolSpec[]
  decide?: (tool: string, cls: Classification, mode: PermissionMode) => Verdict
  approve?: ApprovalDecision
  model?: string
  mode?: PermissionMode
  autonomous?: boolean
}) {
  const client = new FakeClient(opts.script)
  const dir = mkdtempSync(join(tmpdir(), 'tack-agent-'))
  const config = { ...DEFAULTS, dataDir: dir, permissionMode: opts.mode ?? 'auto', model: opts.model ?? 'claude-opus-5-5' }
  const transcript = new Transcript(
    { kind: 'header', version: 1, sessionId: 's', agentId: 'main', createdAt: 'now', root: dir, model: config.model, system: [{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral' } }], tools: [] },
    join(dir, 's.jsonl'),
  )
  const events: AgentEvent[] = []
  const policy: Policy = {
    decide: (tool, _input, cls, mode) => opts.decide?.(tool, cls, mode) ?? (mode === 'plan' && cls.effect !== 'read' ? 'deny' : 'allow'),
    remember() {},
  }
  const ui: UIBridge = { interactive: false, approve: async () => opts.approve ?? { kind: 'allow' }, ask: async () => null }
  const agent = new Agent({
    id: 'main',
    client: client.asClient(),
    config,
    model: config.model,
    baseEffort: 'high',
    transcript,
    tools: opts.tools ?? [],
    files: ledger,
    checkpoints: noCheckpoints,
    ui,
    policy,
    root: dir,
    cwd: dir,
    sessionId: 's',
    scratchDir: join(dir, 'scratch'),
    emit: (e) => events.push(e),
    autonomous: opts.autonomous,
  })
  return { agent, client, transcript, events }
}

const echo: ToolSpec<{ say: string; ms?: number }> = {
  name: 'echo',
  description: 'echo',
  input_schema: { type: 'object', properties: { say: { type: 'string' }, ms: { type: 'number' } }, required: ['say'], additionalProperties: false },
  classify: () => ({ effect: 'read' }),
  async run(input, ctx) {
    if (input.ms) {
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, input.ms)
        ctx.signal.addEventListener('abort', () => {
          clearTimeout(t)
          reject(new Error('aborted'))
        })
      })
    }
    return { content: `echo: ${input.say}` }
  },
}

const writer: ToolSpec<{ path: string }> = {
  name: 'writer',
  description: 'pretend write',
  input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  classify: (i) => ({ effect: 'local', reason: `write ${i.path}`, paths: [i.path] }),
  run: async (i, ctx) => {
    ctx.remind(`wrote ${i.path}`)
    return { content: 'ok', meta: { command: `write ${i.path}`, exitCode: 0 } }
  },
}

/** the core invariant: each request's messages start with the previous request's, byte for byte */
function assertAppendOnly(client: FakeClient) {
  for (let i = 1; i < client.requests.length; i++) {
    const prev = client.requests[i - 1]
    const cur = client.requests[i]
    assert.deepEqual(cur.system, prev.system, `system changed between request ${i - 1} and ${i}`)
    assert.deepEqual(cur.tools, prev.tools, `tools changed between request ${i - 1} and ${i}`)
    assert.ok(cur.messages.length >= prev.messages.length)
    assert.deepEqual(cur.messages.slice(0, prev.messages.length), prev.messages, `history edited before request ${i}`)
  }
}

describe('agent loop', () => {
  test('plain text turn sends the cache-friendly request shape', async () => {
    const { agent, client, transcript } = setup({ script: [msg([text('hi there')])] })
    const r = await agent.runTurn('hello')
    assert.equal(r.stopReason, 'end_turn')
    assert.equal(r.text, 'hi there')
    assert.equal(transcript.length, 2)
    const req = client.requests[0]
    assert.deepEqual(req.cache_control, { type: 'ephemeral' })
    assert.equal(req.thinking?.type, 'adaptive')
    assert.ok(req.betas?.includes('mid-conversation-system-clear-at-2026-08-21'))
    assert.ok(req.betas?.includes('server-side-fallback-2026-07-01'))
    assert.equal(req.fallbacks, 'default')
    assert.equal(req.output_config?.effort, 'high')
  })

  test('parallel reads run together and return in one user message, in order', async () => {
    const { agent, client, transcript } = setup({
      tools: [echo],
      script: [msg([toolUse('t1', 'echo', { say: 'a', ms: 30 }), toolUse('t2', 'echo', { say: 'b' })], 'tool_use'), msg([text('done')])],
    })
    await agent.runTurn('go')
    const results = transcript.messages[2]
    assert.equal(results.role, 'user')
    const blocks = results.content as Array<{ type: string; tool_use_id: string; content: string }>
    assert.deepEqual(blocks.map((b) => [b.tool_use_id, b.content]), [['t1', 'echo: a'], ['t2', 'echo: b']])
    assertAppendOnly(client)
  })

  test('invalid input and unknown tools become error results, nothing runs', async () => {
    let ran = 0
    const counting = { ...echo, run: async () => (ran++, { content: 'x' }) }
    const { agent, transcript } = setup({
      tools: [counting],
      script: [msg([toolUse('t1', 'echo', { nope: 1 }), toolUse('t2', 'ghost', {})], 'tool_use'), msg([text('ok')])],
    })
    await agent.runTurn('go')
    const [a, b] = transcript.messages[2].content as Array<{ is_error: boolean; content: string }>
    assert.equal(a.is_error, true)
    assert.match(a.content, /input\.say is required/)
    assert.match(a.content, /input\.nope is not a known parameter/)
    assert.equal(b.is_error, true)
    assert.match(b.content, /no tool named "ghost"/)
    assert.equal(ran, 0)
  })

  test('plan mode denies effects with a useful message', async () => {
    const { agent, transcript } = setup({ tools: [writer], mode: 'plan', script: [msg([toolUse('t1', 'writer', { path: 'a' })], 'tool_use'), msg([text('ok')])] })
    await agent.runTurn('go')
    const [r] = transcript.messages[2].content as Array<{ is_error: boolean; content: string }>
    assert.equal(r.is_error, true)
    assert.match(r.content, /plan mode/)
  })

  test('a declined approval carries the user feedback back', async () => {
    const { agent, transcript } = setup({
      tools: [writer],
      decide: () => 'ask',
      approve: { kind: 'deny', feedback: 'use the other file' },
      script: [msg([toolUse('t1', 'writer', { path: 'a' })], 'tool_use'), msg([text('ok')])],
    })
    await agent.runTurn('go')
    const [r] = transcript.messages[2].content as Array<{ is_error: boolean; content: string }>
    assert.equal(r.is_error, true)
    assert.match(r.content, /declined/)
    assert.match(r.content, /use the other file/)
  })

  test('reminders land as a turn-scoped system message after the tool results', async () => {
    const { agent, client, transcript, events } = setup({ tools: [writer], script: [msg([toolUse('t1', 'writer', { path: 'a.txt' })], 'tool_use'), msg([text('ok')])] })
    await agent.runTurn('go')
    const sys = transcript.messages[3] as { role: string; clear_at?: string; content: string }
    assert.equal(sys.role, 'system')
    assert.equal(sys.clear_at, 'next_user_message')
    assert.match(sys.content, /wrote a\.txt/)
    assert.equal(transcript.messages[4].role, 'assistant')
    assertAppendOnly(client)
    const end = events.find((e) => e.type === 'turn_end') as Extract<AgentEvent, { type: 'turn_end' }>
    assert.deepEqual(end.receipt.commands.map((c) => c.command), ['write a.txt'])
  })

  test('effort changes are appended as per-message effort, top-level stays put', async () => {
    const { agent, client, transcript } = setup({ script: [msg([text('one')]), msg([text('two')])] })
    await agent.runTurn('first')
    agent.setEffort('low')
    await agent.runTurn('second')
    const m = transcript.messages[2] as { role: string; output_config?: { effort: string }; content: unknown[] }
    assert.equal(m.role, 'system')
    assert.deepEqual(m.output_config, { effort: 'low' })
    assert.deepEqual(m.content, [])
    assert.equal(transcript.messages[3].role, 'user')
    assert.equal(client.requests[1].output_config?.effort, 'high')
    assertAppendOnly(client)
  })

  test('ctrl-c mid-tool answers every call and leaves a valid transcript', async () => {
    const { agent, transcript } = setup({
      tools: [echo, writer],
      script: [msg([toolUse('t1', 'echo', { say: 'slow', ms: 5000 }), toolUse('t2', 'writer', { path: 'x' })], 'tool_use')],
    })
    const run = agent.runTurn('go')
    setTimeout(() => agent.interrupt(), 50)
    const r = await run
    assert.equal(r.stopReason, 'interrupted')
    const last = transcript.last()!
    assert.equal(last.role, 'user')
    const blocks = last.content as Array<{ tool_use_id: string; is_error?: boolean; content: string }>
    assert.deepEqual(blocks.map((b) => b.tool_use_id), ['t1', 't2'])
    assert.ok(blocks.every((b) => b.is_error))
    assert.equal(agent.busy, false)
  })

  test('ctrl-c mid-stream appends nothing', async () => {
    const { agent, client, transcript } = setup({ script: [msg([text('never seen')])] })
    client.delayMs = 2000
    const run = agent.runTurn('go')
    setTimeout(() => agent.interrupt(), 30)
    const r = await run
    assert.equal(r.stopReason, 'interrupted')
    assert.equal(transcript.length, 1)
  })

  test('interjections ride along with the next tool results', async () => {
    const { agent, transcript } = setup({ tools: [echo], script: [msg([toolUse('t1', 'echo', { say: 'a', ms: 40 })], 'tool_use'), msg([text('ok')])] })
    const run = agent.runTurn('go')
    setTimeout(() => agent.interject('actually use tabs'), 10)
    await run
    const blocks = transcript.messages[2].content as Array<{ type: string; text?: string }>
    assert.equal(blocks[1].type, 'text')
    assert.match(blocks[1].text!, /actually use tabs/)
  })

  test('tool input truncated at max_tokens is answered, not run', async () => {
    let ran = 0
    const counting = { ...writer, run: async () => (ran++, { content: 'x' }) }
    const { agent, transcript } = setup({ tools: [counting], script: [msg([toolUse('t1', 'writer', { path: 'big' })], 'max_tokens'), msg([text('ok')])] })
    await agent.runTurn('go')
    assert.equal(ran, 0)
    const [r] = transcript.messages[2].content as Array<{ is_error: boolean; content: string }>
    assert.match(r.content, /output limit/)
  })

  test('a refusal is not appended to history', async () => {
    const { agent, transcript, events } = setup({ script: [msg([text('partial')], 'refusal', { stop_details: { type: 'refusal', category: 'cyber', explanation: null } as never })] })
    const r = await agent.runTurn('go')
    assert.equal(r.stopReason, 'refusal')
    assert.equal(transcript.length, 1)
    assert.ok(events.some((e) => e.type === 'notice' && /declined/.test(e.text)))
  })

  test('the transcript refuses mutation', () => {
    const { transcript } = setup({ script: [] })
    transcript.append({ role: 'user', content: [{ type: 'text', text: 'x' }] })
    assert.throws(() => {
      ;(transcript.messages[0].content as Array<{ text: string }>)[0].text = 'edited'
    })
  })

  test('a dropped reply never leaves a turn-scoped reminder at the tail (the 400 bug)', async () => {
    const { agent, client, transcript } = setup({
      tools: [writer],
      script: [msg([toolUse('t1', 'writer', { path: 'a' })], 'tool_use'), msg([text('never')]), msg([text('fine')])],
    })
    client.delayAt.set(1, 2000) // round 2 hangs and gets interrupted mid-stream
    const run = agent.runTurn('go')
    setTimeout(() => agent.interrupt(), 30)
    await run
    const tail = transcript.last()!
    assert.equal(tail.role, 'user', 'tool results must be committed')
    assert.ok(!transcript.messages.some((m) => m.role === 'system'), 'the uncommitted reminder must be dropped')
    await agent.runTurn('next')
    const sent = client.requests[client.requests.length - 1].messages
    for (let i = 0; i + 1 < sent.length; i++) {
      const m = sent[i] as { role: string; clear_at?: string }
      if (m.role === 'system' && m.clear_at) assert.notEqual(sent[i + 1].role, 'user', `clear_at message at ${i} is followed by a user message`)
    }
  })

  test('refusal after a reminder keeps the user message, drops the reminder', async () => {
    const { agent, transcript } = setup({
      tools: [writer],
      script: [msg([toolUse('t1', 'writer', { path: 'a' })], 'tool_use'), msg([], 'refusal')],
    })
    await agent.runTurn('go')
    assert.deepEqual(transcript.messages.map((m) => m.role), ['user', 'assistant', 'user'])
  })

  test('after a mid-output fallback, blocks the declined model wrote are not echoed', async () => {
    const thinking = { type: 'thinking', thinking: '', signature: 'sig' }
    const fallback = { type: 'fallback', from: { model: 'claude-opus-5-5' }, to: { model: 'claude-opus-5' } }
    const { agent, transcript } = setup({
      tools: [echo],
      script: [
        msg([thinking, toolUse('dead', 'echo', { say: 'x' }), text('partial '), fallback, toolUse('live', 'echo', { say: 'y' })] as never, 'tool_use'),
        msg([text('ok')]),
      ],
    })
    await agent.runTurn('go')
    const echoed = transcript.messages[1].content as Array<{ type: string; id?: string }>
    assert.deepEqual(echoed.map((b) => b.type), ['text', 'fallback', 'tool_use'])
    assert.equal(echoed[2].id, 'live')
    const results = transcript.messages[2].content as Array<{ tool_use_id: string }>
    assert.deepEqual(results.map((r) => r.tool_use_id), ['live'])
  })

  test('headless runs get nudged when they stop with open todos (at most twice)', async () => {
    const todos: ToolSpec<{ items: string[] }> = {
      name: 'todos',
      description: 't',
      input_schema: { type: 'object' },
      classify: () => ({ effect: 'read' }),
      run: async (i, ctx) => (ctx.plan.set(i.items.map((c) => ({ content: c, status: 'pending' as const }))), { content: 'saved' }),
    }
    const { agent, client } = setup({
      autonomous: true,
      tools: [todos],
      script: [msg([toolUse('t1', 'todos', { items: ['a', 'b'] })], 'tool_use'), msg([text('stopping')]), msg([text('still stopping')]), msg([text('really')])],
    })
    await agent.runTurn('go')
    assert.equal(client.requests.length, 4)
    const nudge = client.requests[2].messages.at(-1) as { role: string; content: string }
    assert.equal(nudge.role, 'user')
    assert.match(nudge.content, /unfinished todo/)
  })

  test('reminders on a dropped turn are delivered on the next one', async () => {
    const { agent, client } = setup({ script: [msg([text('never')]), msg([text('ok')])] })
    client.delayAt.set(0, 2000)
    agent.remind('the user restored the workspace')
    const run = agent.runTurn('first')
    setTimeout(() => agent.interrupt(), 30)
    await run
    await agent.runTurn('second')
    const sent = client.requests[1].messages
    const last = sent.at(-1) as { role: string; clear_at?: string; content: string }
    assert.equal(last.role, 'system')
    assert.match(last.content, /restored the workspace/)
  })
})

describe('habitual parameter names', () => {
  test('write with file_text (the trained editor-tool name) just works instead of bouncing', async () => {
    let got: unknown = null
    const write: ToolSpec<{ path: string; content: string }> = {
      name: 'write',
      description: 'w',
      aliases: { file_text: 'content', file_path: 'path' },
      input_schema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'], additionalProperties: false },
      classify: () => ({ effect: 'local' }),
      run: async (i) => ((got = i), { content: 'ok' }),
    }
    const { agent, transcript } = setup({ tools: [write], script: [msg([toolUse('w1', 'write', { file_path: 'a.py', file_text: 'print(1)' })], 'tool_use'), msg([text('done')])] })
    await agent.runTurn('go')
    assert.deepEqual(got, { path: 'a.py', content: 'print(1)' })
    const [r] = transcript.messages[2].content as Array<{ is_error?: boolean }>
    assert.equal(r.is_error, undefined)
  })
})

describe('exclusive calls', () => {
  test('an exclusive read never runs alongside other reads', async () => {
    const log: string[] = []
    const mk = (name: string, exclusive: boolean, ms: number): ToolSpec => ({
      name,
      description: name,
      input_schema: { type: 'object' },
      classify: () => ({ effect: 'read', exclusive }),
      run: async () => {
        log.push(`start ${name}`)
        await new Promise((r) => setTimeout(r, ms))
        log.push(`end ${name}`)
        return { content: name }
      },
    })
    const { agent } = setup({
      tools: [mk('keys', true, 40), mk('look', false, 5), mk('peek', false, 5)],
      script: [msg([toolUse('a', 'keys', {}), toolUse('b', 'look', {}), toolUse('c', 'peek', {})], 'tool_use'), msg([text('ok')])],
    })
    await agent.runTurn('go')
    assert.equal(log[0], 'start keys')
    assert.equal(log[1], 'end keys', 'nothing starts until the exclusive call is done')
    assert.deepEqual(log.slice(2, 4).sort(), ['start look', 'start peek'], 'the plain reads still run together')
  })
})

describe('empty replies', () => {
  test('an end_turn with nothing said is not committed; the user message stays', async () => {
    const thinkingOnly = { type: 'thinking', thinking: '', signature: 's' }
    const { agent, transcript, events } = setup({ script: [msg([thinkingOnly] as never, 'end_turn')] })
    const r = await agent.runTurn('hello?')
    assert.equal(r.stopReason, 'empty')
    assert.deepEqual(transcript.messages.map((m) => m.role), ['user'])
    assert.ok(events.some((e) => e.type === 'notice' && /without saying anything/.test(e.text)))
  })
})
