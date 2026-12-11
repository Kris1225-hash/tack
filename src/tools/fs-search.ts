// `glob` and `grep` (research/03 §5.2, §5.3). ripgrep when available, a node walk otherwise.
import { statSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, sep } from 'node:path'
import type { ToolContext, ToolResult, ToolSpec } from '../types.ts'
import { displayPath } from './paths.ts'
import { backendOn, canonicalPath, clipLine, decodeText, fail, plural, runProcess, shortInputPath, stripAnsi, suggestSimilar, credentialRead } from './fs-util.ts'
import type { FsToolOptions } from './fs-util.ts'
import { globToRegExp, listFiles, noiseGlobs, staticPrefix } from './fs-walk.ts'

const GLOB_CAP = 200
const GREP_CAP = 100
const GREP_FILES_CAP = 200
const GREP_OVERFLOW_SHOW = 20
const GREP_LINE_CAP = 500
const GREP_BYTE_BUDGET = 40_000

const fmt = (n: number) => n.toLocaleString('en-US')

/** a display path for a directory, with a trailing slash */
function dirLabel(root: string, abs: string): string {
  const d = displayPath(root, abs)
  return d === '.' ? './' : `${d}/`
}

async function mtimes(absPaths: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>()
  for (let i = 0; i < absPaths.length; i += 256) {
    await Promise.all(
      absPaths.slice(i, i + 256).map(async (p) => {
        try {
          out.set(p, (await stat(p)).mtimeMs)
        } catch {
          out.set(p, 0)
        }
      }),
    )
  }
  return out
}

/** resolve the directory to search; returns an error result when it's unusable */
async function searchRoot(ctx: ToolContext, path: string | undefined, tool: string): Promise<{ abs: string; isFile: boolean } | ToolResult> {
  const abs = path && path.trim() ? canonicalPath(ctx.root, path) : ctx.root
  const shown = displayPath(ctx.root, abs)
  try {
    const st = await stat(abs)
    if (st.isDirectory()) return { abs, isFile: false }
    if (st.isFile()) return { abs, isFile: true }
    return fail(`${shown} is not a file or directory.`, null, `pass a directory as path.`)
  } catch {
    const near = suggestSimilar(abs).map((p) => displayPath(ctx.root, p))
    return fail(`${shown} does not exist.`, near.length ? `Did you mean: ${near.join(', ')}` : null, `pass an existing directory as path, or omit path to ${tool} from the workspace root.`)
  }
}

// ---------------------------------------------------------------- glob

export interface GlobInput {
  pattern: string
  path?: string
  include_ignored?: boolean
  offset?: number
}

export function globTool(opts: FsToolOptions): ToolSpec<GlobInput> {
  return {
    name: 'glob',
    description:
      'Find files by name with a glob pattern (** for any depth, *, ?, [abc], {a,b}). A pattern without a slash matches file names at any depth ("*.md"); one with a slash is matched against the path relative to the search directory ("src/**/*.test.ts"). ' +
      'Returns workspace-relative paths, newest first, at most 200 per call (the footer gives the offset for more). .gitignored files are skipped unless include_ignored is true. Matches files only; read a directory to see its layout.',
    input_schema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', minLength: 1, description: 'Glob, e.g. "src/**/*.ts" or "*.md".' },
        path: { type: 'string', description: 'Directory to search. Default: the workspace root.' },
        include_ignored: { type: 'boolean', description: 'Also list .gitignored files (dependencies, build output). Default false.' },
        offset: { type: 'integer', minimum: 0, description: 'Skip this many results, for paging. Default 0.' },
      },
      required: ['pattern'],
      additionalProperties: false,
    },
    classify: () => ({ effect: 'read' }),
    summarize: (i) => `glob ${i.pattern}${i.path ? ` in ${shortInputPath(i.path)}` : ''}`,
    run: (input, ctx) => runGlob(input, ctx, opts),
  }
}

async function runGlob(input: GlobInput, ctx: ToolContext, opts: FsToolOptions): Promise<ToolResult> {
  let pattern = input.pattern.trim().replace(/^\.\//, '')
  let path = input.path
  // an absolute (or ~) pattern: move its literal directories into path
  if (isAbsolute(pattern) || pattern.startsWith('~/')) {
    const expanded = pattern.startsWith('~/') ? join(homedir(), pattern.slice(2)) : pattern
    const segs = expanded.split('/')
    let i = 1
    while (i < segs.length - 1 && !/[*?[{\\]/.test(segs[i])) i++
    path = segs.slice(0, i).join('/') || '/'
    // keep it anchored to that directory: "/x/src/*.ts" means src's own .ts files, not any depth
    pattern = segs.slice(i).join('/')
    if (pattern && !pattern.includes('/')) pattern = `/${pattern}`
    if (!pattern) return fail(`the pattern ${input.pattern} has no wildcard part.`, null, 'to look at one file or directory, read it; to search, pass a pattern like "**/*.ts" with path set to the directory.')
  }
  const where = await searchRoot(ctx, path, 'glob')
  if ('content' in where) return where
  if (where.isFile) return fail(`${displayPath(ctx.root, where.abs)} is a file, not a directory.`, null, 'read the file directly, or pass its directory as path.')
  const dir = where.abs
  const offset = input.offset ?? 0

  let re: RegExp
  try {
    re = globToRegExp(pattern)
  } catch (err) {
    return fail(`invalid glob ${pattern}: ${(err as Error).message}`, null, 'check brackets and braces in the pattern.')
  }
  // only list below the literal leading directories of the pattern
  const prefix = staticPrefix(pattern)
  const listDir = prefix ? join(dir, prefix) : dir
  let rels: string[] = []
  let truncated = false
  let backend = 'node'
  try {
    if ((await stat(listDir)).isDirectory()) {
      const r = await listFiles(listDir, opts, { includeIgnored: input.include_ignored, signal: ctx.signal })
      rels = prefix ? r.files.map((f) => `${prefix}/${f}`) : r.files
      truncated = r.truncated
      backend = r.backend
    }
  } catch {
    /* the literal prefix doesn't exist: nothing matches */
  }
  if (ctx.signal.aborted) return fail('glob was interrupted.', null, 'run it again if you still need it.')
  const matched = rels.filter((r) => re.test(r)).map((r) => join(dir, r))
  const times = await mtimes(matched)
  matched.sort((a, b) => times.get(b)! - times.get(a)! || (a < b ? -1 : a > b ? 1 : 0))

  const scope = input.path || isAbsolute(input.pattern) ? ` in ${dirLabel(ctx.root, dir)}` : ''
  const ignoredNote = input.include_ignored ? 'including .gitignored files' : '.gitignored paths skipped'
  if (!matched.length) {
    const next: string[] = []
    if (pattern.includes('/') && !pattern.startsWith('**')) next.push(`try **/${pattern.split('/').pop()} to match at any depth`)
    if (input.path) next.push('search from the root (omit path)')
    if (!input.include_ignored) next.push('pass include_ignored: true')
    return { content: `No files match ${pattern} (searched ${dirLabel(ctx.root, dir)}, ${ignoredNote}).${truncated ? ' [the file listing stopped early; narrow path]' : ''}\nNext: ${next.join(', or ') || 'check the pattern'}.` }
  }
  if (offset >= matched.length) {
    return { content: `${plural(matched.length, 'file')} match ${pattern}${scope}; offset ${offset} is past the end, so there's nothing more to show.` }
  }
  const page = matched.slice(offset, offset + GLOB_CAP)
  const end = offset + page.length
  const showing = offset > 0 || end < matched.length ? `; showing ${offset + 1}-${end}` : ''
  const lines = [`${plural(matched.length, 'file')} match${matched.length === 1 ? 'es' : ''} ${pattern}${scope}  (newest first${showing})`]
  for (const p of page) lines.push(displayPath(ctx.root, p))
  if (end < matched.length) lines.push(`[+${fmt(matched.length - end)} more · continue: offset=${end} · or narrow the pattern / pass path]`)
  if (truncated) lines.push('[the file listing stopped early (too many files or too slow), so this may be incomplete · narrow path]')
  return { content: lines.join('\n'), meta: { backend } }
}

// ---------------------------------------------------------------- grep

export interface GrepInput {
  pattern: string
  path?: string
  glob?: string
  type?: string
  case_insensitive?: boolean
  context?: number
  output_mode?: 'content' | 'files' | 'count'
  head_limit?: number
  offset?: number
  multiline?: boolean
  include_ignored?: boolean
}

/** extensions for the node fallback's `type` filter (ripgrep knows many more) */
const TYPES: Record<string, string[]> = {
  js: ['js', 'mjs', 'cjs', 'jsx'],
  ts: ['ts', 'tsx', 'mts', 'cts'],
  py: ['py', 'pyi'],
  rust: ['rs'],
  go: ['go'],
  java: ['java'],
  kotlin: ['kt', 'kts'],
  swift: ['swift'],
  c: ['c', 'h'],
  cpp: ['cpp', 'cc', 'cxx', 'hpp', 'hh', 'hxx', 'h'],
  cs: ['cs'],
  ruby: ['rb'],
  rb: ['rb'],
  php: ['php'],
  sh: ['sh', 'bash', 'zsh'],
  md: ['md', 'markdown', 'mdx'],
  markdown: ['md', 'markdown', 'mdx'],
  json: ['json'],
  yaml: ['yaml', 'yml'],
  toml: ['toml'],
  html: ['html', 'htm'],
  css: ['css', 'scss', 'sass', 'less'],
  sql: ['sql'],
  lua: ['lua'],
  zig: ['zig'],
}

export function grepTool(opts: FsToolOptions): ToolSpec<GrepInput> {
  return {
    name: 'grep',
    description:
      'Search file contents with a regular expression (ripgrep syntax: escape ( ) [ ] { } . * + ? | to match them literally). ' +
      'By default returns matching lines grouped by file, as "N: line" (and "N- line" for context lines); output_mode "files" lists matching files newest first, "count" gives matches per file. ' +
      'Shows up to 100 matches; past that you get a per-directory summary plus the first 20, and should narrow with path, glob, type or a tighter pattern. .gitignored and binary files are skipped. ' +
      'Prefer this over grep/rg in bash: it runs in parallel and its output is compact.',
    input_schema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', minLength: 1, description: 'Regular expression (ripgrep / Rust syntax).' },
        path: { type: 'string', description: 'File or directory to search. Default: the workspace root.' },
        glob: { type: 'string', description: 'Only search files matching this glob, e.g. "*.ts" or "src/**/*.py".' },
        type: { type: 'string', description: 'Only search files of this ripgrep type, e.g. ts, py, rust, go, md.' },
        case_insensitive: { type: 'boolean', description: 'Ignore case. Default false.' },
        context: { type: 'integer', minimum: 0, maximum: 10, description: 'Lines of context before and after each match (content mode). Default 0.' },
        output_mode: { type: 'string', enum: ['content', 'files', 'count'], description: 'content (default): matching lines; files: file paths only; count: matches per file.' },
        head_limit: { type: 'integer', minimum: 1, maximum: 1000, description: 'Show at most this many matches (content) or files (files/count) instead of the default cap, without the overflow summary.' },
        offset: { type: 'integer', minimum: 0, description: 'Skip this many matches (content) or files (files/count), for paging. Default 0.' },
        multiline: { type: 'boolean', description: 'Let the pattern span lines (. also matches newlines). Default false.' },
        include_ignored: { type: 'boolean', description: 'Also search .gitignored files. Default false.' },
      },
      required: ['pattern'],
      additionalProperties: false,
    },
    classify: (input, ctx) => credentialRead(input.path, ctx, true),
    summarize: (i) => `grep ${JSON.stringify(i.pattern)}${i.path ? ` in ${shortInputPath(i.path)}` : ''}${i.glob ? ` (${i.glob})` : ''}`,
    run: (input, ctx) => runGrep(input, ctx, opts),
  }
}

interface Hit {
  line: number
  /** lines spanned (multiline matches) */
  span: number
}

interface FileHits {
  abs: string
  count: number
  hits: Hit[]
  /** line number -> text (match and context lines we kept) */
  text: Map<number, { t: string; col: number | null }>
}

interface GrepData {
  files: FileHits[]
  total: number
  searched: number | null
  note?: string
  backend: 'rg' | 'node'
}

/** the regex/type error ripgrep (or the js engine) reported, as a tool error */
function patternError(pattern: string, detail: string): ToolResult {
  return fail(`invalid regex /${pattern}/: ${detail}`, null, 'fix the pattern; escape regex metacharacters ( ) [ ] { } . * + ? | with a backslash to match them literally.')
}

async function runGrep(input: GrepInput, ctx: ToolContext, opts: FsToolOptions): Promise<ToolResult> {
  const where = await searchRoot(ctx, input.path, 'search')
  if ('content' in where) return where
  const mode = input.output_mode ?? 'content'
  const offset = input.offset ?? 0
  const limit = input.head_limit ?? (mode === 'content' ? GREP_CAP : GREP_FILES_CAP)
  const keep = offset + limit
  if (input.type && !backendOn('rg', opts) && !TYPES[input.type]) {
    return fail(`unknown file type "${input.type}".`, null, `use one of ${Object.keys(TYPES).join(', ')}, or filter with glob instead.`)
  }

  let data: GrepData | ToolResult | null = null
  if (backendOn('rg', opts)) data = await grepWithRg(input, ctx, where.abs, mode, keep)
  if (data === null) data = await grepWithNode(input, ctx, where.abs, where.isFile, mode, keep, opts)
  if ('content' in data) return data
  if (ctx.signal.aborted) return fail('grep was interrupted.', null, 'run it again if you still need it.')
  return renderGrep(input, ctx, where.abs, where.isFile, mode, offset, limit, data)
}

function rgArgs(input: GrepInput): string[] {
  const args = ['--hidden', '--no-require-git', '-g', '!.git', '--no-config']
  if (input.case_insensitive) args.push('-i')
  if (input.glob) args.push('-g', input.glob)
  if (input.type) args.push('-t', input.type)
  if (input.multiline) args.push('-U', '--multiline-dotall')
  if (input.include_ignored) args.push('--no-ignore')
  else args.push(...noiseGlobs())
  return args
}

/** null = ripgrep isn't usable, fall back to node */
async function grepWithRg(input: GrepInput, ctx: ToolContext, target: string, mode: string, keep: number): Promise<GrepData | ToolResult | null> {
  const base = rgArgs(input)
  const checkErr = (r: { code: number | null; stderr: string }) => {
    if (r.code !== 2) return null
    const msg = stripAnsi(r.stderr).trim()
    if (/regex parse error|error parsing regex|regex.*(?:size limit|too big)/i.test(msg)) {
      const detail = msg.split('\n').filter((l) => /^error:/i.test(l.trim())).map((l) => l.trim().replace(/^error:\s*/i, '')).join('; ') || msg.split('\n').pop() || msg
      return patternError(input.pattern, detail)
    }
    if (/unrecognized file type/i.test(msg)) return fail(`ripgrep doesn't know the file type "${input.type}".`, null, 'use a common type name (ts, js, py, rust, go, md, ...), or filter with glob instead.')
    return null
  }

  if (mode !== 'content') {
    const r = await runProcess('rg', ['-c', '--null', '--with-filename', ...base, '-e', input.pattern, '--', target], { cwd: ctx.root, signal: ctx.signal, timeoutMs: 120_000, maxBytes: 64 * 1024 * 1024 })
    if (r.missing) return null
    const err = checkErr(r)
    if (err) return err
    const files: FileHits[] = []
    let total = 0
    for (const line of r.stdout.split('\n')) {
      const z = line.indexOf('\0')
      if (z < 0) continue
      const count = Number(line.slice(z + 1))
      const p = line.slice(0, z)
      files.push({ abs: isAbsolute(p) ? p : join(target, p), count, hits: [], text: new Map() })
      total += count
    }
    let note: string | undefined
    if (r.code === 2 && files.length) note = 'some files could not be searched (permission denied or unreadable)'
    else if (r.code === 2) return fail('ripgrep failed.', stripAnsi(r.stderr).trim().slice(0, 800), 'check the path and pattern.')
    if (r.timedOut) note = 'the search timed out, so counts may be incomplete; narrow path or glob'
    return { files, total, searched: null, note, backend: 'rg' }
  }

  const ctxLines = input.context ?? 0
  const files: FileHits[] = []
  let cur: FileHits | null = null
  let total = 0
  let searched: number | null = null
  let lastKept: { line: number; span: number } | null = null
  const decode = (o: { text?: string; bytes?: string } | undefined) => (o?.text ?? (o?.bytes ? Buffer.from(o.bytes, 'base64').toString('utf8') : ''))
  const r = await runProcess('rg', ['--json', '--sort', 'path', ...(ctxLines ? ['-C', String(ctxLines)] : []), ...base, '-e', input.pattern, '--', target], {
    cwd: ctx.root,
    signal: ctx.signal,
    timeoutMs: 120_000,
    onLine(line) {
      if (!line) return
      let ev: { type: string; data: Record<string, any> }
      try {
        ev = JSON.parse(line)
      } catch {
        return
      }
      const d = ev.data
      if (ev.type === 'begin') {
        cur = { abs: decode(d.path), count: 0, hits: [], text: new Map() }
        files.push(cur)
        lastKept = null
      } else if ((ev.type === 'match' || ev.type === 'context') && cur) {
        const textLines = decode(d.lines).replace(/\r?\n$/, '').split('\n')
        const first = d.line_number as number
        if (ev.type === 'match') {
          cur.count++
          if (total < keep) {
            cur.hits.push({ line: first, span: textLines.length })
            const col = Array.isArray(d.submatches) && d.submatches.length ? (d.submatches[0].start as number) : null
            textLines.forEach((t, i) => cur!.text.set(first + i, { t, col: i === 0 ? col : null }))
            lastKept = { line: first, span: textLines.length }
          }
          total++
        } else {
          const nearKept = lastKept !== null && first <= lastKept.line + lastKept.span - 1 + ctxLines
          if (total < keep || nearKept) textLines.forEach((t, i) => cur!.text.set(first + i, { t, col: null }))
        }
      } else if (ev.type === 'summary') {
        searched = (d.stats?.searches as number | undefined) ?? null
      }
    },
  })
  if (r.missing) return null
  const err = checkErr(r)
  if (err) return err
  if (r.code === 2 && !files.length) return fail('ripgrep failed.', stripAnsi(r.stderr).trim().slice(0, 800), 'check the path and pattern.')
  let note: string | undefined
  if (r.code === 2) note = 'some files could not be searched (permission denied or unreadable)'
  if (r.timedOut) note = 'the search timed out, so results are incomplete; narrow path, glob or type'
  return { files: files.filter((f) => f.count > 0), total, searched, note, backend: 'rg' }
}

/** turn a ripgrep-style pattern into a js RegExp (inline (?i) etc.); throws on invalid syntax */
function jsRegex(pattern: string, ci: boolean, multiline: boolean): RegExp {
  let p = pattern
  let dotAll = false
  const inline = /^\(\?([imsx]+)\)/.exec(p)
  if (inline) {
    p = p.slice(inline[0].length)
    if (inline[1].includes('i')) ci = true
    if (inline[1].includes('s')) dotAll = true
  }
  let flags = ci ? 'i' : ''
  if (multiline) {
    flags += 'gm'
    dotAll = true
  }
  if (dotAll) flags += 's'
  return new RegExp(p, flags)
}

async function grepWithNode(input: GrepInput, ctx: ToolContext, target: string, isFile: boolean, mode: string, keep: number, opts: FsToolOptions): Promise<GrepData | ToolResult> {
  let re: RegExp
  try {
    re = jsRegex(input.pattern, !!input.case_insensitive, !!input.multiline)
  } catch (err) {
    return patternError(input.pattern, (err as Error).message.replace(/^Invalid regular expression: /, ''))
  }
  let candidates: string[]
  let note: string | undefined
  if (isFile) candidates = [target]
  else {
    const listed = await listFiles(target, { ...opts, rg: false }, { includeIgnored: input.include_ignored, signal: ctx.signal })
    if (listed.truncated) note = 'the file listing stopped early, so results may be incomplete; narrow path'
    const globRe = input.glob ? globToRegExp(input.glob) : null
    const exts = input.type ? new Set(TYPES[input.type]) : null
    candidates = listed.files
      .filter((rel) => (!globRe || globRe.test(rel)) && (!exts || exts.has(rel.slice(rel.lastIndexOf('.') + 1).toLowerCase())))
      .sort()
      .map((rel) => join(target, rel))
  }
  const ctxLines = input.context ?? 0
  const files: FileHits[] = []
  let total = 0
  let searched = 0
  for (const abs of candidates) {
    if (ctx.signal.aborted) break
    let buf: Buffer
    try {
      const st = await stat(abs)
      if (st.size > 16 * 1024 * 1024) continue
      buf = await readFile(abs)
    } catch {
      continue
    }
    const decoded = decodeText(buf)
    if (!decoded) continue
    searched++
    const lines = decoded.text.split('\n')
    if (decoded.text.endsWith('\n')) lines.pop()
    const f: FileHits = { abs, count: 0, hits: [], text: new Map() }
    const keepHit = (line: number, span: number, col: number | null) => {
      if (total < keep) {
        f.hits.push({ line, span })
        for (let i = 0; i < span; i++) f.text.set(line + i, { t: (lines[line - 1 + i] ?? '').replace(/\r$/, ''), col: i === 0 ? col : null })
        for (let n = Math.max(1, line - ctxLines); n <= Math.min(lines.length, line + span - 1 + ctxLines); n++) {
          if (!f.text.has(n)) f.text.set(n, { t: lines[n - 1].replace(/\r$/, ''), col: null })
        }
      }
      f.count++
      total++
    }
    if (input.multiline) {
      const text = decoded.text
      const starts = [0]
      for (let i = 0; i < text.length; i++) if (text[i] === '\n') starts.push(i + 1)
      const lineAt = (pos: number) => {
        let lo = 0
        let hi = starts.length - 1
        while (lo < hi) {
          const mid = (lo + hi + 1) >> 1
          if (starts[mid] <= pos) lo = mid
          else hi = mid - 1
        }
        return lo + 1
      }
      re.lastIndex = 0
      let lastLine = 0
      for (let m = re.exec(text); m; m = re.exec(text)) {
        if (m[0] === '') re.lastIndex++
        const l1 = lineAt(m.index)
        const l2 = lineAt(m.index + Math.max(0, m[0].length - 1))
        if (l1 > lastLine) keepHit(l1, l2 - l1 + 1, m.index - starts[l1 - 1])
        lastLine = l2
      }
    } else {
      for (let i = 0; i < lines.length; i++) {
        const m = re.exec(lines[i])
        if (m) keepHit(i + 1, 1, m.index)
      }
    }
    if (f.count) files.push(f)
  }
  return { files, total: mode === 'content' ? total : files.reduce((a, f) => a + f.count, 0), searched, note, backend: 'node' }
}

function renderLine(n: number, sep: string, entry: { t: string; col: number | null }): string {
  let t = stripAnsi(entry.t)
  if (t.length > GREP_LINE_CAP) {
    const col = entry.col ?? 0
    const start = col > GREP_LINE_CAP - 100 ? col - 100 : 0
    const slice = t.slice(start, start + GREP_LINE_CAP)
    const after = t.length - start - slice.length
    t = `${start ? `[${fmt(start)} chars]…` : ''}${slice}${after > 0 ? `…[+${fmt(after)} chars]` : ''}`
  }
  return `  ${n}${sep} ${t}`
}

function renderGrep(input: GrepInput, ctx: ToolContext, target: string, isFile: boolean, mode: string, offset: number, limit: number, data: GrepData): ToolResult {
  const shownTarget = isFile ? displayPath(ctx.root, target) : dirLabel(ctx.root, target)
  const scope = input.path ? ` in ${shownTarget}` : ''
  const filters = [input.glob && `glob ${input.glob}`, input.type && `type ${input.type}`, input.case_insensitive && 'case-insensitive', input.multiline && 'multiline'].filter(Boolean)
  const what = `/${input.pattern}/${scope}${filters.length ? ` (${filters.join(', ')})` : ''}`
  const meta = { backend: data.backend }
  const tail = data.note ? `\n[${data.note}]` : ''

  if (data.total === 0) {
    const searched = data.searched !== null ? `${plural(data.searched, 'file')} searched; ` : ''
    const next = ['check the spelling']
    if (!input.case_insensitive) next.push('try case_insensitive: true')
    if (input.path || input.glob || input.type) next.push('widen path / glob / type')
    if (!input.include_ignored) next.push('pass include_ignored: true to search .gitignored files')
    return { content: `No matches for ${what} (${searched}${input.include_ignored ? 'including .gitignored files' : '.gitignored and binary files skipped'}).\nNext: ${next.join(', or ')}.${tail}`, meta }
  }

  if (mode !== 'content') {
    const files = [...data.files]
    if (mode === 'files') {
      // newest first, like glob
      const times = new Map<string, number>()
      for (const f of files) {
        try {
          times.set(f.abs, statSync(f.abs).mtimeMs)
        } catch {
          times.set(f.abs, 0)
        }
      }
      files.sort((a, b) => times.get(b.abs)! - times.get(a.abs)! || (a.abs < b.abs ? -1 : 1))
    } else files.sort((a, b) => b.count - a.count || (a.abs < b.abs ? -1 : 1))
    if (offset >= files.length) return { content: `${plural(files.length, 'file')} match ${what}; offset ${offset} is past the end.`, meta }
    const page = files.slice(offset, offset + limit)
    const end = offset + page.length
    const range = offset > 0 || end < files.length ? `; showing ${offset + 1}-${end}` : ''
    const head =
      mode === 'files'
        ? `${plural(files.length, 'file')} match ${what}  (newest first${range})`
        : `${plural(data.total, 'match', 'matches')} in ${plural(files.length, 'file')} for ${what}  (per file, most first${range})`
    const rows = page.map((f) => (mode === 'files' ? displayPath(ctx.root, f.abs) : `${String(f.count).padStart(7)}  ${displayPath(ctx.root, f.abs)}`))
    let text = [head, ...rows].join('\n')
    if (end < files.length) text += `\n[+${fmt(files.length - end)} more files · continue: offset=${end}]`
    return { content: text + tail, meta }
  }

  // content mode
  const fileCount = data.files.length
  const remaining = data.total - offset
  if (remaining <= 0) return { content: `${plural(data.total, 'match', 'matches')} for ${what}; offset ${offset} is past the end.`, meta }
  const overflow = remaining > limit && input.head_limit === undefined
  const show = overflow ? GREP_OVERFLOW_SHOW : Math.min(limit, remaining)
  const out: string[] = []
  if (overflow) {
    out.push(`${plural(data.total, 'match', 'matches')} in ${plural(fileCount, 'file')} for ${what} - too many to show; summary:`)
    out.push(...dirSummary(ctx.root, target, isFile, data.files))
    out.push(`${offset ? `Matches ${offset + 1}-${offset + show}` : `First ${show} matches`}:`)
  } else {
    out.push(`${plural(data.total, 'match', 'matches')} in ${plural(fileCount, 'file')} for ${what}${offset || show < remaining ? `  (showing ${offset + 1}-${offset + show})` : ''}`)
  }
  // pick the window of hits [offset, offset + show)
  const ctxLines = input.context ?? 0
  let idx = 0
  let shownCount = 0
  let bytes = 0
  let cutByBytes = false
  for (const f of data.files) {
    const picked: Hit[] = []
    for (const h of f.hits) {
      if (idx >= offset && idx < offset + show) picked.push(h)
      idx++
    }
    if (idx < offset) continue
    if (!picked.length) {
      if (idx >= offset + show) break
      continue
    }
    const block: string[] = [displayPath(ctx.root, f.abs)]
    let prevEnd = -1
    const matchLines = new Set<number>()
    for (const h of picked) for (let i = 0; i < h.span; i++) matchLines.add(h.line + i)
    for (const h of picked) {
      const from = Math.max(1, h.line - ctxLines)
      const to = h.line + h.span - 1 + ctxLines
      if (prevEnd !== -1 && from > prevEnd + 1 && ctxLines) block.push('  --')
      for (let n = Math.max(from, prevEnd + 1); n <= to; n++) {
        const e = f.text.get(n)
        if (!e) continue
        block.push(renderLine(n, matchLines.has(n) ? ':' : '-', e))
      }
      prevEnd = Math.max(prevEnd, to)
    }
    const chunk = block.join('\n')
    if (shownCount > 0 && bytes + chunk.length > GREP_BYTE_BUDGET) {
      cutByBytes = true
      break
    }
    out.push(chunk)
    bytes += chunk.length
    shownCount += picked.length
  }
  const nextOffset = offset + shownCount
  if (overflow) out.push(`[continue: offset=${nextOffset} · or narrow with path / glob / type / a more specific pattern]`)
  else if (nextOffset < data.total) out.push(`[+${fmt(data.total - nextOffset)} more matches${cutByBytes ? ' (output size cap)' : ''} · continue: offset=${nextOffset}]`)
  return { content: out.join('\n') + tail, meta }
}

/** per-directory match counts for the overflow summary */
function dirSummary(root: string, target: string, isFile: boolean, files: FileHits[]): string[] {
  if (isFile) return []
  const group = (depth: number) => {
    const m = new Map<string, { matches: number; files: number }>()
    for (const f of files) {
      const rel = relative(target, f.abs).split(sep)
      const key = rel.length > depth ? rel.slice(0, depth).join('/') : rel.length > 1 ? rel.slice(0, -1).join('/') : ''
      const g = m.get(key) ?? { matches: 0, files: 0 }
      g.matches += f.count
      g.files++
      m.set(key, g)
    }
    return m
  }
  let groups = group(1)
  if (groups.size === 1) groups = group(2)
  const sorted = [...groups.entries()].sort((a, b) => b[1].matches - a[1].matches)
  const labels = sorted.slice(0, 8).map(([k]) => (k === '' ? dirLabel(root, target) + ' (top level)' : dirLabel(root, join(target, k))))
  const width = Math.max(...labels.map((l) => l.length))
  const cw = Math.max(...sorted.slice(0, 8).map(([, g]) => fmt(g.matches).length))
  const rows = sorted.slice(0, 8).map(([, g], i) => `  ${labels[i].padEnd(width)}  ${fmt(g.matches).padStart(cw)} ${g.matches === 1 ? 'match' : 'matches'} in ${plural(g.files, 'file')}`)
  if (sorted.length > 8) rows.push(`  (+ ${sorted.length - 8} more dirs)`)
  return rows
}
