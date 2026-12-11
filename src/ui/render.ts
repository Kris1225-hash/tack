// agent events -> terminal text. pure enough to test: it only ever calls sink.write()
// (and sink.status() for the transient line, when the sink has one). it never moves the
// cursor except for the \r of a transient line on sinks without status().
//
// layout, top to bottom, per turn:
//   ∴ progress notes (thinking, collapsed to one dim line per block)
//   ● tool summary  ✓ hint            <- one line per call, result appended in place
//       diff / last lines of output
//   assistant text, streamed with light markdown
//   receipt: files, commands, $ · tokens · time
import type { AgentEvent, PlanItem, TurnReceipt } from '../types.ts'
import { fmtBytes, formatPlan, formatReceipt, formatStatusLine, toolHint } from './format.ts'
import { StreamingMarkdown, renderMarkdown } from './markdown.ts'
import { GLYPH, stripAnsi, truncate, visibleWidth, type Theme } from './theme.ts'

export interface RenderSink {
  write(s: string): void
  readonly isTTY?: boolean
  readonly columns?: number
  /** optional: show (or clear, with null) a one-line transient status outside the content */
  status?(line: string | null): void
}

export interface RendererOptions {
  /** stream the main agent's text (default true) */
  text?: boolean
  /** show thinking / progress notes (default true) */
  thinking?: boolean
  /** 'full' = files + commands + status line, 'status' = just the status line, 'none' (default 'full') */
  receipt?: 'full' | 'status' | 'none'
  /** diffs and output tails under tool lines (default true) */
  bodies?: boolean
  /** render everything in chrome colors (headless stderr) */
  subdued?: boolean
}

/** the kinds of things we print. spaced kinds get a blank line around them; tight ones stack */
export type BlockKind = 'text' | 'thinking' | 'tool' | 'notice' | 'plan' | 'message' | 'receipt' | 'info' | 'question' | 'echo'
const SPACED = new Set<BlockKind>(['text', 'plan', 'message', 'receipt', 'info', 'question'])

/** thinking summaries can be long; one collapsed line is plenty */
const THINKING_CAP = 600

export class Renderer {
  readonly #sink: RenderSink
  readonly #t: Theme
  readonly #o: Required<RendererOptions>
  /** trailing newlines in what we've written: 0 = mid-line, 1 = line start, 2 = after a blank line */
  #trail = 2
  #last: BlockKind | null = null
  #needGap = false
  #md: StreamingMarkdown | null = null
  #think: { len: number } | null = null
  #openTool: string | null = null
  #tools = new Map<string, { summary: string; name: string; agentId: string; width: number }>()
  #fallbackStatus = false
  #ctx: { tokens: number; window: number } | null = null

  constructor(sink: RenderSink, theme: Theme, opts: RendererOptions = {}) {
    this.#sink = sink
    this.#t = theme
    this.#o = { text: true, thinking: true, receipt: 'full', bodies: true, subdued: false, ...opts }
  }

  get width(): number {
    return Math.max(20, this.#sink.columns ?? 100)
  }

  /** latest context use reported by the main agent */
  get context(): { tokens: number; window: number } | null {
    return this.#ctx
  }

  // ---------------------------------------------------------------- the pulse
  // opus thinks silently (display "updates" hides reasoning), and some tools run for minutes.
  // without a sign of life the screen looks dead, so tick() fills silences with a live status

  #busySince: number | null = null
  #lastEvent = 0
  /** a tool call being written right now (its input streams or arrives in one burst at the end) */
  #composing: { name: string; agentId: string; since: number; bytes: number } | null = null
  #pulseShown = false
  #running = new Map<string, { name: string; summary: string; since: number }>()
  /** subagents: their tool calls don't print (they flooded the screen); they're counted here for the status line */
  #subs = new Map<string, { tools: number; active: boolean }>()

  /** call every ~250ms. paused: an approval or question owns the prompt */
  tick(now = Date.now(), paused = false): void {
    if ((this.#busySince === null && !this.#composing) || paused) {
      if (this.#pulseShown) {
        this.#pulseShown = false
        this.#status(null)
      }
      return
    }
    if (now - this.#lastEvent < 900 && !this.#pulseShown && !this.#composing) return
    const frames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']
    const frame = frames[Math.floor(now / 100) % frames.length]
    const t = this.#t
    let line: string
    const tools = [...this.#running.values()]
    const subs = [...this.#subs.entries()].filter(([, x]) => x.active)
    const subPart = subs.length ? ' · ' + subs.map(([id, x]) => `${id} ${x.tools} tool${x.tools === 1 ? '' : 's'}`).join(', ') + ' · /subagents to look in' : ''
    if (this.#composing) {
      const c = this.#composing
      line = this.#prefix(c.agentId) + `${t.accent(frame)} ${t.dim(`${verb(c.name)}…${c.bytes ? ` ${fmtBytes(c.bytes)}` : ''} · ${fmtSecs(now - c.since)}`)}`
    } else if (tools.length) {
      const oldest = tools.reduce((a, b) => (a.since < b.since ? a : b))
      const allDelegates = subs.length > 0 && tools.every((x) => x.name === 'delegate')
      const what = allDelegates
        ? `${subs.length} subagent${subs.length === 1 ? '' : 's'}`
        : tools.length === 1
          ? truncate(oldest.summary, Math.max(20, this.width - 40 - subPart.length))
          : `${tools.length} tools (${[...new Set(tools.map((x) => x.name))].join(', ')})`
      line = `${t.accent(frame)} ${t.dim(truncate(`running ${what} · ${fmtSecs(now - oldest.since)}${subPart}`, this.width - 3))}`
    } else {
      line = `${t.accent(frame)} ${t.dim(`thinking · ${fmtSecs(now - this.#lastEvent)}`)}${t.dim(` · turn ${fmtSecs(now - (this.#busySince ?? now))} · ctrl-c interrupts`)}`
    }
    this.#pulseShown = true
    this.#status(line)
  }

  handle(ev: AgentEvent): void {
    const main = ev.agentId === 'main'
    // a subagent's routine progress only feeds the status line; what it found comes back
    // through the delegate result, and /subagents shows the details
    if (!main && (['tool_start', 'tool_end', 'tool_input', 'server_tool', 'block_end', 'text', 'thinking', 'usage', 'turn_start', 'turn_end'].includes(ev.type) || (ev.type === 'review' && ev.decision === 'allow') || (ev.type === 'notice' && ev.level === 'info'))) {
      const x = this.#subs.get(ev.agentId) ?? { tools: 0, active: false }
      if (ev.type === 'tool_start' || ev.type === 'turn_start') x.active = true
      if (ev.type === 'tool_end') x.tools++
      if (ev.type === 'turn_end') x.active = false
      this.#subs.set(ev.agentId, x)
      if (ev.type !== 'usage') this.#lastEvent = Date.now()
      return
    }
    if (ev.type !== 'usage') this.#lastEvent = Date.now()
    if (main && ev.type === 'turn_start') this.#busySince = Date.now()
    if (main && ev.type === 'turn_end') {
      this.#busySince = null
      this.#running.clear()
      this.#subs.clear()
    }
    if (ev.type === 'tool_start') this.#running.set(ev.id, { name: ev.name, summary: ev.summary || ev.name, since: Date.now() })
    if (ev.type === 'tool_end') this.#running.delete(ev.id)
    if (ev.type === 'tool_input') {
      const c = this.#composing
      this.#composing = c && c.name === ev.name && c.agentId === ev.agentId ? { ...c, bytes: ev.bytes } : { name: ev.name, agentId: ev.agentId, since: Date.now(), bytes: ev.bytes }
    } else if (ev.type === 'tool_start' || ev.type === 'turn_end' || ev.type === 'text') {
      this.#composing = null
    }
    // anything that prints replaces the pulse
    if (this.#pulseShown && ev.type !== 'usage' && ev.type !== 'tool_input') {
      this.#pulseShown = false
      this.#status(null)
    }
    switch (ev.type) {
      case 'turn_start':
        if (main) {
          this.#needGap = true
          this.#tools.clear()
        }
        return
      case 'text':
        if (main && this.#o.text) this.#text(ev.delta)
        return
      case 'thinking':
        if (main && this.#o.thinking) this.#thinking(ev.delta)
        return
      case 'block_end':
        if (main) this.#endBlocks()
        return
      case 'tool_input':
        this.tick(Date.now())
        return
      case 'tool_start':
        return this.#toolStart(ev)
      case 'tool_end':
        return this.#toolEnd(ev)
      case 'server_tool':
        this.#begin('tool')
        this.#line(this.#prefix(ev.agentId) + this.#t.dim(GLYPH.server) + ' ' + this.#t.muted(truncate(ev.summary, this.width - 4)))
        return
      case 'usage':
        if (main) this.#ctx = { tokens: ev.contextTokens, window: ev.contextWindow }
        return
      case 'notice':
        return this.#notice(ev.agentId, ev.level, ev.text)
      case 'plan':
        if (main) this.plan(ev.items)
        return
      case 'message_to_user':
        return this.#message(ev.agentId, ev.text)
      case 'review': {
        this.#begin('notice')
        const t = this.#t
        const mark = ev.decision === 'allow' ? t.green('✓') : ev.decision === 'deny' ? t.red('✗') : t.yellow('?')
        const verdict = ev.decision === 'allow' ? 'approved' : ev.decision === 'deny' ? 'blocked' : "couldn't decide"
        const who = ev.model.replace(/^claude-/, '')
        this.#line(this.#prefix(ev.agentId) + `  ${mark} ${t.dim(`${who} ${verdict}`)} ${t.muted(truncate(ev.summary, Math.max(20, this.width - 30)))} ${t.dim(`· ${(ev.ms / 1000).toFixed(1)}s`)}`)
        if (ev.decision !== 'allow' || ev.risk !== 'low') this.#line(this.#prefix(ev.agentId) + '    ' + t.dim(truncate(ev.reason, Math.max(20, this.width * 3))))
        return
      }
      case 'compacted':
        this.#begin('notice')
        this.#line(this.#prefix(ev.agentId) + this.#t.dim('⟲ context compacted · older turns were summarized to make room'))
        return
      case 'turn_end':
        if (main) this.#turnEnd(ev.stopReason, ev.receipt)
        return
    }
  }

  // ---------------------------------------------------------------- helpers for the repl

  /** print lines as their own block */
  print(text: string | string[], kind: BlockKind = 'info'): void {
    const lines = Array.isArray(text) ? text : text.split('\n')
    this.#begin(kind)
    for (const l of lines) this.#line(l)
  }

  /** a dim one-liner that stacks tightly (acks, hints) */
  note(text: string): void {
    this.print(this.#t.dim(text), 'notice')
  }

  plan(items: PlanItem[]): void {
    this.print(formatPlan(items, this.#t, { width: this.width }), 'plan')
  }

  /** make sure the next thing printed starts after a blank line */
  gap(): void {
    this.#closeLine()
    while (this.#trail < 2) this.#write('\n')
  }

  /** end any open line (before handing the terminal to something else) */
  finish(): void {
    this.#status(null)
    this.#endBlocks()
    this.#closeLine()
  }

  /**
   * something outside the renderer (the user's echoed input) broke the current line and
   * left the cursor at the start of a fresh one
   */
  lineBroken(kind: BlockKind = 'echo'): void {
    this.#trail = 1
    this.#openTool = null
    this.#last = kind
  }

  // ---------------------------------------------------------------- events

  #text(delta: string): void {
    if (!this.#md) {
      this.#begin('text')
      this.#md = new StreamingMarkdown(this.#t, { width: this.width })
    } else if (this.#last !== 'text') {
      // something else printed in the middle of this block; carry on right below it
      this.#closeLine()
      this.#last = 'text'
      this.#md.resetColumn()
    }
    this.#write(this.#md.push(delta))
  }

  #thinking(delta: string): void {
    let piece = delta.replace(/\s+/g, ' ')
    if (!this.#think || this.#last !== 'thinking' || this.#trail !== 0) {
      const fresh = !this.#think
      this.#begin('thinking')
      this.#think = fresh ? { len: 0 } : this.#think
      this.#write(this.#t.dim(GLYPH.think) + ' ')
      piece = piece.trimStart()
    }
    const th = this.#think!
    if (th.len >= THINKING_CAP || !piece) return
    let out = piece.slice(0, THINKING_CAP - th.len)
    th.len += out.length
    if (th.len >= THINKING_CAP) out = out.trimEnd() + '…'
    this.#write(this.#t.paint(out, { fg: 'dim', italic: true }))
  }

  /** a content block ended (main agent): flush the markdown, close the thinking line */
  #endBlocks(): void {
    if (this.#md) {
      const rest = this.#md.end()
      this.#md = null
      if (rest) {
        if (this.#last !== 'text') {
          this.#closeLine()
          this.#last = 'text'
        }
        this.#write(rest)
      }
      if (this.#last === 'text') this.#closeLine()
    }
    if (this.#think) {
      this.#think = null
      if (this.#last === 'thinking') this.#closeLine()
    }
  }

  #toolStart(ev: Extract<AgentEvent, { type: 'tool_start' }>): void {
    this.#status(null)
    this.#begin('tool')
    const prefix = this.#prefix(ev.agentId)
    const dot = ev.agentId === 'main' && !this.#o.subdued ? this.#t.accent(GLYPH.tool) : this.#t.dim(GLYPH.tool)
    // leave room on the line for the result hint
    const room = this.width - visibleWidth(prefix) - 2 - 18
    const summary = truncate(oneLine(ev.summary || ev.name), Math.max(16, room))
    const line = prefix + dot + ' ' + (this.#o.subdued ? this.#t.muted(summary) : summary)
    this.#tools.set(ev.id, { summary: ev.summary || ev.name, name: ev.name, agentId: ev.agentId, width: visibleWidth(line) })
    this.#write(line)
    this.#openTool = ev.id
  }

  #toolEnd(ev: Extract<AgentEvent, { type: 'tool_end' }>): void {
    const info = this.#tools.get(ev.id) ?? { summary: ev.name, name: ev.name, agentId: ev.agentId, width: 0 }
    this.#tools.delete(ev.id)
    if (this.#openTool === ev.id && this.#trail === 0 && this.#last === 'tool') {
      const hint = toolHint(ev, this.#t, this.width, this.width - info.width - 5)
      this.#write('  ' + hint.glyph + ' ' + hint.text + '\n')
      this.#body(ev.agentId, hint.body)
    } else {
      this.#begin('tool')
      const prefix = this.#prefix(ev.agentId)
      const summary = truncate(oneLine(info.summary), Math.max(16, Math.floor((this.width - visibleWidth(prefix)) / 2)))
      const hint = toolHint(ev, this.#t, this.width, this.width - visibleWidth(prefix) - summary.length - 6)
      this.#line(prefix + hint.glyph + ' ' + this.#t.dim(summary) + this.#t.dim(' · ') + hint.text)
      this.#body(ev.agentId, hint.body)
    }
    this.#openTool = null
  }

  #body(agentId: string, lines: string[]): void {
    if (this.#o.bodies && agentId === 'main') for (const l of lines) this.#line(l)
  }

  #notice(agentId: string, level: 'info' | 'warn' | 'error', text: string): void {
    const t = this.#t
    this.#begin('notice')
    const [first, ...rest] = text.replace(/\s+$/, '').split('\n')
    const head = level === 'error' ? t.red(`${GLYPH.fail} ${first}`) : level === 'warn' ? t.yellow(`! ${first}`) : t.muted(`· ${first}`)
    const prefix = this.#prefix(agentId)
    this.#line(prefix + head)
    const pad = ' '.repeat(stripAnsi(prefix).length + 2)
    for (const l of rest) this.#line(pad + (level === 'info' ? t.muted(l) : l))
  }

  #message(agentId: string, text: string): void {
    const t = this.#t
    this.#begin('message')
    const who = agentId === 'main' ? 'for you' : `for you, from ${agentId}`
    this.#line(t.accent('┌─') + ' ' + t.bold(who))
    const body = renderMarkdown(text.replace(/\s+$/, ''), t, { width: this.width - 2 })
    for (const l of body.split('\n')) this.#line(t.accent('│') + ' ' + l)
    this.#line(t.accent('└─'))
  }

  #turnEnd(stopReason: string, receipt: TurnReceipt): void {
    this.#status(null)
    this.#endBlocks()
    if (this.#o.receipt === 'none') {
      this.#closeLine()
      return
    }
    const lines =
      this.#o.receipt === 'status'
        ? ['  ' + formatStatusLine(receipt, this.#t, { context: this.#ctx, stopReason })]
        : formatReceipt(receipt, this.#t, { width: this.width, stopReason, context: this.#ctx })
    this.print(lines, 'receipt')
  }

  // ---------------------------------------------------------------- low level

  #prefix(agentId: string): string {
    if (agentId === 'main') return ''
    const depth = agentId.split('/').length
    return '  '.repeat(depth) + this.#t.dim(`${agentId} ›`) + ' '
  }

  /** start a block of `kind`: break the open line, then space it from what came before */
  #begin(kind: BlockKind): void {
    this.#closeLine()
    // output answering something the user just typed sits right under it
    const spaced = (SPACED.has(kind) && this.#last !== 'echo') || (this.#last !== null && SPACED.has(this.#last))
    if (this.#last !== null && (spaced || this.#needGap)) while (this.#trail < 2) this.#write('\n')
    this.#needGap = false
    this.#last = kind
  }

  #closeLine(): void {
    if (this.#trail === 0) this.#write('\n')
    this.#openTool = null
  }

  #line(s: string): void {
    this.#write(s + '\n')
  }

  #write(s: string): void {
    if (!s) return
    this.#clearFallbackStatus()
    this.#sink.write(s)
    const plain = stripAnsi(s)
    const m = /\n*$/.exec(plain)![0].length
    if (m === plain.length) this.#trail += m
    else this.#trail = m
  }

  /** the transient line: the sink's own if it has one, else \r-redrawn in place on a tty */
  #status(line: string | null): void {
    // a transient line must never wrap, or it can't be erased in place
    if (line !== null && stripAnsi(line).length > this.width - 1) line = this.#t.dim(truncate(stripAnsi(line), this.width - 1))
    if (this.#sink.status) {
      this.#sink.status(line)
      return
    }
    if (!this.#sink.isTTY) return
    if (line === null) {
      this.#clearFallbackStatus()
      return
    }
    if (this.#trail === 0) this.#write('\n')
    this.#sink.write('\r\x1b[2K' + line)
    this.#fallbackStatus = true
  }

  #clearFallbackStatus(): void {
    if (!this.#fallbackStatus) return
    this.#fallbackStatus = false
    this.#sink.write('\r\x1b[2K')
  }
}

export function fmtSecs(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`
}

function verb(tool: string): string {
  if (tool === 'write') return 'writing'
  if (tool === 'edit') return 'editing'
  return tool
}

function oneLine(s: string): string {
  return s.replace(/\s*\n\s*/g, ' ⏎ ')
}
