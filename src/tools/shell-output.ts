// the bash/job output pipeline (research/03 §4.7, §4.8): ansi stripped, carriage-return
// redraws collapsed to their final state, runs of identical lines collapsed, long lines
// clipped, and head + tail kept with the middle spilled to a file the model can read.
import { closeSync, mkdirSync, openSync, renameSync, writeFileSync, writeSync, copyFileSync, unlinkSync } from 'node:fs'
import { dirname } from 'node:path'
import { StringDecoder } from 'node:string_decoder'

/** spill files and job logs stop growing here (per command / per job) */
export const SPILL_CAP_BYTES = 64 * 1024 * 1024

// ~1.5k + ~2.5k tokens: errors cluster at the end, so the tail gets more. the full output is spilled to a file
export const HEAD_BYTES = 6 * 1024
export const TAIL_BYTES = 10 * 1024
export const LINE_CAP = 2000

// csi, osc (bel or st terminated), dcs/pm/apc strings, two-char escapes, 8-bit csi
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[PX^_][^\x1b]*(?:\x1b\\)?|\x1b[ -/]*[0-~]|\x9b[0-?]*[ -/]*[@-~]/g

/** one line of terminal output -> what a person would see once it finished redrawing */
export function cleanLine(line: string): string {
  let s = line.includes('\x1b') || line.includes('\x9b') ? line.replace(ANSI, '') : line
  if (s.includes('\r')) {
    const segs = s.split('\r')
    s = ''
    for (let i = segs.length - 1; i >= 0; i--) {
      if (segs[i] !== '') {
        s = segs[i]
        break
      }
    }
  }
  if (s.includes('\b')) {
    let prev
    do {
      prev = s
      s = s.replace(/[^\x08]\x08/g, '')
    } while (s !== prev)
  }
  // eslint-disable-next-line no-control-regex
  return /[\x00-\x08\x0b-\x1f\x7f]/.test(s) ? s.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '') : s
}

export function stripAnsi(text: string): string {
  return text.split('\n').map(cleanLine).join('\n')
}

/** splits a byte stream into cleaned lines. the unfinished last line is kept aside */
export class LineSplitter {
  #partial = ''
  #decoder = new StringDecoder('utf8')
  onLines: (lines: string[]) => void
  constructor(onLines: (lines: string[]) => void) {
    this.onLines = onLines
  }
  write(chunk: Buffer | string): void {
    const s = this.#partial + (typeof chunk === 'string' ? chunk : this.#decoder.write(chunk))
    const parts = s.split('\n')
    this.#partial = parts.pop() ?? ''
    if (this.#partial.length > 1_000_000) {
      parts.push(this.#partial)
      this.#partial = ''
    }
    if (parts.length) this.onLines(parts.map(cleanLine))
  }
  end(): void {
    const s = this.#partial + this.#decoder.end()
    this.#partial = ''
    if (s) this.onLines([cleanLine(s)])
  }
  /** the current unfinished line, cleaned ('' if none) */
  get partial(): string {
    return this.#partial ? cleanLine(this.#partial) : ''
  }
}

export type SpillTarget =
  /** write the full output to this file if (and only if) it gets truncated */
  | { kind: 'write'; path: () => string }
  /** the full output already lives in this file (a job log) */
  | { kind: 'existing'; path: string }

interface Entry {
  text: string
  count: number
  /** bytes of one raw occurrence incl. newline */
  raw: number
}

/** collects cleaned lines and renders them as head + [omitted …] + tail */
export class Capture {
  lines = 0
  bytes = 0
  spillPath: string | null = null
  spillError: string | null = null
  /** the spill file hit SPILL_CAP_BYTES and stopped growing */
  spillCapped = false
  #written = 0
  #head: Entry[] = []
  #headSize = 0
  #headFull = false
  #tail: Entry[] = []
  #tailSize = 0
  #omittedLines = 0
  #omittedBytes = 0
  #cur: Entry | null = null
  #all: string[] | null = []
  #allSize = 0
  #fd: number | null = null
  #pending = ''
  #opts: { spill: SpillTarget; display: (abs: string) => string; headBytes: number; tailBytes: number }

  constructor(opts: { spill: SpillTarget; display: (abs: string) => string; headBytes?: number; tailBytes?: number }) {
    this.#opts = { headBytes: HEAD_BYTES, tailBytes: TAIL_BYTES, ...opts }
    if (opts.spill.kind === 'existing') this.spillPath = opts.spill.path
  }

  push(lines: string[]): void {
    for (const line of lines) this.#push(line)
  }

  #push(line: string): void {
    const raw = Buffer.byteLength(line) + 1
    this.lines++
    this.bytes += raw
    if (this.#all) {
      this.#all.push(line)
      this.#allSize += raw
      if (this.#allSize > this.#opts.headBytes + this.#opts.tailBytes) this.#startSpill()
    } else if (this.#fd !== null) {
      this.#pending += line + '\n'
      if (this.#pending.length > 64 * 1024) this.#flush()
    }
    if (this.#cur && this.#cur.text === line) {
      this.#cur.count++
      return
    }
    if (this.#cur) this.#place(this.#cur)
    this.#cur = { text: line, count: 1, raw }
  }

  #startSpill(): void {
    const all = this.#all!
    this.#all = null
    if (this.#opts.spill.kind !== 'write') return
    try {
      const path = this.#opts.spill.path()
      mkdirSync(dirname(path), { recursive: true })
      this.#fd = openSync(path, 'w')
      this.spillPath = path
      this.#pending = all.join('\n') + '\n'
      this.#flush()
    } catch (err) {
      this.spillError = (err as Error).message
    }
  }

  #flush(): void {
    if (this.#fd === null || !this.#pending) return
    try {
      const room = SPILL_CAP_BYTES - this.#written
      if (Buffer.byteLength(this.#pending) > room) {
        // a runaway command (`yes`, `seq 1 1e12`) must not fill the disk: stop the file here.
        // head + tail stay in memory, so the result is still complete in shape
        writeSync(this.#fd, Buffer.from(this.#pending).subarray(0, Math.max(0, room)))
        writeSync(this.#fd, `\n[tack: log capped at ${SPILL_CAP_BYTES / 1024 / 1024} MB; later output kept only as the tail shown in the result]\n`)
        closeSync(this.#fd)
        this.#fd = null
        this.spillCapped = true
      } else {
        writeSync(this.#fd, this.#pending)
        this.#written += Buffer.byteLength(this.#pending)
      }
    } catch (err) {
      this.spillError = (err as Error).message
    }
    this.#pending = ''
  }

  #place(e: Entry): void {
    const size = renderEntry(e).length + 1
    if (!this.#headFull && this.#headSize + size <= this.#opts.headBytes) {
      this.#head.push(e)
      this.#headSize += size
      return
    }
    this.#headFull = true
    this.#tail.push(e)
    this.#tailSize += size
    while (this.#tailSize > this.#opts.tailBytes && this.#tail.length > 1) {
      const out = this.#tail.shift()!
      this.#tailSize -= renderEntry(out).length + 1
      this.#omittedLines += out.count
      this.#omittedBytes += out.raw * out.count
    }
  }

  /** stop collecting into a temp spill and move everything so far into `path` (a job log); returns its size in bytes */
  moveTo(path: string): number {
    mkdirSync(dirname(path), { recursive: true })
    if (this.#fd !== null && this.spillPath) {
      this.#flush()
      closeSync(this.#fd)
      this.#fd = null
      try {
        renameSync(this.spillPath, path)
      } catch {
        copyFileSync(this.spillPath, path)
        try {
          unlinkSync(this.spillPath)
        } catch {
          /* best effort */
        }
      }
    } else {
      writeFileSync(path, this.#all && this.#all.length ? this.#all.join('\n') + '\n' : '')
    }
    this.#all = null
    return this.bytes
  }

  /** the last n rendered lines (for "output so far") */
  lastLines(n: number): string[] {
    const entries = [...this.#head, ...this.#tail, ...(this.#cur ? [this.#cur] : [])]
    const out: string[] = []
    for (let i = entries.length - 1; i >= 0 && out.length < n; i--) {
      const r = renderEntry(entries[i]).split('\n')
      out.unshift(...r.slice(-(n - out.length)))
    }
    return out
  }

  /** render the collected output (no trailer). '' when nothing was printed */
  finish(): string {
    if (this.#cur) {
      this.#place(this.#cur)
      this.#cur = null
    }
    this.#flush()
    if (this.#fd !== null) {
      try {
        closeSync(this.#fd)
      } catch {
        /* ignore */
      }
      this.#fd = null
    }
    const parts = this.#head.map(renderEntry)
    if (this.#omittedLines > 0) {
      const where = this.spillPath
        ? `full output: ${this.#opts.display(this.spillPath)} · read or grep it`
        : `the full output couldn't be saved${this.spillError ? `: ${this.spillError}` : ''}`
      parts.push(`… [omitted ${this.#omittedLines.toLocaleString('en-US')} lines (${fmtBytes(this.#omittedBytes)}) · ${where}] …`)
    }
    parts.push(...this.#tail.map(renderEntry))
    return parts.join('\n')
  }

  get truncated(): boolean {
    return this.#omittedLines > 0
  }
}

function clip(text: string): string {
  return text.length > LINE_CAP ? `${text.slice(0, LINE_CAP)}…[+${text.length - LINE_CAP} chars]` : text
}

function renderEntry(e: Entry): string {
  const t = clip(e.text)
  if (e.count === 1) return t
  if (e.count === 2) return `${t}\n${t}`
  return `${t}  [repeated ${e.count}×]`
}

export function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`
}

export function fmtDuration(ms: number): string {
  const s = ms / 1000
  if (s < 60) return `${s.toFixed(1)}s`
  if (s < 3600) return `${Math.floor(s / 60)}m${Math.floor(s % 60)}s`
  return `${Math.floor(s / 3600)}h${Math.floor((s % 3600) / 60)}m`
}

/** "3m ago" style, for job lists */
export function fmtAgo(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s ago`
  if (s < 3600) return `${Math.floor(s / 60)}m ago`
  return `${Math.floor(s / 3600)}h${Math.floor((s % 3600) / 60)}m ago`
}
