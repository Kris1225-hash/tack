// file listing for glob/grep/read: ripgrep or fd when present (they respect .gitignore),
// otherwise a node walk with a small .gitignore implementation. globs use gitignore-ish
// semantics everywhere so results don't depend on which backend ran.
import { existsSync, readFileSync } from 'node:fs'
import { lstat, readdir, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { backendOn, runProcess } from './fs-util.ts'
import type { FsToolOptions } from './fs-util.ts'

/** directories the node fallback never descends into unless asked to include ignored files */
export const NOISE_DIRS = new Set(['node_modules', '.venv', 'venv', '__pycache__', '.mypy_cache', '.pytest_cache', '.ruff_cache', '.tox', '.next', '.nuxt', '.turbo', '.gradle', '.cache'])

/** ripgrep -g excludes for NOISE_DIRS (same skip list as the node fallback) */
export function noiseGlobs(): string[] {
  return [...NOISE_DIRS].flatMap((d) => ['-g', `!${d}/`])
}

const META = /[*?[{\\]/

function escapeRe(c: string): string {
  return /[.*+?^${}()|[\]\\/]/.test(c) ? `\\${c}` : c
}

/** translate a glob body (no anchoring decisions) into a regex source */
function globBody(glob: string, braces: boolean): string | null {
  let re = ''
  let depth = 0
  for (let i = 0; i < glob.length; ) {
    const c = glob[i]
    if (c === '\\' && i + 1 < glob.length) {
      re += escapeRe(glob[i + 1])
      i += 2
    } else if (c === '*') {
      if (glob[i + 1] === '*') {
        const segStart = i === 0 || glob[i - 1] === '/'
        const segEnd = i + 2 === glob.length || glob[i + 2] === '/'
        if (segStart && segEnd) {
          if (i + 2 === glob.length) {
            re += '.*'
            i += 2
          } else {
            re += '(?:[^/]*/)*'
            i += 3
          }
          continue
        }
        re += '[^/]*'
        i += 2
        continue
      }
      re += '[^/]*'
      i++
    } else if (c === '?') {
      re += '[^/]'
      i++
    } else if (c === '[') {
      let j = i + 1
      if (glob[j] === '!' || glob[j] === '^') j++
      if (glob[j] === ']') j++
      while (j < glob.length && glob[j] !== ']') j++
      if (j >= glob.length) {
        re += '\\['
        i++
        continue
      }
      let inner = glob.slice(i + 1, j)
      if (inner.startsWith('!')) inner = '^' + inner.slice(1)
      inner = inner.replace(/\\/g, '\\\\').replace(/\[/g, '\\[')
      re += `[${inner}]`
      i = j + 1
    } else if (braces && c === '{') {
      depth++
      re += '(?:'
      i++
    } else if (braces && c === '}' && depth > 0) {
      depth--
      re += ')'
      i++
    } else if (braces && c === ',' && depth > 0) {
      re += '|'
      i++
    } else {
      re += escapeRe(c)
      i++
    }
  }
  if (depth !== 0) return null
  return re
}

/**
 * gitignore-style glob -> regex over a relative posix path. a pattern without a slash
 * matches at any depth ("*.ts" finds src/a.ts); one with a slash is anchored to the
 * search directory. supports ** * ? [abc] [!abc] {a,b}
 */
export function globToRegExp(glob: string, opts: { caseInsensitive?: boolean } = {}): RegExp {
  let g = glob.trim()
  if (g.startsWith('./')) g = g.slice(2)
  let anchored = false
  if (g.startsWith('/')) {
    anchored = true
    g = g.replace(/^\/+/, '')
  }
  if (g.endsWith('/')) g = g.replace(/\/+$/, '')
  if (g.includes('/')) anchored = true
  const body = globBody(g, true) ?? globBody(g, false)!
  const prefix = anchored || g.startsWith('**') ? '' : '(?:[^/]*/)*'
  return new RegExp(`^${prefix}${body}$`, opts.caseInsensitive ? 'i' : '')
}

/** leading directories of a glob that contain no wildcards ("src/api/**\/*.ts" -> "src/api") */
export function staticPrefix(glob: string): string {
  const g = glob.replace(/^\.\//, '').replace(/^\/+/, '')
  if (!g.includes('/')) return ''
  const segs = g.split('/')
  const out: string[] = []
  for (let i = 0; i < segs.length - 1; i++) {
    if (META.test(segs[i]) || segs[i] === '') break
    out.push(segs[i])
  }
  return out.join('/')
}

// ---------------------------------------------------------------- .gitignore (fallback only)

interface IgnoreRule {
  re: RegExp
  negate: boolean
  dirOnly: boolean
}

interface IgnoreLevel {
  /** directory of the .gitignore, relative to the walk root ('' = the root itself) */
  base: string
  /** for a .gitignore above the walk root: the path from it down to the root, with a trailing slash */
  above?: string
  rules: IgnoreRule[]
}

export function parseGitignore(text: string): IgnoreRule[] {
  const rules: IgnoreRule[] = []
  for (let line of text.split(/\r?\n/)) {
    if (!line || line.startsWith('#')) continue
    line = line.replace(/(?<!\\)\s+$/, '')
    if (!line) continue
    let negate = false
    if (line.startsWith('!')) {
      negate = true
      line = line.slice(1)
    } else if (line.startsWith('\\!') || line.startsWith('\\#')) line = line.slice(1)
    let dirOnly = false
    if (line.endsWith('/')) {
      dirOnly = true
      line = line.replace(/\/+$/, '')
    }
    if (!line) continue
    const anchored = line.includes('/')
    const pat = line.replace(/^\/+/, '')
    const body = globBody(pat, false)
    if (body === null) continue
    const prefix = anchored ? '' : '(?:[^/]*/)*'
    rules.push({ re: new RegExp(`^${prefix}${body}$`), negate, dirOnly })
  }
  return rules
}

function ignoredBy(levels: IgnoreLevel[], rel: string, isDir: boolean): boolean {
  let ignored = false
  for (const lvl of levels) {
    let sub: string
    if (lvl.above !== undefined) sub = lvl.above + rel
    else if (lvl.base === '') sub = rel
    else if (rel.startsWith(lvl.base + '/')) sub = rel.slice(lvl.base.length + 1)
    else continue
    for (const r of lvl.rules) {
      if (r.dirOnly && !isDir) continue
      if (r.re.test(sub)) ignored = !r.negate
    }
  }
  return ignored
}

/** .gitignore files above the walk root, up to the enclosing git repo's top (if any) */
function ancestorLevels(dir: string): IgnoreLevel[] {
  const chain: string[] = []
  let cur = dir
  for (let i = 0; i < 40; i++) {
    if (existsSync(join(cur, '.git'))) {
      chain.push(cur)
      break
    }
    const parent = dirname(cur)
    if (parent === cur) return [] // not in a repo: only the walk's own .gitignore files count
    chain.push(cur)
    cur = parent
  }
  if (!existsSync(join(chain[chain.length - 1] ?? dir, '.git'))) return []
  const levels: IgnoreLevel[] = []
  for (const anc of chain.slice(1).reverse()) {
    try {
      const text = readFileSync(join(anc, '.gitignore'), 'utf8')
      levels.push({ base: '', above: dir.slice(anc.length + 1) + '/', rules: parseGitignore(text) })
    } catch {
      /* none here */
    }
  }
  return levels
}

export interface WalkResult {
  /** posix paths relative to the walked directory */
  files: string[]
  /** stopped early (limit or abort) */
  truncated: boolean
}

/** node fallback: list files below dir, skipping .git, noise dirs and .gitignored paths */
export async function walkFiles(dir: string, opts: { includeIgnored?: boolean; signal?: AbortSignal; max?: number } = {}): Promise<WalkResult> {
  const max = opts.max ?? 200_000
  const files: string[] = []
  const base = opts.includeIgnored ? [] : ancestorLevels(dir)
  let truncated = false
  const visit = async (rel: string, levels: IgnoreLevel[]): Promise<void> => {
    if (truncated) return
    if (opts.signal?.aborted || files.length >= max) {
      truncated = true
      return
    }
    const abs = rel ? join(dir, rel) : dir
    let entries
    try {
      entries = await readdir(abs, { withFileTypes: true })
    } catch {
      return
    }
    let here = levels
    if (!opts.includeIgnored && entries.some((e) => e.name === '.gitignore' && e.isFile())) {
      try {
        here = [...levels, { base: rel, rules: parseGitignore(readFileSync(join(abs, '.gitignore'), 'utf8')) }]
      } catch {
        /* unreadable */
      }
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const e of entries) {
      if (e.name === '.git') continue
      const childRel = rel ? `${rel}/${e.name}` : e.name
      let isDir = e.isDirectory()
      let isFile = e.isFile()
      if (e.isSymbolicLink()) {
        try {
          const st = await stat(join(abs, e.name))
          isFile = st.isFile()
          isDir = false // like rg: don't follow directory links
        } catch {
          continue
        }
      }
      if (isDir && !opts.includeIgnored && NOISE_DIRS.has(e.name)) continue
      if (!opts.includeIgnored && ignoredBy(here, childRel, isDir)) continue
      if (isDir) await visit(childRel, here)
      else if (isFile) {
        if (files.length >= max) {
          truncated = true
          return
        }
        files.push(childRel)
      }
    }
  }
  await visit('', base)
  return { files, truncated }
}

export interface ListResult extends WalkResult {
  backend: 'rg' | 'fd' | 'node'
}

/** every (non-ignored) file below dir, relative posix paths, unsorted */
export async function listFiles(dir: string, fsOpts: FsToolOptions, opts: { includeIgnored?: boolean; signal?: AbortSignal; max?: number } = {}): Promise<ListResult> {
  const maxBytes = 96 * 1024 * 1024
  const split = (out: string) => out.split('\0').filter(Boolean).map((p) => p.replace(/^\.\//, ''))
  const max = opts.max ?? 200_000
  if (backendOn('rg', fsOpts)) {
    const args = ['--files', '--hidden', '--no-require-git', '--no-config', '--null', '--no-messages', '-g', '!.git']
    if (opts.includeIgnored) args.push('--no-ignore')
    else args.push(...noiseGlobs())
    const r = await runProcess('rg', args, { cwd: dir, signal: opts.signal, timeoutMs: 60_000, maxBytes })
    if (!r.missing && (r.code === 0 || r.code === 1 || r.truncated || r.timedOut || r.aborted)) {
      const files = split(r.stdout)
      return { files: files.slice(0, max), truncated: r.truncated || r.timedOut || r.aborted || files.length > max, backend: 'rg' }
    }
  }
  if (backendOn('fd', fsOpts)) {
    const args = ['--type', 'f', '--hidden', '--no-require-git', '--exclude', '.git', '--print0', '--color', 'never']
    if (opts.includeIgnored) args.push('--no-ignore')
    else for (const d of NOISE_DIRS) args.push('--exclude', d)
    const r = await runProcess('fd', args, { cwd: dir, signal: opts.signal, timeoutMs: 60_000, maxBytes })
    if (!r.missing && (r.code === 0 || r.truncated || r.timedOut || r.aborted)) {
      const files = split(r.stdout)
      return { files: files.slice(0, max), truncated: r.truncated || r.timedOut || r.aborted || files.length > max, backend: 'fd' }
    }
  }
  const w = await walkFiles(dir, { ...opts, max })
  return { ...w, backend: 'node' }
}

/** which of these paths (relative to dir) git ignores. null when dir isn't in a repo or git is unavailable */
export async function gitIgnored(dir: string, rels: string[], fsOpts: FsToolOptions, signal?: AbortSignal): Promise<Set<string> | null> {
  if (!rels.length || !backendOn('git', fsOpts)) return null
  const r = await runProcess('git', ['check-ignore', '--stdin', '-z'], { cwd: dir, input: rels.join('\0') + '\0', signal, timeoutMs: 10_000 })
  if (r.missing || (r.code !== 0 && r.code !== 1)) return null
  return new Set(r.stdout.split('\0').filter(Boolean))
}

/**
 * which of these paths (relative to dir, at most two levels deep) the .gitignore files in
 * dir, its first-level subdirectories and (inside a repo) its ancestors exclude.
 * the fallback for gitIgnored, so listings outside git still match what rg skips
 */
export function gitignoreFallback(dir: string, rels: Array<{ rel: string; isDir: boolean }>): Set<string> {
  const levels = ancestorLevels(dir)
  const load = (base: string) => {
    try {
      levels.push({ base, rules: parseGitignore(readFileSync(join(dir, base, '.gitignore'), 'utf8')) })
    } catch {
      /* none */
    }
  }
  load('')
  for (const r of rels) if (r.isDir && !r.rel.includes('/')) load(r.rel)
  const out = new Set<string>()
  for (const r of rels) {
    const parent = r.rel.includes('/') ? r.rel.slice(0, r.rel.indexOf('/')) : null
    if ((parent !== null && out.has(parent)) || ignoredBy(levels, r.rel, r.isDir)) out.add(r.rel)
  }
  return out
}

/** lstat that never throws */
export async function lstatSafe(p: string) {
  try {
    return await lstat(p)
  } catch {
    return null
  }
}
