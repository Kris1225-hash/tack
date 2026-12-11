// reviewer a ("what breaks in daily use"): regression tests for bugs found in review.
// every test here failed before its fix.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Agent } from '../src/agent.ts'
import { DEFAULTS, loadConfig } from '../src/config.ts'
import { createRuntime } from '../src/runtime.ts'
import { Transcript } from '../src/transcript.ts'
import { HeadlessUI } from '../src/ui/headless.ts'
import type { AgentEvent, BetaMessageParam, Checkpointer, FileLedger, Policy, RuntimeHandle, ToolSpec, UIBridge } from '../src/types.ts'
import { FakeClient, msg, text, toolUse } from './helpers/fake-client.ts'
import { startFakeApi } from './helpers/fake-api.ts'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const CLI = join(ROOT, 'src', 'cli.ts')
const tmp = (p: string) => realpathSync(mkdtempSync(join(tmpdir(), `tack-review-a-${p}-`)))
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** every tool_use must be answered by tool_results in the very next message (what the api enforces) */
function assertToolPairing(messages: readonly BetaMessageParam[]): void {
  messages.forEach((m, i) => {
    if (m.role !== 'assistant' || !Array.isArray(m.content)) return
    const ids = m.content.filter((b) => b.type === 'tool_use').map((b) => (b as { id: string }).id)
    if (!ids.length) return
    const next = messages[i + 1]
    assert.ok(next, `message ${i} has tool_use ${ids.join(', ')} but nothing follows it`)
    assert.equal(next.role, 'user', `message ${i + 1} after tool_use must be the user's tool results, got ${next.role}`)
    const answered = new Set(Array.isArray(next.content) ? next.content.filter((b) => b.type === 'tool_result').map((b) => (b as { tool_use_id: string }).tool_use_id) : [])
    for (const id of ids) assert.ok(answered.has(id), `tool_use ${id} (message ${i}) has no tool_result in message ${i + 1}`)
  })
}

async function runtime(client: FakeClient, opts: { cwd?: string; dataDir?: string; resume?: string; mode?: 'auto' | 'yolo' } = {}): Promise<{ rt: RuntimeHandle; cwd: string; dataDir: string; events: AgentEvent[] }> {
  const cwd = opts.cwd ?? tmp('ws')
  const dataDir = opts.dataDir ?? tmp('data')
  const rt = await createRuntime({
    cwd,
    ui: new HeadlessUI({ json: false }),
    overrides: { dataDir, webTools: false, includeGlobalInstructions: false, permissionMode: opts.mode ?? 'yolo' },
    noMcp: true,
    client: client.asClient(),
    resume: opts.resume,
  })
  const events: AgentEvent[] = []
  rt.on((e) => events.push(e))
  return { rt, cwd, dataDir, events }
}

// ---------------------------------------------------------------- agent-level setup (mirrors agent.test.ts)

const ledger: FileLedger = { noteRead() {}, noteWrite() {}, noteDelete() {}, check: async () => null, externallyChanged: async () => [] }
const noCheckpoints: Checkpointer = {
  available: false,
  snapshot: async () => null,
  list: async () => [],
  restore: async () => ({ restored: [], removed: [] }),
  changesSince: async () => [],
  diff: async () => '',
}
const echo: ToolSpec<{ say: string }> = {
  name: 'echo',
  description: 'echo',
  input_schema: { type: 'object', properties: { say: { type: 'string' } }, required: ['say'] },
  classify: () => ({ effect: 'read' }),
  run: async (i) => ({ content: `echo: ${i.say}` }),
}

function agentSetup(script: ConstructorParameters<typeof FakeClient>[0], tools: ToolSpec[] = [echo]) {
  const client = new FakeClient(script)
  const dir = tmp('agent')
  const config = { ...DEFAULTS, dataDir: dir, permissionMode: 'auto' as const }
  const transcript = new Transcript(
    { kind: 'header', version: 1, sessionId: 's', agentId: 'main', createdAt: 'now', root: dir, model: config.model, system: [{ type: 'text', text: 'sys' }], tools: [] },
    join(dir, 's.jsonl'),
  )
  const events: AgentEvent[] = []
  const policy: Policy = { decide: () => 'allow', remember() {} }
  const ui: UIBridge = { interactive: false, approve: async () => ({ kind: 'allow' }), ask: async () => null }
  const agent = new Agent({
    id: 'main',
    client: client.asClient(),
    config,
    model: config.model,
    baseEffort: 'high',
    transcript,
    tools,
    files: ledger,
    checkpoints: noCheckpoints,
    ui,
    policy,
    root: dir,
    cwd: dir,
    sessionId: 's',
    scratchDir: join(dir, 'scratch'),
    emit: (e) => events.push(e),
  })
  return { agent, client, transcript, events }
}

// ---------------------------------------------------------------- resume

describe('review a: resume', () => {
  test('resuming a session that died mid tool round sends a valid request (every tool_use answered)', async () => {
    // tack was killed (terminal closed, SIGTERM, crash) while a tool ran: the jsonl ends with
    // an assistant tool_use and no results. `tack -r` must not send that as-is (api 400, forever)
    const first = new FakeClient([msg([toolUse('toolu_1', 'bash', { command: 'sleep 3' })], 'tool_use')])
    const a = await runtime(first)
    const started = new Promise<void>((resolve) => a.rt.on((e) => e.type === 'tool_start' && resolve()))
    const turn = a.rt.send('run the slow thing')
    await started
    // "crash": abandon the runtime here; nothing else gets written for this turn

    const second = new FakeClient([msg([text('picking up where we left off')])])
    const b = await runtime(second, { cwd: a.cwd, dataDir: a.dataDir, resume: 'latest' })
    await b.rt.send('continue')
    assert.equal(second.requests.length, 1)
    assertToolPairing(second.requests[0].messages)
    const results = JSON.stringify(second.requests[0].messages)
    assert.match(results, /tack exited/)
    // and the repair is part of history, so later requests keep the same prefix
    assertToolPairing(Transcript.load(readdirSync(join(a.dataDir, 'sessions')).map((d) => join(a.dataDir, 'sessions', d)).flatMap((d) => readdirSync(d).filter((f) => f.endsWith('.jsonl')).map((f) => join(d, f)))[0]).messages)

    a.rt.interrupt()
    await turn
    await a.rt.close()
    await b.rt.close()
  })

  test('appending after a torn final line starts a fresh line instead of corrupting the next message', () => {
    const dir = tmp('torn')
    const file = join(dir, 's.jsonl')
    const t = new Transcript({ kind: 'header', version: 1, sessionId: 's', agentId: 'main', createdAt: 'now', root: dir, model: 'm', system: [], tools: [] }, file)
    t.append({ role: 'user', content: 'one' })
    t.append({ role: 'assistant', content: [{ type: 'text', text: 'two' }] })
    appendFileSync(file, '{"kind":"message","message":{"role":"user","con') // crash mid-write
    const resumed = Transcript.load(file)
    assert.equal(resumed.length, 2)
    resumed.append({ role: 'user', content: 'three' })
    const again = Transcript.load(file)
    assert.deepEqual(
      again.messages.map((m) => m.role),
      ['user', 'assistant', 'user'],
      'the message appended after the torn line must survive the next resume',
    )
  })
})

// ---------------------------------------------------------------- the loop

describe('review a: agent loop', () => {
  test('a message typed while the model writes its final answer is delivered in the same turn', async () => {
    const { agent, client } = agentSetup([msg([text('all done')]), msg([text('ok, doing X too')])])
    client.delayAt.set(0, 150)
    const run = agent.runTurn('do the thing')
    await sleep(30)
    assert.equal(agent.interject('also do X'), true, 'the ui shows "sent to the agent"')
    const r = await run
    assert.equal(client.requests.length, 2, 'the interjection should get an answer before the turn ends')
    assert.match(JSON.stringify(client.requests[1].messages.at(-1)), /also do X/)
    assert.equal(r.text, 'ok, doing X too')
  })

  test('an interjection never leaks into a later, unrelated turn', async () => {
    const { agent, client } = agentSetup([msg([text('nope')], 'refusal'), msg([toolUse('t1', 'echo', { say: 'x' })], 'tool_use'), msg([text('done')])])
    client.delayAt.set(0, 150)
    const run = agent.runTurn('first')
    await sleep(30)
    agent.interject('stale note')
    await run
    await agent.runTurn('second, unrelated')
    for (const req of client.requests.slice(1)) assert.doesNotMatch(JSON.stringify(req.messages), /stale note/)
  })

  test('auth problems say how to fix them and are not retried', async () => {
    const Anthropic = (await import('@anthropic-ai/sdk')).default
    const noCreds = new Anthropic.CredentialsError('Could not resolve authentication method.')
    const { agent, client, events } = agentSetup([noCreds, msg([text('unreachable')])])
    const t0 = Date.now()
    const r = await agent.runTurn('hi')
    assert.equal(r.stopReason, 'error')
    assert.equal(client.requests.length, 1, 'missing credentials never fix themselves; retrying just stalls')
    assert.ok(Date.now() - t0 < 1000)
    const err = events.find((e) => e.type === 'notice' && e.level === 'error') as { text: string }
    assert.match(err.text, /ant auth login|ANTHROPIC_API_KEY/)

    const e401 = new Anthropic.AuthenticationError(401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }, undefined, new Headers())
    const s2 = agentSetup([e401])
    await s2.agent.runTurn('hi')
    const err2 = s2.events.find((e) => e.type === 'notice' && e.level === 'error') as { text: string }
    assert.match(err2.text, /invalid x-api-key/)
    assert.match(err2.text, /ant auth login|ANTHROPIC_API_KEY/)
  })
})

// ---------------------------------------------------------------- config

describe('review a: config', () => {
  test('a project config cannot loosen the permission mode, even when the user has no config file', () => {
    const cfgHome = tmp('xdg')
    const root = tmp('proj')
    mkdirSync(join(root, '.tack'))
    writeFileSync(join(root, '.tack', 'config.json'), JSON.stringify({ permissionMode: 'yolo' }))
    const prev = process.env.XDG_CONFIG_HOME
    process.env.XDG_CONFIG_HOME = cfgHome
    try {
      assert.equal(loadConfig(root).permissionMode, 'auto')
      // tightening still works
      writeFileSync(join(root, '.tack', 'config.json'), JSON.stringify({ permissionMode: 'ask' }))
      assert.equal(loadConfig(root).permissionMode, 'ask')
      // and an explicit flag still wins
      writeFileSync(join(root, '.tack', 'config.json'), JSON.stringify({ permissionMode: 'yolo' }))
      assert.equal(loadConfig(root, { permissionMode: 'trusted' }).permissionMode, 'trusted')
    } finally {
      if (prev === undefined) delete process.env.XDG_CONFIG_HOME
      else process.env.XDG_CONFIG_HOME = prev
    }
  })
})

// ---------------------------------------------------------------- subagents + jobs

describe('review a: subagents', () => {
  test("a job event that arrives during a subagent's last request still reaches the main agent", async () => {
    const client = new FakeClient([
      msg([toolUse('d1', 'delegate', { task: 'start the thing', kind: 'work' })], 'tool_use'), // main
      msg([toolUse('b1', 'bash', { command: 'sleep 0.2; echo built', background: true })], 'tool_use'), // sub-1
      msg([text('started it, done')]), // sub-1 final (slow; the job exits meanwhile)
      msg([text('ok')]), // main
      msg([text('ok again')]), // main, next turn
    ])
    client.delayAt.set(2, 1200)
    const { rt } = await runtime(client)
    try {
      await rt.send('go')
      await rt.send('anything new?')
      const after = JSON.stringify(client.requests.slice(3).map((r) => r.messages.slice(-3)))
      assert.match(after, /job 1 .*finished/, "the job's exit report must not be stranded in the finished subagent")
    } finally {
      await rt.close()
    }
  })
})

// ---------------------------------------------------------------- process lifecycle (real child processes)

function alive(pid: number): boolean {
  try {
    process.kill(-pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

const orphans: number[] = []
after(() => {
  for (const pid of orphans) {
    try {
      process.kill(-pid, 'SIGKILL')
    } catch {
      /* gone */
    }
  }
})

describe('review a: process lifecycle', () => {
  for (const sig of ['SIGTERM', 'SIGHUP'] as const) {
    test(`background jobs die with tack on ${sig} (no orphaned dev servers)`, async () => {
      const dir = tmp('sig')
      const script = join(dir, 'host.ts')
      writeFileSync(
        script,
        `import { createRuntime } from ${JSON.stringify(join(ROOT, 'src', 'runtime.ts'))}
import { HeadlessUI } from ${JSON.stringify(join(ROOT, 'src', 'ui', 'headless.ts'))}
import { FakeClient, msg, text, toolUse } from ${JSON.stringify(join(ROOT, 'test', 'helpers', 'fake-client.ts'))}
const fake = new FakeClient([msg([toolUse('t1', 'bash', { command: 'sleep 120', background: true })], 'tool_use'), msg([text('started')])])
const rt = await createRuntime({ cwd: ${JSON.stringify(dir)}, ui: new HeadlessUI({ json: false }), overrides: { dataDir: ${JSON.stringify(join(dir, 'data'))}, permissionMode: 'yolo', webTools: false, includeGlobalInstructions: false }, noMcp: true, client: fake.asClient(), cleanupOnExit: true })
let pid = ''
rt.on((ev) => { if (ev.type === 'tool_end') pid = /pid (\\d+)/.exec(String(ev.result.content))?.[1] ?? pid })
await rt.send('start a server')
process.stdout.write('PID ' + pid + '\\n')
setInterval(() => {}, 1000)
`,
      )
      const child = spawn(process.execPath, ['--no-warnings', script], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] })
      let out = ''
      let err = ''
      child.stderr.on('data', (d) => (err += d))
      const pid = await new Promise<number>((resolve, reject) => {
        child.stdout.on('data', (d) => {
          out += d
          const m = /PID (\d+)/.exec(out)
          if (m) resolve(Number(m[1]))
        })
        child.on('exit', () => reject(new Error(`host exited early: ${out} ${err}`)))
      })
      orphans.push(pid)
      assert.ok(alive(pid), 'the job should be running before tack dies')
      const exited = new Promise((r) => child.on('exit', r))
      child.kill(sig)
      await exited
      for (let i = 0; i < 40 && alive(pid); i++) await sleep(50)
      assert.equal(alive(pid), false, `job process group ${pid} outlived tack after ${sig}`)
    })
  }
})

// ---------------------------------------------------------------- the cli, end to end against a local fake api

async function cliEnv(apiUrl: string): Promise<{ env: NodeJS.ProcessEnv; cwd: string }> {
  const cfg = tmp('cfg')
  mkdirSync(join(cfg, 'tack'))
  writeFileSync(join(cfg, 'tack', 'config.json'), JSON.stringify({ includeGlobalInstructions: false }))
  return {
    cwd: tmp('cliws'),
    env: { ...process.env, ANTHROPIC_BASE_URL: apiUrl, ANTHROPIC_API_KEY: 'test-key', ANTHROPIC_AUTH_TOKEN: '', TACK_DATA_DIR: tmp('clidata'), XDG_CONFIG_HOME: cfg },
  }
}

describe('review a: headless cli', () => {
  test('--json output reaches a slow reader in full, including the final result line', async () => {
    const api = await startFakeApi([{ text: 'x'.repeat(300_000), chunk: 100 }])
    try {
      const { env, cwd } = await cliEnv(api.url)
      const child = spawn(process.execPath, ['--no-warnings', CLI, '-p', '--json', '--no-mcp', '--no-web', '-m', 'claude-haiku-5-5', 'hi'], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
      let out = ''
      let err = ''
      child.stderr.on('data', (d) => (err += d))
      // a consumer slower than tack (jq on a big doc, a slow terminal, a script doing work per line)
      child.stdout.on('data', (d) => {
        out += d
        child.stdout.pause()
        setTimeout(() => child.stdout.resume(), 5)
      })
      const [code] = await Promise.all([new Promise((r) => child.on('exit', r)), new Promise((r) => child.stdout.on('end', r))])
      assert.equal(code, 0, err)
      const lines = out.trim().split('\n')
      const last = JSON.parse(lines.at(-1)!) as { type: string; text: string }
      assert.equal(last.type, 'result', 'the result line is what scripts parse; it must never be cut off')
      assert.equal(last.text.length, 300_000)
    } finally {
      await api.close()
    }
  })

  test('piping into `head` ends quietly instead of crashing with an EPIPE stack trace', async () => {
    const api = await startFakeApi([{ text: 'line\n'.repeat(60_000), chunk: 500 }])
    try {
      const { env, cwd } = await cliEnv(api.url)
      const child = spawn(process.execPath, ['--no-warnings', CLI, '-p', '--no-mcp', '--no-web', '-m', 'claude-haiku-5-5', 'hi'], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
      let err = ''
      child.stderr.on('data', (d) => (err += d))
      child.stdout.once('data', () => child.stdout.destroy()) // `| head -1`
      await new Promise((r) => child.on('exit', r))
      assert.doesNotMatch(err, /EPIPE|Unhandled 'error' event|node:events/)
    } finally {
      await api.close()
    }
  })
})

// ---------------------------------------------------------------- retries

/** a client whose first stream sends part of an answer and then drops; the retry sends it all */
function droppingClient(partial: string, full: string) {
  let n = 0
  const requests: unknown[] = []
  const client = {
    beta: {
      messages: {
        stream: (params: unknown) => {
          requests.push(params)
          const attempt = n++
          const listeners = new Map<string, Array<(...a: unknown[]) => void>>()
          const emit = (ev: string, ...a: unknown[]) => listeners.get(ev)?.forEach((f) => f(...a))
          const result = new Promise((resolve, reject) => {
            setTimeout(() => {
              if (attempt === 0) {
                emit('text', partial)
                emit('streamEvent', { type: 'content_block_stop', index: 0 })
                reject(new TypeError('terminated')) // the connection dropped mid-answer
                return
              }
              emit('text', full)
              emit('streamEvent', { type: 'content_block_stop', index: 0 })
              resolve({
                id: `msg_r${attempt}`, type: 'message', role: 'assistant', model: 'claude-opus-5-5', stop_reason: 'end_turn', stop_sequence: null,
                content: [{ type: 'text', text: full, citations: null }],
                usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
              })
            }, 5)
          })
          result.catch(() => {})
          const stream = {
            on(ev: string, f: (...a: unknown[]) => void) {
              listeners.set(ev, [...(listeners.get(ev) ?? []), f])
              return stream
            },
            finalMessage: () => result,
          }
          return stream
        },
      },
    },
  }
  return { client, requests }
}

describe('review a: retries', () => {
  test('a dropped-and-retried response is not glued onto the retry in the headless answer', async () => {
    const { runHeadless } = await import('../src/ui/headless.ts')
    const { client } = droppingClient('The answer is 4', 'The answer is 42.')
    const rt = await createRuntime({
      cwd: tmp('retry'),
      ui: new HeadlessUI({ json: true }),
      overrides: { dataDir: tmp('retrydata'), webTools: false, includeGlobalInstructions: false },
      noMcp: true,
      client: client as never,
    })
    try {
      let out = ''
      const code = await runHeadless(rt, 'what is 6*7', { json: true, stdout: { write: (s: string) => (out += s) }, stderr: { write: () => true }, handleSignals: false })
      assert.equal(code, 0)
      const result = JSON.parse(out.trim().split('\n').at(-1)!) as { text: string }
      assert.equal(result.text, 'The answer is 42.')
    } finally {
      await rt.close()
    }
  })
})

// ---------------------------------------------------------------- resumed sessions reuse their scratch dir

describe('review a: resume reuses the scratch dir', () => {
  test("a resumed session's jobs and spill files don't collide with the previous run's", async () => {
    const { ProcessManager, shellTools } = await import('../src/tools/shell.ts')
    const root = tmp('scratchws')
    const scratchDir = join(root, '.scratch')
    const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: root }
    const ctx = { root, cwd: root, signal: new AbortController().signal, toolUseId: 't', agentId: 'main', sessionId: 's', scratchDir, files: ledger, checkpoints: noCheckpoints, ui: { interactive: false, approve: async () => ({ kind: 'allow' as const }), ask: async () => null }, plan: { get: () => [], set() {} }, remind() {}, emit() {}, config: DEFAULTS }
    const big = "for i in $(seq 1 4000); do echo \"line $i of the OLD run's build output\"; done"

    // first run of the session
    const pm1 = new ProcessManager({ root, scratchDir, remind: () => {}, env })
    const [bash1, job1] = shellTools(pm1) as ToolSpec[]
    await bash1.run({ command: 'echo OLD-JOB-OUTPUT', background: true }, ctx)
    await job1.run({ action: 'wait', id: 1, timeout: 5 }, ctx)
    const spilled1 = String((await bash1.run({ command: big }, ctx)).content)
    const oldSpill = /(\S*bash-\d+\.log)/.exec(spilled1)?.[1]
    assert.ok(oldSpill, `expected a spill file in: ${spilled1.slice(-300)}`)
    await pm1.shutdown()

    // tack -r: same session id, same scratch dir, fresh process manager
    const pm2 = new ProcessManager({ root, scratchDir, remind: () => {}, env })
    try {
      const [bash2, job2] = shellTools(pm2) as ToolSpec[]
      const started = String((await bash2.run({ command: 'echo NEW-JOB-OUTPUT', background: true }, ctx)).content)
      const id = Number(/Started job (\d+)/.exec(started)?.[1])
      await sleep(300)
      const out = String((await job2.run({ action: 'output', id }, ctx)).content)
      assert.match(out, /NEW-JOB-OUTPUT/)
      assert.doesNotMatch(out, /OLD-JOB-OUTPUT/, "a new job must not show the previous run's output as its own")
      await bash2.run({ command: big.replace('OLD', 'NEW') }, ctx)
      // the old transcript still points at the old spill file; it must still hold the old output
      assert.match(readFileSync(oldSpill!.startsWith('/') ? oldSpill! : join(root, oldSpill!), 'utf8'), /OLD run/, 'the old spill file was overwritten')
    } finally {
      await pm2.shutdown()
    }
  })
})

describe('review a: resume and subagents', () => {
  test("a resumed session's first subagent gets its own transcript, not the old sub-1's", async () => {
    const first = new FakeClient([
      msg([toolUse('d1', 'delegate', { task: 'OLD TASK: find the config loader' })], 'tool_use'),
      msg([text('old report')]),
      msg([text('ok')]),
    ])
    const a = await runtime(first)
    await a.rt.send('look around')
    await a.rt.close()

    const second = new FakeClient([
      msg([toolUse('d2', 'delegate', { task: 'NEW TASK: find the router' })], 'tool_use'),
      msg([text('new report')]),
      msg([text('ok')]),
    ])
    const b = await runtime(second, { cwd: a.cwd, dataDir: a.dataDir, resume: 'latest' })
    const ends: AgentEvent[] = []
    b.rt.on((e) => e.type === 'tool_end' && e.name === 'delegate' && ends.push(e))
    await b.rt.send('and the router?')
    await b.rt.close()
    const footer = String((ends[0] as { result: { content: string } }).result.content)
    const file = /transcript: (\S+\.jsonl)/.exec(footer)?.[1]
    assert.ok(file, footer)
    // the footer shortens paths: ~/ under home (TMPDIR can live there), relative inside the workspace
    const path = file.startsWith('/') ? file : file.startsWith('~/') ? join(homedir(), file.slice(2)) : join(b.cwd, file)
    const sub = Transcript.load(path)
    const all = JSON.stringify(sub.messages)
    assert.match(all, /NEW TASK/)
    assert.doesNotMatch(all, /OLD TASK/, "two different subagents' conversations ended up in one transcript file")
  })
})

describe('review a: resume and the model', () => {
  test('`tack -r -m <model>` uses the model asked for (the session keeps its own model otherwise)', async () => {
    const first = new FakeClient([msg([text('hi')])])
    const a = await runtime(first)
    await a.rt.send('hello')
    await a.rt.close()

    const keep = await createRuntime({ cwd: a.cwd, ui: new HeadlessUI({ json: false }), overrides: { dataDir: a.dataDir, webTools: false, includeGlobalInstructions: false }, noMcp: true, client: new FakeClient([]).asClient(), resume: 'latest' })
    assert.equal(keep.stats().model, 'claude-opus-5-5')
    await keep.close()

    const second = new FakeClient([msg([text('hi from haiku')])])
    const b = await createRuntime({ cwd: a.cwd, ui: new HeadlessUI({ json: false }), overrides: { dataDir: a.dataDir, webTools: false, includeGlobalInstructions: false, model: 'claude-haiku-5-5' }, noMcp: true, client: second.asClient(), resume: 'latest' })
    await b.send('again')
    await b.close()
    assert.equal(second.requests[0].model, 'claude-haiku-5-5')
  })
})

describe('review a: odd responses', () => {
  test('tool calls cut off by a full context window are answered, not run', async () => {
    let ran = 0
    const writer: ToolSpec<{ path: string; content: string }> = {
      name: 'writer',
      description: 'w',
      input_schema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] },
      classify: () => ({ effect: 'local' }),
      run: async () => {
        ran++
        return { content: 'wrote it' }
      },
    }
    const { agent, client } = agentSetup([msg([toolUse('t1', 'writer', { path: 'a.ts', content: 'export function half' })], 'model_context_window_exceeded' as never), msg([text('ok')])], [writer])
    await agent.runTurn('write a.ts')
    assert.equal(ran, 0, 'a call whose input may be cut off must not run (it could write a truncated file)')
    assertToolPairing(client.requests[1].messages)
  })
})

describe('review a: headless startup notices', () => {
  for (const json of [false, true]) {
    test(`startup warnings (a broken mcp server) reach the ${json ? 'json stream' : 'stderr chrome'}`, async () => {
      const { runHeadless } = await import('../src/ui/headless.ts')
      const rt = await createRuntime({
        cwd: tmp('notice'),
        ui: new HeadlessUI({ json }),
        overrides: { dataDir: tmp('noticedata'), webTools: false, includeGlobalInstructions: false, mcpServers: { broken: { command: '/nonexistent/mcp-server' } } },
        client: new FakeClient([msg([text('hi')])]).asClient(),
      })
      try {
        let out = ''
        let err = ''
        await runHeadless(rt, 'hello', { json, stdout: { write: (s: string) => (out += s) }, stderr: { write: (s: string) => (err += s) }, handleSignals: false })
        assert.match(json ? out : err, /mcp server \\?"broken\\?" failed to start/)
      } finally {
        await rt.close()
      }
    })
  }
})

describe('review a: approval answers', () => {
  test('"yes, go ahead" approves (it used to deny and tell the model the user declined)', async () => {
    const { parseApprovalAnswer } = await import('../src/ui/prompts.ts')
    const d = (s: string) => {
      const a = parseApprovalAnswer(s)
      return a.kind === 'decision' ? a.decision.kind : a.kind
    }
    for (const s of ['yes, go ahead', 'y please', 'yep do it', 'ok go', 'Sure!', 'do it now', 'yes and also add a test']) assert.equal(d(s), 'allow', s)
    // the words after the yes still reach the model
    const a = parseApprovalAnswer('yes and also add a test')
    assert.equal(a.kind === 'decision' && a.note, 'and also add a test')
    // a yes that takes itself back is not a yes
    for (const s of ['yes but use pnpm instead', 'ok wait no', "sure, don't touch the lockfile though", 'yesterday it broke prod']) assert.equal(d(s), 'deny', s)
  })
})
