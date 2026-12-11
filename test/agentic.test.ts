import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { askUserTool, delegateTool, memoryTool, sendToUserTool, todosTool } from '../src/tools/agentic.ts'
import { looksLikeSecret } from '../src/tools/memory.ts'
import type { AgentEvent, Checkpointer, FileLedger, PlanItem, Question, SubagentRunner, ToolContext, ToolResult, UIBridge } from '../src/types.ts'
import { validate } from '../src/tools/validate.ts'

const ledger: FileLedger = { noteRead() {}, noteWrite() {}, noteDelete() {}, check: async () => null, externallyChanged: async () => [] }
const noCheckpoints: Checkpointer = {
  available: false,
  snapshot: async () => null,
  list: async () => [],
  restore: async () => ({ restored: [], removed: [] }),
  changesSince: async () => [],
  diff: async () => '',
}

type AskFn = UIBridge['ask']

function makeCtx(opts: { interactive?: boolean; ask?: AskFn; subagents?: SubagentRunner; signal?: AbortSignal } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tack-agentic-')))
  const events: AgentEvent[] = []
  const asked: Array<{ q: Question; agentId: string }> = []
  let plan: PlanItem[] = []
  const ui: UIBridge = {
    interactive: opts.interactive ?? true,
    approve: async () => ({ kind: 'allow' }),
    ask: async (q, agentId) => {
      asked.push({ q, agentId })
      return opts.ask ? opts.ask(q, agentId) : null
    },
  }
  const ctx: ToolContext = {
    root,
    cwd: root,
    signal: opts.signal ?? new AbortController().signal,
    toolUseId: 'toolu_0123456789abcdef',
    agentId: 'main',
    sessionId: 's',
    scratchDir: join(root, '.scratch'),
    files: ledger,
    checkpoints: noCheckpoints,
    ui,
    subagents: opts.subagents,
    plan: {
      get: () => plan,
      set: (items) => {
        plan = items
        events.push({ type: 'plan', agentId: 'main', items })
      },
    },
    remind() {},
    emit: (ev) => events.push(ev),
    config: {} as ToolContext['config'],
  }
  return { ctx, events, asked, root, getPlan: () => plan }
}

const text = (r: ToolResult) => (typeof r.content === 'string' ? r.content : JSON.stringify(r.content))

// ---------------------------------------------------------------- todos

describe('todos', () => {
  const tool = todosTool()

  test('saves the list, emits a plan event and summarizes counts', async () => {
    const { ctx, events, getPlan } = makeCtx()
    const todos: PlanItem[] = [
      { content: 'a', status: 'completed' },
      { content: 'b', status: 'completed' },
      { content: 'c', status: 'in_progress' },
      { content: 'd', status: 'pending' },
      { content: 'e', status: 'pending' },
      { content: 'f', status: 'pending' },
    ]
    const r = await tool.run({ todos }, ctx)
    assert.equal(r.isError, undefined)
    assert.equal(r.content, 'Saved 6 items: 2 completed, 1 in progress, 3 pending.')
    assert.deepEqual(getPlan(), todos)
    assert.deepEqual(events, [{ type: 'plan', agentId: 'main', items: todos }])
    assert.deepEqual(r.display, { kind: 'plan', items: todos })
    assert.deepEqual(await tool.classify({ todos }, ctx), { effect: 'read' })
  })

  test('zero in_progress is fine; singular wording', async () => {
    const { ctx } = makeCtx()
    assert.equal((await tool.run({ todos: [{ content: 'x', status: 'completed' }] }, ctx)).content, 'Saved 1 item: 1 completed, 0 in progress, 0 pending.')
    assert.equal((await tool.run({ todos: [{ content: 'x', status: 'pending' }, { content: 'y', status: 'pending' }] }, ctx)).content, 'Saved 2 items: 0 completed, 0 in progress, 2 pending.')
  })

  test('more than one in_progress is an error and nothing is saved', async () => {
    const { ctx, events, getPlan } = makeCtx()
    const r = await tool.run(
      {
        todos: [
          { content: 'a', status: 'completed' },
          { content: 'b', status: 'pending' },
          { content: 'c', status: 'in_progress' },
          { content: 'd', status: 'pending' },
          { content: 'e', status: 'in_progress' },
        ],
      },
      ctx,
    )
    assert.equal(r.isError, true)
    assert.match(text(r), /^Error: 2 items are in_progress \(#3, #5\)\.\nNext: /)
    assert.deepEqual(getPlan(), [])
    assert.equal(events.length, 0)
  })

  test('empty list clears; blank content is rejected', async () => {
    const { ctx, events } = makeCtx()
    assert.equal((await tool.run({ todos: [] }, ctx)).content, 'Cleared the task list (0 items).')
    assert.equal(events.length, 1)
    const r = await tool.run({ todos: [{ content: '  ', status: 'pending' }] }, ctx)
    assert.equal(r.isError, true)
    assert.match(text(r), /^Error: 1 item has empty content \(#1\)/)
  })

  test('schema rejects bad statuses before run', () => {
    assert.ok(validate(tool.input_schema, { todos: [{ content: 'a', status: 'active' }] }).length > 0)
    assert.ok(validate(tool.input_schema, { todos: [{ content: 'a' }] }).length > 0)
    assert.deepEqual(validate(tool.input_schema, { todos: [{ content: 'a', status: 'pending' }] }), [])
  })
})

// ---------------------------------------------------------------- ask_user

describe('ask_user', () => {
  const tool = askUserTool()

  test('headless: no question is shown, the model is told to decide', async () => {
    const { ctx, asked } = makeCtx({ interactive: false })
    const r = await tool.run({ question: 'which db?' }, ctx)
    assert.equal(asked.length, 0)
    assert.equal(r.isError, undefined)
    assert.match(text(r), /No user is available/)
    assert.match(text(r), /state the assumption/)
  })

  test('passes the question through and reports a single choice', async () => {
    const { ctx, asked } = makeCtx({ ask: async () => ({ kind: 'chose', labels: ['Keep the v1 endpoint (Recommended)'] }) })
    const r = await tool.run(
      { question: 'what about v1?', options: [{ label: 'Keep the v1 endpoint (Recommended)', description: 'safe' }, { label: 'Drop it' }], multi_select: false },
      ctx,
    )
    assert.equal(r.content, 'User chose: "Keep the v1 endpoint (Recommended)"')
    assert.equal(asked[0].agentId, 'main')
    assert.deepEqual(asked[0].q, {
      question: 'what about v1?',
      options: [{ label: 'Keep the v1 endpoint (Recommended)', description: 'safe' }, { label: 'Drop it' }],
      multiSelect: false,
      allowOther: true,
    })
  })

  test('multi choice, free text, dismissal', async () => {
    let answer: Awaited<ReturnType<AskFn>> = { kind: 'chose', labels: ['A', 'C'] }
    const { ctx } = makeCtx({ ask: async () => answer })
    const q = { question: 'pick', options: [{ label: 'A' }, { label: 'B' }, { label: 'C' }], multi_select: true }
    assert.equal((await tool.run(q, ctx)).content, 'User chose: "A", "C"')
    answer = { kind: 'wrote', text: 'use postgres, sqlite is only for tests' }
    assert.equal((await tool.run(q, ctx)).content, 'User wrote: "use postgres, sqlite is only for tests"')
    answer = { kind: 'wrote', text: 'line one\nline two' }
    assert.equal((await tool.run(q, ctx)).content, 'User wrote: \nline one\nline two')
    answer = null
    assert.equal((await tool.run(q, ctx)).content, 'User dismissed the question without answering. Proceed with your best judgment and say what you assumed.')
    answer = { kind: 'chose', labels: [] }
    assert.match(text(await tool.run(q, ctx)), /^User chose none of the options/)
  })

  test('duplicate labels and ui failures are errors; classify is read', async () => {
    const { ctx } = makeCtx({
      ask: async () => {
        throw new Error('tty gone')
      },
    })
    const dup = await tool.run({ question: 'q', options: [{ label: 'A' }, { label: 'A' }] }, ctx)
    assert.equal(dup.isError, true)
    assert.match(text(dup), /^Error: .*unique.*\nNext: /s)
    const failed = await tool.run({ question: 'q' }, ctx)
    assert.equal(failed.isError, true)
    assert.match(text(failed), /tty gone/)
    assert.equal((await tool.classify({ question: 'q' }, ctx)).effect, 'read')
  })

  test('an interrupted turn cancels the wait', async () => {
    const ac = new AbortController()
    const { ctx } = makeCtx({ signal: ac.signal, ask: () => new Promise(() => {}) })
    const p = tool.run({ question: 'q' }, ctx)
    ac.abort()
    const r = await p
    assert.equal(r.isError, true)
    assert.match(text(r), /interrupted/)
  })

  test('schema enforces 2-4 options', () => {
    assert.ok(validate(tool.input_schema, { question: 'q', options: [{ label: 'a' }] }).length > 0)
    assert.ok(validate(tool.input_schema, { question: 'q', options: Array.from({ length: 5 }, (_, i) => ({ label: `${i}` })) }).length > 0)
  })
})

// ---------------------------------------------------------------- send_to_user

test('send_to_user emits the message verbatim', async () => {
  const tool = sendToUserTool()
  const { ctx, events } = makeCtx()
  const r = await tool.run({ message: 'the url is https://x.test/a?b=1\n```\ncode\n```' }, ctx)
  assert.equal(r.content, 'Shown to the user.')
  assert.deepEqual(events, [{ type: 'message_to_user', agentId: 'main', text: 'the url is https://x.test/a?b=1\n```\ncode\n```' }])
  assert.equal((await tool.classify({ message: 'x' }, ctx)).effect, 'read')
})

// ---------------------------------------------------------------- delegate

type RunOpts = Parameters<SubagentRunner['run']>[0]

function fakeRunner(reply: (o: RunOpts, n: number) => Partial<Awaited<ReturnType<SubagentRunner['run']>>> | Error, root: string) {
  const calls: RunOpts[] = []
  const runner: SubagentRunner = {
    async run(o) {
      calls.push(o)
      const r = reply(o, calls.length)
      if (r instanceof Error) throw r
      const id = o.continueId ?? `sub-${calls.length}`
      return { id, text: 'report', isError: false, usageUsd: 0.04, rounds: 6, toolCalls: 14, transcriptPath: join(root, '.tack', `${id}.jsonl`), ...r }
    },
  }
  return { runner, calls }
}

describe('delegate', () => {
  test('formats the report with a footer and passes options through', async () => {
    const tool = delegateTool()
    const holder = { root: '' }
    const { runner, calls } = fakeRunner(() => ({ text: '  found 3 callers in src/api.\n' }), '/x')
    const { ctx, root } = makeCtx({ subagents: runner })
    holder.root = root
    const r = await tool.run({ task: 'find callers of foo', speed: 'fast' }, ctx)
    assert.equal(r.isError, undefined)
    assert.equal(r.content, 'found 3 callers in src/api.\n\n[sub-1 · 14 tool calls · 6 rounds · $0.04 · transcript: /x/.tack/sub-1.jsonl · follow up with continue_id: "sub-1"]')
    assert.equal(calls[0].task, 'find callers of foo')
    assert.equal(calls[0].kind, 'explore')
    assert.equal(calls[0].speed, 'fast')
    assert.equal(calls[0].continueId, undefined)
    assert.equal(calls[0].parentId, 'main')
    assert.equal(calls[0].signal, ctx.signal)
  })

  test('transcript paths are shown workspace-relative; singular counts', async () => {
    const tool = delegateTool()
    const { ctx, root } = makeCtx()
    const { runner } = fakeRunner(() => ({ rounds: 1, toolCalls: 1, usageUsd: 0.004 }), root)
    ctx.subagents = runner
    const r = await tool.run({ task: 't' }, ctx)
    assert.match(text(r), /\[sub-1 · 1 tool call · 1 round · \$0\.004 · transcript: \.tack\/sub-1\.jsonl · follow up with continue_id: "sub-1"\]$/)
  })

  test('classify: explore is read, work is local; continue_id keeps the original kind', async () => {
    const tool = delegateTool()
    const { ctx, root } = makeCtx()
    const { runner, calls } = fakeRunner(() => ({}), root)
    ctx.subagents = runner
    assert.deepEqual(await tool.classify({ task: 't' }, ctx), { effect: 'read' })
    assert.equal((await tool.classify({ task: 't', kind: 'work' }, ctx)).effect, 'local')
    await tool.run({ task: 'edit stuff', kind: 'work' }, ctx)
    // follow-up without kind still counts as work
    assert.equal((await tool.classify({ task: 'also this', continue_id: 'sub-1' }, ctx)).effect, 'local')
    const r = await tool.run({ task: 'also this', continue_id: 'sub-1' }, ctx)
    assert.equal(calls[1].continueId, 'sub-1')
    assert.equal(calls[1].kind, 'work')
    assert.match(text(r), /follow up with continue_id: "sub-1"\]$/)
  })

  test('isError passes through', async () => {
    const tool = delegateTool()
    const { ctx, root } = makeCtx()
    ctx.subagents = fakeRunner(() => ({ isError: true, text: 'stopped after 40 rounds' }), root).runner
    const r = await tool.run({ task: 't' }, ctx)
    assert.equal(r.isError, true)
    assert.match(text(r), /^stopped after 40 rounds\n\n\[sub-1 /)
  })

  test('no runner = no delegation at this depth', async () => {
    const tool = delegateTool()
    const { ctx } = makeCtx()
    const r = await tool.run({ task: 't' }, ctx)
    assert.equal(r.isError, true)
    assert.match(text(r), /^Error: delegation isn't available at this depth.*\nNext: /s)
  })

  test('runner failures become errors (unknown continue_id included)', async () => {
    const tool = delegateTool()
    const { ctx, root } = makeCtx()
    ctx.subagents = fakeRunner(() => new Error('no subagent "sub-9"'), root).runner
    const r = await tool.run({ task: 't', continue_id: 'sub-9' }, ctx)
    assert.equal(r.isError, true)
    assert.match(text(r), /^Error: could not continue subagent "sub-9": no subagent "sub-9"\nNext: /)
    const r2 = await tool.run({ task: 't' }, ctx)
    assert.match(text(r2), /^Error: the subagent failed to run: /)
  })

  test('long reports are capped at 8000 chars and spilled to the scratch dir', async () => {
    const tool = delegateTool()
    const { ctx, root } = makeCtx()
    const long = 'x'.repeat(5000) + '\n' + 'y'.repeat(7000)
    ctx.subagents = fakeRunner(() => ({ text: long }), root).runner
    const r = await tool.run({ task: 't' }, ctx)
    const out = text(r)
    const m = out.match(/\[report truncated at 8,000 of 12,001 chars · full report: (\S+)\]/)
    assert.ok(m, out.slice(-300))
    assert.equal(readFileSync(join(root, m[1]), 'utf8'), long)
    assert.ok(out.length < 8400)
  })
})

// ---------------------------------------------------------------- memory

function memSetup() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'tack-mem-')))
  const dirs = { user: join(base, 'user'), project: join(base, 'projects', 'p1') }
  mkdirSync(dirs.user, { recursive: true })
  mkdirSync(dirs.project, { recursive: true })
  const tool = memoryTool(dirs)
  const { ctx } = makeCtx()
  const run = (input: Record<string, unknown>) => tool.run(input as never, ctx)
  return { base, dirs, tool, ctx, run }
}

describe('memory', () => {
  test('definition is the anthropic tool; schema validates only loosely', async () => {
    const { tool, ctx } = memSetup()
    assert.deepEqual(tool.definition, { type: 'memory_20250818', name: 'memory' })
    assert.deepEqual(validate(tool.input_schema, { command: 'view', path: '/memories' }), [])
    assert.ok(validate(tool.input_schema, { path: '/memories' }).length > 0)
    assert.ok(validate(tool.input_schema, { command: 'explode' }).length > 0)
    assert.deepEqual(await tool.classify({ command: 'view', path: '/memories' }, ctx), { effect: 'read' })
    assert.deepEqual(await tool.classify({ command: 'create', path: '/memories/user/a', file_text: '' }, ctx), { effect: 'local', reason: 'updates long-term memory' })
  })

  test('create, view (file + range), and the exact strings', async () => {
    const { run, dirs } = memSetup()
    const c = await run({ command: 'create', path: '/memories/user/prefs.md', file_text: 'likes tabs\nuses fish\n' })
    assert.equal(c.content, 'File created successfully at: /memories/user/prefs.md')
    assert.equal(readFileSync(join(dirs.user, 'prefs.md'), 'utf8'), 'likes tabs\nuses fish\n')
    const v = await run({ command: 'view', path: '/memories/user/prefs.md' })
    assert.equal(v.content, "Here's the content of /memories/user/prefs.md with line numbers:\n     1\tlikes tabs\n     2\tuses fish\n     3\t")
    const vr = await run({ command: 'view', path: '/memories/user/prefs.md', view_range: [2, -1] })
    assert.equal(vr.content, "Here's the content of /memories/user/prefs.md with line numbers:\n     2\tuses fish\n     3\t")
    // creating over an existing file is an error, unless it's byte-identical (idempotent)
    const again = await run({ command: 'create', path: '/memories/user/prefs.md', file_text: 'different' })
    assert.equal(again.isError, true)
    assert.match(text(again), /^Error: File \/memories\/user\/prefs\.md already exists\nNext: /)
    const same = await run({ command: 'create', path: '/memories/user/prefs.md', file_text: 'likes tabs\nuses fish\n' })
    assert.equal(same.isError, undefined)
    assert.match(text(same), /already exists with exactly this content/)
    // nested dirs are created on demand
    const nested = await run({ command: 'create', path: '/memories/project/notes/build.md', file_text: 'npm test' })
    assert.equal(nested.content, 'File created successfully at: /memories/project/notes/build.md')
    assert.ok(existsSync(join(dirs.project, 'notes', 'build.md')))
  })

  test('view directories: the virtual root shows both stores two levels deep', async () => {
    const { run } = memSetup()
    await run({ command: 'create', path: '/memories/user/prefs.md', file_text: 'hello' })
    await run({ command: 'create', path: '/memories/project/a/b/deep.md', file_text: 'deep' })
    await run({ command: 'create', path: '/memories/project/.hidden', file_text: 'x' })
    const root = text(await run({ command: 'view', path: '/memories' }))
    const lines = root.split('\n')
    assert.equal(lines[0], "Here're the files and directories up to 2 levels deep in /memories, excluding hidden items and node_modules:")
    assert.match(lines[1], /^\S+\t\/memories$/)
    const paths = lines.slice(2).map((l) => l.split('\t')[1])
    assert.deepEqual(paths, ['/memories/user/', '/memories/user/prefs.md', '/memories/project/', '/memories/project/a/'])
    assert.match(lines.find((l) => l.endsWith('prefs.md'))!, /^5B\t/)
    const proj = text(await run({ command: 'view', path: '/memories/project/' }))
    assert.deepEqual(
      proj.split('\n').slice(1).map((l) => l.split('\t')[1]),
      ['/memories/project', '/memories/project/a/', '/memories/project/a/b/'],
    )
    const missing = await run({ command: 'view', path: '/memories/user/nope.md' })
    assert.equal(missing.isError, true)
    assert.match(text(missing), /^Error: The path \/memories\/user\/nope\.md does not exist\. Please provide a valid path\.\nNext: /)
  })

  test('str_replace: success snippet, no match, multiple matches, multi-line', async () => {
    const { run, dirs } = memSetup()
    await run({ command: 'create', path: '/memories/user/a.md', file_text: 'one\ntwo\nthree\nfour\nfive\nsix\ntwo' })
    const ok = await run({ command: 'str_replace', path: '/memories/user/a.md', old_str: 'four', new_str: 'FOUR' })
    assert.equal(ok.content, 'The memory file has been edited. Here is the snippet showing the change (with line numbers):\n     2\ttwo\n     3\tthree\n     4\tFOUR\n     5\tfive\n     6\tsix')
    const none = await run({ command: 'str_replace', path: '/memories/user/a.md', old_str: 'seven', new_str: 'x' })
    assert.equal(none.isError, true)
    assert.match(text(none), /^Error: No replacement was performed, old_str `seven` did not appear verbatim in \/memories\/user\/a\.md\.\nNext: /)
    const many = await run({ command: 'str_replace', path: '/memories/user/a.md', old_str: 'two', new_str: 'x' })
    assert.equal(many.isError, true)
    assert.match(text(many), /^Error: No replacement was performed\. Multiple occurrences of old_str `two` in lines: 2, 7\. Please ensure it is unique\nNext: /)
    const multi = await run({ command: 'str_replace', path: '/memories/user/a.md', old_str: 'three\nFOUR', new_str: '3\n4' })
    assert.equal(multi.isError, undefined)
    assert.equal(readFileSync(join(dirs.user, 'a.md'), 'utf8'), 'one\ntwo\n3\n4\nfive\nsix\ntwo')
    const missing = await run({ command: 'str_replace', path: '/memories/user/zz.md', old_str: 'a', new_str: 'b' })
    assert.match(text(missing), /^Error: The path \/memories\/user\/zz\.md does not exist\. Please provide a valid path\./)
    const dir = await run({ command: 'str_replace', path: '/memories/user', old_str: 'a', new_str: 'b' })
    assert.match(text(dir), /^Error: The path \/memories\/user is not a file\./)
  })

  test('insert: success and range errors', async () => {
    const { run, dirs } = memSetup()
    await run({ command: 'create', path: '/memories/project/x.md', file_text: 'a\nb' })
    const ok = await run({ command: 'insert', path: '/memories/project/x.md', insert_line: 1, insert_text: 'between\n' })
    assert.equal(ok.content, 'The file /memories/project/x.md has been edited.')
    assert.equal(readFileSync(join(dirs.project, 'x.md'), 'utf8'), 'a\nbetween\nb')
    const bad = await run({ command: 'insert', path: '/memories/project/x.md', insert_line: 9, insert_text: 'z' })
    assert.equal(bad.isError, true)
    assert.match(text(bad), /^Error: Invalid `insert_line` parameter: 9\. It should be within the range of lines of the file: \[0, 3\]\nNext: /)
  })

  test('delete and rename', async () => {
    const { run, dirs } = memSetup()
    await run({ command: 'create', path: '/memories/user/a.md', file_text: 'a' })
    await run({ command: 'create', path: '/memories/user/b.md', file_text: 'b' })
    const mv = await run({ command: 'rename', old_path: '/memories/user/a.md', new_path: '/memories/project/moved/a.md' })
    assert.equal(mv.content, 'Successfully renamed /memories/user/a.md to /memories/project/moved/a.md')
    assert.equal(readFileSync(join(dirs.project, 'moved', 'a.md'), 'utf8'), 'a')
    const clash = await run({ command: 'rename', old_path: '/memories/user/b.md', new_path: '/memories/project/moved/a.md' })
    assert.match(text(clash), /^Error: The destination \/memories\/project\/moved\/a\.md already exists\nNext: /)
    const gone = await run({ command: 'rename', old_path: '/memories/user/zz.md', new_path: '/memories/user/yy.md' })
    assert.match(text(gone), /^Error: The path \/memories\/user\/zz\.md does not exist\nNext: /)
    const del = await run({ command: 'delete', path: '/memories/project/moved' })
    assert.equal(del.content, 'Successfully deleted /memories/project/moved')
    assert.ok(!existsSync(join(dirs.project, 'moved')))
    const delAgain = await run({ command: 'delete', path: '/memories/project/moved' })
    assert.match(text(delAgain), /^Error: The path \/memories\/project\/moved does not exist\nNext: /)
    assert.match(text(await run({ command: 'delete', path: '/memories' })), /^Error: Cannot delete the \/memories directory itself\nNext: /)
    assert.match(text(await run({ command: 'delete', path: '/memories/user' })), /^Error: Cannot delete the \/memories\/user directory itself/)
    assert.match(text(await run({ command: 'rename', old_path: '/memories', new_path: '/memories/user/x' })), /^Error: Cannot rename the \/memories directory itself/)
    assert.ok(existsSync(dirs.user))
  })

  test('rejects paths outside the stores and any traversal', async () => {
    const { run, base } = memSetup()
    writeFileSync(join(base, 'outside.txt'), 'secret-ish')
    const cases: Array<[string, RegExp]> = [
      ['/etc/passwd', /^Error: Path must start with \/memories, got: \/etc\/passwd\n/],
      ['memories/user/a.md', /^Error: Path must start with \/memories/],
      ['/memoriesx/a.md', /^Error: Path must start with \/memories/],
      ['/memories/notes.md', /^Error: Path \/memories\/notes\.md is outside the memory stores/],
      ['/memories/user/../../outside.txt', /^Error: Path \/memories\/user\/\.\.\/\.\.\/outside\.txt would escape \/memories directory\n/],
      ['/memories/user/../project/x.md', /would escape \/memories directory/],
      ['/memories/user/a\0b', /NUL byte/],
    ]
    for (const [p, re] of cases) {
      const v = await run({ command: 'view', path: p })
      assert.equal(v.isError, true, p)
      assert.match(text(v), re, p)
      const c = await run({ command: 'create', path: p, file_text: 'x' })
      assert.equal(c.isError, true, p)
    }
    const rn = await run({ command: 'rename', old_path: '/memories/user/a.md', new_path: '/memories/user/../../x' })
    assert.match(text(rn), /would escape/)
  })

  test('symlinks cannot lead out of a store', async () => {
    const { run, base, dirs } = memSetup()
    mkdirSync(join(base, 'elsewhere'))
    symlinkSync(join(base, 'elsewhere'), join(dirs.user, 'link'))
    const c = await run({ command: 'create', path: '/memories/user/link/evil.md', file_text: 'x' })
    assert.equal(c.isError, true)
    assert.match(text(c), /^Error: Path would escape \/memories directory via symlink/)
    assert.ok(!existsSync(join(base, 'elsewhere', 'evil.md')))
    const listing = text(await run({ command: 'view', path: '/memories/user' }))
    assert.ok(!listing.includes('link'), listing)
  })

  test('refuses secrets on create, str_replace and insert', async () => {
    const { run, dirs } = memSetup()
    const secrets = [
      'my key is sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz012345',
      'OPENAI=sk-proj-abcdefghijklmnopqrstuvwxyz123456',
      'gh token ghp_abcdefghijklmnopqrstuvwxyz0123456789',
      'aws AKIAIOSFODNN7EXAMPLE',
      '-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----',
      'slack xoxb-1234567890-abcdefghij',
      'password = Tr0ub4dor&3xKq9Lm2Zp7',
      'api_key: "a8F3kd92LmQp0xZ7vB4n"',
    ]
    for (const s of secrets) {
      const r = await run({ command: 'create', path: '/memories/user/s.md', file_text: s })
      assert.equal(r.isError, true, s)
      assert.match(text(r), /memory must not hold secrets/, s)
      assert.ok(!text(r).includes(s.split(' ').pop()!), 'the secret is not echoed back')
    }
    assert.ok(!existsSync(join(dirs.user, 's.md')))
    await run({ command: 'create', path: '/memories/user/ok.md', file_text: 'line' })
    assert.match(text(await run({ command: 'str_replace', path: '/memories/user/ok.md', old_str: 'line', new_str: 'token=ghp_abcdefghijklmnopqrstuvwxyz0123456789' })), /must not hold secrets/)
    assert.match(text(await run({ command: 'insert', path: '/memories/user/ok.md', insert_line: 0, insert_text: 'AKIAIOSFODNN7EXAMPLE' })), /must not hold secrets/)
    assert.equal(readFileSync(join(dirs.user, 'ok.md'), 'utf8'), 'line')
  })

  test('secret scanner leaves ordinary prose alone', () => {
    for (const s of [
      'the api key is in the keychain under "openai"',
      'password = see 1password, item "staging db"',
      'primary key = user_id_and_timestamp',
      'run with --token-file ~/.config/tok',
      'sk-learn is the python ml library',
      'tokenizer: cl100k_base_encoding',
      'key: https://example.com/docs/v2/reference123',
      'token = $GITHUB_TOKEN_FROM_THE_ENV_2024',
    ]) {
      assert.equal(looksLikeSecret(s), false, s)
    }
  })

  test('16 KB per-file cap', async () => {
    const { run, dirs } = memSetup()
    const big = 'word '.repeat(4000) // 20,000 bytes
    const r = await run({ command: 'create', path: '/memories/project/big.md', file_text: big })
    assert.equal(r.isError, true)
    assert.match(text(r), /^Error: \/memories\/project\/big\.md would be 20,000 bytes; memory files are capped at 16 KB \(16,384 bytes\)\.\nNext: /)
    assert.ok(!existsSync(join(dirs.project, 'big.md')))
    await run({ command: 'create', path: '/memories/project/near.md', file_text: 'a'.repeat(16_000) })
    const grow = await run({ command: 'insert', path: '/memories/project/near.md', insert_line: 1, insert_text: 'b'.repeat(500) })
    assert.equal(grow.isError, true)
    assert.match(text(grow), /capped at 16 KB/)
    assert.equal(readFileSync(join(dirs.project, 'near.md'), 'utf8').length, 16_000)
  })
})
