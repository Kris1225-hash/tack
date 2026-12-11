// shared helpers for the file tools (fs.ts): house-style results, text decoding,
// binary sniffing, cat -n formatting, path canonicalization, did-you-mean and a
// small process runner for rg/fd/git.
import { spawn } from 'node:child_process'
import { readdirSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import type { Classification, ToolContext, ToolResult } from '../types.ts'
import { credentialPath, resolvePath } from './paths.ts'

/** knobs for tests and odd machines: set a backend to false to force the node fallback */
export interface FsToolOptions {
  rg?: boolean
  fd?: boolean
  git?: boolean
  /** sips / imagemagick for shrinking oversized images */
  imageTools?: boolean
}

// ---------------------------------------------------------------- results

/** the §4.5 error shape: `Error: …` / evidence / `Next: …` */
export function fail(what: string, evidence: string | null | undefined, next: string): ToolResult {
  return { isError: true, content: `Error: ${what}${evidence ? `\n${evidence}` : ''}\nNext: ${next}` }
}

export function plural(n: number, word: string, many = `${word}s`): string {
  return `${n.toLocaleString('en-US')} ${n === 1 ? word : many}`
}

/** "812 B", "4.1 KB", "1.4 MB" */
export function humanSize(n: number): string {
  if (n < 1024) return `${n} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let v = n / 1024
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`
}

/** compact size column for directory listings: "812", "4.1K", "12M" */
export function shortSize(n: number): string {
  if (n < 1024) return String(n)
  const units = ['K', 'M', 'G', 'T']
  let v = n / 1024
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)}${units[i]}`
}

// ---------------------------------------------------------------- text

export const LINE_CAP = 2000

/** cat -n: number right-aligned to width 6, a tab, the line */
export function numbered(n: number, line: string): string {
  return `${String(n).padStart(6)}\t${line}`
}

/** clip one line to `max` chars with the house `…[+N chars]` marker */
export function clipLine(line: string, max = LINE_CAP): { text: string; clipped: boolean } {
  if (line.length <= max) return { text: line, clipped: false }
  return { text: `${line.slice(0, max)}…[+${(line.length - max).toLocaleString('en-US')} chars]`, clipped: true }
}

const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g
export function stripAnsi(s: string): string {
  return s.includes('\x1b') ? s.replace(ANSI, '') : s
}

export function countLines(text: string): number {
  if (text === '') return 0
  return text.split('\n').length - (text.endsWith('\n') ? 1 : 0)
}

/** split into display lines: a trailing newline doesn't make an extra empty line */
export function splitLines(text: string): string[] {
  if (text === '') return []
  const lines = text.split('\n')
  if (text.endsWith('\n')) lines.pop()
  return lines
}

export type Encoding = 'utf8' | 'utf16le' | 'utf16be'

export interface Decoded {
  text: string
  encoding: Encoding
  bom: boolean
  /** false when the bytes aren't valid in the detected encoding (shown lossily) */
  valid: boolean
}

/** decode file bytes as text, or null when they look binary */
export function decodeText(buf: Buffer): Decoded | null {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return { text: buf.subarray(2).toString('utf16le'), encoding: 'utf16le', bom: true, valid: true }
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const body = Buffer.from(buf.subarray(2))
    if (body.length % 2 === 0) body.swap16()
    return { text: body.toString('utf16le'), encoding: 'utf16be', bom: true, valid: true }
  }
  const bom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf
  const body = bom ? buf.subarray(3) : buf
  if (looksBinary(body)) return null
  let valid = true
  try {
    new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(body)
  } catch {
    valid = false
  }
  return { text: body.toString('utf8'), encoding: 'utf8', bom, valid }
}

/** NUL bytes or lots of control characters in the first 8 KB */
export function looksBinary(buf: Buffer): boolean {
  const n = Math.min(buf.length, 8192)
  if (n === 0) return false
  let control = 0
  for (let i = 0; i < n; i++) {
    const b = buf[i]
    if (b === 0) return true
    if (b < 32 && b !== 9 && b !== 10 && b !== 13 && b !== 12 && b !== 8 && b !== 27) control++
  }
  return control / n > 0.1
}

export function encodeText(text: string, encoding: Encoding, bom: boolean): Buffer {
  if (encoding === 'utf16le') return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')])
  if (encoding === 'utf16be') {
    const body = Buffer.from(text, 'utf16le')
    body.swap16()
    return Buffer.concat([Buffer.from([0xfe, 0xff]), body])
  }
  const body = Buffer.from(text, 'utf8')
  return bom ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), body]) : body
}

/** every newline is part of a CRLF pair (and there's at least one) */
export function isCRLF(text: string): boolean {
  const crlf = text.split('\r\n').length - 1
  if (crlf === 0) return false
  const lf = text.split('\n').length - 1
  return crlf === lf
}

const MAGIC: Array<[number[] | string, string, number?]> = [
  [[0x7f, 0x45, 0x4c, 0x46], 'ELF executable'],
  [[0xcf, 0xfa, 0xed, 0xfe], 'Mach-O'],
  [[0xce, 0xfa, 0xed, 0xfe], 'Mach-O'],
  [[0xca, 0xfe, 0xba, 0xbe], 'Mach-O universal / Java class'],
  [[0x4d, 0x5a], 'PE / Windows executable'],
  [[0x50, 0x4b, 0x03, 0x04], 'zip archive'],
  [[0x1f, 0x8b], 'gzip'],
  [[0x28, 0xb5, 0x2f, 0xfd], 'zstd'],
  [[0xfd, 0x37, 0x7a, 0x58, 0x5a], 'xz'],
  [[0x42, 0x5a, 0x68], 'bzip2'],
  [[0x37, 0x7a, 0xbc, 0xaf], '7z archive'],
  ['SQLite format 3', 'SQLite database'],
  [[0x00, 0x61, 0x73, 0x6d], 'WebAssembly'],
  ['%PDF-', 'PDF'],
  [[0x89, 0x50, 0x4e, 0x47], 'PNG image'],
  [[0xff, 0xd8, 0xff], 'JPEG image'],
  ['GIF8', 'GIF image'],
  ['bplist', 'binary plist'],
  ['wOFF', 'WOFF font'],
  ['wOF2', 'WOFF2 font'],
  [[0x00, 0x01, 0x00, 0x00], 'TrueType font'],
  ['OggS', 'Ogg media'],
  ['ID3', 'MP3 audio'],
  ['ustar', 'tar archive', 257],
]

/** a short guess at what a binary file is, for error messages */
export function sniffKind(buf: Buffer): string {
  for (const [sig, name, at = 0] of MAGIC) {
    const bytes = typeof sig === 'string' ? Buffer.from(sig, 'latin1') : Buffer.from(sig)
    if (buf.length >= at + bytes.length && buf.subarray(at, at + bytes.length).equals(bytes)) return name
  }
  if (buf.length >= 12 && buf.toString('latin1', 0, 4) === 'RIFF') return `${buf.toString('latin1', 8, 12).trim()} (RIFF)`
  if (buf.length >= 12 && buf.toString('latin1', 4, 8) === 'ftyp') return 'MP4/MOV media'
  return 'unknown format'
}

// ---------------------------------------------------------------- paths

/**
 * resolve a model-supplied path and canonicalize symlinks (macOS /var -> /private/var etc.),
 * so ledger keys and inside-the-workspace checks agree with the realpath'd root.
 * for a path that doesn't exist yet, the deepest existing ancestor is canonicalized
 */
export function canonicalPath(root: string, p: string): string {
  const abs = resolvePath(root, p)
  try {
    return realpathSync(abs)
  } catch {
    /* doesn't exist (yet) */
  }
  const rest: string[] = []
  let cur = abs
  for (;;) {
    const parent = dirname(cur)
    rest.unshift(basename(cur))
    if (parent === cur) return abs
    try {
      return join(realpathSync(parent), ...rest)
    } catch {
      cur = parent
    }
  }
}

/** for summaries, which never see the root: shorten $HOME to ~ */
export function shortInputPath(p: string): string {
  const home = homedir()
  return p.startsWith(home + '/') ? '~/' + p.slice(home.length + 1) : p
}

export function levenshtein(a: string, b: string): number {
  if (a === b) return 0
  if (!a.length) return b.length
  if (!b.length) return a.length
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const cur = [i]
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
    }
    prev = cur
  }
  return prev[b.length]
}

function closeName(name: string, dir: string): string | null {
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return null
  }
  const lower = name.toLowerCase()
  let best: string | null = null
  let bestD = Infinity
  for (const e of entries) {
    const d = levenshtein(lower, e.toLowerCase())
    if (d < bestD) {
      bestD = d
      best = e
    }
  }
  const allowed = Math.max(1, Math.min(3, Math.floor(name.length / 4)))
  return best !== null && bestD <= allowed ? best : null
}

/** "did you mean" candidates for a path that doesn't exist: fix typos segment by segment */
export function suggestSimilar(abs: string): string[] {
  const parts: string[] = []
  let cur = abs
  // find the deepest existing ancestor
  for (;;) {
    try {
      statSync(cur)
      break
    } catch {
      const parent = dirname(cur)
      if (parent === cur) return []
      parts.unshift(basename(cur))
      cur = parent
    }
  }
  let fixed = cur
  for (const part of parts) {
    const exact = join(fixed, part)
    try {
      statSync(exact)
      fixed = exact
      continue
    } catch {
      /* typo here */
    }
    const near = closeName(part, fixed)
    if (!near) return []
    fixed = join(fixed, near)
  }
  return fixed === abs ? [] : [fixed]
}

// ---------------------------------------------------------------- processes

export interface ProcResult {
  code: number | null
  stdout: string
  stderr: string
  /** the command isn't installed */
  missing: boolean
  timedOut: boolean
  aborted: boolean
  /** stdout hit maxBytes and the process was stopped */
  truncated: boolean
}

const missingCommands = new Set<string>()

export function commandMissing(cmd: string): boolean {
  return missingCommands.has(cmd)
}

/** is an external helper allowed and (as far as we know) installed? */
export function backendOn(name: 'rg' | 'fd' | 'git', opts: FsToolOptions): boolean {
  if (opts[name] === false) return false
  if (process.env[`TACK_NO_${name.toUpperCase()}`]) return false
  return !missingCommands.has(name)
}

/**
 * run a helper with no shell, bounded output and a deadline. with onLine, stdout is
 * streamed line by line instead of collected
 */
export function runProcess(
  cmd: string,
  args: string[],
  opts: { cwd?: string; input?: string; signal?: AbortSignal; timeoutMs?: number; maxBytes?: number; onLine?: (line: string) => void } = {},
): Promise<ProcResult> {
  return new Promise((resolveP) => {
    const res: ProcResult = { code: null, stdout: '', stderr: '', missing: false, timedOut: false, aborted: false, truncated: false }
    if (opts.signal?.aborted) {
      res.aborted = true
      resolveP(res)
      return
    }
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(cmd, args, {
        cwd: opts.cwd,
        stdio: [opts.input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        env: { ...process.env, NO_COLOR: '1', TERM: 'dumb', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
      })
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        missingCommands.add(cmd)
        res.missing = true
      } else res.stderr = (err as Error).message
      resolveP(res)
      return
    }
    const chunks: Buffer[] = []
    let bytes = 0
    let partial = ''
    let done = false
    const finish = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      opts.signal?.removeEventListener('abort', onAbort)
      if (opts.onLine && partial) opts.onLine(partial)
      if (!opts.onLine) res.stdout = Buffer.concat(chunks).toString('utf8')
      resolveP(res)
    }
    const kill = () => {
      try {
        child.kill('SIGKILL')
      } catch {
        /* already gone */
      }
    }
    const onAbort = () => {
      res.aborted = true
      kill()
    }
    opts.signal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => {
      res.timedOut = true
      kill()
    }, opts.timeoutMs ?? 60_000)
    child.stdout!.on('data', (chunk: Buffer) => {
      if (opts.onLine) {
        const text = partial + chunk.toString('utf8')
        const lines = text.split('\n')
        partial = lines.pop() ?? ''
        for (const l of lines) opts.onLine(l)
        return
      }
      if (opts.maxBytes !== undefined && bytes + chunk.length > opts.maxBytes) {
        chunks.push(chunk.subarray(0, Math.max(0, opts.maxBytes - bytes)))
        bytes = opts.maxBytes
        res.truncated = true
        kill()
        return
      }
      chunks.push(chunk)
      bytes += chunk.length
    })
    child.stderr!.on('data', (chunk: Buffer) => {
      if (res.stderr.length < 16_384) res.stderr += chunk.toString('utf8')
    })
    child.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') {
        missingCommands.add(cmd)
        res.missing = true
      } else res.stderr += err.message
      finish()
    })
    child.on('close', (code) => {
      res.code = code
      finish()
    })
    if (opts.input !== undefined) {
      child.stdin!.on('error', () => {})
      child.stdin!.end(opts.input)
    }
  })
}

/**
 * reads run in parallel and never ask, which is right for project files but not for ssh keys
 * and cloud tokens: once read they're in the transcript, and from there one GET away from
 * leaving. so reading a credential file asks first
 */
export function credentialRead(path: string | undefined, ctx: ToolContext, dirs = false): Classification {
  if (!path || !path.trim()) return { effect: 'read' }
  const label = credentialPath(canonicalPath(ctx.root, path), { dirs }) ?? credentialPath(resolvePath(ctx.root, path), { dirs })
  return label ? { effect: 'process', reason: `reads credentials (${label}), which would then be in the transcript` } : { effect: 'read' }
}
