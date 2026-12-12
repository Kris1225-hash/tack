import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { TerminalManager, markHighlights, termTool, tmuxKey } from '../src/tools/term.ts'
import type { AgentEvent, ToolContext } from '../src/types.ts'

const has = TerminalManager.available()
const fixture = fileURLToPath(new URL('./fixtures/menu-tui.mjs', import.meta.url))

describe('term helpers', () => {
  test('key names map to tmux names', () => {
    assert.equal(tmuxKey('enter'), 'Enter')
    assert.equal(tmuxKey('ctrl-c'), 'C-c')
    assert.equal(tmuxKey('Ctrl+D'), 'C-d')
    assert.equal(tmuxKey('alt-x'), 'M-x')
    assert.equal(tmuxKey('shift-tab'), 'BTab')
    assert.equal(tmuxKey('pagedown'), 'NPage')
    assert.equal(tmuxKey('f5'), 'F5')
    assert.equal(tmuxKey('C-a'), 'C-a')
    assert.equal(tmuxKey('q'), 'q')
    assert.equal(tmuxKey('banana'), null)
  })

  test('reverse video becomes ⟦ ⟧ without swallowing spaces', () => {
    assert.equal(markHighlights('  \x1b[7m> apples\x1b[0m  rest\n'), '  ⟦> apples⟧  rest')
    assert.equal(markHighlights('\x1b[7m sel \x1b[0m'), ' ⟦sel⟧ ')
    assert.equal(markHighlights('plain'), 'plain')
  })

  test('a theme background is not treated as highlight', () => {
    const themed = Array.from({ length: 5 }, () => '\x1b[44mwhole line blue\x1b[0m').join('\n')
    assert.equal(markHighlights(themed).includes('⟦'), false)
  })
})

describe('term tool (real tmux)', { skip: !has && 'tmux not installed' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'tack-term-'))
  const tm = new TerminalManager({ root: dir, sessionId: `test-${process.pid}`, scratchDir: join(dir, 'scratch') })
  const tool = termTool(tm)
  const events: AgentEvent[] = []
  const ctx = {
    root: dir,
    cwd: dir,
    signal: new AbortController().signal,
    toolUseId: 'x',
    agentId: 'main',
    emit: (e: AgentEvent) => events.push(e),
  } as unknown as ToolContext
  after(() => tm.shutdown())

  test('drive a tui: start, arrow down, see the selection move, quit with status', async () => {
    const start = await tool.run({ action: 'start', command: `node ${fixture}`, cols: 40, rows: 8 }, ctx)
    assert.match(String(start.content), /^\[term t1 · node .* · 40x8 · running/)
    assert.match(String(start.content), /⟦> apples⟧/)
    assert.ok(events.some((e) => e.type === 'notice' && /tmux -L tack-test-\d+-\d+ attach -t t1/.test(e.text)))
    const down = await tool.run({ action: 'send', id: 't1', keys: ['down'] }, ctx)
    assert.match(String(down.content), /⟦> bananas⟧/)
    assert.doesNotMatch(String(down.content), /⟦> apples⟧/)
    const pick = await tool.run({ action: 'send', id: 't1', keys: ['enter'] }, ctx)
    assert.match(String(pick.content), /you picked bananas/)
    await tool.run({ action: 'send', id: 't1', text: 'q' }, ctx)
    const done = await tool.run({ action: 'wait', id: 't1', timeout: 5 }, ctx)
    assert.match(String(done.content), /exited 7/)
    const again = await tool.run({ action: 'send', id: 't1', keys: ['enter'] }, ctx)
    assert.equal(again.isError, true)
  })

  test('a shell session: typing is read, enter is classified like bash', async () => {
    await tool.run({ action: 'start', command: 'bash --norc --noprofile', cols: 60, rows: 10 }, ctx)
    const typing = await tool.classify({ action: 'send', id: 't2', text: 'git push origin main' }, ctx)
    assert.equal(typing.effect, 'read')
    await tool.run({ action: 'send', id: 't2', text: 'git push origin main' }, ctx)
    const enter = await tool.classify({ action: 'send', id: 't2', keys: ['enter'] }, ctx)
    assert.equal(enter.effect, 'outward', 'the buffered line is what runs on enter')
    await tool.run({ action: 'send', id: 't2', keys: ['ctrl-c'] }, ctx)
    const safe = await tool.classify({ action: 'send', id: 't2', text: 'echo hi', keys: ['enter'] }, ctx)
    assert.equal(safe.effect, 'read')
    const out = await tool.run({ action: 'send', id: 't2', text: 'echo hi-from-term', keys: ['enter'] }, ctx)
    assert.match(String(out.content), /hi-from-term/)
  })

  test('wait for a pattern, list, kill, bad ids', async () => {
    await tool.run({ action: 'start', command: `bash --norc -c 'sleep 0.5; echo READY; sleep 30'` }, ctx)
    const w = await tool.run({ action: 'wait', id: 't3', pattern: 'READY', timeout: 10 }, ctx)
    assert.match(String(w.content), /matched \/READY\//)
    const l = await tool.run({ action: 'list' }, ctx)
    assert.match(String(l.content), /t3\s+running/)
    const k = await tool.run({ action: 'kill', id: 't3' }, ctx)
    assert.match(String(k.content), /Killed terminal t3/)
    const bad = await tool.run({ action: 'snapshot', id: 't9' }, ctx)
    assert.equal(bad.isError, true)
    assert.match(String(bad.content), /^Error: no terminal "t9"/)
  })
})

describe('term on an animated app (real tmux)', { skip: !has && 'tmux not installed' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'tack-term-anim-'))
  const tm = new TerminalManager({ root: dir, sessionId: `anim-${process.pid}`, scratchDir: join(dir, 'scratch') })
  const tool = termTool(tm)
  const ctx = { root: dir, cwd: dir, signal: new AbortController().signal, toolUseId: 'x', agentId: 'main', emit: () => {} } as unknown as ToolContext
  const anim = fileURLToPath(new URL('./fixtures/animated-tui.mjs', import.meta.url))
  after(() => tm.shutdown())

  test("send doesn't hang on a screen that never settles, and says why", async () => {
    await tool.run({ action: 'start', command: `node ${anim}`, cols: 40, rows: 6 }, ctx)
    const t0 = Date.now()
    const r = await tool.run({ action: 'send', text: ' ' }, ctx) // no id: only one terminal is open
    assert.ok(Date.now() - t0 < 3000, `took ${Date.now() - t0}ms`)
    assert.match(String(r.content), /still changing after 1\.5s \(animated\?\)/)
  })

  test('repeat mashes a key with an interval; frames shows motion as changed rows only', async () => {
    const r = await tool.run({ action: 'send', id: 't1', text: ' ', repeat: 9, interval_ms: 20 }, ctx)
    assert.match(String(r.content), /sent ×9/)
    assert.match(String(r.content), /flicks 10/)
    const film = String((await tool.run({ action: 'snapshot', id: 't1', frames: 4, interval_ms: 120 }, ctx)).content)
    assert.match(film, /frame 1 of 4/)
    assert.match(film, /\[frame [2-4] · \+\d+ms · 1 changed \(row 1\)\]\n1│spinner [|/\\-]/)
    assert.doesNotMatch(film.split('frame 2')[1], /flicks/, 'unchanged rows are not repeated')
  })

  test('ansi shows the colour codes', async () => {
    const raw = String((await tool.run({ action: 'snapshot', id: 't1', ansi: true }, ctx)).content)
    assert.match(raw, /flicks ␛\[31m10/)
  })

  test('the default id applies to classification too (no read-bypass into a shell)', async () => {
    await tool.run({ action: 'kill', id: 't1' }, ctx)
    await tool.run({ action: 'start', command: 'bash --norc --noprofile' }, ctx)
    const cls = await tool.classify({ action: 'send', text: 'git push origin main', keys: ['enter'] }, ctx)
    assert.equal(cls.effect, 'outward')
  })
})

describe('apps vs repls, and keystroke ordering (from the live spin.mjs run)', { skip: !has && 'tmux not installed' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'tack-term-app-'))
  const tm = new TerminalManager({ root: dir, sessionId: `app-${process.pid}`, scratchDir: join(dir, 'scratch') })
  const tool = termTool(tm)
  const ctx = { root: dir, cwd: dir, signal: new AbortController().signal, toolUseId: 'x', agentId: 'main', emit: () => {} } as unknown as ToolContext
  const anim = fileURLToPath(new URL('./fixtures/animated-tui.mjs', import.meta.url))
  after(() => tm.shutdown())

  test('keys to `node app.mjs` are the app\'s (inherit its effect), not "typing into a node repl"', async () => {
    await tool.run({ action: 'start', command: `node ${anim}` }, ctx)
    const cls = await tool.classify({ action: 'send', id: 't1', keys: ['space'] }, ctx)
    assert.equal(cls.effect, 'local')
    assert.equal(cls.exclusive, true)
  })

  test('a bare `node` is still a repl: typing is free, running code is judged', async () => {
    await tool.run({ action: 'start', command: 'node' }, ctx)
    await tool.run({ action: 'wait', id: 't2', pattern: '>', timeout: 5 }, ctx)
    const typing = await tool.classify({ action: 'send', id: 't2', text: '1 + 1' }, ctx)
    assert.equal(typing.effect, 'read')
    assert.equal(typing.exclusive, true, 'even free typing never races a snapshot')
    const run = await tool.classify({ action: 'send', id: 't2', text: "require('child_process').execSync('git push')", keys: ['enter'] }, ctx)
    assert.notEqual(run.effect, 'read')
  })
})

describe('token-efficient sends', () => {
  test('a send shows only the rows that changed since the model last looked', async () => {
    const { renderDelta } = await import('../src/tools/term.ts')
    const t = { id: 't1', command: 'app', cols: 40, rows: 10 } as never
    const screen = (text: string) => ({ text, cursorRow: 1, cursorCol: 1, dead: false, exitStatus: null, title: '' })
    const before = 'title\n  apples\n⟦> bananas⟧\n  cherries\nfooter'
    const after = 'title\n  apples\n  bananas\n⟦> cherries⟧\nfooter'
    const out = renderDelta(t, screen(after), before)
    assert.match(out, /2 rows changed/)
    assert.match(out, /3│  bananas\n4│⟦> cherries⟧$/)
    assert.doesNotMatch(out, /title|footer|apples/)
    assert.match(renderDelta(t, screen(before), before), /screen unchanged\]$/)
    assert.match(renderDelta(t, screen(after), ''), /title/, 'never seen: the full screen')
  })
})

describe('term resize (real tmux)', { skip: !has && 'tmux not installed' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'tack-term-rs-'))
  const tm = new TerminalManager({ root: dir, sessionId: `rs-${process.pid}`, scratchDir: join(dir, 'scratch') })
  const tool = termTool(tm)
  const ctx = { root: dir, cwd: dir, signal: new AbortController().signal, toolUseId: 'x', agentId: 'main', emit: () => {} } as unknown as ToolContext
  after(() => tm.shutdown())
  test('resize changes the size the program sees (no stty / kill -WINCH needed)', async () => {
    await tool.run({ action: 'start', command: `bash --norc --noprofile`, cols: 80, rows: 20 }, ctx)
    const r = await tool.run({ action: 'resize', cols: 60, rows: 12 }, ctx)
    assert.match(String(r.content), /60x12 · running.*resized to 60x12/)
    const out = await tool.run({ action: 'send', text: 'stty size', keys: ['enter'] }, ctx)
    assert.match(String(out.content), /12 60/)
  })
})
