import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, test } from 'node:test'
import type { AgentEvent, ApprovalDecision, ApprovalRequest, Question, ToolResult } from '../src/types.ts'
import { completeSlash, findCommand, parsePathArgs, parseSlash, resolveImagePath, suggestCommand } from '../src/ui/commands.ts'
import { fmtCost, fmtMs, fmtTokens, formatPlan, formatReceipt, formatStatusLine, genericHint } from '../src/ui/format.ts'
import { HEADLESS_DENIAL, HeadlessUI, runHeadless } from '../src/ui/headless.ts'
import { StreamingMarkdown, renderMarkdown } from '../src/ui/markdown.ts'
import { formatApproval, formatQuestion, parseApprovalAnswer, parseAskAnswer } from '../src/ui/prompts.ts'
import { Renderer, type RenderSink } from '../src/ui/render.ts'
import { Screen, TerminalUI, runRepl, type PromptLine } from '../src/ui/terminal.ts'
import { createTheme, detectColor, plainTheme, stripAnsi, truncate, visibleWidth } from '../src/ui/theme.ts'
import { FakeRuntime, receipt, textTurn, toolCall } from './helpers/fake-runtime.ts'

const color = createTheme(true, true)

function sink(opts: { tty?: boolean; columns?: number; status?: boolean } = {}) {
  let raw = ''
  const statuses: Array<string | null> = []
  const s: RenderSink & { readonly raw: string; readonly text: string; statuses: Array<string | null> } = {
    isTTY: opts.tty ?? false,
    columns: opts.columns ?? 100,
    write(x: string) {
      raw += x
    },
    get raw() {
      return raw
    },
    get text() {
      return stripAnsi(raw)
    },
    statuses,
    ...(opts.status ? { status: (l: string | null) => void statuses.push(l === null ? null : stripAnsi(l)) } : {}),
  }
  return s
}

function render(events: AgentEvent[], opts: Parameters<typeof sink>[0] = {}) {
  const s = sink(opts)
  const r = new Renderer(s, color)
  for (const ev of events) r.handle(ev)
  r.finish()
  return s
}

const main = (e: Record<string, unknown>) => ({ agentId: 'main', ...e }) as AgentEvent
const ok = (content: string, extra: Partial<ToolResult> = {}): ToolResult => ({ content, ...extra })

async function until(cond: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting')
    await new Promise((r) => setTimeout(r, 5))
  }
}

// ---------------------------------------------------------------- theme

describe('theme', () => {
  test('color detection respects NO_COLOR, non-tty, FORCE_COLOR and truecolor hints', () => {
    assert.equal(detectColor({ isTTY: true }, { NO_COLOR: '1' }).color, false)
    assert.equal(detectColor({ isTTY: false }, {}).color, false)
    assert.equal(detectColor({ isTTY: true }, { TERM: 'dumb' }).color, false)
    assert.equal(detectColor({ isTTY: false }, { FORCE_COLOR: '1' }).color, true)
    assert.deepEqual(detectColor({ isTTY: true, getColorDepth: () => 8 }, { COLORTERM: 'truecolor' }), { color: true, truecolor: true })
    assert.deepEqual(detectColor({ isTTY: true, getColorDepth: () => 8 }, { TERM: 'xterm-256color' }), { color: true, truecolor: false })
  })

  test('256-color fallback and plain mode', () => {
    assert.match(createTheme(true, false).accent('x'), /\x1b\[38;5;183mx\x1b\[0m/)
    assert.match(color.accent('x'), /\x1b\[38;2;203;166;247mx/)
    assert.equal(plainTheme.accent('x'), 'x')
    assert.equal(plainTheme.paint('x', { bold: true, fg: 'red' }), 'x')
  })

  test('measuring and clipping', () => {
    assert.equal(stripAnsi('\x1b[1;38;2;1;2;3mhi\x1b[0m \x1b]8;;http://x\x07link\x1b]8;;\x07'), 'hi link')
    assert.equal(visibleWidth('日本'), 4)
    assert.equal(visibleWidth(color.bold('abc')), 3)
    assert.equal(truncate('hello world', 6), 'hello…')
    assert.equal(truncate('short', 10), 'short')
  })
})

// ---------------------------------------------------------------- markdown

const DOC = `# Title here
Some **bold**, *italic*, ~~gone~~ and \`code\` with a [link](https://x.y) and <https://a.b>.
- item one
  - nested *em*
1. first
2) second
- [x] done task
- [ ] open task
> a quote with **bold**
\`\`\`ts
const x = 1 // **not bold**
\`\`\`
---
a * b and 2*3 and snake_case and __init__ and \\*escaped\\*
`

const DOC_PLAIN = [
  'Title here',
  'Some bold, italic, gone and code with a link (https://x.y) and https://a.b.',
  '• item one',
  '  ◦ nested em',
  '1. first',
  '2) second',
  '☑ done task',
  '☐ open task',
  '▎ a quote with bold',
  '╭─ ts',
  '│ const x = 1 // **not bold**',
  '╰─',
  '─'.repeat(48),
  'a * b and 2*3 and snake_case and __init__ and *escaped*',
  '',
].join('\n')

describe('markdown', () => {
  test('renders the supported subset', () => {
    assert.equal(stripAnsi(renderMarkdown(DOC, color)), DOC_PLAIN)
  })

  test('styles: bold, italic, code, heading, link', () => {
    const out = renderMarkdown('# H\nx **b** *i* `c` [t](u)\n', color)
    assert.match(out, /\x1b\[1;38;2;203;166;247mH\x1b\[0m/) // heading: accent bold
    assert.match(out, /\x1b\[1mb\x1b\[0m/)
    assert.match(out, /\x1b\[3mi\x1b\[0m/)
    assert.match(out, /\x1b\[38;2;250;179;135mc\x1b\[0m/)
    assert.match(out, /\x1b\[4;38;2;137;180;250mt\x1b\[0m/)
  })

  test('streaming char by char gives the same text as all at once', () => {
    const md = new StreamingMarkdown(color)
    let out = ''
    for (const ch of DOC) out += md.push(ch)
    out += md.end()
    assert.equal(stripAnsi(out), DOC_PLAIN)
  })

  test('streaming in uneven chunks gives the same text', () => {
    for (const size of [2, 3, 5, 11, 17]) {
      const md = new StreamingMarkdown(color)
      let out = ''
      for (let i = 0; i < DOC.length; i += size) out += md.push(DOC.slice(i, i + size))
      out += md.end()
      assert.equal(stripAnsi(out), DOC_PLAIN, `chunk size ${size}`)
    }
  })

  test('prints as it goes, holding back only unfinished words and undecided markers', () => {
    const md = new StreamingMarkdown(color)
    // the unfinished word waits (it may need to wrap), and spaces wait for the word after them
    assert.equal(stripAnsi(md.push('hello wor')), 'hello')
    assert.equal(stripAnsi(md.push('ld #')), ' world')
    assert.equal(stripAnsi(md.push('1\n#')), ' #1\n') // mid-line # is text; line-start # might be a heading
    assert.equal(stripAnsi(md.push('# Sub ')), 'Sub')
    assert.equal(stripAnsi(md.push('and [a link')), ' and') // held: might become a link
    assert.equal(stripAnsi(md.push(' never closed\n')), ' [a link never closed\n')
    assert.equal(md.end(), '')
  })

  test('wraps prose between words, with hanging indents under bullets and quotes', () => {
    const text = 'the quick brown fox jumps over the lazy dog\n- a bullet that is long enough to wrap\n> quoted words that wrap too\n```\nconst code = "is never wrapped by us"\n```\n'
    const out = stripAnsi(renderMarkdown(text, color, { width: 20 }))
    assert.equal(
      out,
      [
        'the quick brown fox',
        'jumps over the lazy',
        'dog',
        '• a bullet that is',
        '  long enough to',
        '  wrap',
        '▎ quoted words that',
        '▎ wrap too',
        '╭─',
        '│ const code = "is never wrapped by us"',
        '╰─',
        '',
      ].join('\n'),
    )
    // streamed in small pieces it wraps the same way
    const md = new StreamingMarkdown(color, { width: 20 })
    let streamed = ''
    for (let i = 0; i < text.length; i += 3) streamed += md.push(text.slice(i, i + 3))
    assert.equal(stripAnsi(streamed + md.end()), out)
  })

  test('unfinished constructs are flushed by end()', () => {
    const md = new StreamingMarkdown(color)
    let out = md.push('see [the docs')
    out += md.end()
    assert.equal(stripAnsi(out), 'see [the docs')
  })

  test('without color the text passes through untouched', () => {
    assert.equal(renderMarkdown(DOC, plainTheme), DOC)
  })
})

// ---------------------------------------------------------------- renderer

describe('renderer', () => {
  test('a tool line gets its result appended in place', () => {
    const s = render([
      main({ type: 'turn_start' }),
      ...toolCall('a', 'read', 'read src/parser.ts', ok('src/parser.ts  (lines 1-120 of 120)\n     1\tx')),
    ])
    assert.equal(s.text.trim(), '● read src/parser.ts  ✓ 120 lines')
  })

  test('interleaved parallel tools are keyed by id', () => {
    const s = render([
      main({ type: 'tool_start', id: 'a', name: 'grep', summary: 'grep parseToken', input: {} }),
      main({ type: 'tool_start', id: 'b', name: 'glob', summary: 'glob **/*.ts', input: {} }),
      main({ type: 'tool_end', id: 'b', name: 'glob', ms: 3, result: ok('14 files match **/*.ts  (newest first)\na.ts') }),
      main({ type: 'tool_end', id: 'a', name: 'grep', ms: 2500, result: ok('3 matches in 2 files for /parseToken/\n...') }),
    ])
    assert.deepEqual(s.text.trim().split('\n'), ['● grep parseToken', '● glob **/*.ts  ✓ 14 files', '✓ grep parseToken · 3 matches in 2 files · 2.5s'])
  })

  test('edits show a colored diff capped at 40 lines', () => {
    const body = Array.from({ length: 50 }, (_, i) => `+line ${i}`).join('\n')
    const s = render(toolCall('e', 'edit', 'edit src/a.ts', ok('done', { display: { kind: 'diff', path: 'src/a.ts', added: 50, removed: 0, diff: `--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,0 +1,50 @@\n${body}\n` } })))
    const lines = s.text.trimEnd().split('\n')
    assert.equal(lines[0], '● edit src/a.ts  ✓ +50 -0')
    assert.equal(lines[1], '    @@ -1,0 +1,50 @@')
    assert.equal(lines[2], '    +line 0')
    assert.equal(lines.length, 1 + 40 + 1)
    assert.equal(lines.at(-1), '    … 11 more lines')
    assert.match(s.raw, /\x1b\[38;2;166;227;161m\+line 0/) // green
  })

  test('shell calls show exit status and the last 3 lines dimmed', () => {
    const s = render(toolCall('s', 'shell', 'shell npm test', ok('one\ntwo\nthree\nfour\n\n[exit 1 · 1.8s · cwd src/]', { meta: { command: 'npm test', exitCode: 1 } }), { ms: 1800 }))
    assert.deepEqual(s.text.trimEnd().split('\n'), ['● shell npm test  ✓ exit 1 · 1.8s', '    │ two', '    │ three', '    │ four'])
  })

  test('errors show ✗ and the first line', () => {
    const s = render(toolCall('r', 'read', 'read nope.ts', ok('Error: nope.ts does not exist.\nNext: glob for it.', { isError: true })))
    assert.equal(s.text.trim(), '● read nope.ts  ✗ nope.ts does not exist.')
  })

  test('a text display shows as a few dim lines under the call', () => {
    const s = render(toolCall('d', 'delegate', 'delegate: map the parser', ok('report…', { display: { kind: 'text', text: 'sub-1 · 12 tool calls\n$0.02' } })))
    assert.deepEqual(s.text.trimEnd().split('\n'), ['● delegate: map the parser  ✓ report…', '    sub-1 · 12 tool calls', '    $0.02'])
  })

  test('thinking deltas collapse into one dim line', () => {
    const s = render([main({ type: 'thinking', delta: 'checking the\nparser ' }), main({ type: 'thinking', delta: 'and its  tests' }), main({ type: 'block_end' })])
    assert.equal(s.text.trim(), '∴ checking the parser and its tests')
    assert.match(s.raw, /\x1b\[3;38;2;108;112;134m/) // italic dim
  })

  test("subagents don't flood the screen: their tools and chatter stay off it, warnings show", () => {
    const s = render([
      { type: 'text', agentId: 'sub-1', delta: 'internal monologue' },
      ...toolCall('x', 'read', 'read a.ts', ok('a.ts  (lines 1-3 of 3)'), { agentId: 'sub-1' }),
      ...toolCall('y', 'bash', '$ rg foo', ok('x'), { agentId: 'sub-1' }),
      { type: 'notice', agentId: 'sub-1', level: 'info', text: 'routine' },
      { type: 'notice', agentId: 'sub-1', level: 'warn', text: 'slow disk' },
      { type: 'turn_end', agentId: 'sub-1', stopReason: 'end_turn', receipt: receipt() },
    ])
    assert.doesNotMatch(s.text, /internal monologue|read a\.ts|rg foo|routine/)
    assert.deepEqual(s.text.trim().split('\n'), ['sub-1 › ! slow disk'])
  })

  test('streams text with markdown and spaces blocks apart', () => {
    const s = render([
      main({ type: 'turn_start' }),
      ...toolCall('a', 'read', 'read a.ts', ok('a.ts  (lines 1-3 of 3)')),
      ...'The **bug** was here.\n\nFixed.'.split('').map((d) => main({ type: 'text', delta: d })),
      main({ type: 'block_end' }),
    ])
    assert.equal(s.text, '● read a.ts  ✓ 3 lines\n\nThe bug was here.\n\nFixed.\n')
  })

  test('server tools, plans, messages, compaction and notices', () => {
    const s = render([
      main({ type: 'server_tool', name: 'web_search', summary: 'web_search "tack"' }),
      main({ type: 'plan', items: [{ content: 'read', status: 'completed' }, { content: 'fix', status: 'in_progress' }, { content: 'test', status: 'pending' }] }),
      main({ type: 'message_to_user', text: 'the url is **https://x.y**' }),
      main({ type: 'compacted' }),
      main({ type: 'notice', level: 'error', text: 'api error 500' }),
      main({ type: 'notice', level: 'info', text: 'model → x' }),
    ])
    assert.equal(
      s.text,
      [
        '◌ web_search "tack"',
        '',
        'plan · 1 of 3 done',
        '  ● read',
        '  ◐ fix',
        '  ○ test',
        '',
        '┌─ for you',
        '│ the url is https://x.y',
        '└─',
        '',
        '⟲ context compacted · older turns were summarized to make room',
        '✗ api error 500',
        '· model → x',
        '',
      ].join('\n'),
    )
    assert.match(s.raw, /\x1b\[9;38;2;108;112;134mread/) // completed: dim strikethrough
  })

  test('turn_end prints the receipt with the latest context use', () => {
    const s = render([
      main({ type: 'usage', usage: {}, costUsd: 0.01, contextTokens: 50_000, contextWindow: 1_000_000 }),
      main({
        type: 'turn_end',
        stopReason: 'end_turn',
        receipt: receipt({
          files: [{ path: 'src/a.ts', status: 'modified', added: 12, removed: 3 }],
          commands: [{ command: 'npm test', exitCode: 0, ms: 900 }],
          costUsd: 0.042,
          inputTokens: 1300,
          cacheReadTokens: 16_900,
          outputTokens: 1100,
          ms: 12_400,
          checkpoint: 'cp1',
        }),
      }),
    ])
    assert.deepEqual(s.text.trim().split('\n'), [
      'M src/a.ts +12 -3',
      '  $ npm test · exit 0',
      '  /undo puts these files back',
      '  $0.042 · 18.2k in (93% cached) · 1.1k out · 12.4s · ctx 5%',
    ])
  })

  test('tool_input uses the sink status line and clears it on tool_start', () => {
    const s = sink({ status: true })
    const r = new Renderer(s, color)
    r.handle(main({ type: 'tool_input', id: 'w', name: 'write', bytes: 4300 }))
    r.handle(main({ type: 'tool_start', id: 'w', name: 'write', summary: 'write src/foo.ts', input: {} }))
    assert.match(s.statuses[0] ?? '', /^. writing… 4\.2kb · 0s$/)
    assert.equal(s.statuses.at(-1), null)
    assert.equal(s.text, '● write src/foo.ts')
  })

  test('without a status line, a tty sink gets an in-place \\r line; a pipe gets nothing', () => {
    const tty = sink({ tty: true })
    const r = new Renderer(tty, color)
    r.handle(main({ type: 'tool_input', id: 'w', name: 'edit', bytes: 900 }))
    r.handle(main({ type: 'tool_input', id: 'w', name: 'edit', bytes: 2048 }))
    r.handle(main({ type: 'tool_start', id: 'w', name: 'edit', summary: 'edit a.ts', input: {} }))
    assert.match(tty.raw, /^\r\x1b\[2K.*editing… 900b · 0s.*\r\x1b\[2K.*editing… 2\.0kb · 0s.*\r\x1b\[2K.*●.* edit a\.ts$/s)
    const pipe = render([main({ type: 'tool_input', id: 'w', name: 'edit', bytes: 900 })])
    assert.equal(pipe.raw, '')
  })

  test('notices in the middle of streamed text break the line, then text resumes', () => {
    const s = render([main({ type: 'text', delta: 'half a sent' }), { type: 'notice', agentId: 'sub-2', level: 'warn', text: 'hi' }, main({ type: 'text', delta: 'ence.' }), main({ type: 'block_end' })])
    // the unfinished word waited, so it isn't split around the notice
    assert.equal(s.text, 'half a\n\n  sub-2 › ! hi\nsentence.\n')
  })
})

// ---------------------------------------------------------------- format

describe('format', () => {
  test('numbers', () => {
    assert.equal(fmtTokens(850), '850')
    assert.equal(fmtTokens(18_200), '18.2k')
    assert.equal(fmtTokens(2_000), '2k')
    assert.equal(fmtTokens(245_000), '245k')
    assert.equal(fmtTokens(1_200_000), '1.2m')
    assert.equal(fmtCost(0.042), '$0.042')
    assert.equal(fmtCost(1.234), '$1.23')
    assert.equal(fmtCost(0), '$0.00')
    assert.equal(fmtMs(12_400), '12.4s')
    assert.equal(fmtMs(125_000), '2m 05s')
  })

  test('status line', () => {
    const line = formatStatusLine({ costUsd: 0.042, inputTokens: 1300, cacheReadTokens: 16_900, outputTokens: 1100, ms: 12_400 }, color)
    assert.equal(stripAnsi(line), '$0.042 · 18.2k in (93% cached) · 1.1k out · 12.4s')
    const stopped = formatStatusLine({ costUsd: 0.01, inputTokens: 10, cacheReadTokens: 0, outputTokens: 5, ms: 300 }, color, { stopReason: 'interrupted' })
    assert.equal(stripAnsi(stopped), '$0.010 · 10 in · 5 out · 0.3s · interrupted')
  })

  test('receipts cap the file list at 12 lines and highlight failing commands', () => {
    const files = Array.from({ length: 30 }, (_, i) => ({ path: `f${i}.ts`, status: 'added' as const, added: 1, removed: 0 }))
    const lines = formatReceipt(receipt({ files, commands: [{ command: 'npm test', exitCode: 2, ms: 1 }, { command: 'ls', exitCode: 0, ms: 1 }] }), color)
    const plain = lines.map(stripAnsi)
    assert.equal(plain.filter((l) => /^ {2}A f\d+\.ts/.test(l)).length, 11)
    assert.equal(plain[11], '  … and 19 more files')
    assert.equal(plain[12], '  $ npm test · exit 2')
    assert.match(lines[12], /\x1b\[38;2;243;139;168mexit 2/) // red
    assert.match(lines[13], /\x1b\[38;2;108;112;134mexit 0/) // dim
  })

  test('result hints from the house-style output shapes', () => {
    assert.equal(genericHint('src/a.ts  (lines 1-88 of 88)\n...'), '88 lines')
    assert.equal(genericHint('src/a.ts  (lines 1-2000 of 8412)\n...'), 'lines 1-2000 of 8412')
    assert.equal(genericHint('23 matches in 6 files for /x/\n...'), '23 matches in 6 files')
    assert.equal(genericHint('14 files match src/**/*.ts  (newest first)'), '14 files')
    assert.equal(genericHint('No matches for /x/ in src/'), 'no matches')
    assert.equal(genericHint('src/e.ts  (empty file, 0 bytes)'), 'empty file')
    assert.equal(genericHint('Shown to the user.'), 'Shown to the user.')
    assert.equal(genericHint('a\nb\nc'), '3 lines')
    assert.equal(genericHint('', { images: 1, documents: 0 }), 'image')
  })

  test('plans', () => {
    assert.deepEqual(formatPlan([], color).map(stripAnsi), ['no plan yet'])
  })
})

// ---------------------------------------------------------------- commands

describe('slash commands', () => {
  test('parsing', () => {
    assert.deepEqual(
      (({ name, args, command }) => ({ name, args, cmd: command?.name }))(parseSlash('/effort high')!),
      { name: 'effort', args: 'high', cmd: 'effort' },
    )
    assert.equal(parseSlash('/stats')?.command?.name, 'cost')
    assert.equal(parseSlash('/quit')?.command?.name, 'exit')
    assert.equal(parseSlash('/eff low')?.command?.name, 'effort') // unique prefix
    assert.equal(parseSlash('/m x')?.command, null) // ambiguous: model, mode
    assert.equal(parseSlash('/Users/me/shot.png what is this'), null)
    assert.equal(parseSlash('//literal'), null)
    assert.equal(parseSlash('hello /effort'), null)
    assert.equal(parseSlash('/cots')?.command, null)
    assert.equal(findCommand('rewind')?.whileBusy, false)
  })

  test('did you mean', () => {
    assert.equal(suggestCommand('cots'), 'cost')
    assert.equal(suggestCommand('hlep'), 'help')
    assert.equal(suggestCommand('rewnid'), 'rewind')
    assert.equal(suggestCommand('xylophone'), null)
  })

  test('tab completion', () => {
    assert.deepEqual(completeSlash('/ef'), [['/effort '], '/ef'])
    assert.deepEqual(completeSlash('/mode tr'), [['/mode trusted'], '/mode tr'])
    assert.deepEqual(completeSlash('hello'), [[], 'hello'])
  })

  test('/image arguments', () => {
    assert.deepEqual(parsePathArgs(`a.png "b c.png" d\\ e.png 'f g.png'`), ['a.png', 'b c.png', 'd e.png', 'f g.png'])
    const dir = mkdtempSync(join(tmpdir(), 'tack-ui-img-'))
    writeFileSync(join(dir, 'shot.PNG'), 'x')
    writeFileSync(join(dir, 'notes.txt'), 'x')
    assert.deepEqual(resolveImagePath('shot.PNG', dir), { ok: true, path: join(dir, 'shot.PNG') })
    assert.equal(resolveImagePath('notes.txt', dir).ok, false)
    assert.equal(resolveImagePath('missing.png', dir).ok, false)
    assert.equal(resolveImagePath('.', dir).ok, false)
  })
})

// ---------------------------------------------------------------- prompts

describe('approval prompts', () => {
  test('answers', () => {
    const d = (s: string) => {
      const a = parseApprovalAnswer(s)
      return a.kind === 'decision' ? a.decision : a.kind
    }
    assert.deepEqual(d('y'), { kind: 'allow' })
    assert.deepEqual(d('Yes!'), { kind: 'allow' })
    assert.deepEqual(d('a'), { kind: 'allow_session' })
    assert.deepEqual(d('n'), { kind: 'deny' })
    assert.deepEqual(d('no, use the other file'), { kind: 'deny', feedback: 'use the other file' })
    assert.deepEqual(d('n because it is prod'), { kind: 'deny', feedback: 'because it is prod' })
    assert.deepEqual(d('nothing like that please'), { kind: 'deny', feedback: 'nothing like that please' })
    assert.equal(d('d'), 'details')
    assert.equal(d('  '), 'again')
  })

  test('the prompt shows summary, effect + reason, and the choices', () => {
    const req: ApprovalRequest = {
      tool: 'shell',
      summary: 'shell git push origin main',
      classification: { effect: 'outward', reason: 'git push sends commits to origin' },
      input: { command: 'git push origin main' },
      agentId: 'main',
    }
    assert.deepEqual(formatApproval(req, color).map(stripAnsi), [
      '? shell git push origin main',
      '  outward · git push sends commits to origin',
      '  [y] allow  [a] allow for this session  [n] deny (you can type a reason)  [d] details',
    ])
    assert.match(formatApproval({ ...req, agentId: 'sub-1' }, color).map(stripAnsi)[0], /^sub-1 › \? /)
  })
})

describe('ask_user prompts', () => {
  const q: Question = { question: 'which db?', options: [{ label: 'postgres', description: 'prod-grade' }, { label: 'sqlite' }, { label: 'none' }] }
  test('answers', () => {
    assert.deepEqual(parseAskAnswer('2', q), { kind: 'chose', labels: ['sqlite'] })
    assert.deepEqual(parseAskAnswer('SQLite', q), { kind: 'chose', labels: ['sqlite'] })
    assert.equal(parseAskAnswer('1,3', q).kind, 'invalid')
    assert.deepEqual(parseAskAnswer('1, 3', { ...q, multiSelect: true }), { kind: 'chose', labels: ['postgres', 'none'] })
    assert.deepEqual(parseAskAnswer('postgres, none', { ...q, multiSelect: true }), { kind: 'chose', labels: ['postgres', 'none'] })
    assert.equal(parseAskAnswer('9', q).kind, 'invalid')
    assert.deepEqual(parseAskAnswer('mysql please', q), { kind: 'wrote', text: 'mysql please' })
    assert.equal(parseAskAnswer('mysql please', { ...q, allowOther: false }).kind, 'invalid')
    assert.deepEqual(parseAskAnswer('', q), { kind: 'dismissed' })
    assert.deepEqual(parseAskAnswer('anything', { question: 'name?' }), { kind: 'wrote', text: 'anything' })
  })

  test('the prompt numbers the options', () => {
    assert.deepEqual(formatQuestion(q, 'main', color).map(stripAnsi), [
      '? which db?',
      '  1. postgres · prod-grade',
      '  2. sqlite',
      '  3. none',
      '  a number, or type your own answer · enter to skip',
    ])
  })
})

// ---------------------------------------------------------------- screen (footer math)

describe('screen', () => {
  function fakeScreen() {
    let out = ''
    const term = { columns: 20, isTTY: true, write: (s: string) => void (out += s) }
    const pos = { rows: 0, cols: 2 }
    const rl: PromptLine & { promptText: string } = {
      promptText: '› ',
      getCursorPos: () => pos,
      prompt() {
        out += this.promptText
      },
      setPrompt(p: string) {
        this.promptText = p
      },
    }
    const screen = new Screen(term, { tty: true, frameMs: 60_000 })
    screen.attach(rl)
    const take = () => {
      const o = out
      out = ''
      return o
    }
    return { screen, pos, take }
  }

  test('content goes above the prompt; mid-line content is resumed in place', () => {
    const { screen, take } = fakeScreen()
    screen.footer(true)
    assert.equal(take(), '\x1b[?2026h\x1b[0m› \x1b[?2026l')
    screen.write('hello')
    screen.flush()
    // erase the prompt row, write, then put the prompt on the next row
    assert.equal(take(), '\x1b[?2026h\r\x1b[Jhello\x1b[0m\r\n› \x1b[?2026l')
    screen.write(' world\n')
    screen.flush()
    // back up to column 6 of the content row, continue there
    assert.equal(take(), '\x1b[?2026h\r\x1b[1A\x1b[6G\x1b[J world\n\x1b[0m› \x1b[?2026l')
  })

  test('a status line sits above the prompt and is counted when erasing', () => {
    const { screen, pos, take } = fakeScreen()
    screen.footer(true)
    take()
    screen.status('writing… 1kb')
    screen.flush()
    assert.equal(take(), '\x1b[?2026h\r\x1b[J\x1b[0mwriting… 1kb\x1b[0m\r\n› \x1b[?2026l')
    pos.rows = 1 // the user typed a line that wrapped
    screen.write('x\n')
    screen.flush()
    assert.match(take(), /^\x1b\[\?2026h\r\x1b\[2A\x1b\[Jx\n/)
  })

  test('after enter, the committed prompt line is left alone', () => {
    const { screen, take } = fakeScreen()
    screen.footer(true)
    take()
    screen.committed()
    screen.write('reply\n')
    screen.flush()
    assert.equal(take(), '\x1b[?2026hreply\n\x1b[0m› \x1b[?2026l')
  })
})

// ---------------------------------------------------------------- headless

function capture(tty = false) {
  let buf = ''
  return {
    isTTY: tty,
    columns: 100,
    write(s: string) {
      buf += s
      return true
    },
    get text() {
      return buf
    },
  }
}

describe('headless', () => {
  test('HeadlessUI denies approvals and skips questions', async () => {
    const ui = new HeadlessUI({ json: false })
    assert.equal(ui.interactive, false)
    const d = await ui.approve({ tool: 'shell', summary: 'x', classification: { effect: 'process' }, input: {}, agentId: 'main' })
    assert.deepEqual(d, { kind: 'deny', feedback: HEADLESS_DENIAL })
    assert.equal(await ui.ask({ question: 'q?' }, 'main'), null)
  })

  const script = (stop = 'end_turn'): AgentEvent[] => [
    main({ type: 'turn_start' }),
    main({ type: 'text', delta: 'let me look.' }),
    main({ type: 'block_end' }),
    ...toolCall('a', 'read', 'read a.ts', ok('a.ts  (lines 1-3 of 3)')),
    { type: 'text', agentId: 'sub-1', delta: 'sub chatter' },
    main({ type: 'text', delta: 'the answer ' }),
    main({ type: 'text', delta: 'is **42**.' }),
    main({ type: 'block_end' }),
    main({ type: 'turn_end', stopReason: stop, receipt: receipt() }),
  ]

  test('json mode: one event per line, then a result', async () => {
    const rt = new FakeRuntime({ scripts: [script()] })
    const out = capture()
    const err = capture()
    const code = await runHeadless(rt, 'question?', { json: true, stdout: out, stderr: err })
    assert.equal(code, 0)
    const lines = out.text.trim().split('\n').map((l) => JSON.parse(l))
    assert.equal(lines.length, script().length + 1)
    assert.deepEqual(lines.slice(0, 2).map((l) => l.type), ['turn_start', 'text'])
    const result = lines.at(-1)
    assert.equal(result.type, 'result')
    assert.equal(result.text, 'the answer is **42**.')
    assert.equal(result.stopReason, 'end_turn')
    assert.equal(result.stats.model, 'claude-opus-5-5')
    assert.equal(err.text, '')
    assert.deepEqual(rt.sent, [{ text: 'question?' }])
  })

  test('text mode: answer on stdout, chrome on stderr, exit 1 when not end_turn', async () => {
    const rt = new FakeRuntime({ scripts: [script('max_tokens')] })
    const out = capture()
    const err = capture()
    const code = await runHeadless(rt, 'q', { json: false, stdout: out, stderr: err })
    assert.equal(code, 1)
    // piped stdout carries only the answer (raw markdown); narration before tool calls goes to stderr
    assert.equal(out.text, 'the answer is **42**.\n')
    assert.doesNotMatch(out.text, /sub chatter|let me look/)
    // stderr isn't a terminal here (a program captured it), so no narration, just tool lines + status
    assert.doesNotMatch(err.text, /let me look/)
    assert.equal(err.text.split('\n')[0], '● read a.ts  ✓ 3 lines')
    assert.match(err.text, /cut off at max_tokens/)
    assert.doesNotMatch(err.text, /\x1b/) // plain when stderr isn't a tty
  })

  test('text mode with stdout piped but stderr a terminal: narration shows on stderr', async () => {
    const rt = new FakeRuntime({ scripts: [script('end_turn')] })
    const out = capture()
    const err = Object.assign(capture(), { isTTY: true, columns: 100 })
    await runHeadless(rt, 'q', { json: false, stdout: out, stderr: err })
    assert.equal(out.text, 'the answer is **42**.\n')
    assert.match(stripAnsi(err.text), /^ {2}let me look\.\n/)
  })

  test('a failing send exits 1 and still reports a result', async () => {
    const rt = new FakeRuntime({
      scripts: [
        () => {
          throw new Error('no api key')
        },
      ],
    })
    const out = capture()
    const code = await runHeadless(rt, 'q', { json: true, stdout: out, stderr: capture() })
    assert.equal(code, 1)
    const lines = out.text.trim().split('\n').map((l) => JSON.parse(l))
    assert.deepEqual(lines[0], { type: 'error', message: 'no api key' })
    assert.equal(lines[1].stopReason, 'error')
  })
})

// ---------------------------------------------------------------- repl (line mode, no tty)

function startRepl(rt: FakeRuntime, opts: { initialPrompt?: string; resumed?: boolean; newSession?: Parameters<typeof runRepl>[2]['newSession'] } = {}) {
  const input = new PassThrough()
  const output = capture()
  const ui = new TerminalUI()
  rt.ui = ui
  const done = runRepl(rt, ui, { ...opts, io: { input, output } })
  return {
    ui,
    done,
    out: () => stripAnsi(output.text),
    type: (line: string) => void input.write(line + '\n'),
    end: () => void input.end(),
  }
}

describe('repl', () => {
  const dataDir = () => mkdtempSync(join(tmpdir(), 'tack-ui-repl-'))

  test('/new closes this session and starts a fresh one with the same settings; /clear is the same', async () => {
    const rt = new FakeRuntime({ dataDir: dataDir(), scripts: [textTurn('one')] })
    const made: Array<{ carry: unknown; rt: FakeRuntime }> = []
    const r = startRepl(rt, {
      resumed: true,
      newSession: async (carry) => {
        const next = new FakeRuntime({ dataDir: rt.config.dataDir, scripts: [textTurn('two')] })
        Object.defineProperty(next, 'sessionId', { value: `20261211-1300-new${made.length}` })
        next.ui = rt.ui
        made.push({ carry, rt: next })
        return next
      },
    })
    r.type('first')
    await until(() => rt.sent.length === 1 && !rt.busy)
    r.type('/effort low')
    r.type('/mode trusted')
    r.type('/new')
    await until(() => made.length === 1 && /session 20261211-1300-new0/.test(r.out()))
    assert.equal(rt.closed, true, 'the old session was closed')
    assert.deepEqual(made[0].carry, { model: 'claude-opus-5-5', effort: 'low', permissionMode: 'trusted', speed: 'standard' })
    r.type('second')
    await until(() => made[0].rt.sent.length === 1 && !made[0].rt.busy)
    assert.deepEqual(rt.sent, [{ text: 'first' }], 'nothing more went to the old session')
    assert.deepEqual(made[0].rt.sent, [{ text: 'second' }])
    r.type('/clear')
    await until(() => made.length === 2 && /session 20261211-1300-new1/.test(r.out()))
    r.end()
    await r.done
    const out = r.out()
    assert.match(out, /new session · the last one is still there: tack -r 20261211-1200-abc123/)
    assert.match(out, /new session · the last one is still there: tack -r 20261211-1300-new0/)
    // the banner after /new doesn't say "resumed"
    assert.match(out, /\n(?!resumed ).*session 20261211-1300-new0\n/)
  })

  test('/btw answers on the side, off the record', async () => {
    const rt = new FakeRuntime({ dataDir: dataDir(), scripts: [] })
    rt.btwAnswers.push('it was parse.ts,\nline 40')
    const r = startRepl(rt)
    r.type('/btw which file was it again?')
    await until(() => /off the record/.test(r.out()))
    r.type('/btw')
    await until(() => /\/btw <question> asks on the side/.test(r.out()))
    r.end()
    await r.done
    assert.deepEqual(rt.btwAsked, ['which file was it again?'])
    assert.deepEqual(rt.sent, [], 'nothing went into the conversation')
    assert.match(r.out(), /btw · which file was it again\?\n│ it was parse\.ts,\n│ line 40\n╰ off the record · \$0\.002/)
  })

  test('/subagents lists them, shows one, and passes the user a note to a running one', async () => {
    const rt = new FakeRuntime({ dataDir: dataDir(), scripts: [] })
    const now = Date.now()
    rt.subagentList = [
      { id: 'sub-1', kind: 'explore', task: 'find the router', status: 'done', startedAt: now - 70_000, endedAt: now - 10_000, tools: 12, costUsd: 0.02, activity: ['✓ $ rg router', '✓ read src/router.ts'], report: 'src/router.ts:12' },
      { id: 'sub-2', kind: 'work', task: 'fix the tests\nall of them', status: 'running', startedAt: now - 30_000, tools: 4, costUsd: 0, activity: ['✓ $ npm test', '✗ edit a.ts: old_string not found', '← sub-1: the router moved'] },
    ]
    const r = startRepl(rt)
    r.type('/subagents')
    await until(() => /pick one to see its steps/.test(r.out()))
    r.type('2')
    await until(() => /a note for sub-2/.test(r.out()))
    r.type('skip the flaky one')
    await until(() => rt.told.length === 1)
    r.type('/agents 1')
    await until(() => /report:/.test(r.out()))
    r.type('/subagents sub-2 also run lint')
    await until(() => rt.told.length === 2)
    r.type('/subagents sub-1 hi')
    await until(() => /sub-1 has finished/.test(r.out()))
    r.end()
    await r.done
    const out = r.out()
    assert.match(out, /subagents this session · 1 running/)
    assert.match(out, / {3}1 {2}sub-1 {2}done in 1m00s {2}12 tools · explore {2}find the router/)
    assert.match(out, / {3}2 {2}sub-2 {2}running 30s {2}4 tools · work {2}fix the tests all of them/)
    assert.match(out, /sub-2 · work · running \d+s · 4 tools\ntask: fix the tests all of them\nsteps:\n {2}✓ \$ npm test\n {2}✗ edit a\.ts: old_string not found\n {2}← sub-1: the router moved/)
    assert.match(out, /report:\n {2}src\/router\.ts:12/)
    assert.deepEqual(rt.told, [{ id: 'sub-2', text: 'skip the flaky one' }, { id: 'sub-2', text: 'also run lint' }])
  })

  test('/subagents with none yet says how they appear', async () => {
    const rt = new FakeRuntime({ dataDir: dataDir(), scripts: [] })
    const r = startRepl(rt)
    r.type('/subagents')
    await until(() => /no subagents yet this session/.test(r.out()))
    r.end()
    await r.done
  })

  test('/new without a way to start one says so', async () => {
    const rt = new FakeRuntime({ dataDir: dataDir(), scripts: [] })
    const r = startRepl(rt)
    r.type('/new')
    await until(() => /\/new works in the interactive cli/.test(r.out()))
    assert.equal(rt.closed, false, 'the session is left alone')
    r.end()
    await r.done
  })

  test('banner, a message, slash commands, exit on eof', async () => {
    const rt = new FakeRuntime({ dataDir: dataDir(), scripts: [textTurn('hi there')] })
    const r = startRepl(rt, { resumed: true })
    assert.match(r.out(), /^tack · claude-opus-5-5 · effort high · mode auto\nresumed .*session 20261211-1200-abc123\n\/help for commands · ctrl-c interrupts\n/)
    r.type('hello')
    await until(() => rt.sent.length === 1 && !rt.busy)
    r.type('/effort low')
    r.type('/mode trusted')
    r.type('/model claude-sonnet-5-5')
    r.type('/cost')
    r.type('/cots')
    r.type('/undo')
    r.type('/diff')
    r.type('/plan')
    await until(() => /no plan yet/.test(r.out()))
    r.end()
    await r.done
    assert.deepEqual(rt.sent, [{ text: 'hello' }])
    assert.equal(rt.effort, 'low')
    assert.equal(rt.mode, 'trusted')
    assert.equal(rt.model, 'claude-sonnet-5-5')
    const out = r.out()
    assert.match(out, /hi there/)
    assert.match(out, /effort → low · applies from your next message/)
    assert.match(out, /mode → trusted/)
    assert.match(out, /· model → claude-sonnet-5-5\. the prompt cache restarts\./) // the runtime's own notice, not ours too
    assert.doesNotMatch(out, /cache starts over from here/)
    assert.match(out, /spent +\$0\.123/)
    assert.match(out, /unknown command \/cots · did you mean \/cost\?/)
    assert.match(out, /nothing to undo/)
    assert.match(out, /no file changes this session/)
  })

  test('lines ending in \\ continue; //x sends a literal /x', async () => {
    const rt = new FakeRuntime({ dataDir: dataDir() })
    const r = startRepl(rt)
    r.type('first line \\')
    r.type('second line')
    await until(() => rt.sent.length === 1 && !rt.busy)
    r.type('//not a command')
    await until(() => rt.sent.length === 2 && !rt.busy)
    r.end()
    await r.done
    assert.deepEqual(rt.sent.map((s) => s.text), ['first line \nsecond line', '/not a command'])
  })

  test('typing during a turn steers it', async () => {
    let release!: () => void
    const gate = new Promise<void>((res) => (release = res))
    const rt = new FakeRuntime({
      dataDir: dataDir(),
      scripts: [
        async ({ emit }) => {
          emit(main({ type: 'turn_start' }))
          await gate
          emit(main({ type: 'turn_end', stopReason: 'end_turn', receipt: receipt() }))
        },
      ],
    })
    const r = startRepl(rt)
    r.type('do the thing')
    await until(() => rt.busy)
    r.type('also check the tests')
    await until(() => rt.interjected.length === 1)
    assert.match(r.out(), /↳ sent to the agent \(arrives at its next step\)/)
    release()
    await until(() => !rt.busy)
    r.end()
    await r.done
    assert.deepEqual(rt.interjected, ['also check the tests'])
    assert.equal(rt.sent.length, 1)
  })

  test('approvals take over the prompt and pass feedback back', async () => {
    let decision: ApprovalDecision | null = null
    const rt = new FakeRuntime({
      dataDir: dataDir(),
      scripts: [
        async ({ rt, emit }) => {
          emit(main({ type: 'turn_start' }))
          decision = await rt.ui!.approve({
            tool: 'shell',
            summary: 'shell git push',
            classification: { effect: 'outward', reason: 'git push sends commits to origin' },
            input: { command: 'git push' },
            agentId: 'main',
          })
          emit(main({ type: 'turn_end', stopReason: 'end_turn', receipt: receipt() }))
        },
      ],
    })
    const r = startRepl(rt)
    r.type('ship it')
    await until(() => /\[y\] allow/.test(r.out()))
    assert.match(r.out(), /\? shell git push\n {2}outward · git push sends commits to origin/)
    r.type('d')
    await until(() => /"command": "git push"/.test(r.out()))
    r.type('n not on a friday')
    await until(() => decision !== null)
    assert.deepEqual(decision, { kind: 'deny', feedback: 'not on a friday' })
    await until(() => !rt.busy)
    r.end()
    await r.done
  })

  test('ask_user questions queue behind each other', async () => {
    const answers: unknown[] = []
    const rt = new FakeRuntime({
      dataDir: dataDir(),
      scripts: [
        async ({ rt }) => {
          const q: Question = { question: 'which db?', options: [{ label: 'postgres' }, { label: 'sqlite' }] }
          const [a, b] = await Promise.all([rt.ui!.ask(q, 'main'), rt.ui!.ask({ question: 'your name?' }, 'sub-1')])
          answers.push(a, b)
        },
      ],
    })
    const r = startRepl(rt)
    r.type('go')
    await until(() => /which db\?/.test(r.out()))
    assert.doesNotMatch(r.out(), /your name\?/) // second waits its turn
    r.type('2')
    await until(() => /sub-1 › \? your name\?/.test(r.out()))
    r.type('kris')
    await until(() => answers.length === 2)
    assert.deepEqual(answers, [{ kind: 'chose', labels: ['sqlite'] }, { kind: 'wrote', text: 'kris' }])
    await until(() => !rt.busy)
    r.end()
    await r.done
  })

  test('/rewind lists checkpoints newest first, confirms, rewinds', async () => {
    const rt = new FakeRuntime({ dataDir: dataDir() })
    const now = Date.now()
    rt.checkpointList = [
      { id: 'old', label: 'session start', at: now - 3_600_000, turn: 0 },
      { id: 'new', label: 'before turn 2', at: now - 120_000, turn: 2 },
    ]
    const r = startRepl(rt)
    r.type('/rewind')
    await until(() => /pick a number/.test(r.out()))
    assert.match(r.out(), / 1 before turn 2 · turn 2 · 2m ago\n {2} 2 session start · turn 0 · 1h ago/)
    r.type('7')
    await until(() => /pick 1-2/.test(r.out()))
    r.type('2')
    await until(() => /restore the workspace files to session start/.test(r.out()))
    r.type('y')
    await until(() => rt.rewound.length === 1)
    assert.deepEqual(rt.rewound, ['old'])
    await until(() => /restored 1 file/.test(r.out()))
    r.end()
    await r.done
  })

  test('the ui denies when no repl is attached', async () => {
    const ui = new TerminalUI()
    const d = await ui.approve({ tool: 'x', summary: 'x', classification: { effect: 'process' }, input: {}, agentId: 'main' })
    assert.equal(d.kind, 'deny')
    assert.equal(await ui.ask({ question: 'q' }, 'main'), null)
  })

  test('an initial prompt is sent right away', async () => {
    const rt = new FakeRuntime({ dataDir: dataDir() })
    const r = startRepl(rt, { initialPrompt: 'fix the build' })
    await until(() => rt.sent.length === 1 && !rt.busy)
    r.end()
    await r.done
    assert.deepEqual(rt.sent, [{ text: 'fix the build' }])
    assert.match(r.out(), /› fix the build\n\nok: fix the build/)
  })
})

describe('the pulse (sign of life while the model thinks or a tool runs)', () => {
  test('silence after a turn starts shows "thinking"; a running tool shows its name; output clears it', () => {
    const s = sink({ tty: true, status: true })
    const r = new Renderer(s, color)
    const t0 = Date.now()
    r.handle({ type: 'turn_start', agentId: 'main' })
    r.tick(t0 + 300)
    assert.equal(s.statuses.length, 0, 'not before ~1s of quiet')
    r.tick(t0 + 5_000)
    assert.match(s.statuses.at(-1) ?? '', /thinking · \d+s · turn \d+s · ctrl-c interrupts/)
    r.handle({ type: 'tool_start', agentId: 'main', id: 'b1', name: 'bash', summary: '$ npm test', input: {} })
    assert.equal(s.statuses.at(-1), null, 'printing replaces the pulse')
    r.tick(Date.now() + 3_000)
    assert.match(s.statuses.at(-1) ?? '', /running \$ npm test · [23]s/)
    r.tick(Date.now() + 3_000, true)
    assert.equal(s.statuses.at(-1), null, 'an approval prompt pauses it')
    r.handle({ type: 'tool_end', agentId: 'main', id: 'b1', name: 'bash', result: { content: 'ok' }, ms: 3000 })
    r.handle({ type: 'turn_end', agentId: 'main', stopReason: 'end_turn', receipt: receipt() })
    const before = s.statuses.length
    r.tick(Date.now() + 10_000)
    assert.equal(s.statuses.length, before, 'nothing once the turn is over')
  })
})

describe('the / menu and ! shell mode', async () => {
  const { slashMenu, menuKey, shellContext } = await import('../src/ui/menu.ts')
  const plain = createTheme(false, false)

  test('/ lists every command; typing filters; paths and // are not menus', () => {
    const all = slashMenu('/', 0, plain, 100)
    assert.ok(all.items.length >= 10)
    assert.match(all.lines![0], /^▸ \/help/)
    const mo = slashMenu('/mo', 0, plain, 100)
    assert.deepEqual(mo.items.map((c) => c.name), ['model', 'mode'])
    assert.match(slashMenu('/mo', 1, plain, 100).lines![1], /^▸ \/mode/)
    assert.equal(slashMenu('/Users/kris/x.png', 0, plain, 100).lines, null)
    assert.equal(slashMenu('//literal', 0, plain, 100).lines, null)
    assert.equal(slashMenu('/zzz', 0, plain, 100).lines, null)
    assert.equal(slashMenu('hello', 0, plain, 100).lines, null)
  })

  test('after the command name it shows the arguments; while busy only safe commands show', () => {
    assert.match(slashMenu('/effort ', 0, plain, 100).lines![0], /\/effort <low\|medium\|high\|xhigh\|max>/)
    assert.ok(!slashMenu('/', 0, plain, 100, { busy: true }).items.some((c) => c.name === 'undo'))
  })

  test('keys: arrows move, esc hides, tab completes, enter runs or completes when an argument is needed', () => {
    const items = slashMenu('/', 0, plain, 100).items
    assert.deepEqual(menuKey('\x1b[B', items, 0), { kind: 'move', by: 1 })
    assert.deepEqual(menuKey('\x1b[A', items, 0), { kind: 'move', by: -1 })
    assert.deepEqual(menuKey('\x1b', items, 0), { kind: 'hide' })
    const help = items.findIndex((c) => c.name === 'help')
    const effort = items.findIndex((c) => c.name === 'effort')
    assert.deepEqual(menuKey('\r', items, help), { kind: 'replace', with: '\x15/help\r' })
    assert.deepEqual(menuKey('\r', items, effort), { kind: 'replace', with: '\x15/effort ' })
    assert.deepEqual(menuKey('\t', items, effort), { kind: 'replace', with: '\x15/effort ' })
    assert.equal(menuKey('a', items, 0), null, 'typing passes through')
    assert.equal(menuKey('\x1b[B', [], 0), null, 'no menu: arrows are history again')
  })

  test('! hint, and shell output becomes capped, cleaned context', () => {
    assert.match(slashMenu('!git status', 0, plain, 100, { root: '~/proj' }).lines![0], /runs this in your shell \(in ~\/proj\)/)
    const ctx = shellContext('ls', '\x1b[31mred\x1b[0m\nprogress 10%\rprogress 100%\n', 0, 1234)
    assert.match(ctx, /^<user_shell command="ls" status="exit 0 · 1.2s">\nred\nprogress 100%\n<\/user_shell>/)
    const big = shellContext('yes', 'y\n'.repeat(20_000), null, 50)
    assert.match(big, /status="killed/)
    assert.match(big, /chars omitted/)
    assert.ok(big.length < 9_000)
  })
})

describe('clipboard helpers', async () => {
  const { codeBlocks } = await import('../src/ui/clipboard.ts')
  test('code blocks come out in order, without fences', () => {
    const md = 'intro\n```ts\nconst a = 1\n```\nmid\n~~~\nplain\n~~~\n````md\n```inner```\n````\n'
    assert.deepEqual(codeBlocks(md), ['const a = 1', 'plain', '```inner```'])
    assert.deepEqual(codeBlocks('no code here'), [])
  })
})
