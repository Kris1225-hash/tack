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
