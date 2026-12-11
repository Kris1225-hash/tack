// `code`: language-server answers (diagnostics, definition, references, hover) as compact
// path:line:col lines. servers start on first use and stop with the session.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, extname, join } from 'node:path'
import { NOISE_DIRS } from './fs-walk.ts'
import { LspManager, SERVERS, fileUri, findServer, projectRoot, serverFor, uriPath, type Diagnostic, type LspClient, type Location, type ServerSpec } from './lsp.ts'
import { displayPath, isInside, resolvePath } from './paths.ts'
import type { Classification, ToolContext, ToolResult, ToolSpec } from '../types.ts'

interface CodeInput {
  action: 'diagnostics' | 'definition' | 'references' | 'hover'
  path?: string
  line?: number
  symbol?: string
  column?: number
}

const MAX_DIAG_LINES = 80
const MAX_REF_LINES = 60
const MAX_WORKSPACE_FILES = 200
const SEVERITY = ['', 'error', 'warning', 'info', 'hint']

const err = (what: string, next: string): ToolResult => ({ isError: true, content: `Error: ${what}\nNext: ${next}` })

/** where a location points, short: relative inside the workspace, ~ for home, absolute otherwise */
function where(root: string, path: string): string {
  if (isInside(root, path)) return displayPath(root, path)
  const home = homedir()
  return path.startsWith(home + '/') ? '~' + path.slice(home.length) : path
}

function lineText(path: string, line: number, cache: Map<string, string[]>): string {
  let lines = cache.get(path)
  if (!lines) {
    try {
      lines = readFileSync(path, 'utf8').split('\n')
    } catch {
      lines = []
    }
    cache.set(path, lines)
  }
  const t = (lines[line] ?? '').trim()
  return t.length > 140 ? t.slice(0, 137) + '…' : t
}

/** source files a server would care about under dir: git's list when there is one, else a walk */
export function sourceFiles(dir: string, exts: Set<string>, cap: number): { files: string[]; more: number } {
  let all: string[] = []
  try {
    const out = execFileSync('git', ['ls-files', '-co', '--exclude-standard', '-z'], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 << 20, timeout: 10_000 })
    all = out.split('\0').filter((f) => f && exts.has(extname(f).toLowerCase())).map((f) => join(dir, f)).filter((f) => existsSync(f))
  } catch {
    const walk = (d: string, depth: number) => {
      if (depth > 12 || all.length > cap * 4) return
      let ents
      try {
        ents = readdirSync(d, { withFileTypes: true })
      } catch {
        return
      }
      for (const e of ents) {
        if (e.name.startsWith('.') || NOISE_DIRS.has(e.name) || e.name === 'node_modules' || e.name === 'target' || e.name === 'build' || e.name === 'dist') continue
        const p = join(d, e.name)
        if (e.isDirectory()) walk(p, depth + 1)
        else if (e.isFile() && exts.has(extname(e.name).toLowerCase())) all.push(p)
      }
    }
    walk(dir, 0)
  }
  all.sort()
  return { files: all.slice(0, cap), more: Math.max(0, all.length - cap) }
}

/** the 0-based utf-16 position of `symbol` (or 1-based column) on 1-based line */
export function locate(text: string, line: number, symbol?: string, column?: number): { line: number; character: number } | string {
  const lines = text.split('\n')
  if (line < 1 || line > lines.length) return `line ${line} is outside the file (it has ${lines.length} lines)`
  const src = lines[line - 1]
  if (symbol) {
    const esc = symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const word = /^\w/.test(symbol) && /\w$/.test(symbol) ? new RegExp(`(?<![\\w$])${esc}(?![\\w$])`) : new RegExp(esc)
    const m = word.exec(src)
    if (!m) return `"${symbol}" isn't on line ${line}: ${src.trim().slice(0, 120)}`
    return { line: line - 1, character: m.index }
  }
  if (column) return { line: line - 1, character: Math.min(column - 1, src.length) }
  return 'pass symbol (a name on that line) or column'
}

function hoverText(contents: any): string {
  const parts: string[] = []
  const add = (c: any) => {
    if (!c) return
    if (typeof c === 'string') parts.push(c)
    else if (Array.isArray(c)) c.forEach(add)
    else if (typeof c.value === 'string') parts.push(c.language ? '```\n' + c.value + '\n```' : c.value)
  }
  add(contents)
  let t = parts.join('\n\n')
  t = t.replace(/^```[\w-]*\n?/gm, '').replace(/^```$/gm, '').replace(/\n{3,}/g, '\n\n').trim()
  return t.length > 2000 ? t.slice(0, 2000) + '\n… (cut)' : t
}

function asLocations(res: any): Location[] {
  if (!res) return []
  const arr = Array.isArray(res) ? res : [res]
  return arr
    .map((l: any) => (l.targetUri ? { uri: l.targetUri, range: l.targetSelectionRange ?? l.targetRange } : l))
    .filter((l: any) => l?.uri && l.range)
}

export function formatDiagnostics(root: string, byFile: Map<string, Diagnostic[]>, opts: { scope: string; server: string }): string {
  const rows: { path: string; d: Diagnostic }[] = []
  let errors = 0
  let warnings = 0
  let quiet = 0
  for (const [path, items] of byFile) {
    for (const d of items) {
      const sev = d.severity ?? 1
      if (sev === 1) errors++
      else if (sev === 2) warnings++
      else {
        quiet++
        continue
      }
      rows.push({ path, d })
    }
  }
  rows.sort((a, b) => (a.d.severity ?? 1) - (b.d.severity ?? 1) || a.path.localeCompare(b.path) || a.d.range.start.line - b.d.range.start.line)
  const files = new Set(rows.map((r) => r.path)).size
  const extra = quiet ? ` (+${quiet} info/hint not shown)` : ''
  if (!rows.length) return `${opts.server}: no errors or warnings in ${opts.scope}${extra}`
  const count = [errors && `${errors} error${errors === 1 ? '' : 's'}`, warnings && `${warnings} warning${warnings === 1 ? '' : 's'}`].filter(Boolean).join(', ')
  const lines = rows.slice(0, MAX_DIAG_LINES).map(({ path, d }) => {
    const msg = d.message.split('\n')[0].trim()
    const src = d.source ? ` (${d.source}${d.code !== undefined && d.code !== '' ? ` ${d.code}` : ''})` : ''
    return `${where(root, path)}:${d.range.start.line + 1}:${d.range.start.character + 1} ${SEVERITY[d.severity ?? 1]}: ${msg}${src}`
  })
  const more = rows.length > MAX_DIAG_LINES ? `\n… ${rows.length - MAX_DIAG_LINES} more; ask for one file's diagnostics to see all of its own` : ''
  return `${opts.server}: ${count} in ${files} file${files === 1 ? '' : 's'}${extra}\n${lines.join('\n')}${more}`
}

/** source files under dir, grouped by the server and project root that own them */
export function groups(dir: string, root: string): { spec: ServerSpec; root: string; files: string[]; more: number }[] {
  const out: { spec: ServerSpec; root: string; files: string[]; more: number }[] = []
  for (const spec of SERVERS) {
    if (!findServer(spec)) continue
    const { files, more } = sourceFiles(dir, new Set(spec.exts), MAX_WORKSPACE_FILES)
    const roots = new Map<string, string>()
    const byRoot = new Map<string, string[]>()
    for (const f of files) {
      const d = dirname(f)
      let r = roots.get(d)
      if (!r) roots.set(d, (r = projectRoot(spec, f, root)))
      byRoot.set(r, [...(byRoot.get(r) ?? []), f])
    }
    let first = true
    for (const [r, fs] of byRoot) {
      out.push({ spec, root: r, files: fs, more: first ? more : 0 })
      first = false
    }
  }
  return out
}

export function codeTool(lsp: LspManager): ToolSpec<CodeInput> {
  const missing = (spec: ServerSpec) =>
    err(`no ${spec.language} language server is installed (looked for ${spec.commands.map((c) => c[c[0] === 'xcrun' ? 1 : 0]).join(', ')}).`, `install it (${spec.install}), or check with bash instead: ${spec.fallback}.`)

  /** the servers + roots a call would use */
  const plan = (i: CodeInput, ctx: ToolContext): { spec: ServerSpec; root: string }[] => {
    const target = i.path ? resolvePath(ctx.root, i.path) : ctx.cwd
    const dir = existsSync(target) && statSync(target).isDirectory()
    if (!dir) {
      const spec = serverFor(target)
      return spec ? [{ spec, root: projectRoot(spec, target, ctx.root) }] : []
    }
    // a directory: every installed server with files in it, once per project root
    return groups(target, ctx.root).map(({ spec, root }) => ({ spec, root }))
  }

  return {
    name: 'code',
    description: `Language-server answers, from whichever of gopls, rust-analyzer, sourcekit-lsp, typescript-language-server and pyright are installed; each starts on first use.
- diagnostics {path?}: errors and warnings for a file, or for every source file under a directory (default: the workspace). Re-read after edits; it picks up changes.
- definition | references | hover {path, line, symbol}: symbol is a name on that line (or give a 1-based column).
Results are path:line:col, one per line.`,
    input_schema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['diagnostics', 'definition', 'references', 'hover'] },
        path: { type: 'string' },
        line: { type: 'integer', minimum: 1 },
        symbol: { type: 'string' },
        column: { type: 'integer', minimum: 1 },
      },
      required: ['action'],
      additionalProperties: false,
    },

    summarize(i) {
      const at = i.line ? `:${i.line}${i.symbol ? ` ${i.symbol}` : i.column ? `:${i.column}` : ''}` : ''
      return `code ${i.action}${i.path ? ` ${i.path}` : ''}${at}`
    },

    classify(i, ctx): Classification {
      const starts = plan(i, ctx).filter(({ spec, root }) => findServer(spec) && !lsp.running(spec, root))
      const worst = starts.find((s) => s.spec.startEffect !== 'read')
      if (!worst) return { effect: 'read' }
      return { effect: worst.spec.startEffect, reason: `starts ${worst.spec.id} for ${where(ctx.root, worst.root)} (${worst.spec.startWhy})` }
    },

    async run(i, ctx): Promise<ToolResult> {
      const target = i.path ? resolvePath(ctx.root, i.path) : ctx.cwd
      if (!existsSync(target)) return err(`${i.path} doesn't exist.`, 'check the path (relative to the workspace root).')
      const isDir = statSync(target).isDirectory()

      if (i.action === 'diagnostics') {
        let jobs: { spec: ServerSpec; root: string; files: string[]; more: number }[]
        if (isDir) jobs = groups(target, ctx.root)
        else {
          const spec = serverFor(target)
          if (!spec) return err(`no language server handles ${extname(target) || 'this file'} files.`, `supported: ${SERVERS.flatMap((s) => s.exts).join(' ')}. for other files, run the project's checker with bash.`)
          if (!findServer(spec)) return missing(spec)
          jobs = [{ spec, root: projectRoot(spec, target, ctx.root), files: [target], more: 0 }]
        }
        const out: string[] = []
        const notes: string[] = []
        for (const job of jobs) {
          const { spec, root, files } = job
          let c: LspClient
          try {
            c = await lsp.get(spec, root)
          } catch (e) {
            notes.push(`${spec.id} failed to start: ${(e as Error).message}`)
            continue
          }
          const since = Date.now()
          // an edit anywhere can change this file's diagnostics, so catch the server up on all of them
          const touched = new Set(await c.resync())
          for (const f of files) if ((await c.sync(f)) !== 'same') touched.add(fileUri(f))
          // first contact can take a while (loading packages, indexing)
          const fresh = touched.size || c.busy ? await c.settle([...touched], since, c.opened.size > files.length ? 15_000 : 30_000, 400, ctx.signal) : true
          const byFile = new Map<string, Diagnostic[]>()
          const scopeDir = isDir ? target : null
          for (const [uri, d] of c.diagnostics) {
            const p = uriPath(uri)
            if ((scopeDir ? isInside(scopeDir, p) && isInside(root, p) : p === target) && d.items.length) byFile.set(p, d.items)
          }
          const n = files.length
          const scope = isDir ? `${n}${job.more ? ` of ${n + job.more}` : ''} ${spec.language} file${n === 1 ? '' : 's'}${root !== target ? ` in ${where(ctx.root, root)}` : ''}` : where(ctx.root, target)
          out.push(formatDiagnostics(ctx.root, byFile, { scope, server: spec.id }))
          if (!fresh) notes.push(`${spec.id} was still working when this was read${c.busy ? ' (indexing)' : ''}; ask again in a bit for a settled answer`)
          if (job.more) notes.push(`only the first ${MAX_WORKSPACE_FILES} ${spec.language} files were checked; ask about a subdirectory for the rest`)
        }
        if (!out.length) {
          const installed = SERVERS.filter((s) => findServer(s)).map((s) => s.id)
          return { content: `No source files a language server handles under ${where(ctx.root, target)}.${installed.length ? ` installed: ${installed.join(', ')}.` : ' (no language servers are installed)'}${notes.length ? '\n' + notes.join('\n') : ''}` }
        }
        return { content: [...out, ...notes.map((n) => `note: ${n}`)].join('\n\n') }
      }

      // definition / references / hover: one position in one file
      if (isDir) return err(`${i.action} needs a file, not a directory.`, 'pass path to the file and the line the symbol is on.')
      const spec = serverFor(target)
      if (!spec) return err(`no language server handles ${extname(target) || 'this file'} files.`, 'use grep (bash) to find it instead.')
      if (!findServer(spec)) return missing(spec)
      if (!i.line) return err(`${i.action} needs line (and symbol or column).`, 'pass the 1-based line the name is on, and the name as symbol.')
      const text = readFileSync(target, 'utf8')
      const pos = locate(text, i.line, i.symbol, i.column)
      if (typeof pos === 'string') return err(pos + '.', 'read the file around that line to get the exact line and name.')
      let c: LspClient
      try {
        c = await lsp.get(spec, projectRoot(spec, target, ctx.root))
      } catch (e) {
        return err(`${spec.id} failed to start: ${(e as Error).message}`, `check it with bash instead: ${spec.fallback}.`)
      }
      await c.resync()
      await c.sync(target)
      const doc = { textDocument: { uri: fileUri(target) }, position: pos }
      const name = i.symbol ?? `${where(ctx.root, target)}:${i.line}:${i.column}`
      const cache = new Map<string, string[]>()
      try {
        if (i.action === 'hover') {
          const res = await c.request('textDocument/hover', doc, 30_000)
          const t = hoverText(res?.contents)
          return { content: t || `${spec.id} has no hover info for ${name}.` }
        }
        if (i.action === 'definition') {
          const locs = asLocations(await c.request('textDocument/definition', doc, 30_000))
          if (!locs.length) return { content: `${spec.id} found no definition for ${name}${c.busy ? ' (it is still indexing; try again shortly)' : ''}.` }
          return { content: locs.map((l) => `${where(ctx.root, uriPath(l.uri))}:${l.range.start.line + 1}:${l.range.start.character + 1}  ${lineText(uriPath(l.uri), l.range.start.line, cache)}`).join('\n') }
        }
        const locs = asLocations(await c.request('textDocument/references', { ...doc, context: { includeDeclaration: true } }, 60_000))
        if (!locs.length) return { content: `${spec.id} found no references to ${name}${c.busy ? ' (it is still indexing; try again shortly)' : ''}.` }
        locs.sort((a, b) => uriPath(a.uri).localeCompare(uriPath(b.uri)) || a.range.start.line - b.range.start.line)
        const files = new Set(locs.map((l) => l.uri)).size
        const shown = locs.slice(0, MAX_REF_LINES).map((l) => `${where(ctx.root, uriPath(l.uri))}:${l.range.start.line + 1}:${l.range.start.character + 1}  ${lineText(uriPath(l.uri), l.range.start.line, cache)}`)
        const more = locs.length > MAX_REF_LINES ? `\n… ${locs.length - MAX_REF_LINES} more (grep can list them all)` : ''
        return { content: `${locs.length} reference${locs.length === 1 ? '' : 's'} to ${name} in ${files} file${files === 1 ? '' : 's'}\n${shown.join('\n')}${more}` }
      } catch (e) {
        return err((e as Error).message, `try again, or fall back to grep / ${spec.fallback} in bash.`)
      }
    },
  }
}

