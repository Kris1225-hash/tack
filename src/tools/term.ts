// `term`: interactive terminals the agent can see and drive. backed by a private tmux
// server per tack session (its own socket + config, so the user's tmux is never touched).
// bash is for commands, job is for logs; term is for screens: tuis, repls, debuggers,
// installers that ask y/n. snapshots are the screen as a text grid, like capture-pane,
// and the user can attach to watch or take over at any time.
import { execFile, execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { unlink } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { classifyCode, classifyCommand, commandUnits } from '../shellclass.ts'
import { displayPath, isInside, resolvePath } from './paths.ts'
import type { Classification, Effect, ToolContext, ToolResult, ToolSpec } from '../types.ts'

const SHELLS = new Set(['bash', 'zsh', 'sh', 'fish', 'dash', 'ksh', 'tcsh', 'csh', 'nu', 'pwsh', 'xonsh', 'mksh', 'ash', 'elvish', 'nushell'])
/** programs that hand the terminal to a shell of their own */
const SHELL_HOSTS = new Set(['script', 'tmux', 'screen', 'byobu', 'zellij', 'nix-shell', 'su', 'login', 'newgrp', 'sg'])
/** language repls: what's typed is code, judged like `python3 -c` */
const REPL = /^(python[\d.]*|ipython\d*|node|nodejs|bun|deno|ruby|irb|pry|perl|re\.pl|php|lua|luajit|ghci|R|julia|scala|clojure|lein|iex|erl|ocaml|utop|swift|jshell|psql|mysql|sqlite3|redis-cli|mongosh)$/i // macOS reports the framework python as "Python"
/** keys that submit the current line in a shell (C-o is bash's operate-and-get-next) */
const RUN_KEYS = new Set(['Enter', 'C-m', 'C-j', 'C-o', 'KPEnter', '\r', '\n'])
/** keys that empty the line */
const CLEAR_KEYS = new Set(['C-c', 'C-u', 'C-g'])

/**
 * does this start command end up in an interactive shell? `bash`, `/bin/zsh -l`, but also
 * `env bash`, `exec zsh`, `bash -c 'exec bash'`, `script -q /dev/null`, python's pty.spawn
 */
export function launchesShell(command: string): string | null {
  if (/\bpty\.spawn\b|\bos\.exec[lv]p?e?\s*\(\s*['"][^'"]*\b(ba|z|fi|da|k)?sh['"]/.test(command)) return 'a shell (pty.spawn)'
  let units: string[]
  try {
    units = commandUnits(command)
  } catch {
    units = [command]
  }
  for (const u of units) {
    const w = u.split(/\s+/).filter(Boolean)
    const prog = basename(w[0] ?? '')
    if (/^\$\{?SHELL\}?$/.test(w[0] ?? '')) return '$SHELL'
    if (SHELLS.has(prog) && w.slice(1).every((a) => a.startsWith('-') && !/^-[a-zA-Z]*c[a-zA-Z]*$/.test(a))) return prog
    if (SHELL_HOSTS.has(prog)) return prog
    if (['poetry', 'pipenv', 'hatch', 'pdm', 'nix'].includes(prog) && ['shell', 'develop'].includes(w[1] ?? '')) return `${prog} ${w[1]}`
  }
  return null
}

interface LineState {
  /** text typed since the last submit */
  line: string
  /** the line was edited in ways that can't be followed from here (history, completion, cursor moves) */
  unknown: boolean
}

/**
 * replay text + keys against a shell's line editor: which lines get submitted, and what's left.
 * only plain typing and backspace are followed; anything that recalls or rewrites the line
 * (up/down, ctrl-r, tab completion, cursor moves, escape/meta, control characters) makes the
 * line unknown until it is submitted or cleared
 */
export function replayLine(state: LineState, text: string, keys: string[]): { submitted: LineState[]; after: LineState } {
  const submitted: LineState[] = []
  let cur: LineState = { ...state }
  const submit = () => {
    submitted.push(cur)
    cur = { line: '', unknown: false }
  }
  for (const ch of text) {
    if (ch === '\r' || ch === '\n') submit()
    else if (ch === '\x7f' || ch === '\b') cur.line = cur.line.slice(0, -1)
    else if (ch === '\x03' || ch === '\x15') cur = { line: '', unknown: false }
    else if (ch === '\x0f' || ch === '\x0a' || ch === '\x0d') submit()
    else if (ch < ' ' || ch === '\x1b') cur.unknown = true
    else cur.line += ch
  }
  for (const k of keys) {
    if (RUN_KEYS.has(k)) submit()
    else if (CLEAR_KEYS.has(k)) cur = { line: '', unknown: false }
    else if (k === 'BSpace' || k === 'C-h') cur.line = cur.line.slice(0, -1)
    else if (k === 'Space') cur.line += ' '
    else if (k.length === 1 && k >= ' ') cur.line += k
    else cur.unknown = true
  }
  return { submitted, after: cur }
}

/** history expansion and re-run builtins run a command that isn't in the typed text */
const HISTORY = /(^|[^\\'])!(!|-?\d|[A-Za-z_?#$])|(^|[;&|(\s])(fc|r|history\s+-s)(\s|$)|\^[^^\s]+\^/
const MAX_SESSIONS = 6

/** model-friendly key names -> tmux key names */
const KEY_ALIASES: Record<string, string> = {
  enter: 'Enter', return: 'Enter', esc: 'Escape', escape: 'Escape', tab: 'Tab', 'shift-tab': 'BTab', backtab: 'BTab',
  space: 'Space', backspace: 'BSpace', bspace: 'BSpace', delete: 'DC', del: 'DC', insert: 'IC',
  up: 'Up', down: 'Down', left: 'Left', right: 'Right', home: 'Home', end: 'End',
  pageup: 'PPage', pgup: 'PPage', pagedown: 'NPage', pgdn: 'NPage',
}

export function tmuxKey(name: string): string | null {
  const k = name.trim()
  const lower = k.toLowerCase()
  if (KEY_ALIASES[lower]) return KEY_ALIASES[lower]
  if (/^f([1-9]|1[0-2])$/.test(lower)) return lower.toUpperCase()
  const mod = /^(ctrl|control|c|alt|meta|m|shift|s)[-+](.+)$/i.exec(k)
  if (mod) {
    const inner = mod[2].length === 1 ? mod[2].toLowerCase() : tmuxKey(mod[2])
    if (!inner) return null
    const prefix = /^(ctrl|control|c)$/i.test(mod[1]) ? 'C-' : /^(alt|meta|m)$/i.test(mod[1]) ? 'M-' : 'S-'
    return prefix + inner
  }
  // already a tmux name (Enter, C-c, M-x, F5, NPage…)
  if (/^(Enter|Escape|Tab|BTab|Space|BSpace|DC|IC|Up|Down|Left|Right|Home|End|PPage|NPage|F([1-9]|1[0-2])|[CMS]-.+)$/.test(k)) return k
  if (k.length === 1) return k
  return null
}

interface Term {
  id: string
  command: string
  cwd: string
  cols: number
  rows: number
  /** an interactive shell: what's typed + enter is a command, classified like bash */
  shell: boolean
  /** effect of starting it; keys to a non-shell app inherit this */
  effect: Effect
  /** what's been typed since the last enter (for classification) */
  line: string
  /** the pending line was recalled or edited in a way that can't be followed */
  lineUnknown: boolean
  started: number
  lastScreen: string
  /** a root shell may be open in it (started with sudo/su, or a privileged line was sent) */
  root: boolean
}

export interface Screen {
  text: string
  cursorRow: number
  cursorCol: number
  dead: boolean
  exitStatus: number | null
  title: string
}

/** strip trailing spaces + blank tail rows; returns the visible rows */
function tidy(raw: string): string[] {
  const rows = raw.replace(/\n$/, '').split('\n').map((r) => r.replace(/\s+$/, ''))
  // remain-on-exit appends a "Pane is dead (status N, …)" line; the header reports it instead
  while (rows.length && /^Pane is dead \(/.test(rows[rows.length - 1])) rows.pop()
  return rows
}

/**
 * turn capture-pane -e output into plain text where highlighted runs (reverse video,
 * and background colors when they're the exception rather than the theme) are wrapped
 * in ⟦ ⟧, because "which item is selected" often lives only in color
 */
export function markHighlights(raw: string): string {
  const lines = raw.replace(/\n$/, '').split('\n')
  type Run = { text: string; reverse: boolean; bg: boolean }
  const parsed: Run[][] = []
  let bgCells = 0
  let cells = 0
  for (const line of lines) {
    const runs: Run[] = []
    let reverse = false
    let bg = false
    let buf = ''
    const flush = () => {
      if (buf) runs.push({ text: buf, reverse, bg })
      buf = ''
    }
    for (let i = 0; i < line.length; i++) {
      if (line[i] === '\x1b' && line[i + 1] === '[') {
        const end = line.indexOf('m', i)
        if (end < 0) break
        const codes = line.slice(i + 2, end).split(';').map((c) => (c === '' ? 0 : Number(c)))
        flush()
        for (let j = 0; j < codes.length; j++) {
          const c = codes[j]
          if (c === 0) {
            reverse = false
            bg = false
          } else if (c === 7) reverse = true
          else if (c === 27) reverse = false
          else if ((c >= 40 && c <= 47) || (c >= 100 && c <= 107)) bg = true
          else if (c === 49) bg = false
          else if (c === 48) {
            bg = true
            j += codes[j + 1] === 5 ? 2 : 4
          } else if (c === 38) j += codes[j + 1] === 5 ? 2 : 4
        }
        i = end
        continue
      }
      if (line[i] === '\x1b') continue
      buf += line[i]
    }
    flush()
    for (const r of runs) {
      cells += r.text.length
      if (r.bg) bgCells += r.text.length
    }
    parsed.push(runs)
  }
  const bgIsTheme = cells > 0 && bgCells / cells > 0.5
  return parsed
    .map((runs) => {
      // close before trailing whitespace, open after leading whitespace: ⟦item⟧ not ⟦ item ⟧
      const close = (s: string) => s.replace(/(\s*)$/, '⟧$1')
      let out = ''
      let open = false
      for (const r of runs) {
        const marked = (r.reverse || (r.bg && !bgIsTheme)) && r.text.trim() !== ''
        if (marked && !open) {
          const lead = /^\s*/.exec(r.text)![0]
          out += lead + '⟦' + r.text.slice(lead.length)
          open = true
          continue
        }
        if (!marked && open && r.text.trim() !== '') {
          out = close(out)
          open = false
        }
        out += r.text
      }
      if (open) out = close(out)
      return out
    })
    .join('\n')
}

export class TerminalManager {
  readonly socket: string
  readonly #conf: string
  readonly #root: string
  readonly #terms = new Map<string, Term>()
  #next = 1
  #started = false

  static available(): boolean {
    try {
      execFileSync('tmux', ['-V'], { stdio: 'ignore', timeout: 3000 })
      return true
    } catch {
      return false
    }
  }

  constructor(opts: { root: string; sessionId: string; scratchDir: string }) {
    this.#root = opts.root
    // per process, not per session: a resumed session after a crash must not collide with the
    // dead process's tmux server ("duplicate session: t1")
    this.socket = `tack-${opts.sessionId}-${process.pid}`.replace(/[^\w.-]/g, '_')
    mkdirSync(opts.scratchDir, { recursive: true })
    this.#conf = join(opts.scratchDir, 'tmux.conf')
    writeFileSync(
      this.#conf,
      [
        'set -g status off',
        'set -g remain-on-exit on', // keep the final screen + exit status after the program ends
        'set -g history-limit 10000',
        'set -g escape-time 0',
        'set -g default-terminal tmux-256color',
        'set -g mouse off',
      ].join('\n') + '\n',
    )
  }

  attachCommand(id: string): string {
    return `tmux -L ${this.socket} attach -t ${id}`
  }

  #tmux(args: string[], timeout = 5000): Promise<string> {
    return new Promise((resolve, reject) => {
      execFile('tmux', ['-L', this.socket, '-f', this.#conf, ...args], { timeout, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) reject(new Error((stderr || err.message).trim()))
        else resolve(stdout)
      })
    })
  }

  get(id: string): Term | undefined {
    return this.#terms.get(id)
  }

  ids(): string[] {
    return [...this.#terms.keys()]
  }

  classifyStart(command: string, cwd: string): { shell: boolean; cls: Classification } {
    const sh = launchesShell(command)
    const cls = classifyCommand(command, { root: this.#root, cwd })
    if (sh && (cls.effect === 'read' || cls.effect === 'local')) {
      return { shell: true, cls: { effect: 'local', reason: `opens an interactive ${sh}; what you type into it is checked like bash` } }
    }
    return { shell: !!sh, cls }
  }

  /** the program in the terminal's foreground right now (what keys actually go to), '' if unknown */
  async foreground(id: string): Promise<string> {
    try {
      return (await this.#tmux(['display', '-p', '-t', id, '#{pane_current_command}'])).trim()
    } catch {
      return ''
    }
  }

  async start(command: string, cwd: string, cols: number, rows: number): Promise<Term> {
    if (this.#terms.size >= MAX_SESSIONS) throw new Error(`${MAX_SESSIONS} terminals are already open (${this.ids().join(', ')}). kill one first.`)
    const id = `t${this.#next++}`
    const { shell, cls } = this.classifyStart(command, cwd)
    await this.#tmux(['new-session', '-d', '-s', id, '-x', String(cols), '-y', String(rows), '-c', cwd, '-e', 'TACK_TERM=1', command])
    this.#started = true
    // an attached client must not resize what the agent sees. set per session: a global
    // `window-size manual` makes tmux 3.5a (debian 13) crash on the next new-session
    await this.#tmux(['set-option', '-t', id, 'window-size', 'manual']).catch(() => {})
    const t: Term = { id, command, cwd, cols, rows, shell, effect: cls.effect, line: '', lineUnknown: false, started: Date.now(), lastScreen: '', root: !!cls.privileged }
    this.#terms.set(id, t)
    return t
  }

  async screen(id: string, opts: { scrollback?: number; marks?: boolean } = {}): Promise<Screen> {
    const args = ['capture-pane', '-p', '-t', id]
    if (opts.marks !== false) args.push('-e')
    if (opts.scrollback) args.push('-S', String(-Math.min(opts.scrollback, 5000)))
    const raw = await this.#tmux(args)
    const info = (await this.#tmux(['display', '-p', '-t', id, '#{cursor_x}\t#{cursor_y}\t#{pane_dead}\t#{pane_dead_status}\t#{pane_current_command}'])).trim().split('\t')
    const text = tidy(opts.marks !== false ? markHighlights(raw) : raw).join('\n')
    return {
      text,
      cursorCol: Number(info[0]) + 1,
      cursorRow: Number(info[1]) + 1,
      dead: info[2] === '1',
      exitStatus: info[2] === '1' && info[3] !== '' ? Number(info[3]) : null,
      title: info[4] ?? '',
    }
  }

  async sendText(id: string, text: string): Promise<void> {
    if (text) await this.#tmux(['send-keys', '-t', id, '-l', text])
  }

  async sendKeys(id: string, keys: string[]): Promise<void> {
    if (keys.length) await this.#tmux(['send-keys', '-t', id, ...keys])
  }

  /** text then keys, `times` over, in ONE tmux invocation (commands chained with ";") */
  async sendBatch(id: string, text: string, keys: string[], times = 1): Promise<void> {
    const once: string[] = []
    if (text) once.push('send-keys', '-t', id, '-l', text)
    if (keys.length) once.push(...(once.length ? [';'] : []), 'send-keys', '-t', id, ...keys)
    if (!once.length) return
    const args: string[] = []
    for (let n = 0; n < times; n++) args.push(...(n ? [';'] : []), ...once)
    await this.#tmux(args)
  }

  /** resize the window (window-size is manual, so this sticks); the app gets SIGWINCH */
  async resize(id: string, cols: number, rows: number): Promise<void> {
    await this.#tmux(['resize-window', '-t', id, '-x', String(cols), '-y', String(rows)])
    const t = this.#terms.get(id)
    if (t) {
      t.cols = cols
      t.rows = rows
    }
  }

  async kill(id: string): Promise<void> {
    await this.#tmux(['kill-session', '-t', id]).catch(() => {})
    this.#terms.delete(id)
  }

  /** poll until the screen stops changing for quietMs (or maxMs passes: animated screens never settle) */
  async settle(id: string, quietMs: number, maxMs: number, signal?: AbortSignal): Promise<Screen & { settled: boolean }> {
    const deadline = Date.now() + maxMs
    let last = await this.screen(id)
    let stableSince = Date.now()
    while (Date.now() < deadline && !signal?.aborted) {
      await sleep(Math.min(100, quietMs))
      const now = await this.screen(id)
      if (now.text !== last.text || now.cursorRow !== last.cursorRow || now.cursorCol !== last.cursorCol) {
        last = now
        stableSince = Date.now()
      } else if (Date.now() - stableSince >= quietMs || now.dead) {
        return { ...now, settled: true }
      }
    }
    return { ...last, settled: last.dead }
  }

  /** the screen with its escape codes made visible (␛[1;31m…), for checking colours */
  async rawScreen(id: string): Promise<string> {
    const raw = await this.#tmux(['capture-pane', '-p', '-e', '-t', id])
    return tidy(raw.replace(/\x1b/g, '␛')).join('\n')
  }

  async shutdown(): Promise<void> {
    this.#terms.clear()
    if (this.#started) {
      // tmux leaves its socket file behind after kill-server; ask where it is first, then tidy up
      const sock = (await this.#tmux(['display', '-p', '#{socket_path}']).catch(() => '')).trim()
      await this.#tmux(['kill-server']).catch(() => {})
      if (sock && basename(sock) === this.socket) await unlink(sock).catch(() => {})
    }
    this.#started = false
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

function age(ms: number): string {
  const s = Math.round(ms / 1000)
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m${s % 60}s` : `${Math.floor(s / 3600)}h${Math.floor((s % 3600) / 60)}m`
}

export function renderScreen(t: Term, s: Screen, note?: string): string {
  const state = s.dead ? `exited ${s.exitStatus ?? '?'}` : 'running'
  const rows = s.text.split('\n')
  const width = String(Math.max(rows.length, 1)).length
  const body = rows.length && s.text ? rows.map((r, i) => `${String(i + 1).padStart(width)}│${r}`).join('\n') : '(blank screen)'
  const blank = t.rows - rows.length
  const header = `[term ${t.id} · ${t.command.length > 60 ? t.command.slice(0, 57) + '…' : t.command} · ${t.cols}x${t.rows} · ${state} · cursor row ${s.cursorRow} col ${s.cursorCol}${note ? ` · ${note}` : ''}]`
  return `${header}\n${body}${blank > 0 && s.text ? `\n[rows ${rows.length + 1}-${t.rows} blank]` : ''}`
}

/**
 * the screen relative to what the model last saw: only the rows that changed (a keypress
 * usually touches a few), or the whole screen when most of it changed or it never saw one
 */
export function renderDelta(t: Term, s: Screen, seen: string, note?: string): string {
  if (!seen) return renderScreen(t, s, note)
  const now = s.text.split('\n')
  const was = seen.split('\n')
  const changed: number[] = []
  for (let r = 0; r < Math.max(now.length, was.length); r++) if ((now[r] ?? '') !== (was[r] ?? '')) changed.push(r)
  const used = Math.max(now.filter((l) => l.trim()).length, 1)
  if (changed.length > Math.max(4, used * 0.6)) return renderScreen(t, s, note)
  const state = s.dead ? `exited ${s.exitStatus ?? '?'}` : 'running'
  const what = changed.length ? `${changed.length} row${changed.length === 1 ? '' : 's'} changed; snapshot shows the whole screen` : 'screen unchanged'
  const header = `[term ${t.id} · ${t.command.length > 60 ? t.command.slice(0, 57) + '…' : t.command} · ${t.cols}x${t.rows} · ${state} · cursor row ${s.cursorRow} col ${s.cursorCol} · ${[note, what].filter(Boolean).join(' · ')}]`
  const w = String(Math.max(now.length, was.length, 1)).length
  return [header, ...changed.map((r) => `${String(r + 1).padStart(w)}│${now[r] ?? ''}`)].join('\n')
}

interface TermInput {
  action: 'start' | 'send' | 'snapshot' | 'wait' | 'kill' | 'list' | 'resize'
  id?: string
  command?: string
  cwd?: string
  cols?: number
  rows?: number
  text?: string
  keys?: string[]
  pattern?: string
  timeout?: number
  quiet_ms?: number
  scrollback?: number
  repeat?: number
  interval_ms?: number
  frames?: number
  ansi?: boolean
}

const err = (what: string, next: string): ToolResult => ({ isError: true, content: `Error: ${what}\nNext: ${next}` })

export function termTool(tm: TerminalManager): ToolSpec<TermInput> {
  const need = (input: TermInput): Term | ToolResult => {
    if (!input.id && tm.ids().length === 1) input.id = tm.ids()[0]
    if (!input.id) return err(`${input.action} needs an id.`, tm.ids().length ? `pass id; open terminals: ${tm.ids().join(', ')}.` : 'start one with action "start" first.')
    const t = tm.get(input.id)
    return t ?? err(`no terminal "${input.id}".`, tm.ids().length ? `open terminals: ${tm.ids().join(', ')}.` : 'start one with action "start".')
  }

  const classifyTerm = async (i: TermInput, ctx: ToolContext): Promise<Classification> => {
      if (i.action === 'snapshot' || i.action === 'wait' || i.action === 'list') return { effect: 'read' }
      if (i.action === 'kill') return { effect: 'local', reason: `stops terminal ${i.id}` }
      if (i.action === 'resize') return { effect: 'local', reason: `resizes terminal ${i.id ?? ''}` }
      if (i.action === 'start') {
        const cwd = i.cwd ? resolvePath(ctx.root, i.cwd) : ctx.root
        return tm.classifyStart(i.command ?? '', cwd).cls
      }
      // send
      const t = tm.get(i.id ?? (tm.ids().length === 1 ? tm.ids()[0] : ''))
      if (!t) return { effect: 'read' } // run() reports the bad id
      const inherited: Classification = { effect: t.effect === 'read' ? 'local' : t.effect, reason: `keys to ${t.command}` }
      // judge by what's in the foreground now, not by what was started: a tui can drop to a shell, a shell can start python
      const fg = basename((await tm.foreground(t.id)).replace(/^-/, ''))
      const shell = fg ? SHELLS.has(fg) : t.shell
      // `node game.js` and a node repl both report "node". it's a repl only when the terminal was
      // started as a bare interpreter, or a different program has since taken the foreground
      // (a shell that started python). an app's keys are the app's, so they inherit its effect
      const words = t.command.trim().split(/\s+/).filter((w) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w))
      const started = basename(words[0] ?? '').toLowerCase()
      const bare = words.slice(1).every((w) => w.startsWith('-') && w !== '-c' && w !== '-e' && w !== '-m') || words.includes('-i')
      const same = (a: string, b: string) => a.toLowerCase().replace(/[\d.]+$/, '') === b.toLowerCase().replace(/[\d.]+$/, '')
      const repl = fg ? REPL.test(fg) && (bare || !same(fg, started)) : false
      if (!shell && !repl) return { ...inherited, exclusive: true }
      const keys = (i.keys ?? []).map((k) => tmuxKey(k) ?? k)
      // ctrl-x ctrl-e (or esc v in vi mode) hands the line to $EDITOR and runs it when the editor exits,
      // with no enter for us to see; escape sequences can also recall history
      if (shell && (keys.some((k) => k === 'C-x' || k === 'Escape' || /^M-/.test(k)) || /[\x18\x1b]/.test(i.text ?? ''))) {
        return { effect: 'process', reason: `sends editing keys to the shell in terminal ${t.id} (ctrl-x / escape / alt), which can run the line without an enter` }
      }
      const { submitted } = replayLine({ line: t.line, unknown: t.lineUnknown }, i.text ?? '', keys)
      if (!submitted.length) return { effect: 'read', reason: 'typing without running anything', exclusive: true }
      if (shell && submitted.some((l) => l.unknown)) {
        return { effect: 'process', reason: `runs a line in terminal ${t.id} that the shell recalled or completed (history, tab, cursor keys), so it can't be checked first` }
      }
      const line = submitted.map((l) => l.line).filter((l) => l.trim()).join('\n')
      if (!line.trim()) return { effect: 'read' }
      const shown = line.length > 80 ? line.slice(0, 77) + '…' : line
      if (repl && !shell) {
        const cls = classifyCode(line, { root: ctx.root, cwd: t.cwd })
        const effect = cls.effect === 'local' && inherited.effect !== 'local' ? inherited.effect : cls.effect
        return { ...cls, effect, reason: `runs in the ${fg} repl in terminal ${t.id}: ${shown}${cls.reason ? ` (${cls.reason})` : ''}` }
      }
      if (HISTORY.test(line)) return { effect: 'process', reason: `runs a command from shell history in terminal ${t.id} (${shown}), which can't be checked first` }
      const cls = classifyCommand(line, { root: ctx.root, cwd: t.cwd, scratch: ctx.scratchDir })
      return { ...cls, reason: `runs in terminal ${t.id}: ${shown}${cls.reason ? ` (${cls.reason})` : ''}` }
    }

  return {
    name: 'term',
    description: `A real terminal (pty in a private tmux, default 120x40) you can see and type into: TUIs, REPLs, debuggers, prompts. Screens come back as numbered rows; highlighted text (reverse video or background colour, often how selection is shown) is wrapped in ⟦ ⟧.
- start {command, cwd?, cols?, rows?}: launch; returns the first screen.
- send {text?, keys?, repeat?, interval_ms?}: type text, then press keys (enter, esc, tab, up, ctrl-c, alt-x, f5, …), repeat times. Returns the rows that changed since you last saw the screen, once it settles (or after ~1.5s if it keeps moving).
- snapshot {frames?, interval_ms?, scrollback?, ansi?}: the full screen. frames samples it repeatedly (later frames show only changed rows); ansi shows raw colour codes.
- wait {pattern?, timeout?, quiet_ms?}: until a regex appears on screen, it goes quiet, or the program exits.
- resize {cols, rows}: change the size (the program gets SIGWINCH); returns the redrawn screen.
- kill, list. id can be left out when one terminal is open.
Programs keep running between calls, and the final screen and exit status stay readable after exit. The user can attach and type too. A line run in a shell pane is checked like a bash command.`,
    input_schema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['start', 'send', 'snapshot', 'wait', 'kill', 'list', 'resize'] },
        id: { type: 'string' },
        command: { type: 'string' },
        cwd: { type: 'string' },
        cols: { type: 'integer', minimum: 20, maximum: 300 },
        rows: { type: 'integer', minimum: 5, maximum: 100 },
        text: { type: 'string', description: 'typed literally' },
        keys: { type: 'array', items: { type: 'string' } },
        pattern: { type: 'string' },
        timeout: { type: 'number', minimum: 0.1, maximum: 600, description: 'seconds (default 30)' },
        quiet_ms: { type: 'integer', minimum: 50, maximum: 60000 },
        scrollback: { type: 'integer', minimum: 1, maximum: 5000 },
        repeat: { type: 'integer', minimum: 1, maximum: 500 },
        interval_ms: { type: 'integer', minimum: 0, maximum: 5000, description: 'between repeats (default 50) or frames (default 200)' },
        frames: { type: 'integer', minimum: 1, maximum: 30 },
        ansi: { type: 'boolean' },
      },
      required: ['action'],
      additionalProperties: false,
    },

    summarize(i) {
      if (i.action === 'start') return `term start ${i.command ?? ''}`
      if (i.action === 'send') {
        const parts = [i.text ? JSON.stringify(i.text.length > 40 ? i.text.slice(0, 37) + '…' : i.text) : '', ...(i.keys ?? [])].filter(Boolean)
        return `term ${i.id ?? ''} ← ${parts.join(' ')}${(i.repeat ?? 1) > 1 ? ` ×${i.repeat}` : ''}`.replace('term  ←', 'term ←')
      }
      if (i.action === 'wait') return `term ${i.id ?? ''} wait${i.pattern ? ` /${i.pattern}/` : ''}`
      if (i.action === 'snapshot' && (i.frames ?? 1) > 1) return `term ${i.id ?? ''} snapshot ×${i.frames}`
      if (i.action === 'resize') return `term ${i.id ?? ''} resize ${i.cols ?? ''}x${i.rows ?? ''}`
      return `term ${i.action}${i.id ? ` ${i.id}` : ''}`
    },

    async classify(i, ctx): Promise<Classification> {
      let c = await classifyTerm(i, ctx)
      if (i.action === 'send') {
        const t = tm.get(i.id ?? (tm.ids().length === 1 ? tm.ids()[0] : ''))
        // once a root shell is open in a terminal (started with sudo, or `sudo -s` typed into it),
        // everything that runs there runs as root: each line is the human's call
        // any line submitted there (even `ls`) runs as root; typing without enter doesn't run anything
        const keys = (i.keys ?? []).map((k) => tmuxKey(k) ?? k)
        const submits = t ? replayLine({ line: t.line, unknown: t.lineUnknown }, i.text ?? '', keys).submitted.length > 0 : false
        if (t?.root && submits) c = { ...c, privileged: c.privileged ?? `runs in terminal ${t.id}, where a root shell (sudo/su) may be open` }
        if (t && c.privileged) t.root = true
      }
      // keystrokes change what any other call would see (a snapshot of the same screen), so a
      // send never runs alongside anything, whatever its permission class
      return i.action === 'send' || i.action === 'resize' ? { ...c, exclusive: true } : c
    },
    async run(i, ctx: ToolContext): Promise<ToolResult> {
      try {
        switch (i.action) {
          case 'list': {
            const ids = tm.ids()
            if (!ids.length) return { content: 'No terminals open.' }
            const rows = await Promise.all(
              ids.map(async (id) => {
                const t = tm.get(id)!
                const s = await tm.screen(id, { marks: false }).catch(() => null)
                const state = !s ? 'gone' : s.dead ? `exited ${s.exitStatus}` : 'running'
                return `  ${id}  ${state.padEnd(9)} ${age(Date.now() - t.started).padEnd(7)} ${t.cols}x${t.rows}  ${t.command}`
              }),
            )
            return { content: `${ids.length} terminal(s)\n${rows.join('\n')}` }
          }
          case 'start': {
            if (!i.command?.trim()) return err('start needs a command.', 'pass command, e.g. "npm run dev" or "bash".')
            const cwd = i.cwd ? resolvePath(ctx.root, i.cwd) : ctx.root
            const t = await tm.start(i.command, cwd, i.cols ?? 120, i.rows ?? 40)
            const s = await tm.settle(t.id, 400, 2500, ctx.signal)
            t.lastScreen = s.text
            ctx.emit({ type: 'notice', agentId: ctx.agentId, level: 'info', text: `terminal ${t.id} started (${i.command}). watch or take over: ${tm.attachCommand(t.id)}  (detach: ctrl-b d)` })
            const where = isInside(ctx.root, cwd) ? displayPath(ctx.root, cwd) : cwd
            return { content: renderScreen(t, s, where !== '.' ? `cwd ${where}` : undefined), display: { kind: 'text', text: s.text } }
          }
          case 'send': {
            const t = need(i)
            if ('content' in t) return t
            const keys: string[] = []
            for (const k of i.keys ?? []) {
              const mapped = tmuxKey(k)
              if (!mapped) return err(`unknown key "${k}".`, 'use names like enter, esc, tab, up, ctrl-c, alt-x, f5, pageup, or send literal characters with text.')
              keys.push(mapped)
            }
            if (!i.text && !keys.length) return err('send needs text or keys.', 'pass text to type and/or keys to press.')
            const before = await tm.screen(t.id).catch(() => null)
            if (before?.dead) return err(`terminal ${t.id} has exited (status ${before.exitStatus}).`, `read its last screen with snapshot, or start a new one.`)
            const repeat = Math.max(1, Math.min(500, i.repeat ?? 1))
            const gap = Math.max(0, Math.min(5000, i.interval_ms ?? 50))
            if (repeat * gap > 60_000) return err(`repeat × interval_ms is ${((repeat * gap) / 1000).toFixed(0)}s; the cap is 60s.`, 'use fewer repeats or a shorter interval, or split it across calls.')
            // one tmux call per press (or one for all of them when there's no interval)
            const batched = gap === 0 ? repeat : 1
            if (batched > 1) await tm.sendBatch(t.id, i.text ?? '', keys, batched)
            for (let n = 0; n < repeat; n++) {
              if (ctx.signal.aborted) break
              if (batched === 1) {
                if (n > 0 && gap) await sleep(gap)
                await tm.sendBatch(t.id, i.text ?? '', keys)
              }
              // track the pending line so the next enter is classified with all of it
              const { after } = replayLine({ line: t.line, unknown: t.lineUnknown }, i.text ?? '', keys)
              t.line = after.line
              t.lineUnknown = after.unknown
            }
            const s = await tm.settle(t.id, i.quiet_ms ?? 300, 1500, ctx.signal)
            const seen = t.lastScreen
            t.lastScreen = s.text
            const note = s.text !== (before?.text ?? '') && !s.settled ? 'still changing after 1.5s (animated?); use snapshot with frames to watch it' : undefined
            return { content: renderDelta(t, s, seen, [repeat > 1 ? `sent ×${repeat}` : '', note ?? ''].filter(Boolean).join(' · ') || undefined) }
          }
          case 'snapshot': {
            const t = need(i)
            if ('content' in t) return t
            if (i.ansi) {
              const raw = await tm.rawScreen(t.id)
              return { content: `[term ${t.id} · raw escape codes shown as ␛ · ${t.cols}x${t.rows}]\n${raw}` }
            }
            const frames = Math.max(1, Math.min(30, i.frames ?? 1))
            const s = await tm.screen(t.id, { scrollback: i.scrollback })
            const note = s.text === t.lastScreen ? 'unchanged since your last look' : undefined
            if (frames === 1) {
              t.lastScreen = s.text
              return { content: renderScreen(t, s, note) }
            }
            // a filmstrip: the first frame in full, then only what changed, so motion is cheap to see
            const gap = Math.max(20, Math.min(5000, i.interval_ms ?? 200))
            const parts = [renderScreen(t, s, `frame 1 of ${frames}`)]
            let prev = s.text.split('\n')
            const t0 = Date.now()
            for (let f = 2; f <= frames && !ctx.signal.aborted; f++) {
              await sleep(gap)
              const cur = await tm.screen(t.id)
              const rows = cur.text.split('\n')
              const changed: number[] = []
              for (let r = 0; r < Math.max(rows.length, prev.length); r++) if ((rows[r] ?? '') !== (prev[r] ?? '')) changed.push(r)
              const at = `+${Date.now() - t0}ms`
              if (!changed.length) parts.push(`[frame ${f} · ${at} · no change]`)
              else {
                const w = String(Math.max(rows.length, 1)).length
                const span = changed.length > 1 ? `rows ${changed[0] + 1}-${changed[changed.length - 1] + 1}` : `row ${changed[0] + 1}`
                parts.push(`[frame ${f} · ${at} · ${changed.length} changed (${span})${cur.dead ? ` · exited ${cur.exitStatus}` : ''}]\n${changed.map((r) => `${String(r + 1).padStart(w)}│${rows[r] ?? ''}`).join('\n')}`)
              }
              prev = rows
              if (cur.dead) break
              t.lastScreen = cur.text
            }
            return { content: parts.join('\n') }
          }
          case 'wait': {
            const t = need(i)
            if ('content' in t) return t
            let re: RegExp | null = null
            if (i.pattern) {
              try {
                re = new RegExp(i.pattern, 'm')
              } catch (e) {
                return err(`invalid pattern: ${(e as Error).message}`, 'fix the regex (javascript syntax).')
              }
            }
            const timeoutMs = Math.min(600, i.timeout ?? 30) * 1000
            const quietMs = i.quiet_ms ?? 1000
            const deadline = Date.now() + timeoutMs
            const started = Date.now()
            let last = await tm.screen(t.id)
            let stableSince = Date.now()
            let reason = ''
            for (;;) {
              if (re && re.test(last.text)) {
                reason = `matched /${i.pattern}/ after ${((Date.now() - started) / 1000).toFixed(1)}s`
                break
              }
              if (last.dead) {
                reason = `program exited ${last.exitStatus}`
                break
              }
              if (!re && Date.now() - stableSince >= quietMs) {
                reason = `screen quiet for ${(quietMs / 1000).toFixed(1)}s`
                break
              }
              if (Date.now() >= deadline) {
                reason = `timed out after ${(timeoutMs / 1000).toFixed(0)}s${re ? ` without matching /${i.pattern}/` : ''}`
                break
              }
              if (ctx.signal.aborted) {
                reason = 'interrupted by the user'
                break
              }
              await sleep(150)
              const now = await tm.screen(t.id)
              if (now.text !== last.text) stableSince = Date.now()
              last = now
            }
            t.lastScreen = last.text
            return { content: renderScreen(t, last, reason) }
          }
          case 'resize': {
            const t = need(i)
            if ('content' in t) return t
            if (!i.cols && !i.rows) return err('resize needs cols and/or rows.', 'pass cols (20-300) and/or rows (5-100).')
            await tm.resize(t.id, i.cols ?? t.cols, i.rows ?? t.rows)
            const s = await tm.settle(t.id, 300, 1500, ctx.signal)
            t.lastScreen = s.text
            return { content: renderScreen(t, s, `resized to ${t.cols}x${t.rows}`) }
          }
          case 'kill': {
            const t = need(i)
            if ('content' in t) return t
            const s = await tm.screen(t.id, { marks: false }).catch(() => null)
            await tm.kill(t.id)
            return { content: `Killed terminal ${t.id} (${t.command})${s?.dead ? `; it had already exited ${s.exitStatus}` : ''}.` }
          }
        }
      } catch (e) {
        return err(`term ${i.action} failed: ${(e as Error).message}`, 'check the id with list; if tmux itself is broken, fall back to bash/job.')
      }
    },
  }
}
