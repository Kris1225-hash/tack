// the interactive repl. scrollback-native: no alternate screen, no full redraws. the
// conversation is printed once, top to bottom; only the prompt (and a one-line transient
// status above it) is "live", and it's erased and redrawn around each burst of output
// inside a synchronized-output frame so nothing flickers.
//
// one input owner: readline. the main prompt sends messages (or steers a running turn);
// approvals, ask_user questions and /rewind pickers queue up and take the prompt over one
// at a time, then hand it back.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import readline from 'node:readline'
import { Transform, type TransformCallback } from 'node:stream'
import type { ApprovalDecision, ApprovalRequest, CheckpointInfo, Effort, PermissionMode, Question, RuntimeHandle, SubagentInfo, TackConfig, UIBridge } from '../types.ts'
import {
  EFFORT_LEVELS,
  MODE_HELP,
  PERMISSION_MODES,
  completeSlash,
  helpLines,
  parsePathArgs,
  parseSlash,
  resolveImagePath,
  suggestCommand,
  type ParsedSlash,
} from './commands.ts'
import { fmtAgo, fmtCost, formatFileChanges, formatRestore, formatStats, homePath } from './format.ts'
import { formatApproval, formatDetails, formatQuestion, parseApprovalAnswer, parseAskAnswer, parseConfirmAnswer } from './prompts.ts'
import { Renderer, fmtSecs, type RenderSink } from './render.ts'
import { menuKey, shellContext, slashMenu } from './menu.ts'
import { clipboardImage, codeBlocks, copyText } from './clipboard.ts'
import type { SlashCommand } from './commands.ts'
import { spawn, type ChildProcess } from 'node:child_process'
import { GLYPH, charWidth, makeTheme, stripAnsi, truncate, type Theme } from './theme.ts'

type AskResult = Awaited<ReturnType<UIBridge['ask']>>

/** what TerminalUI forwards approvals and questions to (the running repl) */
export interface QuestionHost {
  approve(req: ApprovalRequest): Promise<ApprovalDecision>
  ask(q: Question, agentId: string): Promise<AskResult>
}

export class TerminalUI implements UIBridge {
  readonly interactive = true
  #host: QuestionHost | null = null

  attach(host: QuestionHost): void {
    this.#host = host
  }

  detach(): void {
    this.#host = null
  }

  approve(req: ApprovalRequest): Promise<ApprovalDecision> {
    if (!this.#host) return Promise.resolve({ kind: 'deny', feedback: 'no terminal is attached to ask the user, so this was not approved.' })
    return this.#host.approve(req)
  }

  ask(q: Question, agentId: string): Promise<AskResult> {
    if (!this.#host) return Promise.resolve(null)
    return this.#host.ask(q, agentId)
  }
}

// ---------------------------------------------------------------- the screen

/** the bits of a readline interface the screen needs (a fake in tests) */
export interface PromptLine {
  getCursorPos(): { rows: number; cols: number }
  prompt(preserveCursor?: boolean): void
  setPrompt(prompt: string): void
}

export interface TermOut {
  write(s: string): unknown
  columns?: number
  isTTY?: boolean
}

const SYNC_ON = '\x1b[?2026h'
const SYNC_OFF = '\x1b[?2026l'

/**
 * owns stdout. content is append-only; the footer (status line + readline's prompt) sits
 * below it and is erased/redrawn around each flush. writes are coalesced per frame.
 */
export class Screen implements RenderSink {
  readonly isTTY: boolean
  readonly #out: TermOut
  #rl: PromptLine | null = null
  #pending = ''
  #status: string | null = null
  /** the live `/` menu (or `!` hint), drawn between the status line and the prompt */
  #menu: string[] | null = null
  #menuDrawn = 0
  /** should the footer be on screen */
  #footer = false
  /** is it on screen right now */
  #drawn = false
  #statusDrawn = false
  /** content cursor column, counted in cells since the last newline (not wrapped) */
  #col = 0
  #timer: ReturnType<typeof setTimeout> | null = null
  readonly #frameMs: number

  constructor(out: TermOut, opts: { tty: boolean; frameMs?: number }) {
    this.#out = out
    this.isTTY = opts.tty
    this.#frameMs = opts.frameMs ?? 16
  }

  get columns(): number {
    return this.#out.columns || 100
  }

  attach(rl: PromptLine | null): void {
    if (rl === null && this.#drawn) {
      this.#drawn = false
      this.#statusDrawn = false
      this.#menuDrawn = 0
    }
    this.#rl = rl
  }

  write(s: string): void {
    if (!s) return
    if (!this.isTTY) {
      this.#out.write(s)
      return
    }
    this.#pending += s
    this.#schedule()
  }

  status(line: string | null): void {
    if (!this.isTTY || line === this.#status) return
    this.#status = line
    this.#schedule()
  }

  menu(lines: string[] | null): void {
    if (!this.isTTY) return
    const same = lines === this.#menu || (lines && this.#menu && lines.length === this.#menu.length && lines.every((l, i) => l === this.#menu![i]))
    if (same) return
    this.#menu = lines && lines.length ? lines : null
    this.flush()
  }

  bell(): void {
    if (this.isTTY) this.#out.write('\x07')
  }

  /** show or hide the prompt */
  footer(on: boolean): void {
    this.#footer = on
    if (this.isTTY) this.flush()
  }

  setPrompt(prompt: string): void {
    if (!this.#rl) return
    if (!this.isTTY) {
      this.#rl.setPrompt(prompt)
      return
    }
    // erase with the old prompt's geometry before readline learns the new one
    const pre = this.#erase()
    this.#rl.setPrompt(prompt)
    this.flush(pre)
  }

  /** readline just printed prompt + line + newline (enter): that's content now */
  committed(): void {
    this.#drawn = false
    this.#statusDrawn = false
    this.#menuDrawn = 0
    this.#col = 0
  }

  /**
   * enter is about to commit the prompt line to the scrollback: get everything buffered on
   * screen first (so it lands above the echo), without the transient line
   */
  beforeCommit(): void {
    if (!this.isTTY || (!this.#pending && !this.#statusDrawn && !this.#menuDrawn)) return
    const keep = this.#status
    this.#status = null
    this.#menu = null
    this.flush()
    this.#status = keep
  }

  /** a content column > 0 means the content ends mid-line */
  get atLineStart(): boolean {
    return this.#col === 0
  }

  flush(pre = ''): void {
    if (this.#timer) {
      clearTimeout(this.#timer)
      this.#timer = null
    }
    if (!this.isTTY) return
    let s = SYNC_ON + pre + this.#erase()
    if (this.#pending) {
      s += this.#pending
      this.#track(this.#pending)
      this.#pending = ''
    }
    s += '\x1b[0m'
    const draw = this.#footer && this.#rl !== null
    if (draw) {
      if (this.#col > 0) s += '\r\n'
      if (this.#status) {
        // never let it wrap: the erase math counts it as exactly one row
        const plain = stripAnsi(this.#status)
        s += plain.length > this.columns - 1 ? truncate(plain, this.columns - 1) : this.#status
        s += '\x1b[0m\r\n'
        this.#statusDrawn = true
      } else this.#statusDrawn = false
      this.#menuDrawn = 0
      for (const line of this.#menu ?? []) {
        const plain = stripAnsi(line)
        s += (plain.length > this.columns - 1 ? truncate(plain, this.columns - 1) : line) + '\x1b[0m\r\n'
        this.#menuDrawn++
      }
    }
    this.#out.write(s)
    if (draw) {
      // readline would first move up by its remembered row; we already put the cursor
      // at a clean row, so make it start from here
      ;(this.#rl as unknown as { prevRows: number }).prevRows = 0
      this.#rl!.prompt(true)
      this.#drawn = true
    }
    this.#out.write(SYNC_OFF)
  }

  #schedule(): void {
    if (!this.#timer) this.#timer = setTimeout(() => this.flush(), this.#frameMs)
  }

  /** escape sequence that takes the footer off the screen and puts the cursor back at the content's end */
  #erase(): string {
    if (!this.#drawn || !this.#rl) return ''
    this.#drawn = false
    const rows = this.#rl.getCursorPos().rows + (this.#statusDrawn ? 1 : 0) + this.#menuDrawn
    this.#statusDrawn = false
    this.#menuDrawn = 0
    let s = '\r' + (rows > 0 ? `\x1b[${rows}A` : '')
    const c = this.#col % this.columns
    // content ended mid-row: go back up to where it stopped. (if it ended exactly at the
    // right edge, the footer's first row is where the next character goes anyway)
    if (c !== 0) s += `\x1b[1A\x1b[${c + 1}G`
    return s + '\x1b[J'
  }

  #track(s: string): void {
    for (const ch of stripAnsi(s)) {
      if (ch === '\n' || ch === '\r') this.#col = 0
      else if (ch === '\t') this.#col = (Math.floor(this.#col / 8) + 1) * 8
      else this.#col += charWidth(ch.codePointAt(0)!)
    }
  }
}

// ---------------------------------------------------------------- input filter

const PASTE_START = '\x1b[200~'
const PASTE_END = '\x1b[201~'
/** a pasted newline, shown in the prompt and turned back into \n on submit */
export const PASTE_NL = '⏎'

interface FilterHooks {
  /** a chunk with enter in it is about to reach readline */
  enter(): void
  /** a bracketed paste arrived; return what readline should see instead */
  paste(text: string): string
  /** swallow a lone ctrl-d? */
  ctrlD(): boolean
  /** a keystroke about to reach readline: return a replacement ('' swallows it), or null to pass it on */
  key?(seq: string): string | null
  /** readline has seen the latest input */
  after?(): void
}

/**
 * sits between stdin and readline: turns bracketed pastes into one line (so a multi-line
 * paste is one message, not one per line) and keeps ctrl-d from closing the prompt while
 * a turn runs
 */
class InputFilter extends Transform {
  readonly isTTY = true
  readonly #src: { setRawMode?: (mode: boolean) => unknown }
  readonly #hooks: FilterHooks
  #paste: string | null = null

  constructor(src: { setRawMode?: (mode: boolean) => unknown }, hooks: FilterHooks) {
    super({ decodeStrings: false })
    this.#src = src
    this.#hooks = hooks
  }

  /** readline toggles raw mode on its input; pass that through to the real tty */
  setRawMode(mode: boolean): this {
    this.#src.setRawMode?.(mode)
    return this
  }

  override _transform(chunk: Buffer | string, _enc: BufferEncoding, cb: TransformCallback): void {
    let s = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    let out = ''
    while (s) {
      if (this.#paste !== null) {
        const end = s.indexOf(PASTE_END)
        if (end === -1) {
          this.#paste += s
          break
        }
        this.#paste += s.slice(0, end)
        s = s.slice(end + PASTE_END.length)
        out += this.#hooks.paste(this.#paste)
        this.#paste = null
        continue
      }
      const start = s.indexOf(PASTE_START)
      let head = start === -1 ? s : s.slice(0, start)
      const swap = head ? this.#hooks.key?.(head) : null
      if (swap !== null && swap !== undefined) head = swap
      if (head === '\x04' && this.#hooks.ctrlD()) {
        // swallowed
      } else if (head) {
        if (/[\r\n]/.test(head)) {
          if (out) {
            this.push(out)
            out = ''
          }
          this.#hooks.enter()
        }
        out += head
      }
      if (start === -1) break
      s = s.slice(start + PASTE_START.length)
      this.#paste = ''
    }
    if (out) this.push(out)
    cb()
    if (this.#hooks.after) setImmediate(() => this.#hooks.after!())
  }
}

// ---------------------------------------------------------------- the repl

export interface ReplOptions {
  initialPrompt?: string
  resumed?: boolean
  /** /new: close this session and start a fresh one in the same workspace with these settings */
  newSession?: (carry: Partial<TackConfig>) => Promise<RuntimeHandle>
  /** injected for tests: line-mode streams (no tty) */
  io?: { input: NodeJS.ReadableStream; output: TermOut }
}

export async function runRepl(rt: RuntimeHandle, ui: TerminalUI, opts: ReplOptions): Promise<void> {
  const repl = new Repl(rt, ui, opts)
  await repl.run()
}

interface Pending {
  header: string[]
  prompt: string
  bell: boolean
  /** handle a submitted line; true when it answered the question */
  answer(line: string): boolean
  cancel(): void
}

type Parse<T> = (line: string) => { done: true; value: T } | { done: false; say?: string[] }
type InStream = NodeJS.ReadableStream & { isTTY?: boolean; setRawMode?: (mode: boolean) => unknown }

class Repl implements QuestionHost {
  #rt: RuntimeHandle
  /** /new is swapping sessions: input waits */
  #switching = false
  #resumed: boolean
  readonly #ui: TerminalUI
  readonly #opts: ReplOptions
  readonly #tty: boolean
  readonly #input: InStream
  readonly #output: TermOut
  readonly #t: Theme
  readonly #screen: Screen
  readonly #r: Renderer
  readonly #historyFile: string
  #rl!: readline.Interface
  #filter: InputFilter | null = null
  #busy = false
  #queue: string[] = []
  #images: string[] = []
  #cont: string[] = []
  #lastSigint = 0
  #questions: Pending[] = []
  #active: Pending | null = null
  #pastes = new Map<string, string>()
  #pasteCount = 0
  #closing = false
  #finished = false
  #rlClosed = false
  #done: () => void = () => {}
  #unsub: () => void = () => {}
  #pulse: ReturnType<typeof setInterval> | null = null
  readonly #onSigint = () => this.#sigint()
  // the live `/` menu
  #menuItems: SlashCommand[] = []
  #menuSel = 0
  #menuFor = ''
  #menuHiddenFor: string | null = null
  // a running `!` command
  #shellProc: ChildProcess | null = null

  constructor(rt: RuntimeHandle, ui: TerminalUI, opts: ReplOptions) {
    this.#rt = rt
    this.#ui = ui
    this.#opts = opts
    this.#resumed = !!opts.resumed
    const input = (opts.io?.input ?? process.stdin) as InStream
    const output = opts.io?.output ?? process.stdout
    this.#input = input
    this.#output = output
    this.#tty = !opts.io && !!process.stdin.isTTY && !!process.stdout.isTTY
    this.#t = makeTheme(this.#tty ? (output as { isTTY?: boolean }) : { isTTY: false })
    this.#screen = new Screen(output, { tty: this.#tty })
    this.#r = new Renderer(this.#screen, this.#t)
    this.#historyFile = join(rt.config.dataDir, 'history')
  }

  run(): Promise<void> {
    return new Promise<void>((resolve) => {
      this.#done = resolve
      this.#unsub = this.#rt.on((ev) => this.#r.handle(ev))
      // the pulse: a live "thinking · 12s" / "running bash · 40s" line whenever things go quiet
      if (this.#tty) {
        this.#pulse = setInterval(() => this.#r.tick(Date.now(), this.#active !== null), 250)
        this.#pulse.unref?.()
      }
      this.#banner()
      this.#setupInput()
      this.#ui.attach(this)
      this.#r.gap()
      this.#screen.footer(true)
      if (this.#opts.initialPrompt?.trim()) {
        this.#r.print(this.#t.accent(GLYPH.prompt) + ' ' + this.#opts.initialPrompt.trim(), 'echo')
        void this.#submit(this.#opts.initialPrompt.trim())
      }
    })
  }

  // ---------------------------------------------------------------- setup

  #banner(): void {
    const t = this.#t
    const s = this.#rt.stats()
    const sep = t.dim(' · ')
    const lines = [
      t.paint('tack', { fg: 'accent', bold: true }) + sep + s.model + (s.speed === 'fast' ? ' ⚡' : '') + sep + `effort ${s.effort}` + sep + `mode ${s.permissionMode}`,
      (this.#resumed ? t.accent('resumed ') : '') + t.dim(`${homePath(this.#rt.root)} · session ${this.#rt.sessionId}`),
      t.dim('/help for commands · ctrl-c interrupts'),
    ]
    this.#r.print(lines, 'info')
  }

  #setupInput(): void {
    let input: NodeJS.ReadableStream = this.#input
    if (this.#tty) {
      const filter = new InputFilter(process.stdin, {
        enter: () => this.#screen.beforeCommit(),
        paste: (text) => this.#onPaste(text),
        ctrlD: () => this.#busy || this.#active !== null || this.#cont.length > 0,
        // ctrl+v pastes an image from the clipboard (text pastes come through the terminal's own paste)
        key: (seq) => (seq === '\x16' ? (this.#pasteImage(), '') : this.#menuKey(seq)),
        after: () => this.#updateMenu(),
      })
      process.stdin.setEncoding('utf8')
      process.stdin.pipe(filter)
      this.#filter = filter
      input = filter
      this.#output.write('\x1b[?2004h') // bracketed paste on
    }
    const rl = readline.createInterface({
      input: input as NodeJS.ReadableStream,
      output: this.#output as NodeJS.WritableStream,
      terminal: this.#tty,
      prompt: this.#mainPrompt(),
      history: this.#tty ? this.#loadHistory() : [],
      historySize: 1000,
      removeHistoryDuplicates: true,
      tabSize: 4,
      crlfDelay: Infinity,
      ...(this.#tty ? { completer: (line: string) => completeSlash(line) } : {}),
    })
    this.#rl = rl
    this.#screen.attach(rl)
    rl.on('line', (line) => this.#onLine(line))
    rl.on('SIGINT', this.#onSigint)
    rl.on('close', () => {
      this.#rlClosed = true
      // take the prompt down now: readline can't draw it again once it's closed
      this.#screen.footer(false)
      this.#exit()
    })
    process.on('SIGINT', this.#onSigint)
  }

  // ---------------------------------------------------------------- prompts

  #mainPrompt(): string {
    const t = this.#t
    if (this.#cont.length) return t.dim('… ')
    return this.#busy ? t.dim(GLYPH.prompt + ' ') : t.accent(GLYPH.prompt + ' ')
  }

  #refreshPrompt(): void {
    if (!this.#active && !this.#finished) this.#screen.setPrompt(this.#mainPrompt())
  }

  /** queue a question; it takes over the prompt when it's its turn */
  #question<T>(header: string[], prompt: string, parse: Parse<T>, cancelValue: T, bell = false): Promise<T> {
    if (this.#closing) return Promise.resolve(cancelValue)
    return new Promise<T>((resolve) => {
      this.#questions.push({
        header,
        prompt,
        bell,
        answer: (line) => {
          const r = parse(line)
          if (r.done) {
            resolve(r.value)
            return true
          }
          if (r.say?.length) this.#r.print(r.say, 'notice')
          return false
        },
        cancel: () => resolve(cancelValue),
      })
      if (!this.#active) this.#nextQuestion()
    })
  }

  #nextQuestion(): void {
    this.#active = this.#questions.shift() ?? null
    if (!this.#active) {
      this.#refreshPrompt()
      return
    }
    this.#r.print(this.#active.header, 'question')
    if (this.#active.bell) this.#screen.bell()
    this.#screen.setPrompt(this.#active.prompt)
  }

  #cancelQuestions(): void {
    const all = [this.#active, ...this.#questions].filter((q): q is Pending => q !== null)
    this.#active = null
    this.#questions = []
    for (const q of all) q.cancel()
    this.#refreshPrompt()
  }

  approve(req: ApprovalRequest): Promise<ApprovalDecision> {
    const t = this.#t
    if (req.guard?.kind === 'catastrophic') {
      const confirm = req.guard.confirm ?? ''
      return this.#question<ApprovalDecision>(
        formatApproval(req, t, this.#screen.columns),
        t.red('type it to run ') + t.accent(GLYPH.prompt + ' '),
        (line) => {
          const whole = (req.input as { command?: unknown })?.command
          const a = parseConfirmAnswer(line, confirm, typeof whole === 'string' ? whole : undefined)
          if (a.kind === 'details') return { done: false, say: formatDetails(req.input, t) }
          if (a.kind === 'again') return { done: false, say: [t.yellow(a.message)] }
          if (a.decision.kind === 'deny' && a.decision.feedback === "the user's confirmation didn't match the command") this.#r.note("that didn't match the command, so it won't run")
          return { done: true, value: a.decision }
        },
        { kind: 'deny', feedback: 'the user interrupted instead of answering.' },
        true,
      )
    }
    return this.#question<ApprovalDecision>(
      formatApproval(req, t, this.#screen.columns),
      t.dim('allow? ') + t.accent(GLYPH.prompt + ' '),
      (line) => {
        const a = parseApprovalAnswer(line, { review: !!req.reviewerAvailable && !req.guard, session: !req.guard })
        if (a.kind === 'details') return { done: false, say: formatDetails(req.input, t) }
        if (a.kind === 'again') return { done: false, say: [t.dim(req.guard ? 'y allows this once · n denies (a reason can follow) · d shows the input' : `y allows · a allows for this session · n denies (a reason can follow) · d shows the input${req.reviewerAvailable ? ' · r lets the reviewer decide (R: from now on)' : ''}`)] }
        if (a.decision.kind === 'allow_session') this.#r.note('allowed for the rest of this session')
        if (a.decision.kind === 'review') this.#r.note('asking the reviewer…')
        // "yes, and also …": the yes answers the prompt, the rest goes to the agent
        if (a.note && this.#rt.interject(a.note)) this.#r.note(`${GLYPH.sent} the rest of your answer goes to the agent at its next step`)
        return { done: true, value: a.decision }
      },
      { kind: 'deny', feedback: 'the user interrupted instead of answering.' },
      true,
    )
  }

  ask(q: Question, agentId: string): Promise<AskResult> {
    const t = this.#t
    return this.#question<AskResult>(
      formatQuestion(q, agentId, t, this.#screen.columns),
      t.dim('answer ') + t.accent(GLYPH.prompt + ' '),
      (line) => {
        const a = parseAskAnswer(line, q)
        if (a.kind === 'invalid') return { done: false, say: [t.yellow(a.message)] }
        if (a.kind === 'dismissed') return { done: true, value: null }
        return { done: true, value: a }
      },
      null,
      true,
    )
  }

  // ---------------------------------------------------------------- input

  #onLine(raw: string): void {
    if (this.#tty) {
      // readline left "› what they typed" on screen; that's part of the transcript now
      this.#screen.committed()
      this.#r.lineBroken()
    }
    if (this.#active) {
      this.#dropHistory(raw)
      const done = this.#active.answer(this.#expand(raw))
      if (done) this.#nextQuestion()
      else this.#screen.footer(true)
      return
    }
    if (raw.endsWith('\\') && !raw.endsWith('\\\\')) {
      this.#cont.push(raw.slice(0, -1))
      this.#refreshPrompt()
      return
    }
    const text = this.#expand([...this.#cont, raw].join('\n'))
    this.#cont = []
    if (this.#tty) this.#saveHistory()
    void this.#submit(text)
    this.#refreshPrompt()
  }

  async #submit(text: string): Promise<void> {
    if (!text.includes('\n') && /^\s*!/.test(text)) {
      await this.#shell(text.trimStart().slice(1).trim())
      this.#refreshPrompt()
      return
    }
    const slash = text.includes('\n') ? null : parseSlash(text)
    if (slash) {
      try {
        await this.#command(slash)
      } catch (err) {
        this.#r.print(this.#t.red(`${GLYPH.fail} /${slash.name}: ${(err as Error).message}`), 'notice')
      }
      this.#refreshPrompt()
      return
    }
    // "//x" sends a literal "/x"
    const message = text.trimStart().startsWith('//') ? text.trimStart().slice(1) : text
    if (!message.trim()) return
    if (this.#switching) {
      this.#queue.push(message)
      this.#r.note('queued · it goes to the new session as soon as it has started')
      return
    }
    if (this.#busy) {
      if (this.#rt.interject(message)) {
        this.#r.note(`${GLYPH.sent} sent to the agent (arrives at its next step)`)
        return
      }
      // the turn is wrapping up right now: this becomes the next message
      this.#queue.push(message)
      this.#r.note('queued · it goes out as soon as this turn wraps up')
      return
    }
    this.#startTurn(message)
  }

  #startTurn(text: string): void {
    const images = this.#images.splice(0)
    this.#busy = true
    this.#refreshPrompt()
    void (async () => {
      try {
        await this.#rt.send(text, images.length ? images : undefined)
      } catch (err) {
        this.#r.print(this.#t.red(`${GLYPH.fail} ${(err as Error).message}`), 'notice')
      } finally {
        this.#busy = false
      }
      const next = this.#queue.shift()
      if (next !== undefined && !this.#closing) {
        this.#r.print(this.#t.accent(GLYPH.prompt) + ' ' + truncate(next.split('\n')[0], this.#screen.columns - 4), 'echo')
        this.#startTurn(next)
        return
      }
      if (this.#closing) {
        this.#finish()
        return
      }
      this.#r.gap()
      this.#refreshPrompt()
    })()
  }

  // ---------------------------------------------------------------- the `/` menu

  /** a keystroke while the menu is open: arrows choose, tab/enter pick, esc hides */
  #menuKey(seq: string): string | null {
    if (this.#active || !this.#menuItems.length) return null
    const k = menuKey(seq, this.#menuItems, this.#menuSel)
    if (!k) return null
    if (k.kind === 'move') {
      const n = this.#menuItems.length
      this.#menuSel = (((this.#menuSel + k.by) % n) + n) % n
      return ''
    }
    if (k.kind === 'hide') {
      this.#menuHiddenFor = this.#rl?.line ?? ''
      return ''
    }
    this.#menuItems = []
    this.#screen.menu(null)
    return k.with
  }

  #updateMenu(): void {
    if (!this.#tty || !this.#rl || this.#finished) return
    const line = this.#active ? '' : this.#rl.line
    if (line !== this.#menuFor) {
      this.#menuFor = line
      this.#menuSel = 0
      if (this.#menuHiddenFor !== null && line !== this.#menuHiddenFor) this.#menuHiddenFor = null
    }
    if (this.#menuHiddenFor !== null) {
      this.#menuItems = []
      this.#screen.menu(null)
      return
    }
    const m = slashMenu(line, this.#menuSel, this.#t, this.#screen.columns, { busy: this.#busy, root: homePath(this.#rt.root) })
    this.#menuItems = m.items
    this.#screen.menu(m.lines)
  }

  // ---------------------------------------------------------------- clipboard

  #pasteImage(): void {
    const got = clipboardImage(join(this.#rt.config.dataDir, 'pasted'))
    if (got.startsWith('!')) {
      this.#r.note(`${got.slice(1)} · ctrl+v pastes images (a screenshot with cmd-ctrl-shift-4, or a copied image)`)
      return
    }
    this.#images.push(got)
    this.#r.note(`📎 image #${this.#images.length} attached to your next message`)
    this.#refreshPrompt()
  }

  #copy(arg: string): void {
    const answer = this.#rt.lastAnswer()
    if (!answer.trim()) {
      this.#r.note('nothing to copy yet')
      return
    }
    let text = answer
    let what = 'the last answer'
    if (arg.trim()) {
      const n = Number(arg.trim())
      const blocks = codeBlocks(answer)
      if (!Number.isInteger(n) || n < 1) {
        this.#r.note('/copy copies the last answer; /copy 2 copies its second code block')
        return
      }
      if (n > blocks.length) {
        this.#r.note(blocks.length ? `the last answer has ${blocks.length} code block${blocks.length === 1 ? '' : 's'}` : 'the last answer has no code blocks')
        return
      }
      text = blocks[n - 1]
      what = `code block ${n} of ${blocks.length}`
    }
    const failed = copyText(text)
    if (failed) this.#r.print(this.#t.yellow(`couldn't copy: ${failed}`), 'notice')
    else this.#r.note(`copied ${what} (${text.length.toLocaleString()} chars)`)
  }

  // ---------------------------------------------------------------- `!` shell mode

  /** run a command in the user's shell; its output reaches the model with the next message */
  async #shell(command: string): Promise<void> {
    const t = this.#t
    if (!command) {
      this.#r.note('! runs a shell command here, e.g. `!git status`. claude sees the output with your next message')
      return
    }
    const started = Date.now()
    let output = ''
    let shown = 0
    const SHOW = 40
    const child = spawn(process.env.SHELL || '/bin/bash', ['-c', command], {
      cwd: this.#rt.root,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    })
    this.#shellProc = child
    let partial = ''
    const onData = (b: Buffer) => {
      const chunk = b.toString('utf8')
      if (output.length < 4 * 1024 * 1024) output += chunk
      partial += chunk
      const lines = partial.split('\n')
      partial = lines.pop() ?? ''
      for (const l of lines) {
        if (shown < SHOW) this.#r.print('  ' + t.dim('│ ') + stripAnsi(l).replace(/.*\r/, ''), 'tool')
        shown++
      }
    }
    child.stdout?.on('data', onData)
    child.stderr?.on('data', onData)
    const code = await new Promise<number | null>((resolve) => {
      child.on('error', (e) => {
        output += `\n${e.message}`
        resolve(127)
      })
      child.on('close', (c) => resolve(c))
    })
    this.#shellProc = null
    if (partial && shown < SHOW) {
      this.#r.print('  ' + t.dim('│ ') + stripAnsi(partial), 'tool')
      shown++
    }
    if (shown > SHOW) this.#r.print('  ' + t.dim(`│ … ${shown - SHOW} more lines`), 'tool')
    const ms = Date.now() - started
    const where = this.#rt.addContext(shellContext(command, output, code, ms))
    const status = code === 0 ? t.green('exit 0') : code === null ? t.yellow('stopped') : t.yellow(`exit ${code}`)
    this.#r.print(`  ${status} ${t.dim(`· ${(ms / 1000).toFixed(1)}s · ${where === 'next_step' ? 'claude sees this at its next step' : 'claude sees this with your next message'}`)}`, 'tool')
  }

  #sigint(): void {
    if (this.#finished) return
    if (this.#shellProc) {
      // ctrl-c stops the `!` command, not tack
      try {
        process.kill(-this.#shellProc.pid!, 'SIGINT')
      } catch {
        this.#shellProc.kill('SIGINT')
      }
      return
    }
    if (this.#busy) {
      this.#cancelQuestions()
      this.#rt.interrupt()
      this.#r.print(this.#t.yellow('interrupted'), 'notice')
      this.#lastSigint = 0
      return
    }
    if (this.#active) {
      this.#cancelQuestions()
      this.#r.note('cancelled')
      return
    }
    if ((this.#tty && this.#rl.line) || this.#cont.length) {
      this.#cont = []
      if (this.#tty) {
        this.#rl.write(null, { ctrl: true, name: 'e' })
        this.#rl.write(null, { ctrl: true, name: 'u' })
      }
      this.#refreshPrompt()
      return
    }
    const now = Date.now()
    if (now - this.#lastSigint < 1500) {
      this.#exit()
      return
    }
    this.#lastSigint = now
    this.#r.note('ctrl-c again to leave')
  }

  #exit(): void {
    if (this.#closing) return
    this.#closing = true
    this.#cancelQuestions()
    if (this.#busy) {
      // stop the turn; #startTurn finishes up once it has wrapped up. piped input that just
      // ended lets the turn run to completion instead
      if (this.#tty || !this.#rlClosed) this.#rt.interrupt()
      setTimeout(() => this.#finish(), this.#tty ? 3000 : 600_000).unref()
      return
    }
    this.#finish()
  }

  #finish(): void {
    if (this.#finished) return
    this.#finished = true
    this.#ui.detach()
    this.#unsub()
    if (this.#pulse) clearInterval(this.#pulse)
    this.#r.finish()
    this.#screen.footer(false)
    this.#screen.flush()
    process.off('SIGINT', this.#onSigint)
    if (this.#tty) {
      this.#saveHistory()
      this.#output.write('\x1b[?2004l') // bracketed paste off
    }
    if (!this.#rlClosed) {
      this.#rlClosed = true
      this.#rl.close()
    }
    this.#screen.attach(null)
    if (this.#filter) {
      process.stdin.unpipe(this.#filter)
      process.stdin.pause()
    }
    this.#done()
  }

  #onPaste(text: string): string {
    const s = text
      .replace(/\r\n?/g, '\n')
      .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
      .replace(/\n$/, '')
    if (!/[\n\t]/.test(s)) return s
    const lines = s.split('\n').length
    if (!s.includes('\t') && s.length <= 1500 && lines <= 12) return s.replace(/\n/g, PASTE_NL)
    const token = `[paste #${++this.#pasteCount} · ${lines} line${lines === 1 ? '' : 's'}]`
    this.#pastes.set(token, s)
    return token
  }

  #expand(line: string): string {
    let s = line.split(PASTE_NL).join('\n')
    for (const [token, content] of this.#pastes) if (s.includes(token)) s = s.split(token).join(content)
    return s
  }

  // ---------------------------------------------------------------- history

  #loadHistory(): string[] {
    try {
      return readFileSync(this.#historyFile, 'utf8').split('\n').filter(Boolean).slice(-1000).reverse()
    } catch {
      return []
    }
  }

  #saveHistory(): void {
    const h = (this.#rl as unknown as { history?: string[] }).history
    if (!h) return
    try {
      mkdirSync(dirname(this.#historyFile), { recursive: true })
      writeFileSync(this.#historyFile, h.slice(0, 1000).reverse().join('\n') + '\n')
    } catch {
      /* history is a nicety */
    }
  }

  /** answers to y/n prompts don't belong in the up-arrow history */
  #dropHistory(line: string): void {
    const h = (this.#rl as unknown as { history?: string[] }).history
    if (h && h[0] === line) h.shift()
  }

  // ---------------------------------------------------------------- slash commands

  async #command(p: ParsedSlash): Promise<void> {
    const t = this.#t
    const r = this.#r
    const c = p.command
    if (!c) {
      const s = suggestCommand(p.name)
      r.print(t.yellow(`unknown command /${p.name}`) + (s ? t.dim(` · did you mean /${s}?`) : t.dim(' · /help lists them')), 'notice')
      return
    }
    if (this.#busy && !c.whileBusy) {
      r.note(`/${c.name} waits until the agent is done (ctrl-c stops it)`)
      return
    }
    switch (c.name) {
      case 'help':
        r.print(helpLines(t))
        return
      case 'copy':
        return this.#copy(p.args)
      case 'effort':
        return this.#effort(p.args)
      case 'model':
        return this.#model(p.args)
      case 'fast':
        return this.#fast(p.args)
      case 'mode':
        return this.#mode(p.args)
      case 'undo': {
        const res = await this.#rt.undo()
        if (!res) r.note('nothing to undo')
        else r.print(formatRestore(res, t))
        return
      }
      case 'rewind':
        return this.#rewind()
      case 'diff': {
        const files = await this.#rt.sessionChanges()
        if (!files.length) r.note('no file changes this session')
        else r.print([t.dim(`changed this session · ${files.length} file${files.length === 1 ? '' : 's'}`), ...formatFileChanges(files, t, { max: 40 })])
        return
      }
      case 'cost':
        r.print(formatStats(this.#rt.stats(), t))
        return
      case 'plan':
        r.plan(this.#rt.plan())
        return
      case 'image':
        return this.#image(p.args)
      case 'sessions':
        r.print([`${t.accent('tack sessions')} ${t.dim("lists this workspace's sessions")}`, `${t.accent('tack -r [id]')} ${t.dim('resumes the latest one (or the one matching id)')}`])
        return
      case 'exit':
        this.#exit()
        return
      case 'new':
        return this.#newSession()
      case 'btw':
        return this.#btw(p.args)
      case 'subagents':
        return this.#subagents(p.args)
    }
  }

  // ---------------------------------------------------------------- /btw

  /** a side question: answered from the conversation so far, on the side, while the agent keeps going */
  #btw(arg: string): void {
    const t = this.#t
    const q = arg.trim()
    if (!q) {
      this.#r.note("/btw <question> asks on the side: answered from the conversation so far, without interrupting the agent or becoming part of the conversation")
      return
    }
    this.#r.note(`asking on the side${this.#busy ? ' (the agent keeps working)' : ''}…`)
    void (async () => {
      try {
        const r = await this.#rt.btw(q)
        const body = r.text || (r.wantedTools ? "(answering that would take tools; ask it in the conversation instead)" : '(no answer came back)')
        const head = t.accent('btw') + t.dim(` · ${q.length > 70 ? q.slice(0, 69) + '…' : q}`)
        this.#r.print([head, ...body.split('\n').map((l) => t.dim('│ ') + l), t.dim(`╰ off the record · ${fmtCost(r.costUsd)}`)], 'notice')
      } catch (err) {
        this.#r.print(t.red(`${GLYPH.fail} /btw: ${(err as Error).message}`), 'notice')
      }
      this.#refreshPrompt()
    })()
  }

  // ---------------------------------------------------------------- /subagents

  #subLine(s: SubagentInfo, i: number): string {
    const t = this.#t
    const now = Date.now()
    const state = s.status === 'running' ? t.accent(`running ${fmtSecs(now - s.startedAt)}`) : s.status === 'done' ? t.green(`done in ${fmtSecs((s.endedAt ?? now) - s.startedAt)}`) : t.red('stopped')
    const task = s.task.replace(/\s+/g, ' ').trim()
    return `  ${t.accent(String(i + 1).padStart(2))}  ${s.id.padEnd(6)} ${state}  ${t.dim(`${s.tools} tools · ${s.kind}`)}  ${truncate(task, Math.max(20, this.#screen.columns - 52))}`
  }

  #subDetail(s: SubagentInfo): string[] {
    const t = this.#t
    const now = Date.now()
    const state = s.status === 'running' ? `running ${fmtSecs(now - s.startedAt)}` : s.status === 'done' ? `done in ${fmtSecs((s.endedAt ?? now) - s.startedAt)}` : 'stopped'
    const out = [t.accent(s.id) + t.dim(` · ${s.kind} · ${state} · ${s.tools} tools${s.costUsd ? ` · ${fmtCost(s.costUsd)}` : ''}`)]
    const task = s.task.trim().split('\n')
    out.push(t.dim('task: ') + task.slice(0, 4).join(' ').slice(0, 400) + (task.length > 4 || task.join(' ').length > 400 ? t.dim(' …') : ''))
    const steps = s.activity.slice(-15)
    if (steps.length) {
      out.push(t.dim(`steps${s.activity.length > 15 ? ` (last 15 of ${s.activity.length})` : ''}:`))
      for (const a of steps) {
        const mark = a[0]
        const rest = a.slice(2)
        const m = mark === '✓' ? t.green(mark) : mark === '✗' ? t.red(mark) : mark === '!' ? t.yellow(mark) : t.accent(mark)
        out.push(`  ${m} ${t.muted(truncate(rest, this.#screen.columns - 6))}`)
      }
    } else out.push(t.dim('no steps yet'))
    if (s.report && s.status !== 'running') {
      const lines = s.report.trim().split('\n')
      out.push(t.dim('report:'))
      for (const l of lines.slice(0, 12)) out.push('  ' + l)
      if (lines.length > 12) out.push(t.dim(`  … ${lines.length - 12} more lines (the main agent has all of it)`))
    }
    return out
  }

  /** the user's words for a running subagent; nothing when they press enter */
  async #tellSubagent(s: SubagentInfo): Promise<void> {
    const t = this.#t
    const text = await this.#question<string | null>(
      [t.dim(`a note for ${s.id}: it arrives at its next step, as coming from you (enter to skip)`)],
      t.dim(`tell ${s.id} `) + t.accent(GLYPH.prompt + ' '),
      (line) => ({ done: true, value: line.trim() || null }),
      null,
    )
    if (!text) return
    const err = this.#rt.tellSubagent(s.id, text)
    this.#r.note(err ?? `${GLYPH.sent} sent to ${s.id} · it arrives at its next step`)
  }

  async #subagents(arg: string): Promise<void> {
    const t = this.#t
    const list = this.#rt.subagents()
    if (!list.length) {
      this.#r.note('no subagents yet this session. they show up here when the agent hands work off (delegate)')
      return
    }
    const [idArg, ...words] = arg.trim().split(/\s+/).filter(Boolean)
    const find = (x: string) => list.find((s) => s.id === x || s.id === `sub-${x}`)
    if (idArg) {
      const s = find(idArg)
      if (!s) {
        this.#r.note(`no subagent ${idArg}. there are: ${list.map((x) => x.id).join(', ')}`)
        return
      }
      if (words.length) {
        const err = this.#rt.tellSubagent(s.id, words.join(' '))
        this.#r.note(err ?? `${GLYPH.sent} sent to ${s.id} · it arrives at its next step`)
        return
      }
      this.#r.print(this.#subDetail(s), 'info')
      if (s.status === 'running') await this.#tellSubagent(s)
      return
    }
    const running = list.filter((s) => s.status === 'running').length
    const header = [t.dim(`subagents this session · ${running} running`), ...list.map((s, i) => this.#subLine(s, i)), t.dim('  pick one to see its steps (and tell it something if it is running) · enter closes')]
    const pick = await this.#question<SubagentInfo | null>(
      header,
      t.dim('subagent ') + t.accent(GLYPH.prompt + ' '),
      (line) => {
        const v = line.trim()
        if (!v) return { done: true, value: null }
        const n = Number(v)
        const s = Number.isInteger(n) && n >= 1 && n <= list.length ? list[n - 1] : find(v)
        return s ? { done: true, value: s } : { done: false, say: [t.yellow(`pick 1-${list.length} or an id, or press enter`)] }
      },
      null,
    )
    if (!pick) return
    // it may have moved on while the menu was open
    const fresh = this.#rt.subagents().find((s) => s.id === pick.id) ?? pick
    this.#r.print(this.#subDetail(fresh), 'info')
    if (fresh.status === 'running') await this.#tellSubagent(fresh)
  }

  /** a fresh session in the same workspace, same model / effort / mode / speed. the old one stays resumable */
  async #newSession(): Promise<void> {
    const make = this.#opts.newSession
    if (!make) {
      this.#r.note('/new works in the interactive cli (quit and run tack again here)')
      return
    }
    const old = this.#rt
    const s = old.stats()
    const carry: Partial<TackConfig> = { model: s.model, effort: s.effort, permissionMode: s.permissionMode, speed: s.speed }
    this.#switching = true
    this.#refreshPrompt()
    try {
      this.#unsub()
      await old.close().catch(() => {})
      let next: RuntimeHandle
      try {
        next = await make(carry)
      } catch (err) {
        this.#r.print(this.#t.red(`${GLYPH.fail} couldn't start a new session: ${(err as Error).message}`), 'notice')
        this.#exit()
        return
      }
      this.#rt = next
      this.#resumed = false
      this.#images = []
      this.#unsub = next.on((ev) => this.#r.handle(ev))
      this.#r.gap()
      this.#r.note(`new session · the last one is still there: tack -r ${old.sessionId}${s.turns ? '' : ' (it had no turns)'}`)
      this.#banner()
    } finally {
      this.#switching = false
    }
    const queued = this.#queue.shift()
    if (queued !== undefined) {
      this.#r.print(this.#t.accent(GLYPH.prompt) + ' ' + truncate(queued.split('\n')[0], this.#screen.columns - 4), 'echo')
      this.#startTurn(queued)
    }
  }

  #effort(arg: string): void {
    const t = this.#t
    if (!arg) {
      this.#r.print(`effort ${t.accent(this.#rt.stats().effort)} ${t.dim(`· one of ${EFFORT_LEVELS.join(', ')}`)}`)
      return
    }
    const e = arg.toLowerCase() as Effort
    if (!EFFORT_LEVELS.includes(e)) {
      this.#r.print(t.yellow(`effort is one of ${EFFORT_LEVELS.join(', ')}`), 'notice')
      return
    }
    this.#rt.setEffort(e)
    this.#r.note(`effort → ${e} · applies from your next message; the prompt cache survives it`)
  }

  async #model(arg: string): Promise<void> {
    const t = this.#t
    const current = this.#rt.stats().model
    if (!arg || arg === 'list' || arg === 'refresh') {
      const ids = await this.#pickModel(current, arg === 'refresh')
      if (!ids) return
      arg = ids
    }
    if (arg === current) {
      this.#r.note(`already on ${arg}`)
      return
    }
    // the runtime announces the cache reset itself; only say it if it didn't
    let warned = false
    const off = this.#rt.on((ev) => {
      if (ev.type === 'notice' && /cache/i.test(ev.text)) warned = true
    })
    let refused: string | null = null
    try {
      refused = this.#rt.setModel(arg)
    } finally {
      off()
    }
    if (refused) {
      this.#r.print(t.yellow(refused))
      return
    }
    if (!warned) this.#r.note(`model → ${arg}. the prompt cache starts over.`)
  }

  /** the numbered model picker; resolves to a model id, or null when cancelled */
  async #pickModel(current: string, refresh: boolean): Promise<string | null> {
    const t = this.#t
    this.#r.note(refresh ? 'checking which models your key can use (and which run fast)…' : 'loading models…')
    let models: Awaited<ReturnType<RuntimeHandle['models']>>
    try {
      models = await this.#rt.models(refresh)
    } catch (err) {
      this.#r.print(t.yellow(`couldn't list models: ${(err as Error).message}. /model <id> still works.`))
      return null
    }
    if (!models.length) {
      this.#r.note('no models came back for this credential')
      return null
    }
    const width = Math.max(...models.map((m) => m.id.length))
    const lines = [t.dim(`models this key can use · ● current · ⚡ fast mode available (/fast)`)]
    models.forEach((m, i) => {
      const cur = m.id === current
      const ctx = m.contextWindow ? `${m.contextWindow >= 1_000_000 ? `${m.contextWindow / 1_000_000}M` : `${Math.round(m.contextWindow / 1000)}k`} ctx` : ''
      const tags = [m.fast ? '⚡' : '', m.lifecycle === 'deprecated' ? t.yellow('deprecated') : ''].filter(Boolean).join(' ')
      const label = cur ? t.accent(m.id.padEnd(width)) : m.id.padEnd(width)
      lines.push(`  ${t.accent(String(i + 1).padStart(2))} ${cur ? t.accent('●') : ' '} ${label}  ${t.dim(ctx.padEnd(9))} ${tags}`)
    })
    lines.push(t.dim('  pick a number or type an id · enter to cancel · /model refresh re-checks fast mode'))
    return this.#question<string | null>(
      lines,
      t.dim('model ') + t.accent(GLYPH.prompt + ' '),
      (line) => {
        const s = line.trim()
        if (!s) return { done: true, value: null }
        const n = Number(s)
        if (Number.isInteger(n) && n >= 1 && n <= models.length) return { done: true, value: models[n - 1].id }
        const hit = models.find((m) => m.id === s) ?? models.find((m) => m.id.includes(s))
        if (hit) return { done: true, value: hit.id }
        return { done: false, say: [t.yellow(`pick 1-${models.length} or a model id, or press enter to cancel`)] }
      },
      null,
    )
  }

  #fast(arg: string): void {
    const t = this.#t
    const now = this.#rt.stats().speed
    const want = arg === 'on' ? 'fast' : arg === 'off' ? 'standard' : arg ? null : now === 'fast' ? 'standard' : 'fast'
    if (!want) {
      this.#r.print(`fast mode is ${t.accent(now === 'fast' ? 'on' : 'off')} ${t.dim('· /fast on|off (or just /fast to toggle)')}`)
      return
    }
    const refused = this.#rt.setSpeed(want)
    if (refused) this.#r.print(t.yellow(refused))
  }
  #mode(arg: string): void {
    const t = this.#t
    const current = this.#rt.stats().permissionMode
    if (!arg) {
      this.#r.print(PERMISSION_MODES.map((m) => `${m === current ? t.accent('● ' + m.padEnd(8)) : t.dim('○ ') + m.padEnd(8)} ${t.dim(MODE_HELP[m])}`))
      return
    }
    const m = arg.toLowerCase() as PermissionMode
    if (!PERMISSION_MODES.includes(m)) {
      this.#r.print(t.yellow(`mode is one of ${PERMISSION_MODES.join(', ')}`), 'notice')
      return
    }
    this.#rt.setPermissionMode(m)
    const line = `mode → ${m} · ${MODE_HELP[m]}`
    if (m === 'yolo') this.#r.print(t.yellow(line), 'notice')
    else this.#r.note(line)
  }

  #image(args: string): void {
    const t = this.#t
    const paths = parsePathArgs(args)
    if (!paths.length) {
      if (!this.#images.length) this.#r.note('no images attached · /image <path> attaches one to your next message')
      else this.#r.print([t.dim('attached to your next message:'), ...this.#images.map((p) => '  ' + homePath(p))])
      return
    }
    if (paths.length === 1 && paths[0] === 'clear') {
      this.#images = []
      this.#r.note('attachments cleared')
      return
    }
    for (const p of paths) {
      const res = resolveImagePath(p, process.cwd())
      if (!res.ok) {
        this.#r.print(t.yellow(res.error), 'notice')
        continue
      }
      if (!this.#images.includes(res.path)) this.#images.push(res.path)
    }
    if (this.#images.length) this.#r.note(`${this.#images.length} image${this.#images.length === 1 ? '' : 's'} ready for your next message`)
  }

  async #rewind(): Promise<void> {
    const t = this.#t
    const cps = [...(await this.#rt.checkpoints())].sort((a, b) => b.at - a.at)
    if (!cps.length) {
      this.#r.note('no checkpoints yet')
      return
    }
    const shown = cps.slice(0, 20)
    const header = [
      t.dim('checkpoints, newest first'),
      ...shown.map((c, i) => `  ${t.accent(String(i + 1).padStart(2))} ${c.label} ${t.dim(`· turn ${c.turn} · ${fmtAgo(c.at)}`)}`),
    ]
    if (cps.length > shown.length) header.push(t.dim(`  … ${cps.length - shown.length} older ones`))
    header.push(t.dim('  pick a number · enter to cancel'))
    const pick = await this.#question<CheckpointInfo | null>(
      header,
      t.dim('rewind to ') + t.accent(GLYPH.prompt + ' '),
      (line) => {
        const s = line.trim()
        if (!s) return { done: true, value: null }
        const n = Number(s)
        if (Number.isInteger(n) && n >= 1 && n <= shown.length) return { done: true, value: shown[n - 1] }
        return { done: false, say: [t.yellow(`pick 1-${shown.length}, or press enter to cancel`)] }
      },
      null,
    )
    if (!pick) {
      this.#r.note('rewind cancelled')
      return
    }
    const ok = await this.#question<boolean>(
      [`restore the workspace files to ${t.bold(pick.label)} ${t.dim(`(${fmtAgo(pick.at)})`)}?`, t.dim('  files changed since then go back to how they were. the conversation stays as it is')],
      t.dim('y/N ') + t.accent(GLYPH.prompt + ' '),
      (line) => ({ done: true, value: /^(y|yes)$/i.test(line.trim()) }),
      false,
    )
    if (!ok) {
      this.#r.note('rewind cancelled')
      return
    }
    const res = await this.#rt.rewind(pick.id)
    this.#r.print([`rewound to ${pick.label}`, ...formatRestore(res, t)])
  }
}
